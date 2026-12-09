use crate::config::{self, Config};
use crate::git;
use crate::runner::{self, AppState};
use anyhow::Result;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub struct ApiError(anyhow::Error, StatusCode);

impl ApiError {
    fn badreq(msg: impl std::fmt::Display) -> Self {
        ApiError(anyhow::anyhow!("{msg}"), StatusCode::BAD_REQUEST)
    }
    fn notfound(msg: impl std::fmt::Display) -> Self {
        ApiError(anyhow::anyhow!("{msg}"), StatusCode::NOT_FOUND)
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError(e, StatusCode::INTERNAL_SERVER_ERROR)
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        ApiError(e.into(), StatusCode::INTERNAL_SERVER_ERROR)
    }
}

impl From<reqwest::Error> for ApiError {
    fn from(e: reqwest::Error) -> Self {
        ApiError(e.into(), StatusCode::BAD_GATEWAY)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = Json(json!({ "error": format!("{:#}", self.0) }));
        (self.1, body).into_response()
    }
}

type ApiResult<T> = std::result::Result<T, ApiError>;

// ---------- projects ----------

#[derive(Serialize)]
pub struct Project {
    id: i64,
    name: String,
    path: String,
    base_branch: String,
    created_at: String,
    ticket_count: i64,
    /// Maximum number of tickets allowed in the project's Doing column
    /// (WIP limit). 0 means no limit.
    wip_limit: i64,
}

#[derive(Deserialize)]
pub struct ProjectInput {
    name: String,
    path: String,
    #[serde(default)]
    base_branch: String,
    /// WIP limit for the project's Doing column; 0 = no limit. When absent
    /// (old clients), creation defaults to 0 and updates keep the current value.
    #[serde(default)]
    wip_limit: Option<i64>,
}

/// Validates an incoming `wip_limit` value; `None` means "not specified".
fn normalize_wip_limit(v: Option<i64>) -> Result<i64, ApiError> {
    match v {
        None => Ok(0),
        Some(n) if n < 0 => Err(ApiError::badreq("wip_limit deve ser >= 0 (0 = sem limite)")),
        Some(n) => Ok(n),
    }
}

pub async fn list_projects(State(state): State<AppState>) -> ApiResult<Json<Vec<Project>>> {
    let conn = state.db.lock().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.name, p.path, p.base_branch, p.created_at,
                    (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id
                       AND t.status IN ('todo', 'doing', 'validating')),
                    p.wip_limit
             FROM projects p ORDER BY p.name",
        )
        .map_err(ApiError::from)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Project {
                id: r.get(0)?,
                name: r.get(1)?,
                path: r.get(2)?,
                base_branch: r.get(3)?,
                created_at: r.get(4)?,
                ticket_count: r.get(5)?,
                wip_limit: r.get(6)?,
            })
        })
        .map_err(ApiError::from)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(ApiError::from)?);
    }
    Ok(Json(out))
}

#[axum::debug_handler]
pub async fn create_project(
    State(state): State<AppState>,
    Json(input): Json<ProjectInput>,
) -> ApiResult<Json<Project>> {
    if input.name.trim().is_empty() {
        return Err(ApiError::badreq("name é obrigatório"));
    }
    let path = std::path::PathBuf::from(input.path.trim());
    if !path.is_dir() {
        return Err(ApiError::badreq(format!(
            "path não existe ou não é diretório: {}",
            path.display()
        )));
    }
    let wip_limit = normalize_wip_limit(input.wip_limit)?;
    let id = {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "INSERT INTO projects (name, path, base_branch, wip_limit, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![input.name.trim(), path.display().to_string(), input.base_branch, wip_limit, runner::now()],
        )
        .map_err(ApiError::from)?;
        conn.last_insert_rowid()
    };
    get_project(State(state), Path(id)).await
}

