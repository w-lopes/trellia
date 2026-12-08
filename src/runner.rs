use crate::config::Config;
use crate::db::Db;
use crate::git;
use anyhow::{anyhow, Result};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::params;
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub struct RunningHandle {
    pub cancel: Arc<AtomicBool>,
    pub child: Mutex<Option<tokio::process::Child>>,
}

/// Autoplay mode: while active and not paused, the LLM keeps choosing the
/// next To Do ticket and running it, up to `max_concurrent_tasks` at a time.
#[derive(Clone, Debug, Serialize)]
pub struct AutoplayState {
    pub active: bool,
    pub paused: bool,
    /// When set, only tickets of this project are considered.
    pub project_id: Option<i64>,
    /// Tickets dispatched by autoplay that are still running.
    pub running_tickets: Vec<i64>,
}

impl Default for AutoplayState {
    fn default() -> Self {
        AutoplayState {
            active: false,
            paused: false,
            project_id: None,
            running_tickets: Vec::new(),
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub config: Arc<Mutex<Config>>,
    pub running: Arc<Mutex<HashMap<i64, RunningHandle>>>,
    /// Human gate: one-shot senders keyed by question id. The cycle task
    /// parks on the receiver while waiting for the user's answer; the API
    /// delivers it through here.
    pub waiters: Arc<Mutex<HashMap<i64, tokio::sync::oneshot::Sender<String>>>>,
    pub autoplay: Arc<Mutex<AutoplayState>>,
    pub http: reqwest::Client,
}

pub fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

pub fn parse_ts(ts: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(ts)
        .map(|d| d.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

/// Transition the ticket to `to`, recording an event. Returns the previous status.
pub fn set_status(
    db: &Db,
    ticket_id: i64,
    to: &str,
    kind: &str,
    detail: &str,
) -> Result<String> {
    let conn = db.lock().unwrap();
    let from: String = conn
        .query_row(
            "SELECT status FROM tickets WHERE id = ?1",
            params![ticket_id],
            |r| r.get(0),
        )
        .map_err(|e| anyhow!("ticket {ticket_id} não encontrado: {e}"))?;
    let ts = now();
    conn.execute(
        "UPDATE tickets SET status = ?1, updated_at = ?2, status_changed_at = ?2 WHERE id = ?3",
        params![to, ts, ticket_id],
    )?;
    conn.execute(
        "INSERT INTO events (ticket_id, from_status, to_status, kind, detail, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![ticket_id, from, to, kind, detail, ts],
    )?;
    Ok(from)
}

pub fn is_running(state: &AppState, ticket_id: i64) -> bool {
    state.running.lock().unwrap().contains_key(&ticket_id)
}

/// Spawn the full cycle (harness -> validation -> retry loop) for a ticket.
/// The caller is responsible for having set the ticket to `doing` first.
pub fn spawn_cycle(state: AppState, ticket_id: i64) -> Result<()> {
    {
        let mut running = state.running.lock().unwrap();
        if running.contains_key(&ticket_id) {
            return Err(anyhow!("tarefa já está em execução"));
        }
        running.insert(
            ticket_id,
            RunningHandle {
                cancel: Arc::new(AtomicBool::new(false)),
                child: Mutex::new(None),
            },
        );
    }
    let st = state.clone();
    tokio::spawn(async move {
        if let Err(e) = cycle(st.clone(), ticket_id).await {
            eprintln!("[trellia] ticket {ticket_id}: {e:#}");
            let detail = format!("{e:#}");
            let _ = set_status(&st.db, ticket_id, "failed", "error", &detail);
        }
        state.running.lock().unwrap().remove(&ticket_id);
    });
    Ok(())
}

pub fn cancel(state: &AppState, ticket_id: i64) {
    if let Some(handle) = state.running.lock().unwrap().get(&ticket_id) {
        handle.cancel.store(true, Ordering::SeqCst);
    }
    kill_child(state, ticket_id);
}

fn kill_child(state: &AppState, ticket_id: i64) {
    if let Some(handle) = state.running.lock().unwrap().get(&ticket_id) {
        if let Some(child) = handle.child.lock().unwrap().as_mut() {
            let _ = child.start_kill();
        }
    }
}

fn cancelled(state: &AppState, ticket_id: i64) -> bool {
    state
        .running
        .lock()
        .unwrap()
        .get(&ticket_id)
        .map(|h| h.cancel.load(Ordering::SeqCst))
        .unwrap_or(false)
}

struct TicketRow {
    id: i64,
    project_id: i64,
    title: String,
    description: String,
    status: String,
    attempts: i64,
    last_feedback: String,
}

fn fetch_ticket(db: &Db, ticket_id: i64) -> Result<TicketRow> {
    let conn = db.lock().unwrap();
    conn.query_row(
        "SELECT id, project_id, title, description, status, attempts, last_feedback
         FROM tickets WHERE id = ?1",
        params![ticket_id],
        |r| {
            Ok(TicketRow {
                id: r.get(0)?,
                project_id: r.get(1)?,
                title: r.get(2)?,
                description: r.get(3)?,
                status: r.get(4)?,
                attempts: r.get(5)?,
                last_feedback: r.get(6)?,
            })
        },
    )
    .map_err(Into::into)
}

fn fetch_project(db: &Db, project_id: i64) -> Result<(String, String, String)> {
    let conn = db.lock().unwrap();
    conn.query_row(
        "SELECT name, path, base_branch FROM projects WHERE id = ?1",
        params![project_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .map_err(Into::into)
}

/// Global prompt rule appended to every task prompt, in every project and in
/// every attempt: the task must always deliver unit tests, and tests must
/// never call real APIs or services — every external dependency is mocked.
const UNITS_GLOBAL_RULE: &str = "\
## Regra global de validação (todos os projetos)\n\
- Sempre adicione testes unitários (units) cobrindo o código criado ou alterado nesta tarefa.\n\
- Os testes NUNCA devem fazer chamadas reais de APIs ou serviços: use mocks para qualquer \
dependência externa (HTTP, bancos de dados, filesystem, relógio etc.).\n\
- A validação automática reprova a tarefa se faltarem testes unitários ou se os testes \
fizerem chamadas reais.\n";

/// Global rule enforced by the validation LLM in every project: unit tests
/// are always required and must never call real APIs or services (mocks only).
const UNITS_VALIDATOR_RULE: &str = "Regra global (todos os projetos): avalie também se o \
trabalho entregue inclui testes unitários (units) cobrindo o código alterado. Os testes \
nunca devem fazer chamadas reais de APIs ou serviços — devem usar mocks. Se faltarem \
testes unitários ou se houver indício de chamadas reais a serviços externos, responda \
\"fail\" e explique o motivo.";

fn build_prompt(ticket: &TicketRow, question_answer: Option<&str>) -> String {
    let mut p = format!("Tarefa: {}\n\n{}\n", ticket.title, ticket.description);
    if ticket.attempts > 0 && !ticket.last_feedback.is_empty() {
        p.push_str(&format!(
            "\nA validação automática rejeitou a tentativa anterior pelo motivo:\n{}\n\nCorrija os problemas apontados e conclua a tarefa.\n",
            ticket.last_feedback
        ));
    }
    if let Some(answer) = question_answer {
        p.push_str(&format!(
            "\n## Resposta do usuário à sua pergunta anterior\n{}\n\nContinue a tarefa com base nessa resposta.\n",
            answer
        ));
    }
    // global units rule: every project, every attempt (including corrections)
    p.push('\n');
    p.push_str(UNITS_GLOBAL_RULE);
    let qfile = question_file(ticket.id);
    p.push_str(&format!(
        "\n## Pergunta ao usuário (human gate)\n\
         Se precisar de uma decisão do usuário para prosseguir e não puder decidir com segurança:\n\
         1. NÃO adivinhe e NÃO finalize a tarefa.\n\
         2. Escreva um arquivo JSON neste caminho absoluto: {}\n\
            Formato: {{\"question\": \"pergunta objetiva\", \"options\": [\"opção 1\", \"opção 2\"]}}\n\
            (\"options\" é opcional: lista de alternativas curtas; omita se for resposta livre)\n\
         3. Encerre a execução imediatamente após escrever o arquivo.\n\
         O Trellia mostrará a pergunta ao usuário e retomará a execução com a resposta.\n",
        qfile.display()
    ));
    p
}

/// Where the harness writes a question for the user (human gate protocol).
fn question_file(ticket_id: i64) -> std::path::PathBuf {
    crate::config::config_dir()
        .join("questions")
        .join(format!("ticket-{ticket_id}.json"))
}

fn parse_question_file(path: &std::path::Path) -> Result<(String, Vec<String>)> {
    let text = std::fs::read_to_string(path)?;
    let value: serde_json::Value = serde_json::from_str(text.trim())?;
    let question = value["question"].as_str().unwrap_or("").trim().to_string();
    if question.is_empty() {
        anyhow::bail!("campo 'question' vazio");
    }
    let options = value["options"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|o| o.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    Ok((question, options))
}

enum Verdict {
    Pass(String),
    Fail(String),
}

/// Full ticket lifecycle: git worktree -> harness -> validation -> retry loop
/// -> merge or keep the worktree. The harness runs inside the ticket's
/// worktree, so the project's main working copy is never touched and several
/// tasks can run concurrently. Every git step is a no-op for projects without
/// a repository, so non-git projects keep working exactly as before.
async fn cycle(state: AppState, ticket_id: i64) -> Result<()> {
    let ticket = fetch_ticket(&state.db, ticket_id)?;
    if ticket.status == "done" || ticket.status == "failed" {
        return Ok(());
    }
    let (project_name, project_path, base_branch) = fetch_project(&state.db, ticket.project_id)?;

    let ctx = git::detect(&project_path, &base_branch).await;
    let mut tb = match git::prepare(&ctx, ticket_id, &ticket.title).await {
        Ok(Some(tb)) => {
            {
                let conn = state.db.lock().unwrap();
                let _ = conn.execute(
                    "UPDATE tickets SET branch = ?1, worktree_path = ?2, updated_at = ?3
                     WHERE id = ?4",
                    params![tb.branch, tb.worktree_path, now(), ticket_id],
                );
            }
            Some(tb)
        }
        Ok(None) => None,
        Err(e) => {
            let detail = format!("git: {e:#}");
            set_status(&state.db, ticket_id, "failed", "error", &detail)?;
            return Ok(());
        }
    };

    let result = run_cycle(state.clone(), ticket_id, &project_name, &ctx, tb.as_mut()).await;
    if let Err(e) = result {
        // unexpected error: commit whatever is pending in the worktree,
        // then fail the ticket
        if let Some(tb) = tb.as_mut() {
            for note in git::restore(&ctx, tb, ticket_id).await.unwrap_or_default() {
                let _ = add_event(&state.db, ticket_id, "git", &note);
            }
        }
        let detail = format!("{e:#}");
        let _ = set_status(&state.db, ticket_id, "failed", "error", &detail);
    }
    Ok(())
}

/// Record a timeline event without changing the ticket status.
pub fn add_event(db: &Db, ticket_id: i64, kind: &str, detail: &str) -> Result<()> {
    let conn = db.lock().unwrap();
    let from: String = conn.query_row(
        "SELECT status FROM tickets WHERE id = ?1",
        params![ticket_id],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO events (ticket_id, from_status, to_status, kind, detail, created_at)
         VALUES (?1, ?2, ?2, ?3, ?4, ?5)",
        params![ticket_id, from, kind, detail, now()],
    )?;
    Ok(())
}

/// After a cancellation: commit the pending work in the worktree and put the
/// ticket back in To Do so it can be resumed later. The worktree is kept for
/// the next attempt. Keeps a manual status change if the user moved the
/// ticket while the cycle was running.
async fn finish_cancelled(
    state: &AppState,
    ticket_id: i64,
    ctx: &git::GitContext,
    tb: Option<&mut git::TicketBranch>,
) {
    if let Some(tb) = tb {
        for note in git::restore(ctx, tb, ticket_id).await.unwrap_or_default() {
            let _ = add_event(&state.db, ticket_id, "git", &note);
        }
    }
    let current: Option<String> = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT status FROM tickets WHERE id = ?1",
            params![ticket_id],
            |r| r.get(0),
        )
        .ok()
    };
    if matches!(current.as_deref(), Some("doing") | Some("validating")) {
        let _ = set_status(
            &state.db,
            ticket_id,
            "todo",
            "cancelled",
            "interrompido; pode retomar depois",
        );
    }
}

/// The harness/validation/retry loop. Git cleanup happens at each exit point:
/// merge into the base branch and remove the worktree on pass; WIP commit in
/// the worktree (which is kept) on cancel or give-up.
async fn run_cycle(
    state: AppState,
    ticket_id: i64,
    project_name: &str,
    ctx: &git::GitContext,
    tb: Option<&mut git::TicketBranch>,
) -> Result<()> {
    let qfile = question_file(ticket_id);
    let mut question_answer: Option<String> = None;
    loop {
        let ticket = fetch_ticket(&state.db, ticket_id)?;
        if ticket.status == "done" || ticket.status == "failed" {
            return Ok(());
        }
        let (_, project_path, _) = fetch_project(&state.db, ticket.project_id)?;

        let cfg = state.config.lock().unwrap().clone();
        let harness_name = cfg.harness.default.clone();
        let def = cfg
            .harness
            .defs
            .get(&harness_name)
            .ok_or_else(|| anyhow!("harness '{harness_name}' não configurado"))?
            .clone();

        // --- 1. run the harness ---
        let prompt = build_prompt(&ticket, question_answer.take().as_deref());
        let _ = std::fs::remove_file(&qfile);
        let run_id = {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO runs (ticket_id, harness, prompt, status, started_at)
                 VALUES (?1, ?2, ?3, 'running', ?4)",
                params![ticket_id, harness_name, prompt, now()],
            )?;
            conn.last_insert_rowid()
        };

        let mut cmd = tokio::process::Command::new(&def.command);
        cmd.args(
            def.args
                .iter()
                .map(|a| a.replace("{prompt}", &prompt)),
        );
        // the harness runs inside the ticket's worktree (or the project
        // path directly for non-git projects)
        let work_dir = match tb {
            Some(ref t) => t.worktree_path.clone(),
            None => project_path.to_string(),
        };
        cmd.current_dir(&work_dir);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd.kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            anyhow!(
                "falha ao executar '{harness_name}' em {work_dir} ({project_name}): {e}"
            )
        })?;

        // Consome os pipes em tasks paralelas ANTES de guardar o child no
        // handle: o child permanece no handle para que cancel() possa matá-lo.
        let stdout_task = child.stdout.take().map(|mut pipe| {
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf).await;
                buf
            })
        });
        let stderr_task = child.stderr.take().map(|mut pipe| {
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf).await;
                buf
            })
        });

        if let Some(handle) = state.running.lock().unwrap().get(&ticket_id) {
            *handle.child.lock().unwrap() = Some(child);
        }

        enum Outcome {
            Exited(std::process::ExitStatus),
            Cancelled,
            ExecErr(String),
            AskedQuestion,
        }

        let outcome = loop {
            if cancelled(&state, ticket_id) {
                kill_child(&state, ticket_id);
                break Outcome::Cancelled;
            }
            // human gate: the harness wrote a question for the user — stop it
            // (the protocol tells it to exit right after writing the file)
            if qfile.exists() {
                kill_child(&state, ticket_id);
                break Outcome::AskedQuestion;
            }
            let poll = {
                let running = state.running.lock().unwrap();
                match running.get(&ticket_id) {
                    Some(handle) => match handle.child.lock().unwrap().as_mut() {
                        Some(child) => child.try_wait(),
                        None => Ok(None),
                    },
                    None => Ok(None),
                }
            };
            match poll {
                Ok(Some(status)) => break Outcome::Exited(status),
                Ok(None) => {
                    if !state.running.lock().unwrap().contains_key(&ticket_id) {
                        break Outcome::Cancelled;
                    }
                }
                Err(e) => break Outcome::ExecErr(format!("erro ao aguardar o harness: {e}")),
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        };

        let stdout = match stdout_task {
            Some(t) => t.await.unwrap_or_default(),
            None => Vec::new(),
        };
        let stderr = match stderr_task {
            Some(t) => t.await.unwrap_or_default(),
            None => Vec::new(),
        };

        // the harness may have written the question file and exited cleanly
        // before the poll loop noticed
        let asked = matches!(outcome, Outcome::AskedQuestion)
            || (matches!(outcome, Outcome::Exited(_)) && qfile.exists());

        let (output, exit_code, run_status) = match outcome {
            Outcome::Exited(status) => {
                let mut text = String::from_utf8_lossy(&stdout).to_string();
                if !stderr.is_empty() {
                    text.push_str("\n--- stderr ---\n");
                    text.push_str(&String::from_utf8_lossy(&stderr));
                }
                (
                    text,
                    status.code(),
                    if status.success() { "done" } else { "error" },
                )
            }
            Outcome::Cancelled => {
                let mut text = String::from_utf8_lossy(&stdout).to_string();
                if !stderr.is_empty() {
                    text.push_str("\n--- stderr ---\n");
                    text.push_str(&String::from_utf8_lossy(&stderr));
                }
                (text, None, "cancelled")
            }
            Outcome::AskedQuestion => {
                let mut text = String::from_utf8_lossy(&stdout).to_string();
                if !stderr.is_empty() {
                    text.push_str("\n--- stderr ---\n");
                    text.push_str(&String::from_utf8_lossy(&stderr));
                }
                (text, None, "waiting_user")
            }
            Outcome::ExecErr(msg) => (msg, None, "error"),
        };

        if let Some(handle) = state.running.lock().unwrap().get(&ticket_id) {
            *handle.child.lock().unwrap() = None;
        }
        {
            let conn = state.db.lock().unwrap();
            let ended = if run_status == "waiting_user" {
                None::<String>
            } else {
                Some(now())
            };
            conn.execute(
                "UPDATE runs SET output = ?1, exit_code = ?2, status = ?3, ended_at = ?4
                 WHERE id = ?5",
                params![output, exit_code, run_status, ended, run_id],
            )?;
        }

        if cancelled(&state, ticket_id) {
            {
                let conn = state.db.lock().unwrap();
                conn.execute(
                    "UPDATE runs SET status = 'cancelled', ended_at = ?1 WHERE id = ?2",
                    params![now(), run_id],
                )?;
            }
            finish_cancelled(&state, ticket_id, ctx, tb).await;
            return Ok(());
        }

        // --- 1b. human gate: park the cycle until the user answers ---
        if asked {
            // the harness exited but left a question: the run is not finished
            if run_status != "waiting_user" {
                let conn = state.db.lock().unwrap();
                conn.execute(
                    "UPDATE runs SET status = 'waiting_user', ended_at = NULL WHERE id = ?1",
                    params![run_id],
                )?;
            }
            match parse_question_file(&qfile) {
                Ok((question, options)) => {
                    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
                    let qid = {
                        let conn = state.db.lock().unwrap();
                        conn.execute(
                            "INSERT INTO questions (ticket_id, run_id, question, options, status, created_at)
                             VALUES (?1, ?2, ?3, ?4, 'pending', ?5)",
                            params![
                                ticket_id,
                                run_id,
                                question,
                                serde_json::to_string(&options)?,
                                now()
                            ],
                        )?;
                        conn.last_insert_rowid()
                    };
                    state.waiters.lock().unwrap().insert(qid, tx);
                    let _ = add_event(
                        &state.db,
                        ticket_id,
                        "question",
                        &format!("aguardando resposta do usuário: {}", truncate(&question, 120)),
                    );

                    let mut rx = rx;
                    let answer = loop {
                        if cancelled(&state, ticket_id) {
                            state.waiters.lock().unwrap().remove(&qid);
                            {
                                let conn = state.db.lock().unwrap();
                                conn.execute(
                                    "UPDATE questions SET status = 'cancelled', answered_at = ?1
                                     WHERE id = ?2",
                                    params![now(), qid],
                                )?;
                                conn.execute(
                                    "UPDATE runs SET status = 'cancelled', ended_at = ?1
                                     WHERE id = ?2",
                                    params![now(), run_id],
                                )?;
                            }
                            finish_cancelled(&state, ticket_id, ctx, tb).await;
                            return Ok(());
                        }
                        tokio::select! {
                            received = &mut rx => match received {
                                Ok(ans) => break Some(ans),
                                // sender gone without answering: give up on
                                // this question and retry the harness
                                Err(_) => {
                                    let _ = std::fs::remove_file(&qfile);
                                    let _ = add_event(
                                        &state.db,
                                        ticket_id,
                                        "question",
                                        "canal de resposta perdido; retomando sem resposta",
                                    );
                                    break None;
                                }
                            },
                            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
                        }
                    };

                    state.waiters.lock().unwrap().remove(&qid);
                    {
                        let conn = state.db.lock().unwrap();
                        match &answer {
                            Some(ans) => {
                                conn.execute(
                                    "UPDATE questions SET status = 'answered', answer = ?1, answered_at = ?2
                                     WHERE id = ?3",
                                    params![ans, now(), qid],
                                )?;
                                conn.execute(
                                    "UPDATE runs SET status = 'answered', ended_at = ?1 WHERE id = ?2",
                                    params![now(), run_id],
                                )?;
                            }
                            None => {
                                conn.execute(
                                    "UPDATE questions SET status = 'cancelled', answered_at = ?1
                                     WHERE id = ?2",
                                    params![now(), qid],
                                )?;
                                conn.execute(
                                    "UPDATE runs SET status = 'cancelled', ended_at = ?1 WHERE id = ?2",
                                    params![now(), run_id],
                                )?;
                            }
                        }
                    }
                    let _ = std::fs::remove_file(&qfile);
                    if let Some(ans) = answer {
                        let _ = add_event(
                            &state.db,
                            ticket_id,
                            "question",
                            &format!("resposta recebida: {}", truncate(&ans, 120)),
                        );
                        question_answer = Some(ans);
                    }
                    continue;
                }
                Err(e) => {
                    // malformed question file: ignore it and validate normally
                    let _ = std::fs::remove_file(&qfile);
                    let _ = add_event(
                        &state.db,
                        ticket_id,
                        "question",
                        &format!("arquivo de pergunta inválido ignorado: {e}"),
                    );
                }
            }
        }

        // --- 2. validate ---
        set_status(&state.db, ticket_id, "validating", "validate_start", "")?;
        if cancelled(&state, ticket_id) {
            finish_cancelled(&state, ticket_id, ctx, tb).await;
            return Ok(());
        }

        let verdict = validate_with_llm(&state, &cfg, &ticket, &output).await;
        if cancelled(&state, ticket_id) {
            finish_cancelled(&state, ticket_id, ctx, tb).await;
            return Ok(());
        }

        match verdict {
            Ok(Verdict::Pass(reason)) => {
                // validation passed: merge the task branch into the base
                // branch and remove the worktree (ticket finalized)
                if let Some(tb) = tb {
                    match git::merge_to_base(ctx, tb, ticket_id, &ticket.title).await {
                        Ok(notes) => {
                            for n in &notes {
                                let _ = add_event(&state.db, ticket_id, "git", n);
                            }
                            {
                                let conn = state.db.lock().unwrap();
                                let _ = conn.execute(
                                    "UPDATE tickets SET worktree_path = '', updated_at = ?1
                                     WHERE id = ?2",
                                    params![now(), ticket_id],
                                );
                            }
                        }
                        Err(e) => {
                            let detail = format!("{e:#}");
                            let _ = add_event(&state.db, ticket_id, "git", &detail);
                            set_status(
                                &state.db,
                                ticket_id,
                                "failed",
                                "merge_error",
                                &detail,
                            )?;
                            return Ok(());
                        }
                    }
                }
                set_status(&state.db, ticket_id, "done", "validation_pass", &reason)?;
                return Ok(());
            }
            Ok(Verdict::Fail(reason)) => {
                let attempts = ticket.attempts + 1;
                {
                    let conn = state.db.lock().unwrap();
                    conn.execute(
                        "UPDATE tickets SET attempts = ?1, last_feedback = ?2, updated_at = ?3
                         WHERE id = ?4",
                        params![attempts, reason, now(), ticket_id],
                    )?;
                }
                if attempts > cfg.llm.max_retries as i64 {
                    // give up: keep the work committed on the task branch
                    // and its worktree for manual recovery
                    if let Some(tb) = tb {
                        for note in git::restore(ctx, tb, ticket_id).await.unwrap_or_default() {
                            let _ = add_event(&state.db, ticket_id, "git", &note);
                        }
                    }
                    set_status(
                        &state.db,
                        ticket_id,
                        "failed",
                        "max_retries",
                        &format!(
                            "máximo de {max} tentativas excedido",
                            max = cfg.llm.max_retries
                        ),
                    )?;
                    return Ok(());
                }
                set_status(
                    &state.db,
                    ticket_id,
                    "doing",
                    "retry",
                    &format!("tentativa {attempts}/{}: {reason}", cfg.llm.max_retries),
                )?;
                // loop continues with the correction prompt
            }
            Err(e) => {
                if let Some(tb) = tb {
                    for note in git::restore(ctx, tb, ticket_id).await.unwrap_or_default() {
                        let _ = add_event(&state.db, ticket_id, "git", &note);
                    }
                }
                set_status(&state.db, ticket_id, "failed", "error", &format!("{e:#}"))?;
                return Ok(());
            }
        }
    }
}

