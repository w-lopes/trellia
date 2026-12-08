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
    /// Set when prepare() stashed uncommitted changes; the cycle re-applies
    /// them when it finishes.
    pub stashed: bool,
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
/// otherwise origin/HEAD, otherwise a common default (main/master), otherwise
/// the current branch — unless it is a Trellia ticket branch.
///
/// The current-branch fallback must skip ticket branches: a cycle interrupted
/// mid-validation leaves HEAD on the ticket branch, and resolving the base to
/// it would merge later tickets into that branch instead of the real base.
/// That is exactly what happened with tickets 16/18/19 landing on
/// trellia/ticket-15-navegacao instead of main.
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
    for candidate in ["main", "master"] {
        if branch_ref_exists(path, candidate).await {
            return candidate.to_string();
        }
    }
    if let Some(o) = run(path, &["rev-parse", "--abbrev-ref", "HEAD"]).await.ok() {
        if o.success {
            let b = o.stdout.trim();
            if !b.is_empty() && b != "HEAD" && !is_ticket_branch(b) {
                return b.to_string();
            }
        }
    }
    "main".to_string()
}

/// True for branches Trellia creates for a ticket (`trellia/ticket-...`).
fn is_ticket_branch(branch: &str) -> bool {
    branch.starts_with("trellia/ticket-")
}

async fn branch_ref_exists(path: &str, branch: &str) -> bool {
    run(path, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")])
        .await
        .map(|o| o.success)
        .unwrap_or(false)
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
/// Uncommitted tracked changes would leak into the branch and can conflict
/// with the agent's work, so they are stashed automatically (tagged with
/// `trellia-auto:{id}:`) and re-applied when the cycle finishes.
pub async fn prepare(
    ctx: &GitContext,
    ticket_id: i64,
    title: &str,
) -> Result<Option<TicketBranch>> {
    if !ctx.is_repo {
        return Ok(None);
    }
    let mut stashed = false;
    if is_dirty_tracked(ctx).await? {
        let marker = stash_marker(ticket_id);
        let msg = format!("{marker} alterações pendentes antes da tarefa");
        let o = ctx.run(&["stash", "push", "-m", &msg]).await?;
        if !o.success {
            anyhow::bail!("git stash falhou: {}", o.stderr.trim());
        }
        stashed = true;
    }
    let original_branch = current_branch(ctx).await?;
    let mut tb = prepare_branch(ctx, ticket_id, title, &original_branch).await?;
    tb.stashed = stashed;
    Ok(Some(tb))
}

/// Message tag that identifies stashes created automatically for a ticket.
fn stash_marker(ticket_id: i64) -> String {
    format!("trellia-auto:{ticket_id}:")
}

/// Locate the stash entry created automatically for this ticket, if any.
async fn stash_ref(ctx: &GitContext, ticket_id: i64) -> Result<Option<String>> {
    let o = ctx.run(&["stash", "list", "--format=%gd %s"]).await?;
    if !o.success {
        anyhow::bail!("git stash list falhou: {}", o.stderr.trim());
    }
    let marker = stash_marker(ticket_id);
    for line in o.stdout.lines() {
        if let Some((gd, msg)) = line.split_once(' ') {
            if msg.contains(&marker) {
                return Ok(Some(gd.to_string()));
            }
        }
    }
    Ok(None)
}

/// Re-apply the changes stashed by prepare() once the cycle is over.
///
/// A conflict never leaves the repo dirty: the agent's work is already
/// committed at this point, so the working tree is reset and the stash entry
/// is kept for manual recovery (`git stash apply <ref>`).
async fn restore_stashed(
    ctx: &GitContext,
    tb: &mut TicketBranch,
    ticket_id: i64,
    notes: &mut Vec<String>,
) {
    if !tb.stashed {
        return;
    }
    tb.stashed = false;
    let refname = match stash_ref(ctx, ticket_id).await {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err(e) => {
            notes.push(format!("não foi possível localizar o stash automático: {e}"));
            return;
        }
    };
    match ctx.run(&["stash", "apply", &refname]).await {
        Ok(a) if a.success => {
            let _ = ctx.run(&["stash", "drop", &refname]).await;
            notes.push("alterações pendentes restauradas do stash".into());
        }
        Ok(_) => {
            let _ = ctx.run(&["reset", "--hard", "HEAD"]).await;
            notes.push(format!(
                "suas alterações pendentes conflitaram ao restaurar e continuam salvas no \
                 stash ({refname}); recupere com: git stash apply {refname}"
            ));
        }
        Err(e) => notes.push(format!("git stash apply falhou: {e}")),
    }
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
        stashed: false,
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
        restore_stashed(ctx, tb, ticket_id, &mut notes).await;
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
        let before = notes.len();
        restore_stashed(ctx, tb, ticket_id, &mut notes).await;
        // the caller only keeps the error message on failure, so fold the
        // stash notes into it
        let extra = notes[before..].join("; ");
        anyhow::bail!(
            "conflito de merge em {}: {detail}{}",
            ctx.base_branch,
            if extra.is_empty() {
                String::new()
            } else {
                format!("; {extra}")
            }
        );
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
    restore_stashed(ctx, tb, ticket_id, &mut notes).await;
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
    restore_stashed(ctx, tb, ticket_id, &mut notes).await;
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