pub async fn get_project(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Project>> {
    let conn = state.db.lock().unwrap();
    let p = conn
        .query_row(
            "SELECT p.id, p.name, p.path, p.base_branch, p.created_at,
                    (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id
                       AND t.status IN ('todo', 'doing', 'validating')),
                    p.wip_limit
             FROM projects p WHERE p.id = ?1",
            params![id],
            |r| {
                Ok(Project {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    path: r.get(2)?,
                    base_branch: r.get(3)?,
                    created_at: r.get(4)?,
                    ticket_count: r.get(5)?,
                    wip_limit: r.get(6)?,
                })
            },
        )
        .map_err(|_| ApiError::notfound(format!("projeto {id} não encontrado")))?;
    Ok(Json(p))
}

#[axum::debug_handler]
pub async fn update_project(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<ProjectInput>,
) -> ApiResult<Json<Project>> {
    if input.name.trim().is_empty() {
        return Err(ApiError::badreq("name é obrigatório"));
    }
    let wip_limit = match input.wip_limit {
        Some(n) => Some(normalize_wip_limit(Some(n))?),
        None => None, // keep the current limit (old clients may omit it)
    };
    {
        let conn = state.db.lock().unwrap();
        let n = conn
            .execute(
                "UPDATE projects SET name = ?1, path = ?2, base_branch = ?3,
                        wip_limit = COALESCE(?4, wip_limit)
                 WHERE id = ?5",
                params![input.name.trim(), input.path.trim(), input.base_branch, wip_limit, id],
            )
            .map_err(ApiError::from)?;
        if n == 0 {
            return Err(ApiError::notfound(format!("projeto {id} não encontrado")));
        }
    }
    get_project(State(state), Path(id)).await
}

pub async fn delete_project(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<StatusCode> {
    // cancel any running tickets of this project first
    let ticket_ids: Vec<i64> = {
        let conn = state.db.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id FROM tickets WHERE project_id = ?1")
            .map_err(ApiError::from)?;
        let rows = stmt
            .query_map(params![id], |r| r.get(0))
            .map_err(ApiError::from)?;
        rows.filter_map(|r| r.ok()).collect()
    };
    for tid in ticket_ids {
        runner::cancel(&state, tid);
    }
    let conn = state.db.lock().unwrap();
    let n = conn
        .execute("DELETE FROM projects WHERE id = ?1", params![id])
        .map_err(ApiError::from)?;
    if n == 0 {
        return Err(ApiError::notfound(format!("projeto {id} não encontrado")));
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------- tickets ----------

#[derive(Serialize)]
pub struct Ticket {
    id: i64,
    project_id: i64,
    title: String,
    description: String,
    status: String,
    attempts: i64,
    last_feedback: String,
    branch: String,
    created_at: String,
    updated_at: String,
    /// When the ticket entered its current column (status).
    status_changed_at: String,
    running: bool,
    pending_question: bool,
    durations: serde_json::Map<String, serde_json::Value>,
}

#[derive(Deserialize)]
pub struct TicketInput {
    project_id: i64,
    title: String,
    #[serde(default)]
    description: String,
}

#[derive(Deserialize)]
pub struct MoveInput {
    status: String,
}

const VALID_STATUSES: &[&str] = &["todo", "doing", "validating", "done", "failed"];

fn ticket_to_json(conn: &rusqlite::Connection, state: &AppState, id: i64) -> Result<Ticket> {
    let t = conn.query_row(
        "SELECT id, project_id, title, description, status, attempts, last_feedback,
                branch, created_at, updated_at, status_changed_at
         FROM tickets WHERE id = ?1",
        params![id],
        |r| {
            Ok(Ticket {
                id: r.get(0)?,
                project_id: r.get(1)?,
                title: r.get(2)?,
                description: r.get(3)?,
                status: r.get(4)?,
                attempts: r.get(5)?,
                last_feedback: r.get(6)?,
                branch: r.get(7)?,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
                status_changed_at: r.get(10)?,
                running: false,
                pending_question: false,
                durations: serde_json::Map::new(),
            })
        },
    )?;
    let pending_question: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM questions WHERE ticket_id = ?1 AND status = 'pending'",
            params![id],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false);
    Ok(Ticket {
        running: runner::is_running(state, id),
        pending_question,
        durations: durations_for(conn, id),
        ..t
    })
}

/// Seconds spent in each status, derived from the event timeline.
fn durations_for(conn: &rusqlite::Connection, ticket_id: i64) -> serde_json::Map<String, serde_json::Value> {
    let mut stmt = conn
        .prepare("SELECT to_status, created_at FROM events WHERE ticket_id = ?1 ORDER BY id")
        .expect("prepare events");
    let rows = stmt
        .query_map(params![ticket_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .expect("query events");
    let events: Vec<(String, String)> = rows.filter_map(|r| r.ok()).collect();

    let now = Utc::now();
    let mut out = serde_json::Map::new();
    for (i, (status, ts)) in events.iter().enumerate() {
        let start = runner::parse_ts(ts);
        let end = if i + 1 < events.len() {
            runner::parse_ts(&events[i + 1].1)
        } else {
            now
        };
        let secs = (end - start).num_seconds().max(0);
        let entry = out
            .entry(status.clone())
            .or_insert_with(|| json!(0i64));
        *entry = json!(entry.as_i64().unwrap_or(0) + secs);
    }
    out
}

pub async fn board(
    State(state): State<AppState>,
    Path(project_id): Path<i64>,
) -> ApiResult<Json<Vec<Ticket>>> {
    let conn = state.db.lock().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT id FROM tickets WHERE project_id = ?1 ORDER BY id",
        )
        .map_err(ApiError::from)?;
    let ids: Vec<i64> = stmt
        .query_map(params![project_id], |r| r.get(0))
        .map_err(ApiError::from)?
        .filter_map(|r| r.ok())
        .collect();
    let mut out = Vec::new();
    for id in ids {
        out.push(ticket_to_json(&conn, &state, id).map_err(ApiError::from)?);
    }
    Ok(Json(out))
}

pub async fn create_ticket(
    State(state): State<AppState>,
    Json(input): Json<TicketInput>,
) -> ApiResult<Json<Ticket>> {
    if input.title.trim().is_empty() {
        return Err(ApiError::badreq("title é obrigatório"));
    }
    let id = {
        let conn = state.db.lock().unwrap();
        let exists: i64 = conn
            .query_row("SELECT COUNT(*) FROM projects WHERE id = ?1", params![input.project_id], |r| r.get(0))
            .map_err(ApiError::from)?;
        if exists == 0 {
            return Err(ApiError::badreq("projeto não encontrado"));
        }
        conn.execute(
            "INSERT INTO tickets (project_id, title, description, status, created_at, updated_at, status_changed_at)
             VALUES (?1, ?2, ?3, 'todo', ?4, ?4, ?4)",
            params![input.project_id, input.title.trim(), input.description, runner::now()],
        )
        .map_err(ApiError::from)?;
        let id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO events (ticket_id, from_status, to_status, kind, detail, created_at)
             VALUES (?1, '', 'todo', 'create', '', ?2)",
            params![id, runner::now()],
        )
        .map_err(ApiError::from)?;
        id
    };
    get_ticket(State(state), Path(id)).await
}

pub async fn get_ticket(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Ticket>> {
    let conn = state.db.lock().unwrap();
    ticket_to_json(&conn, &state, id)
        .map_err(ApiError::from)
        .map(Json)
}

#[derive(Serialize)]
pub struct TicketDetail {
    #[serde(flatten)]
    ticket: Ticket,
    events: Vec<serde_json::Value>,
    runs: Vec<serde_json::Value>,
}

pub async fn ticket_detail(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<TicketDetail>> {
    let conn = state.db.lock().unwrap();
    let ticket = ticket_to_json(&conn, &state, id).map_err(ApiError::from)?;

    let mut stmt = conn
        .prepare(
            "SELECT from_status, to_status, kind, detail, created_at
             FROM events WHERE ticket_id = ?1 ORDER BY id",
        )
        .map_err(ApiError::from)?;
    let events = stmt
        .query_map(params![id], |r| {
            Ok(json!({
                "from_status": r.get::<_, String>(0)?,
                "to_status": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "detail": r.get::<_, String>(3)?,
                "created_at": r.get::<_, String>(4)?,
            }))
        })
        .map_err(ApiError::from)?
        .filter_map(|r| r.ok())
        .collect();

    let mut stmt = conn
        .prepare(
            "SELECT harness, status, exit_code, started_at, ended_at, output
             FROM runs WHERE ticket_id = ?1 ORDER BY id DESC",
        )
        .map_err(ApiError::from)?;
    let runs = stmt
        .query_map(params![id], |r| {
            Ok(json!({
                "harness": r.get::<_, String>(0)?,
                "status": r.get::<_, String>(1)?,
                "exit_code": r.get::<_, Option<i64>>(2)?,
                "started_at": r.get::<_, String>(3)?,
                "ended_at": r.get::<_, Option<String>>(4)?,
                "output": r.get::<_, String>(5)?,
            }))
        })
        .map_err(ApiError::from)?
        .filter_map(|r| r.ok())
        .collect();

    Ok(Json(TicketDetail {
        ticket,
        events,
        runs,
    }))
}

#[axum::debug_handler]
pub async fn update_ticket(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<TicketInput>,
) -> ApiResult<Json<Ticket>> {
    if input.title.trim().is_empty() {
        return Err(ApiError::badreq("title é obrigatório"));
    }
    {
        let conn = state.db.lock().unwrap();
        let n = conn
            .execute(
                "UPDATE tickets SET project_id = ?1, title = ?2, description = ?3, updated_at = ?4
                 WHERE id = ?5",
                params![input.project_id, input.title.trim(), input.description, runner::now(), id],
            )
            .map_err(ApiError::from)?;
        if n == 0 {
            return Err(ApiError::notfound(format!("ticket {id} não encontrado")));
        }
    }
    get_ticket(State(state), Path(id)).await
}

pub async fn delete_ticket(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<StatusCode> {
    runner::cancel(&state, id);
    let worktree = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT worktree_path FROM tickets WHERE id = ?1",
            params![id],
            |r| r.get::<_, String>(0),
        )
        .ok()
    };
    let project_path = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT p.path FROM tickets t JOIN projects p ON p.id = t.project_id
             WHERE t.id = ?1",
            params![id],
            |r| r.get::<_, String>(0),
        )
        .ok()
    };
    let n = {
        let conn = state.db.lock().unwrap();
        conn.execute("DELETE FROM tickets WHERE id = ?1", params![id])
            .map_err(ApiError::from)?
    };
    if n == 0 {
        return Err(ApiError::notfound(format!("ticket {id} não encontrado")));
    }
    // clean up the ticket's worktree, if any
    if let (Some(wt), Some(pp)) = (worktree, project_path) {
        if !wt.is_empty() {
            let _ = git::remove_worktree(&pp, &wt).await;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Manual move. Moving to `doing` triggers the harness (same as play).
/// Moving away from `doing`/`validating` cancels a running cycle.
pub async fn move_ticket(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<MoveInput>,
) -> ApiResult<Json<Ticket>> {
    if !VALID_STATUSES.contains(&input.status.as_str()) {
        return Err(ApiError::badreq(format!(
            "status inválido '{}'; use um de: {}",
            input.status,
            VALID_STATUSES.join(", ")
        )));
    }
    let current: String = {
        let conn = state.db.lock().unwrap();
        conn.query_row("SELECT status FROM tickets WHERE id = ?1", params![id], |r| r.get(0))
            .map_err(|_| ApiError::notfound(format!("ticket {id} não encontrado")))?
    };

    if current == input.status {
        let conn = state.db.lock().unwrap();
        return ticket_to_json(&conn, &state, id)
            .map_err(ApiError::from)
            .map(Json);
    }

    if input.status == "doing" {
        return play_ticket(State(state), Path(id)).await;
    }

    if (current == "doing" || current == "validating") && runner::is_running(&state, id) {
        runner::cancel(&state, id);
    }
    runner::set_status(&state.db, id, &input.status, "manual", "")?;
    let conn = state.db.lock().unwrap();
    ticket_to_json(&conn, &state, id)
        .map_err(ApiError::from)
        .map(Json)
}

/// Play: move the ticket to Doing and dispatch the harness.
pub async fn play_ticket(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Ticket>> {
    let (current, project_id, wip_limit) = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT t.status, t.project_id, p.wip_limit
             FROM tickets t JOIN projects p ON p.id = t.project_id
             WHERE t.id = ?1",
            params![id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)),
        )
        .map_err(|_| ApiError::notfound(format!("ticket {id} não encontrado")))?
    };

    if runner::is_running(&state, id) {
        return Err(ApiError::badreq("tarefa já está em execução"));
    }
    if current == "doing" {
        return Err(ApiError::badreq("tarefa já está em Doing"));
    }
    if current == "done" {
        return Err(ApiError::badreq("tarefa já está em Done"));
    }

    // WIP limit: do not start a task while the project's Doing column is full
    // (0 = no limit). Checked before dispatching, so nothing runs if it blocks.
    if wip_limit > 0 {
        let doing: i64 = {
            let conn = state.db.lock().unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM tickets WHERE project_id = ?1 AND status = 'doing'",
                params![project_id],
                |r| r.get(0),
            )
            .map_err(ApiError::from)?
        };
        if doing >= wip_limit {
            return Err(ApiError::badreq(format!(
                "limite WIP atingido: {doing} de {wip_limit} tarefa(s) em Doing neste projeto; \
                 aguarde uma finalizar ou ajuste o limite em Editar projeto"
            )));
        }
    }

    // respect the concurrency limit: no more than `max_concurrent_tasks`
    // running at the same time
    let max = state.config.lock().unwrap().max_concurrent_tasks.max(1);
    if state.running.lock().unwrap().len() >= max {
        return Err(ApiError::badreq(format!(
            "limite de {max} tarefa(s) simultânea(s) atingido; aguarde ou aumente em Configurações"
        )));
    }

    // replaying a failed ticket resets the retry counter
    if current == "failed" {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE tickets SET attempts = 0, last_feedback = '', updated_at = ?1 WHERE id = ?2",
            params![runner::now(), id],
        )
        .map_err(ApiError::from)?;
    }

    runner::set_status(&state.db, id, "doing", "play", "")?;
    runner::spawn_cycle(state.clone(), id)?;

    let conn = state.db.lock().unwrap();
    ticket_to_json(&conn, &state, id)
        .map_err(ApiError::from)
        .map(Json)
}

/// Immediate cancel: kills the harness, restores the git state and puts the
/// ticket back in To Do so it can be resumed later.
pub async fn cancel_ticket(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Ticket>> {
    if !runner::is_running(&state, id) {
        return Err(ApiError::badreq("tarefa não está em execução"));
    }
    runner::cancel(&state, id);
    let conn = state.db.lock().unwrap();
    ticket_to_json(&conn, &state, id)
        .map_err(ApiError::from)
        .map(Json)
}

// ---------- human gate questions ----------

#[derive(Serialize)]
pub struct PendingQuestion {
    id: i64,
    ticket_id: i64,
    project_id: i64,
    ticket_title: String,
    question: String,
    options: Vec<String>,
    created_at: String,
}

/// All questions waiting for a human answer, across every project.
pub async fn list_pending_questions(
    State(state): State<AppState>,
) -> ApiResult<Json<Vec<PendingQuestion>>> {
    let conn = state.db.lock().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT q.id, q.ticket_id, t.project_id, t.title, q.question, q.options, q.created_at
             FROM questions q JOIN tickets t ON t.id = q.ticket_id
             WHERE q.status = 'pending' ORDER BY q.id",
        )
        .map_err(ApiError::from)?;
    let rows = stmt
        .query_map([], |r| {
            let options: String = r.get(5)?;
            let options: Vec<String> = serde_json::from_str(&options).unwrap_or_default();
            Ok(PendingQuestion {
                id: r.get(0)?,
                ticket_id: r.get(1)?,
                project_id: r.get(2)?,
                ticket_title: r.get(3)?,
                question: r.get(4)?,
                options,
                created_at: r.get(6)?,
            })
        })
        .map_err(ApiError::from)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(ApiError::from)?);
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct AnswerInput {
    answer: String,
}

/// Delivers the user's answer to the parked cycle through its oneshot waiter.
pub async fn answer_question(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<AnswerInput>,
) -> ApiResult<Json<serde_json::Value>> {
    if input.answer.trim().is_empty() {
        return Err(ApiError::badreq("answer é obrigatório"));
    }
    let status: String = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT status FROM questions WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .map_err(|_| ApiError::notfound(format!("pergunta {id} não encontrada")))?
    };
    if status != "pending" {
        return Err(ApiError::badreq(format!(
            "pergunta já foi respondida (status: {status})"
        )));
    }
    let sender = state.waiters.lock().unwrap().remove(&id);
    let Some(tx) = sender else {
        return Err(ApiError::badreq(
            "nenhum ciclo está aguardando esta pergunta",
        ));
    };
    if tx.send(input.answer.trim().to_string()).is_err() {
        // the cycle is gone; close the question so it does not linger
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE questions SET status = 'cancelled', answered_at = ?1 WHERE id = ?2",
            params![runner::now(), id],
        )?;
        return Err(ApiError::badreq(
            "o ciclo da tarefa não está mais aguardando esta pergunta",
        ));
    }
    Ok(Json(json!({ "ok": true })))
}