/// System prompt of the validation LLM. Includes the global units rule that
/// applies to every project: the task only passes when it delivers unit tests
/// and those tests never call real APIs or services (mocks only).
fn validation_system_prompt() -> String {
    format!(
        "Você é um validador rigoroso de tarefas de programação. \
         Avalie se a saída do agente de codificação cumpre a tarefa solicitada. \
         {rule} \
         Responda apenas com JSON no formato {{\"verdict\": \"pass\" ou \"fail\", \"reason\": \"explicação curta\"}}. \
         Use \"pass\" apenas se a tarefa foi claramente concluída; na dúvida, use \"fail\".",
        rule = UNITS_VALIDATOR_RULE
    )
}

async fn validate_with_llm(
    state: &AppState,
    cfg: &Config,
    ticket: &TicketRow,
    output: &str,
) -> Result<Verdict> {
    let model = if cfg.llm.validate_model.is_empty() {
        cfg.llm.model.clone()
    } else {
        cfg.llm.validate_model.clone()
    };
    if model.is_empty() {
        anyhow::bail!("modelo de validação não configurado (ajuste em Configurações)");
    }
    if cfg.llm.base_url.is_empty() {
        anyhow::bail!("base_url do LLM não configurada");
    }

    let truncated: String = output.chars().take(12_000).collect();
    let system = validation_system_prompt();
    let user = format!(
        "### Tarefa\n{}\n\n### Descrição\n{}\n\n### Saída do agente\n```\n{}\n```\n",
        ticket.title, ticket.description, truncated
    );

    let body = json!({
        "model": model,
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user}
        ]
    });

    let mut req = state
        .http
        .post(format!("{}/chat/completions", cfg.llm.base_url.trim_end_matches('/')))
        .json(&body);
    if !cfg.llm.api_key.is_empty() {
        req = req.bearer_auth(&cfg.llm.api_key);
    }
    let resp = req.send().await?.error_for_status()?;
    let value: serde_json::Value = resp.json().await?;
    let content = value["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();
    parse_verdict(&content)
}

