use anyhow::{anyhow, Result};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

/// Git state of a project, resolved once before a ticket cycle starts.
/// Projects without a git repository get `is_repo = false` and every
/// git step becomes a no-op, so non-git projects keep working as before.
pub struct GitContext {
    pub path: String,
    pub is_repo: bool,
    pub has_origin: bool,
    pub base_branch: String,
}

/// State of the per-ticket branch created for a cycle.
pub struct TicketBranch {
    pub branch: String,
    /// Branch that was checked out before Trellia touched the repo;
    /// the cycle restores it at the end.
    pub original_branch: String,
    /// Set once the branch was merged into the base branch.
    pub merged: bool,
}

struct GitOut {
    success: bool,
    stdout: String,
    stderr: String,
}

const GIT_TIMEOUT: Duration = Duration::from_secs(120);

async fn run(path: &str, args: &[&str]) -> Result<GitOut> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(path);
    cmd.args(args);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);
    // never hang waiting for credentials on an interactive prompt
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    let child = cmd
        .spawn()
        .map_err(|e| anyhow!("falha ao executar git ({e}); o git está instalado?"))?;
    let out = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| anyhow!("git {} excedeu o tempo limite", args.join(" ")))?
        .map_err(|e| anyhow!("git {}: {e}", args.join(" ")))?;
    Ok(GitOut {
        success: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).to_string(),
        stderr: String::from_utf8_lossy(&out.stderr).to_string(),
    })
}

impl GitContext {
    async fn run(&self, args: &[&str]) -> Result<GitOut> {
        run(&self.path, args).await
    }
}

/// Detect whether `path` is a git repository and resolve the base branch.
pub async fn detect(path: &str, configured_base: &str) -> GitContext {
    let is_repo = run(path, &["rev-parse", "--git-dir"])
        .await
        .map(|o| o.success)
        .unwrap_or(false);
    if !is_repo {
        return GitContext {
            path: path.to_string(),
            is_repo: false,
            has_origin: false,
            base_branch: String::new(),
        };
    }
    let has_origin = run(path, &["remote", "get-url", "origin"])
        .await
        .map(|o| o.success)
        .unwrap_or(false);
    let base_branch = resolve_base(path, configured_base).await;
    GitContext {
        path: path.to_string(),
        is_repo: true,
        has_origin,
        base_branch,
    }
}