// ---------- worktrees ----------

#[derive(Serialize)]
pub struct WorktreeEntry {
    ticket_id: i64,
    project_id: i64,
    project_name: String,
    title: String,
    status: String,
    running: bool,
    branch: String,
    path: String,
}

/// Lists the git worktrees created for tickets, with the card status next to
/// each one, for the worktrees popup.
pub async fn list_worktrees(State(state): State<AppState>) -> ApiResult<Json<Vec<WorktreeEntry>>> {
    let conn = state.db.lock().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT t.id, t.project_id, p.name, t.title, t.status, t.branch, t.worktree_path
             FROM tickets t JOIN projects p ON p.id = t.project_id
             WHERE t.worktree_path != '' ORDER BY t.id DESC",
        )
        .map_err(ApiError::from)?;
    let rows = stmt
        .query_map([], |r| {
            Ok(WorktreeEntry {
                ticket_id: r.get(0)?,
                project_id: r.get(1)?,
                project_name: r.get(2)?,
                title: r.get(3)?,
                status: r.get(4)?,
                running: false,
                branch: r.get(5)?,
                path: r.get(6)?,
            })
        })
        .map_err(ApiError::from)?;
    let mut out = Vec::new();
    for row in rows {
        let mut entry = row.map_err(ApiError::from)?;
        entry.running = runner::is_running(&state, entry.ticket_id);
        out.push(entry);
    }
    Ok(Json(out))
}