fn parse_verdict(content: &str) -> Result<Verdict> {
    let start = content
        .find('{')
        .ok_or_else(|| anyhow!("validador não retornou JSON: {}", truncate(content, 200)))?;
    let end = content.rfind('}').ok_or_else(|| {
        anyhow!("validador não retornou JSON: {}", truncate(content, 200))
    })?;
    let value: serde_json::Value = serde_json::from_str(&content[start..=end])
        .map_err(|e| anyhow!("JSON inválido do validador ({e}): {}", truncate(content, 200)))?;
    let verdict = value["verdict"].as_str().unwrap_or("").to_lowercase();
    let reason = value["reason"]
        .as_str()
        .unwrap_or("sem motivo")
        .to_string();
    match verdict.as_str() {
        "pass" => Ok(Verdict::Pass(reason)),
        "fail" => Ok(Verdict::Fail(reason)),
        _ => anyhow::bail!("verdict desconhecido do validador: '{verdict}'"),
    }
}

fn truncate(s: &str, max: usize) -> String {
    let cleaned: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        format!("{cleaned}…")
    } else {
        cleaned
    }
}

// ---------- autoplay ----------

const SELECTION_SYSTEM: &str = "Você é um planejador de tarefas de programação. \
    Dado um board Kanban, escolha qual tarefa To Do o agente de codificação deve \
    processar a seguir, considerando dependências entre tarefas e ordem lógica de \
    implementação. Responda apenas com JSON no formato \
    {\"ticket_id\": <id>, \"reason\": \"explicação curta\"}.";

