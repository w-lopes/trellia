use anyhow::Result;
use chrono::{SecondsFormat, Utc};
use rusqlite::Connection;
use std::path::Path;
use std::sync::{Arc, Mutex};

pub type Db = Arc<Mutex<Connection>>;

const SCHEMA: &str = r#"
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    base_branch TEXT NOT NULL DEFAULT '',
    default_harness TEXT NOT NULL DEFAULT '',
    wip_limit INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_feedback TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    worktree_path TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    status_changed_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    from_status TEXT NOT NULL DEFAULT '',
    to_status TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    harness TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    output TEXT NOT NULL DEFAULT '',
    exit_code INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    started_at TEXT NOT NULL,
    ended_at TEXT
);

CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    run_id INTEGER,
    question TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    answer TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    answered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tickets_project ON tickets(project_id);
CREATE INDEX IF NOT EXISTS idx_events_ticket ON events(ticket_id);
CREATE INDEX IF NOT EXISTS idx_runs_ticket ON runs(ticket_id);
CREATE INDEX IF NOT EXISTS idx_questions_ticket ON questions(ticket_id);
"#;

pub fn init(path: &Path) -> Result<Db> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch(SCHEMA)?;
    migrate(&conn)?;
    Ok(Arc::new(Mutex::new(conn)))
}

/// Additive migrations for databases created before a column existed.
fn migrate(conn: &Connection) -> Result<()> {
    let cols: Vec<String> = {
        let mut stmt = conn.prepare("PRAGMA table_info(tickets)")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        rows.filter_map(|r| r.ok()).collect()
    };
    if !cols.iter().any(|c| c == "branch") {
        conn.execute(
            "ALTER TABLE tickets ADD COLUMN branch TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !cols.iter().any(|c| c == "worktree_path") {
        conn.execute(
            "ALTER TABLE tickets ADD COLUMN worktree_path TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !cols.iter().any(|c| c == "status_changed_at") {
        conn.execute(
            "ALTER TABLE tickets ADD COLUMN status_changed_at TEXT NOT NULL DEFAULT ''",
            [],
        )?;
        // backfill: quando o ticket entrou na coluna atual, derivado da
        // última transição de status na timeline (eventos com from != to);
        // sem transição registrada, usa updated_at como aproximação
        conn.execute(
            "UPDATE tickets SET status_changed_at = COALESCE(
                 (SELECT e.created_at FROM events e
                   WHERE e.ticket_id = tickets.id
                     AND e.to_status = tickets.status
                     AND e.from_status <> e.to_status
                   ORDER BY e.id DESC LIMIT 1),
                 tickets.updated_at)
             WHERE status_changed_at = ''",
            [],
        )?;
    }
    let pcols: Vec<String> = {
        let mut stmt = conn.prepare("PRAGMA table_info(projects)")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        rows.filter_map(|r| r.ok()).collect()
    };
    if !pcols.iter().any(|c| c == "wip_limit") {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN wip_limit INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

/// Startup reconciliation: after a daemon restart no cycle is alive anymore,
/// so tickets left in doing/validating go back to todo, orphaned runs
/// (running/waiting_user) are closed as cancelled and pending questions are
/// cancelled with them. Returns how many tickets were reset.
pub fn reconcile(db: &Db) -> Result<usize> {
    let conn = db.lock().unwrap();
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);

    let stuck: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, status FROM tickets WHERE status IN ('doing', 'validating')")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.filter_map(|r| r.ok()).collect()
    };
    for (ticket_id, from) in &stuck {
        conn.execute(
            "UPDATE tickets SET status = 'todo', updated_at = ?1, status_changed_at = ?1 WHERE id = ?2",
            rusqlite::params![now, ticket_id],
        )?;
        conn.execute(
            "INSERT INTO events (ticket_id, from_status, to_status, kind, detail, created_at)
             VALUES (?1, ?2, 'todo', 'reconcile', 'daemon reiniciado: tarefa devolvida para To Do', ?3)",
            rusqlite::params![ticket_id, from, now],
        )?;
    }

    let orphan_runs: Vec<i64> = {
        let mut stmt =
            conn.prepare("SELECT id FROM runs WHERE status IN ('running', 'waiting_user')")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        rows.filter_map(|r| r.ok()).collect()
    };
    for run_id in orphan_runs {
        conn.execute(
            "UPDATE runs SET status = 'cancelled', ended_at = ?1 WHERE id = ?2",
            rusqlite::params![now, run_id],
        )?;
    }

    let orphan_questions: Vec<i64> = {
        let mut stmt = conn.prepare("SELECT id FROM questions WHERE status = 'pending'")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        rows.filter_map(|r| r.ok()).collect()
    };
    for qid in orphan_questions {
        conn.execute(
            "UPDATE questions SET status = 'cancelled', answered_at = ?1 WHERE id = ?2",
            rusqlite::params![now, qid],
        )?;
    }

    Ok(stuck.len())
}