/// Removes the worktree of a ticket (the task branch is preserved). Running
/// tickets must be interrupted first.
pub async fn delete_worktree(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<StatusCode> {
    if runner::is_running(&state, id) {
        return Err(ApiError::badreq(
            "interrompa a tarefa antes de remover o worktree",
        ));
    }
    let (project_path, worktree) = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT p.path, t.worktree_path
             FROM tickets t JOIN projects p ON p.id = t.project_id
             WHERE t.id = ?1 AND t.worktree_path != ''",
            params![id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(|_| ApiError::notfound(format!("ticket {id} sem worktree")))?
    };
    let notes = git::remove_worktree(&project_path, &worktree)
        .await
        .map_err(ApiError::from)?;
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE tickets SET worktree_path = '', updated_at = ?1 WHERE id = ?2",
            params![runner::now(), id],
        )
        .map_err(ApiError::from)?;
    }
    if !notes.is_empty() {
        runner::add_event(&state.db, id, "git", &notes.join("; "))?;
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------- autoplay ----------

pub async fn autoplay_status(State(state): State<AppState>) -> Json<runner::AutoplayState> {
    Json(state.autoplay.lock().unwrap().clone())
}

#[derive(Deserialize)]
pub struct AutoplayStartInput {
    /// Restricts autoplay to a single project; omit for all projects.
    #[serde(default)]
    project_id: Option<i64>,
}

pub async fn autoplay_start(
    State(state): State<AppState>,
    body: Option<Json<AutoplayStartInput>>,
) -> Json<runner::AutoplayState> {
    let project_id = body.and_then(|b| b.project_id);
    runner::start_autoplay(&state, project_id);
    Json(state.autoplay.lock().unwrap().clone())
}

pub async fn autoplay_pause(State(state): State<AppState>) -> Json<runner::AutoplayState> {
    runner::pause_autoplay(&state);
    Json(state.autoplay.lock().unwrap().clone())
}

pub async fn autoplay_resume(
    State(state): State<AppState>,
) -> ApiResult<Json<runner::AutoplayState>> {
    runner::resume_autoplay(&state)?;
    Ok(Json(state.autoplay.lock().unwrap().clone()))
}

pub async fn autoplay_stop(State(state): State<AppState>) -> Json<runner::AutoplayState> {
    runner::stop_autoplay(&state);
    Json(state.autoplay.lock().unwrap().clone())
}

// ---------- config ----------

/// The UI language, so the frontend can pick its translation bundle without
/// fetching the whole (sensitive) config.
pub async fn get_locale(State(state): State<AppState>) -> Json<serde_json::Value> {
    let locale = state.config.lock().unwrap().locale.clone();
    Json(json!({ "locale": locale.to_ascii_lowercase() }))
}

pub async fn get_config(State(state): State<AppState>) -> ApiResult<Json<Config>> {
    let cfg = state.config.lock().unwrap().clone();
    Ok(Json(cfg))
}

pub async fn update_config(
    State(state): State<AppState>,
    Json(cfg): Json<Config>,
) -> ApiResult<Json<Config>> {
    config::validate(&cfg)?;
    config::save(&cfg)?;
    *state.config.lock().unwrap() = cfg.clone();
    Ok(Json(cfg))
}

// ---------- filesystem browser ----------

#[derive(Deserialize)]
pub struct FsQuery {
    #[serde(default)]
    path: String,
}

#[derive(Serialize)]
pub struct FsEntry {
    name: String,
    path: String,
}

#[derive(Serialize)]
pub struct FsListing {
    current: String,
    parent: Option<String>,
    home: String,
    dirs: Vec<FsEntry>,
}

/// Lists subdirectories of `path` (defaults to the user's home) for the
/// project path picker. Only directories are returned.
pub async fn fs_browse(Query(q): Query<FsQuery>) -> ApiResult<Json<FsListing>> {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/root".to_string());
    let start = if q.path.trim().is_empty() {
        home.clone()
    } else {
        q.path.trim().to_string()
    };
    let dir = std::path::Path::new(&start);
    if !dir.is_dir() {
        return Err(ApiError::badreq(format!(
            "diretório não existe: {start}"
        )));
    }
    let canonical = dir
        .canonicalize()
        .map_err(|e| ApiError::badreq(format!("{start}: {e}")))?;
    let current = canonical.to_string_lossy().to_string();

    let mut dirs = Vec::new();
    let rd = std::fs::read_dir(&canonical)
        .map_err(|e| ApiError::badreq(format!("{current}: {e}")))?;
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        // skip hidden dirs except in home listing? keep it simple: skip dotfiles
        if name.starts_with('.') {
            continue;
        }
        dirs.push(FsEntry {
            name,
            path: entry.path().to_string_lossy().to_string(),
        });
    }
    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    let parent = canonical
        .parent()
        .map(|p| p.to_string_lossy().to_string());

    Ok(Json(FsListing {
        current,
        parent,
        home,
        dirs,
    }))
}