struct TodoTicket {
    id: i64,
    project_name: String,
    title: String,
    description: String,
}

/// Start (or restart) autoplay. `project_id` restricts the selection to a
/// single project; `None` considers every project. The worker is started once
/// at boot and reacts to these flags.
pub fn start_autoplay(state: &AppState, project_id: Option<i64>) {
    let mut ap = state.autoplay.lock().unwrap();
    ap.active = true;
    ap.paused = false;
    ap.project_id = project_id;
    ap.running_tickets.clear();
}

/// Pause autoplay and interrupt the running tickets immediately: each cycle
/// commits the pending work in its worktree and puts the ticket back in To
/// Do, so it can be resumed later (by this same mechanism or manually).
pub fn pause_autoplay(state: &AppState) {
    let current = {
        let mut ap = state.autoplay.lock().unwrap();
        ap.paused = true;
        ap.running_tickets.clone()
    };
    for id in current {
        cancel(state, id);
    }
}

pub fn resume_autoplay(state: &AppState) -> Result<()> {
    let mut ap = state.autoplay.lock().unwrap();
    if !ap.active {
        anyhow::bail!("autoplay não está ativo");
    }
    ap.paused = false;
    Ok(())
}

/// Fully stop autoplay: interrupt the running tickets immediately (they go
/// back in To Do, so they can be resumed later) and deactivate the worker so
/// it picks up nothing new.
pub fn stop_autoplay(state: &AppState) {
    let current = {
        let mut ap = state.autoplay.lock().unwrap();
        ap.active = false;
        ap.paused = false;
        std::mem::take(&mut ap.running_tickets)
    };
    for id in current {
        cancel(state, id);
    }
}