/// Resolve the branch to merge back into: the configured one if it exists,
/// otherwise origin/HEAD, otherwise the current branch, otherwise "main".
async fn resolve_base(path: &str, configured: &str) -> String {
    let configured = configured.trim();
    if !configured.is_empty()
        && run(path, &["rev-parse", "--verify", "--quiet", configured])
            .await
            .map(|o| o.success)
            .unwrap_or(false)
    {
        return configured.to_string();
    }
    if let Some(o) = run(path, &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
        .await
        .ok()
    {
        if o.success {
            if let Some(b) = o.stdout.trim().strip_prefix("refs/remotes/origin/") {
                if !b.is_empty() {
                    return b.to_string();
                }
            }
        }
    }
    if let Some(o) = run(path, &["rev-parse", "--abbrev-ref", "HEAD"]).await.ok() {
        if o.success {
            let b = o.stdout.trim();
            if !b.is_empty() && b != "HEAD" {
                return b.to_string();
            }
        }
    }
    "main".to_string()
}

/// Deterministic branch name for a ticket: `trellia/ticket-{id}-{slug}`.
pub fn branch_name(ticket_id: i64, title: &str) -> String {
    let slug = slugify(title);
    if slug.is_empty() {
        format!("trellia/ticket-{ticket_id}")
    } else {
        format!("trellia/ticket-{ticket_id}-{slug}")
    }
}

fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true;
    for c in title.chars().flat_map(|c| c.to_lowercase()) {
        let c = match c {
            'á' | 'à' | 'ã' | 'â' | 'ä' | 'å' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'õ' | 'ô' | 'ö' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            _ => c,
        };
        if c.is_ascii_alphanumeric() {
            out.push(c);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_end_matches('-');
    trimmed
        .chars()
        .take(40)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string()
}

async fn current_branch(ctx: &GitContext) -> Result<String> {
    let o = ctx.run(&["rev-parse", "--abbrev-ref", "HEAD"]).await?;
    if !o.success {
        anyhow::bail!("não foi possível identificar a branch atual: {}", o.stderr.trim());
    }
    Ok(o.stdout.trim().to_string())
}

async fn is_dirty_tracked(ctx: &GitContext) -> Result<bool> {
    let o = ctx.run(&["status", "--porcelain", "--untracked-files=no"]).await?;
    Ok(!o.stdout.trim().is_empty())
}

async fn branch_exists(ctx: &GitContext, branch: &str) -> Result<bool> {
    let o = ctx
        .run(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")])
        .await?;
    Ok(o.success)
}

/// Create (or reuse) the task branch for this ticket.
///
/// The repo must be clean: uncommitted tracked changes would leak into the
/// branch and can conflict with the agent's work (and with its own restore),
/// so we refuse to start instead of stashing them automatically.
pub async fn prepare(
    ctx: &GitContext,
    ticket_id: i64,
    title: &str,
) -> Result<Option<TicketBranch>> {
    if !ctx.is_repo {
        return Ok(None);
    }
    if is_dirty_tracked(ctx).await? {
        anyhow::bail!(
            "repo com alterações não commitadas; commit ou descarte-as antes de rodar a tarefa"
        );
    }
    let original_branch = current_branch(ctx).await?;
    let tb = prepare_branch(ctx, ticket_id, title, &original_branch).await?;
    Ok(Some(tb))
}

async fn prepare_branch(
    ctx: &GitContext,
    ticket_id: i64,
    title: &str,
    original_branch: &str,
) -> Result<TicketBranch> {
    // start the task branch from the base branch
    if original_branch != ctx.base_branch {
        let o = ctx.run(&["checkout", &ctx.base_branch]).await?;
        if !o.success {
            anyhow::bail!(
                "git checkout {} falhou: {}",
                ctx.base_branch,
                o.stderr.trim()
            );
        }
    }
    let branch = branch_name(ticket_id, title);
    if branch_exists(ctx, &branch).await? {
        let o = ctx.run(&["checkout", &branch]).await?;
        if !o.success {
            anyhow::bail!("git checkout {branch} falhou: {}", o.stderr.trim());
        }
    } else {
        let o = ctx.run(&["checkout", "-b", &branch]).await?;
        if !o.success {
            anyhow::bail!("git checkout -b {branch} falhou: {}", o.stderr.trim());
        }
    }
    Ok(TicketBranch {
        branch,
        original_branch: original_branch.to_string(),
        merged: false,
    })
}

/// Commit every change on the current branch. Returns true if a commit was
/// created (false when there was nothing to commit).
pub async fn commit_all(ctx: &GitContext, message: &str) -> Result<bool> {
    let o = ctx.run(&["add", "-A"]).await?;
    if !o.success {
        anyhow::bail!("git add falhou: {}", o.stderr.trim());
    }
    let o = ctx.run(&["commit", "-m", message]).await?;
    if o.success {
        return Ok(true);
    }
    // "nothing to commit" is not an error
    let combined = format!("{}{}", o.stdout, o.stderr);
    if combined.contains("nothing to commit") || combined.contains("no changes added") {
        return Ok(false);
    }
    anyhow::bail!("git commit falhou: {}", o.stderr.trim());
}

/// Push the current branch to origin when a remote exists. Returns notes.
pub async fn push_current(ctx: &GitContext) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !ctx.has_origin {
        return Ok(notes);
    }
    let branch = current_branch(ctx).await.unwrap_or_default();
    let o = ctx.run(&["push", "-u", "origin", &branch]).await?;
    if o.success {
        notes.push(format!("push: origin/{branch}"));
    } else {
        notes.push(format!(
            "push para origin/{branch} falhou: {}",
            first_line(&o.stderr)
        ));
    }
    Ok(notes)
}

fn first_line(s: &str) -> String {
    s.lines().next().unwrap_or("").trim().to_string()
}

/// Merge the ticket branch into the base branch after validation passed.
/// Commits anything pending on the branch, pushes the branch when there is
/// an origin, merges, pushes the base branch, then restores the original
/// checkout.
///
/// Returns notes for the event timeline. A merge conflict is reported as an
/// error (the merge is aborted); other failures are reported as notes.
pub async fn merge_to_base(
    ctx: &GitContext,
    tb: &mut TicketBranch,
    ticket_id: i64,
    title: &str,
) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !ctx.is_repo {
        return Ok(notes);
    }

    // commit anything the agent left uncommitted on the branch
    match commit_all(ctx, &format!("trellia: tarefa {ticket_id} — {title}")).await {
        Ok(true) => notes.push("commit final criado na branch da tarefa".into()),
        Ok(false) => {}
        Err(e) => notes.push(format!("commit final falhou: {e}")),
    }

    // push the task branch so the work is backed up remotely
    notes.extend(push_current(ctx).await.unwrap_or_else(|e| vec![format!("{e}")]));

    // merge into the base branch
    let o = ctx.run(&["checkout", &ctx.base_branch]).await?;
    if !o.success {
        notes.push(format!(
            "git checkout {} falhou: {}",
            ctx.base_branch,
            first_line(&o.stderr)
        ));
        finish_restore(ctx, tb, &mut notes).await.ok();
        return Ok(notes);
    }
    let o = ctx
        .run(&[
            "merge",
            "--no-ff",
            "-m",
            &format!("trellia: merge tarefa {ticket_id} — {title}"),
            &tb.branch,
        ])
        .await?;
    if !o.success {
        let detail = first_line(&o.stderr);
        let _ = ctx.run(&["merge", "--abort"]).await;
        // put the repo back where it was before reporting the conflict
        finish_restore(ctx, tb, &mut notes).await.ok();
        anyhow::bail!("conflito de merge em {}: {detail}", ctx.base_branch);
    }
    notes.push(format!("merge em {} ok", ctx.base_branch));

    if ctx.has_origin {
        let o = ctx.run(&["push", "origin", &ctx.base_branch]).await;
        match o {
            Ok(p) if p.success => notes.push(format!("push: origin/{}", ctx.base_branch)),
            Ok(p) => notes.push(format!(
                "push de {} falhou: {}",
                ctx.base_branch,
                first_line(&p.stderr)
            )),
            Err(e) => notes.push(format!("push de {} falhou: {e}", ctx.base_branch)),
        }
    }

    tb.merged = true;
    finish_restore(ctx, tb, &mut notes).await.ok();
    Ok(notes)
}

/// After a cancelled or failed cycle: commit any pending work on the task
/// branch (so it can be resumed later) and go back to the original branch.
pub async fn restore(
    ctx: &GitContext,
    tb: &mut TicketBranch,
    ticket_id: i64,
) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !ctx.is_repo {
        return Ok(notes);
    }
    match commit_all(
        ctx,
        &format!("wip(trellia): tarefa {ticket_id} interrompida"),
    )
    .await
    {
        Ok(true) => notes.push("work-in-progress commitado na branch da tarefa".into()),
        Ok(false) => {}
        Err(e) => notes.push(format!("commit wip falhou: {e}")),
    }
    finish_restore(ctx, tb, &mut notes).await.ok();
    Ok(notes)
}

/// Checkout the original branch after the cycle ends.
async fn finish_restore(
    ctx: &GitContext,
    tb: &TicketBranch,
    notes: &mut Vec<String>,
) -> Result<()> {
    let now = current_branch(ctx).await.unwrap_or_default();
    if now != tb.original_branch && now != "HEAD" {
        let o = ctx.run(&["checkout", &tb.original_branch]).await;
        match o {
            Ok(c) if c.success => {}
            _ => notes.push(format!(
                "não foi possível voltar para {}: checkout manual pode ser necessário",
                tb.original_branch
            )),
        }
    }
    Ok(())
}