// ---------- models ----------

#[derive(Deserialize)]
pub struct ModelsQuery {
    /// Endpoint to list models from, instead of the saved configuration. The
    /// settings form sends the endpoint the user has selected (base URL + API
    /// key), which may not be saved yet.
    base_url: Option<String>,
    /// API key to use with `base_url`; falls back to the saved one.
    api_key: Option<String>,
}

/// Resolves which endpoint (base URL + API key) the model listing should query.
/// The query overrides the saved configuration so the UI can list the models
/// available on the endpoint the user has selected in the form, even before
/// saving. Errors when no base URL is available at all.
fn resolve_models_endpoint(
    q: &ModelsQuery,
    cfg: &Config,
) -> std::result::Result<(String, String), ApiError> {
    let base_url = match q.base_url.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => cfg.llm.base_url.trim().to_string(),
    };
    if base_url.is_empty() {
        return Err(ApiError::badreq("base_url não configurada"));
    }
    let api_key = match q.api_key.as_deref() {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => cfg.llm.api_key.clone(),
    };
    Ok((base_url, api_key))
}

/// `/models` URL of an OpenAI-compatible endpoint.
fn models_url(base_url: &str) -> String {
    format!("{}/models", base_url.trim_end_matches('/'))
}

/// Extracts the model ids from a `/models` response (OpenAI-compatible shape:
/// `{ "data": [ { "id": ... }, ... ] }`), skipping invalid entries and
/// duplicates while preserving the order returned by the endpoint.
fn extract_model_ids(value: &serde_json::Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = value.get("data").and_then(|d| d.as_array()) {
        for m in arr {
            if let Some(id) = m.get("id").and_then(|i| i.as_str()) {
                if !id.is_empty() && !out.iter().any(|s| s == id) {
                    out.push(id.to_string());
                }
            }
        }
    }
    out
}