/// Background worker: while autoplay is active and not paused, asks the LLM
/// for the next To Do ticket and dispatches it, keeping up to
/// `max_concurrent_tasks` running. Pausing interrupts the running tickets;
/// resuming lets the loop pick up again.
pub fn spawn_autoplay_worker(state: AppState) {
    tokio::spawn(async move {
        loop {
            let (active, paused) = {
                let ap = state.autoplay.lock().unwrap();
                (ap.active, ap.paused)
            };

            // drop tickets that finished since the last tick
            let running_ids: Vec<i64> = {
                let running = state.running.lock().unwrap();
                let ids: Vec<i64> = running.keys().copied().collect();
                let mut ap = state.autoplay.lock().unwrap();
                ap.running_tickets.retain(|id| ids.contains(id));
                ids
            };

            if active && !paused {
                let max = state.config.lock().unwrap().max_concurrent_tasks.max(1);
                if running_ids.len() < max {
                    match select_next_ticket(&state).await {
                        Ok(Some(id)) => {
                            // stop/pause may have been pressed while the LLM
                            // was choosing: leave the ticket in To Do and
                            // re-evaluate
                            let skip = {
                                let ap = state.autoplay.lock().unwrap();
                                !ap.active || ap.paused
                            };
                            if skip || is_running(&state, id) {
                                tokio::time::sleep(Duration::from_millis(500)).await;
                                continue;
                            }
                            if let Err(e) = start_autoplay_ticket(&state, id) {
                                eprintln!("[trellia] autoplay: ticket {id}: {e:#}");
                                let detail = format!("{e:#}");
                                let _ = set_status(&state.db, id, "failed", "error", &detail);
                            } else {
                                state.autoplay.lock().unwrap().running_tickets.push(id);
                            }
                        }
                        Ok(None) => {
                            // nothing left to pick; only switch autoplay off
                            // when no dispatched ticket is still running
                            if running_ids.is_empty() {
                                eprintln!("[trellia] autoplay: nenhuma tarefa To Do disponível");
                                let mut ap = state.autoplay.lock().unwrap();
                                ap.active = false;
                                ap.running_tickets.clear();
                            }
                        }
                        Err(e) => {
                            // LLM unavailable: stop instead of hammering the endpoint
                            eprintln!("[trellia] autoplay: falha ao selecionar tarefa: {e:#}");
                            let mut ap = state.autoplay.lock().unwrap();
                            ap.active = false;
                            ap.running_tickets.clear();
                        }
                    }
                }
            } else if active && paused {
                // keep interrupting the running tickets until they are gone
                let ids = state.autoplay.lock().unwrap().running_tickets.clone();
                for id in ids {
                    if is_running(&state, id) {
                        cancel(&state, id);
                    }
                }
            }

            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
}

fn start_autoplay_ticket(state: &AppState, id: i64) -> Result<()> {
    if is_running(state, id) {
        anyhow::bail!("tarefa já está em execução");
    }
    set_status(&state.db, id, "doing", "autoplay", "selecionada pelo autoplay")?;
    spawn_cycle(state.clone(), id)
}

/// Ask the LLM which To Do ticket to process next, based on content and
/// dependencies. Falls back to the oldest ticket when the LLM is not
/// configured or returns an unusable answer.
async fn select_next_ticket(state: &AppState) -> Result<Option<i64>> {
    let (mut candidates, done_titles): (Vec<TodoTicket>, Vec<String>) = {
        let conn = state.db.lock().unwrap();
        let project_filter = state.autoplay.lock().unwrap().project_id;
        let (sql, args): (&str, Vec<String>) = match project_filter {
            Some(pid) => (
                "SELECT t.id, p.name, t.title, t.description
                 FROM tickets t JOIN projects p ON p.id = t.project_id
                 WHERE t.status = 'todo' AND t.project_id = ?1 ORDER BY t.id",
                vec![pid.to_string()],
            ),
            None => (
                "SELECT t.id, p.name, t.title, t.description
                 FROM tickets t JOIN projects p ON p.id = t.project_id
                 WHERE t.status = 'todo' ORDER BY t.id",
                vec![],
            ),
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args.iter()), |r| {
            Ok(TodoTicket {
                id: r.get(0)?,
                project_name: r.get(1)?,
                title: r.get(2)?,
                description: r.get(3)?,
            })
        })?;
        let candidates: Vec<TodoTicket> = rows.filter_map(|r| r.ok()).collect();

        let mut stmt = conn.prepare(
            "SELECT t.title FROM tickets t WHERE t.status = 'done'
             ORDER BY t.id DESC LIMIT 30",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let done_titles: Vec<String> = rows.filter_map(|r| r.ok()).collect();
        (candidates, done_titles)
    };

    if candidates.is_empty() {
        return Ok(None);
    }

    // never pick a ticket that is already running or already dispatched by
    // the autoplay worker in this tick
    let exclude: Vec<i64> = {
        let running: Vec<i64> = state.running.lock().unwrap().keys().copied().collect();
        let dispatched: Vec<i64> = state.autoplay.lock().unwrap().running_tickets.clone();
        running.into_iter().chain(dispatched).collect()
    };
    candidates.retain(|t| !exclude.contains(&t.id));
    if candidates.is_empty() {
        return Ok(None);
    }

    let cfg = state.config.lock().unwrap().clone();
    let model = if cfg.llm.validate_model.is_empty() {
        cfg.llm.model.clone()
    } else {
        cfg.llm.validate_model.clone()
    };
    if model.is_empty() || cfg.llm.base_url.is_empty() {
        // no LLM configured: keep autoplay going with the oldest ticket
        return Ok(candidates.first().map(|t| t.id));
    }

    let body = json!({
        "model": model,
        "temperature": 0.1,
        "messages": [
            {"role": "system", "content": SELECTION_SYSTEM},
            {"role": "user", "content": build_selection_prompt(&candidates, &done_titles)}
        ]
    });

    let mut req = state
        .http
        .post(format!("{}/chat/completions", cfg.llm.base_url.trim_end_matches('/')))
        .json(&body);
    if !cfg.llm.api_key.is_empty() {
        req = req.bearer_auth(&cfg.llm.api_key);
    }
    let resp = req.send().await?.error_for_status()?;
    let value: serde_json::Value = resp.json().await?;
    let content = value["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();

    match parse_ticket_choice(&content, &candidates) {
        Some(id) => Ok(Some(id)),
        None => {
            eprintln!(
                "[trellia] autoplay: resposta do LLM inutilizada ({}), usando a mais antiga",
                truncate(&content, 120)
            );
            Ok(candidates.first().map(|t| t.id))
        }
    }
}

fn build_selection_prompt(candidates: &[TodoTicket], done_titles: &[String]) -> String {
    let mut p = String::from(
        "Escolha a próxima tarefa que o agente de codificação deve processar.\n\n",
    );
    if !done_titles.is_empty() {
        p.push_str("### Tarefas já concluídas (contexto de dependências)\n");
        for t in done_titles {
            p.push_str(&format!("- {t}\n"));
        }
        p.push('\n');
    }
    p.push_str("### Tarefas pendentes (To Do)\n");
    for t in candidates {
        p.push_str(&format!(
            "- id {}: [{}] {}\n  {}\n",
            t.id,
            t.project_name,
            t.title,
            truncate(&t.description, 300)
        ));
    }
    p.push_str(
        "\nConsidere dependências (o que já foi concluído destrava o quê), ordem lógica \
         de implementação e impacto. Responda apenas com JSON no formato \
         {\"ticket_id\": <id>, \"reason\": \"explicação curta\"}.\n",
    );
    p
}

fn parse_ticket_choice(content: &str, candidates: &[TodoTicket]) -> Option<i64> {
    let start = content.find('{')?;
    let end = content.rfind('}')?;
    let value: serde_json::Value = serde_json::from_str(&content[start..=end]).ok()?;
    let id = value["ticket_id"].as_i64()?;
    candidates.iter().find(|t| t.id == id).map(|t| t.id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(attempts: i64, last_feedback: &str) -> TicketRow {
        TicketRow {
            id: 42,
            project_id: 7,
            title: "Implementar login".to_string(),
            description: "Adicionar autenticação".to_string(),
            status: "doing".to_string(),
            attempts,
            last_feedback: last_feedback.to_string(),
        }
    }

    #[test]
    fn prompt_contem_tarefa_descricao_e_human_gate() {
        let p = build_prompt(&ticket(0, ""), None);
        assert!(p.contains("Tarefa: Implementar login"));
        assert!(p.contains("Adicionar autenticação"));
        assert!(p.contains("human gate"));
        assert!(p.contains("ticket-42.json"));
    }

    #[test]
    fn prompt_contem_feedback_quando_houve_reprovacao() {
        let p = build_prompt(&ticket(2, "faltou tratamento de erro"), None);
        assert!(p.contains("faltou tratamento de erro"));
        assert!(p.contains("Corrija os problemas"));
    }

    #[test]
    fn prompt_contem_resposta_do_usuario() {
        let p = build_prompt(&ticket(0, ""), Some("use o banco local"));
        assert!(p.contains("use o banco local"));
        assert!(p.contains("Resposta do usuário"));
    }

    #[test]
    fn prompt_sempre_inclui_regra_global_de_units() {
        // regra global para todos os projetos, em toda tentativa
        let p = build_prompt(&ticket(0, ""), None);
        assert!(p.contains("Regra global"));
        assert!(p.contains("testes unitários"));
        assert!(p.contains("mocks"));
        assert!(p.contains("NUNCA"));
        assert!(p.contains("chamadas reais"));
        // também nas tentativas de correção (após reprovação)
        let p2 = build_prompt(&ticket(1, "algo falhou"), None);
        assert!(p2.contains("Regra global"));
        // e quando há resposta do usuário
        let p3 = build_prompt(&ticket(0, ""), Some("ok"));
        assert!(p3.contains("Regra global"));
    }

    #[test]
    fn validador_exige_units_com_mock_sem_chamadas_reais() {
        let s = validation_system_prompt();
        assert!(s.contains("testes unitários"));
        assert!(s.contains("mocks"));
        assert!(s.contains("chamadas reais"));
        assert!(s.contains("todos os projetos"));
        assert!(s.contains("\"pass\""));
        assert!(s.contains("\"fail\""));
    }

    #[test]
    fn parse_verdict_pass_fail_e_texto_extra() {
        assert!(matches!(
            parse_verdict("{\"verdict\": \"pass\", \"reason\": \"ok\"}"),
            Ok(Verdict::Pass(_))
        ));
        assert!(matches!(
            parse_verdict("{\"verdict\": \"FAIL\", \"reason\": \"x\"}"),
            Ok(Verdict::Fail(_))
        ));
        assert!(matches!(
            parse_verdict("bla {\"verdict\": \"pass\", \"reason\": \"ok\"} fim"),
            Ok(Verdict::Pass(_))
        ));
    }

    #[test]
    fn parse_verdict_rejeita_resposta_invalida() {
        assert!(parse_verdict("sem json aqui").is_err());
        assert!(parse_verdict("{\"verdict\": \"talvez\"}").is_err());
    }

    #[test]
    fn truncate_preserva_curto_e_corta_longo() {
        assert_eq!(truncate("abc", 10), "abc");
        let t = truncate("abcdef", 3);
        assert!(t.starts_with("abc"));
        assert!(t.contains('…'));
    }
}
