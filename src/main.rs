mod api;
mod config;
mod db;
mod git;
mod runner;

use axum::body::Body;
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use runner::AppState;
use rust_embed::RustEmbed;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(RustEmbed)]
#[folder = "static/"]
struct Static;

async fn static_handler(uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let file = match Static::get(path).or_else(|| Static::get("index.html")) {
        Some(f) => f,
        None => {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Body::from("not found"))
                .unwrap()
        }
    };
    let mime = match path.rsplit_once('.').map(|(_, ext)| ext) {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        _ => "application/octet-stream",
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .body(Body::from(file.data.into_owned()))
        .unwrap()
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cfg = config::load()?;
    config::validate(&cfg)?;

    let db = db::init(&config::db_path())?;
    let state = AppState {
        db,
        config: Arc::new(Mutex::new(cfg.clone())),
        running: Arc::new(Mutex::new(HashMap::new())),
        waiters: Arc::new(Mutex::new(HashMap::new())),
        autoplay: Arc::new(Mutex::new(runner::AutoplayState::default())),
        http: reqwest::Client::new(),
    };
    match db::reconcile(&state.db) {
        Ok(0) => {}
        Ok(n) => println!("[trellia] reconciliação: {n} tarefa(s) devolvida(s) para To Do"),
        Err(e) => eprintln!("[trellia] aviso: falha na reconciliação inicial: {e:#}"),
    }
    runner::spawn_autoplay_worker(state.clone());

    let app = Router::new()
        .route("/api/projects", get(api::list_projects).post(api::create_project))
        .route(
            "/api/projects/{id}",
            get(api::get_project).put(api::update_project).delete(api::delete_project),
        )
        .route("/api/projects/{id}/board", get(api::board))
        .route("/api/tickets", post(api::create_ticket))
        .route(
            "/api/tickets/{id}",
            get(api::get_ticket).put(api::update_ticket).delete(api::delete_ticket),
        )
        .route("/api/tickets/{id}/detail", get(api::ticket_detail))
        .route("/api/tickets/{id}/move", post(api::move_ticket))
        .route("/api/tickets/{id}/play", post(api::play_ticket))
        .route("/api/tickets/{id}/cancel", post(api::cancel_ticket))
        .route("/api/questions/pending", get(api::list_pending_questions))
        .route(
            "/api/questions/{id}/answer",
            post(api::answer_question),
        )
        .route("/api/worktrees", get(api::list_worktrees))
        .route("/api/tickets/{id}/worktree", delete(api::delete_worktree))
        .route("/api/autoplay", get(api::autoplay_status))
        .route("/api/autoplay/start", post(api::autoplay_start))
        .route("/api/autoplay/pause", post(api::autoplay_pause))
        .route("/api/autoplay/resume", post(api::autoplay_resume))
        .route("/api/autoplay/stop", post(api::autoplay_stop))
        .route("/api/config", get(api::get_config).put(api::update_config))
        .route("/api/locale", get(api::get_locale))
        .route("/api/models", get(api::list_models))
        .route("/api/fs/browse", get(api::fs_browse))
        .fallback(static_handler)
        .with_state(state);

    let addr = format!("0.0.0.0:{}", cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    println!("[trellia] ouvindo em http://{addr}");
    println!("[trellia] dados em {}", config::config_dir().display());
    axum::serve(listener, app).await?;
    Ok(())
}