/// Lists the models available on the selected endpoint (the LLM API of the
/// harness configured in Settings). Feeds the model select-with-search fields.
pub async fn list_models(
    State(state): State<AppState>,
    Query(q): Query<ModelsQuery>,
) -> ApiResult<Json<Vec<String>>> {
    let cfg = state.config.lock().unwrap().clone();
    let (base_url, api_key) = resolve_models_endpoint(&q, &cfg)?;
    let url = models_url(&base_url);
    let mut req = state.http.get(&url);
    if !api_key.is_empty() {
        req = req.bearer_auth(&api_key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| {
            ApiError(anyhow::anyhow!("falha ao consultar {url}: {e}"), StatusCode::BAD_GATEWAY)
        })?
        .error_for_status()
        .map_err(|e| ApiError(anyhow::anyhow!(e), StatusCode::BAD_GATEWAY))?;
    let value: serde_json::Value = resp.json().await.map_err(ApiError::from)?;
    Ok(Json(extract_model_ids(&value)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fmt;
    use std::sync::{Arc, Mutex};

    /// Debug only needed by the tests below (unwrap/expect on ApiError).
    impl fmt::Debug for ApiError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "ApiError({}, status={})", self.0, self.1)
        }
    }

    /// AppState backed by an in-memory SQLite connection. Tests below only
    /// exercise paths that never touch the network or the database.
    fn test_state(cfg: Config) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(rusqlite::Connection::open_in_memory().unwrap())),
            config: Arc::new(Mutex::new(cfg)),
            running: Arc::new(Mutex::new(HashMap::new())),
            waiters: Arc::new(Mutex::new(HashMap::new())),
            autoplay: Arc::new(Mutex::new(runner::AutoplayState::default())),
            http: reqwest::Client::new(),
        }
    }

    #[test]
    fn models_url_anexa_models_ignorando_barra_final() {
        assert_eq!(models_url("http://h:8080/v1"), "http://h:8080/v1/models");
        assert_eq!(models_url("http://h:8080/v1/"), "http://h:8080/v1/models");
        assert_eq!(models_url("http://h:8080/v1///"), "http://h:8080/v1/models");
    }

    #[test]
    fn extract_model_ids_le_data_deduplica_e_ignora_entradas_invalidas() {
        let v = serde_json::json!({
            "data": [
                {"id": "qwen3-coder"},
                {"id": "llama-3.1"},
                {"id": "qwen3-coder"},
                {"sem_id": true},
                {"id": ""},
                42
            ]
        });
        assert_eq!(
            extract_model_ids(&v),
            vec!["qwen3-coder".to_string(), "llama-3.1".to_string()]
        );
    }

    #[test]
    fn extract_model_ids_tolerante_a_respostas_fora_do_padrao() {
        assert_eq!(extract_model_ids(&serde_json::json!({})), Vec::<String>::new());
        assert_eq!(
            extract_model_ids(&serde_json::json!({"data": "x"})),
            Vec::<String>::new()
        );
        assert_eq!(
            extract_model_ids(&serde_json::json!({"data": []})),
            Vec::<String>::new()
        );
        assert_eq!(
            extract_model_ids(&serde_json::json!({"data": [{"id": null}]})),
            Vec::<String>::new()
        );
    }

    #[test]
    fn resolve_endpoint_prioriza_a_query_sobre_a_config_salva() {
        let cfg = Config::default();
        let q = ModelsQuery {
            base_url: Some(" http://novo:9090/v1 ".to_string()),
            api_key: Some("k-novo".to_string()),
        };
        let (url, key) = resolve_models_endpoint(&q, &cfg).unwrap();
        assert_eq!(url, "http://novo:9090/v1");
        assert_eq!(key, "k-novo");
    }

    #[test]
    fn resolve_endpoint_cai_na_config_salva_quando_a_query_e_vazia() {
        let mut cfg = Config::default();
        cfg.llm.base_url = "http://salvo:1234/v1".to_string();
        cfg.llm.api_key = "k-salvo".to_string();
        let q = ModelsQuery {
            base_url: Some("   ".to_string()),
            api_key: Some(String::new()),
        };
        let (url, key) = resolve_models_endpoint(&q, &cfg).unwrap();
        assert_eq!(url, "http://salvo:1234/v1");
        assert_eq!(key, "k-salvo");
    }

    #[test]
    fn resolve_endpoint_rejeita_quando_nao_ha_base_url() {
        let mut cfg = Config::default();
        cfg.llm.base_url = "   ".to_string();
        let q = ModelsQuery {
            base_url: None,
            api_key: None,
        };
        let err = resolve_models_endpoint(&q, &cfg).unwrap_err();
        assert_eq!(err.1, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn list_models_sem_base_url_responde_400_sem_chamar_a_rede() {
        // early-return path: with no base URL anywhere the handler fails with
        // 400 before any HTTP request is issued (no network involved)
        let mut cfg = Config::default();
        cfg.llm.base_url = String::new();
        let state = test_state(cfg);
        let resp = list_models(
            State(state),
            Query(ModelsQuery {
                base_url: None,
                api_key: None,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(resp.1, StatusCode::BAD_REQUEST);
    }
}
