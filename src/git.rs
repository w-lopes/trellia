use anyhow::{anyhow, Result};
use std::path::Path;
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

/// State of the per-ticket git worktree created for a cycle. Each task gets
/// its own checkout under the Trellia worktree root, so the project's main
/// working copy is never touched and several tasks can run concurrently.
pub struct TicketBranch {
    pub branch: String,
    /// Dedicated checkout of the task branch (empty for non-git projects).
    pub worktree_path: String,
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

async fn branch_exists(ctx: &GitContext, branch: &str) -> Result<bool> {
    let o = ctx
        .run(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")])
        .await?;
    Ok(o.success)
}

/// Path of the worktree for a ticket, under `~/.config/trellia/worktrees/`.
pub fn worktree_path(ticket_id: i64) -> String {
    crate::config::worktree_root()
        .join(format!("ticket-{ticket_id}"))
        .to_string_lossy()
        .to_string()
}

/// Create (or reuse) the worktree for this ticket, on top of the task branch.
///
/// The task branch starts from the base branch; when it already exists (a
/// cancelled or resumed ticket) the existing branch is reused, preserving the
/// work committed on it. A worktree left over from a previous cycle of the
/// same ticket is reused when it already has the task branch checked out.
pub async fn prepare(
    ctx: &GitContext,
    ticket_id: i64,
    title: &str,
) -> Result<Option<TicketBranch>> {
    if !ctx.is_repo {
        return Ok(None);
    }
    let branch = branch_name(ticket_id, title);
    let path = worktree_path(ticket_id);

    if Path::new(&path).exists() {
        // reuse the checkout when it already has the task branch
        let o = run(&path, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
        if o.success && o.stdout.trim() == branch {
            return Ok(Some(TicketBranch {
                branch,
                worktree_path: path,
            }));
        }
        anyhow::bail!(
            "worktree já existe em {path} com outra branch; remova-o manualmente e tente de novo"
        );
    }

    // a registration pointing at a directory deleted by hand blocks `worktree add`
    let _ = ctx.run(&["worktree", "prune"]).await;

    let o = if branch_exists(ctx, &branch).await? {
        ctx.run(&["worktree", "add", &path, &branch]).await?
    } else {
        ctx.run(&["worktree", "add", "-b", &branch, &path, &ctx.base_branch])
            .await?
    };
    if !o.success {
        anyhow::bail!("git worktree add falhou: {}", first_line(&o.stderr));
    }
    Ok(Some(TicketBranch {
        branch,
        worktree_path: path,
    }))
}

/// Commit every change under `path`. Returns true if a commit was
/// created (false when there was nothing to commit).
pub async fn commit_all(path: &str, message: &str) -> Result<bool> {
    let o = run(path, &["add", "-A"]).await?;
    if !o.success {
        anyhow::bail!("git add falhou: {}", o.stderr.trim());
    }
    let o = run(path, &["commit", "-m", message]).await?;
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

/// Push a branch to origin when a remote exists. Returns notes.
pub async fn push_branch(ctx: &GitContext, branch: &str) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !ctx.has_origin {
        return Ok(notes);
    }
    let o = ctx.run(&["push", "-u", "origin", branch]).await?;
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

/// Merges into the base branch happen in the project's main working copy,
/// which can only host one merge at a time; this lock serializes them so
/// concurrent tickets don't race on it.
fn merge_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Merge the ticket branch into the base branch after validation passed.
/// Commits anything pending in the worktree, pushes the task branch, checks
/// out the base branch in the main working copy and merges there (serialized
/// by a process-wide lock), pushes the base branch, restores the original
/// branch and removes the worktree (the ticket is finalized).
///
/// Returns notes for the event timeline. A merge conflict is reported as an
/// error (the merge is aborted and the worktree is kept for recovery); other
/// failures are reported as notes.
pub async fn merge_to_base(
    ctx: &GitContext,
    tb: &TicketBranch,
    ticket_id: i64,
    title: &str,
) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !ctx.is_repo {
        return Ok(notes);
    }

    // commit anything the agent left uncommitted in the worktree
    match commit_all(&tb.worktree_path, &format!("trellia: tarefa {ticket_id} — {title}")).await {
        Ok(true) => notes.push("commit final criado na branch da tarefa".into()),
        Ok(false) => {}
        Err(e) => notes.push(format!("commit final falhou: {e}")),
    }

    // push the task branch so the work is backed up remotely
    notes.extend(push_branch(ctx, &tb.branch).await.unwrap_or_else(|e| vec![format!("{e}")]));

    // merge into the base branch in the main working copy
    let _guard = merge_lock().lock().await;

    // remember where the main working copy was so it can be put back
    let original_branch = ctx
        .run(&["rev-parse", "--abbrev-ref", "HEAD"])
        .await?
        .stdout
        .trim()
        .to_string();
    let restore = !original_branch.is_empty()
        && original_branch != "HEAD"
        && original_branch != ctx.base_branch;

    let o = ctx.run(&["checkout", &ctx.base_branch]).await?;
    if !o.success {
        anyhow::bail!(
            "git checkout {} falhou: {}",
            ctx.base_branch,
            first_line(&o.stderr)
        );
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
        if restore {
            let _ = ctx.run(&["checkout", &original_branch]).await;
        }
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

    // put the main working copy back on the branch the user had checked out
    if restore {
        let _ = ctx.run(&["checkout", &original_branch]).await;
    }

    // the ticket is finalized: remove the worktree
    notes.extend(
        remove_worktree(&ctx.path, &tb.worktree_path)
            .await
            .unwrap_or_else(|e| vec![format!("{e}")]),
    );
    Ok(notes)
}

/// After a cancelled or failed cycle: commit any pending work in the
/// worktree (so the task can be resumed later). The worktree is kept.
pub async fn restore(
    ctx: &GitContext,
    tb: &TicketBranch,
    ticket_id: i64,
) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !ctx.is_repo {
        return Ok(notes);
    }
    match commit_all(
        &tb.worktree_path,
        &format!("wip(trellia): tarefa {ticket_id} interrompida"),
    )
    .await
    {
        Ok(true) => notes.push("work-in-progress commitado na branch da tarefa".into()),
        Ok(false) => {}
        Err(e) => notes.push(format!("commit wip falhou: {e}")),
    }
    Ok(notes)
}

/// Remove a worktree from the repository. Used when a ticket is finalized
/// (done) or deleted. The task branch itself is preserved.
pub async fn remove_worktree(repo_path: &str, worktree: &str) -> Result<Vec<String>> {
    let mut notes = Vec::new();
    if !Path::new(worktree).exists() {
        // directory already gone: only clean the registration
        let _ = run(repo_path, &["worktree", "prune"]).await;
        return Ok(notes);
    }
    let o = run(repo_path, &["worktree", "remove", "--force", worktree]).await?;
    if o.success {
        notes.push(format!("worktree removido: {worktree}"));
    } else {
        let _ = run(repo_path, &["worktree", "prune"]).await;
        notes.push(format!(
            "git worktree remove falhou: {}",
            first_line(&o.stderr)
        ));
    }
    Ok(notes)
}