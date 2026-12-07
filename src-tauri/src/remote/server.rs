use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse};
use tauri::webview::InvokeRequest;
use tauri::{Manager, Webview, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::{oneshot, watch};
use tower_http::services::{ServeDir, ServeFile};
use vrcx_0_application_core::{GuiRuntimeMode, RuntimeEventSink};
use vrcx_0_local_server::{generate_token, tokens_match};

use crate::state::AppState;

use super::imports::ImportStaging;
use super::logs::LogIngest;
use super::overlay::{GameStatus, OverlaySnapshot};
use super::{token_is_valid, Cursor, Event, EventPage, LogBatch, LogResume, RpcRequest, RpcResult};

const RETAINED_EVENTS: usize = 512;
const PAGE_SIZE: usize = 64;
const MAX_EVENT_BYTES: usize = 512 * 1024;

struct Events {
    epoch: String,
    // Publish under the same lock that orders writes to the journal.
    entries: Mutex<VecDeque<Option<Arc<Event>>>>,
    sequence: watch::Sender<u64>,
}

impl Events {
    fn new() -> Result<Self, getrandom::Error> {
        Ok(Self {
            epoch: generate_token()?,
            entries: Mutex::new(VecDeque::new()),
            sequence: watch::channel(0).0,
        })
    }

    fn page(&self, after: Option<&Cursor>) -> EventPage {
        let entries = self.entries.lock().expect("event journal lock");
        let tail = *self.sequence.borrow();
        let first = tail - entries.len() as u64;
        let cursor = |sequence| Cursor {
            epoch: self.epoch.clone(),
            sequence,
        };
        let Some(after) = after else {
            return EventPage {
                cursor: cursor(tail),
                events: vec![],
                reset: false,
            };
        };
        if after.epoch == self.epoch && (first..=tail).contains(&after.sequence) {
            let page = entries
                .iter()
                .skip((after.sequence - first) as usize)
                .take(PAGE_SIZE);
            if let Some(events) = page.cloned().collect::<Option<Vec<_>>>() {
                return EventPage {
                    cursor: cursor(after.sequence + events.len() as u64),
                    events,
                    reset: false,
                };
            }
        }
        EventPage {
            cursor: cursor(tail),
            events: vec![],
            reset: true,
        }
    }
}

struct EventSink(Arc<Events>);

impl vrcx_0_application_activity::ActivitySink for EventSink {
    fn emit_overlay_activity_snapshot(&self, _: vrcx_0_application_activity::ActivitySnapshot) {}

    fn emit_overlay_activity_delivery(
        &self,
        delivery: vrcx_0_application_activity::ActivityDelivery,
    ) {
        if delivery.hmd || delivery.desktop || delivery.vr || delivery.tts || delivery.widget {
            self.emit("remoteHmdDelivery", json!(delivery));
        }
    }
}

impl RuntimeEventSink for EventSink {
    fn emit(&self, name: &str, payload: Value) {
        // Runtime output may contain diagnostic paths and login details.
        if matches!(
            name,
            "backendRuntimeTelemetry" | "feedLoggerSync" | "feedLoggerHealth"
        ) {
            return;
        }
        let event = (payload.to_string().len() <= MAX_EVENT_BYTES).then(|| {
            Arc::new(Event {
                name: name.into(),
                payload,
            })
        });
        let mut entries = self.0.entries.lock().expect("event journal lock");
        if entries.len() == RETAINED_EVENTS {
            entries.pop_front();
        }
        entries.push_back(event);
        self.0.sequence.send_modify(|sequence| *sequence += 1);
    }
}

#[derive(Clone)]
struct RemoteServer {
    token: Arc<str>,
    events: Arc<Events>,
    webview: Webview,
    origin: tauri::Url,
    logs: Arc<Mutex<LogIngest>>,
    imports: Arc<ImportStaging>,
    game_status_time: Arc<Mutex<Option<i64>>>,
}

pub(crate) fn setup(
    app: &mut tauri::App,
    state: AppState,
) -> Result<(), Box<dyn std::error::Error>> {
    let token = std::env::var("VRCX_REMOTE_TOKEN")?;
    if !token_is_valid(&token) {
        return Err("VRCX_REMOTE_TOKEN must have at least 32 base64url characters".into());
    }
    let port = std::env::var("VRCX_REMOTE_PORT")
        .unwrap_or_else(|_| "8789".into())
        .parse()?;
    let dist = if std::env::var("VRCX_REMOTE_WEB_UI").as_deref() == Ok("0") {
        None
    } else {
        let path =
            PathBuf::from(std::env::var_os("VRCX_REMOTE_DIST").unwrap_or_else(|| "dist".into()));
        if !path.join("index.html").is_file() {
            return Err(
                "build the React frontend and set VRCX_REMOTE_DIST to its output directory".into(),
            );
        }
        Some(path)
    };
    let database = tauri::async_runtime::block_on(state.runtime_host().database_upgrade().run())?;
    if !matches!(
        database.status,
        vrcx_0_application::profile::DatabaseUpgradeRunStatus::Current
            | vrcx_0_application::profile::DatabaseUpgradeRunStatus::Upgraded
    ) {
        return Err(format!(
            "Remote profile database is unavailable: {:?}",
            database.status
        )
        .into());
    }
    let origin = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
    .parse()?;
    let events = Arc::new(Events::new()?);
    state.runtime_host().disable_local_game_services();
    state
        .runtime_host()
        .set_runtime_event_sink(EventSink(Arc::clone(&events)));
    state
        .runtime_host()
        .add_remote_activity_sink(Arc::new(EventSink(Arc::clone(&events))));
    app.manage(state);
    let ipc =
        WebviewWindowBuilder::new(app, "remote-ipc", WebviewUrl::App("remote-ipc.html".into()))
            .visible(false)
            .on_navigation(|_| false)
            .build()?;
    let webview = ipc.as_ref().clone();
    let server = RemoteServer {
        token: Arc::from(token),
        events,
        webview,
        origin,
        logs: Arc::default(),
        imports: Arc::new(ImportStaging::new()),
        game_status_time: Arc::default(),
    };
    let game_status_time = Arc::clone(&server.game_status_time);
    let imports = Arc::clone(&server.imports);
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;
            imports.expire();
            let mut observed = game_status_time.lock().expect("remote game status lock");
            if observed.is_some_and(|time| {
                chrono::Utc::now().timestamp_millis().saturating_sub(time) > 30_000
            }) {
                let state = handle.state::<AppState>();
                match state.runtime_host().apply_remote_game_process(false) {
                    Ok(()) => *observed = None,
                    Err(error) => tracing::warn!(%error, "failed to expire game computer status"),
                }
            }
        }
    });
    let api = Router::new()
        .route("/rpc", post(rpc))
        .route("/events", post(events_page))
        .route("/log-cursor", post(log_cursor))
        .route("/logs", post(game_logs))
        .route("/import/{kind}", post(upload_import))
        .route("/companion", post(companion_snapshot))
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(server.clone(), authenticate))
        .with_state(server);
    let router = Router::new()
        .route("/healthz", get(|| async { StatusCode::NO_CONTENT }))
        .nest(
            "/remote/v1",
            api.fallback(|| async { StatusCode::NOT_FOUND }),
        );
    let router = match dist {
        Some(path) => router.fallback_service(
            ServeDir::new(&path).fallback(ServeFile::new(path.join("index.html"))),
        ),
        None => router,
    };
    let listener =
        tauri::async_runtime::block_on(async { vrcx_0_local_server::bind_listener(port, false) })?;
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            tracing::error!(%error, "remote HTTP server stopped");
            handle.exit(1);
        }
    });
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AppState>();
        if let Err(error) = state
            .runtime_host()
            .start_gui_backend_runtime(GuiRuntimeMode::Background)
            .await
        {
            tracing::warn!(%error, "sign in to VRChat from the remote UI");
        }
    });
    tracing::info!(port, "remote backend listening on loopback");
    Ok(())
}

#[derive(Deserialize)]
struct UploadName {
    name: String,
}

fn import_result(result: Result<Value, String>) -> (StatusCode, Json<RpcResult>) {
    match result {
        Ok(value) => (StatusCode::OK, Json(RpcResult::Ok(value))),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(RpcResult::Error(json!(error))),
        ),
    }
}

async fn upload_import(
    State(server): State<RemoteServer>,
    Path(kind): Path<String>,
    Query(input): Query<UploadName>,
    body: Body,
) -> (StatusCode, Json<RpcResult>) {
    let state = server.webview.app_handle().state::<AppState>();
    import_result(
        server
            .imports
            .upload(&state, &kind, &input.name, body)
            .await,
    )
}

async fn request_profile_restore(server: &RemoteServer, args: Value) -> Result<Value, String> {
    let sha = args
        .get("expectedSha256")
        .and_then(Value::as_str)
        .ok_or("Restore checksum is required")?;
    let app = server.webview.app_handle().clone();
    let runtime = app
        .state::<AppState>()
        .runtime_host()
        .profile_backup()
        .clone();
    let sha = sha.to_owned();
    let request = tokio::task::spawn_blocking(move || runtime.request_restore(sha))
        .await
        .map_err(|error| error.to_string())?;
    if request.restart_required {
        tauri::async_runtime::spawn(async move {
            // Return confirmation to the client before restarting the server.
            tokio::time::sleep(Duration::from_secs(1)).await;
            crate::commands::host::window::stop_runtime_services(&app);
            if std::env::var("VRCX_REMOTE_SUPERVISED").as_deref() == Ok("1") {
                app.exit(0);
            } else {
                app.request_restart();
            }
        });
    }
    serde_json::to_value(request.outcome).map_err(|error| error.to_string())
}

async fn authenticate(
    State(server): State<RemoteServer>,
    request: Request,
    next: Next,
) -> Response {
    let supplied = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    if !supplied.is_some_and(|token| tokens_match(token, &server.token)) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

async fn events_page(
    State(server): State<RemoteServer>,
    Json(after): Json<Option<Cursor>>,
) -> Json<EventPage> {
    let mut changed = server.events.sequence.subscribe();
    let page = server.events.page(after.as_ref());
    if page.reset || !page.events.is_empty() || after.is_none() {
        return Json(page);
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(20),
        changed.wait_for(|sequence| *sequence > page.cursor.sequence),
    )
    .await;
    Json(server.events.page(after.as_ref()))
}

async fn rpc(
    State(server): State<RemoteServer>,
    Json(mut request): Json<RpcRequest>,
) -> (StatusCode, Json<RpcResult>) {
    match request.command.as_str() {
        "app__game_log_import" => {
            let state = server.webview.app_handle().state::<AppState>();
            return import_result(server.imports.import_logs(&state, request.args).await);
        }
        "app__profile_restore_request" => {
            return import_result(request_profile_restore(&server, request.args).await);
        }
        _ => {}
    }
    if !request.args.is_object()
        || !include_str!("commands.txt")
            .lines()
            .any(|name| name == request.command)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(RpcResult::Error(json!(format!(
                "Command unavailable on remote backend: {}",
                request.command
            )))),
        );
    }
    if request.command == "app__vrchat_instance_join" {
        if let Some(input) = request.args.get_mut("input").and_then(Value::as_object_mut) {
            match input.get("mode").and_then(Value::as_str) {
                Some("openOnly") => {
                    return (
                        StatusCode::OK,
                        Json(RpcResult::Ok(json!({
                            "status": "failed", "reason": "Opening a VRChat instance requires the game computer"
                        }))),
                    )
                }
                None | Some("auto") => {
                    input.insert("mode".into(), json!("selfInviteOnly"));
                }
                _ => {}
            }
        }
    }
    let (send, receive) = oneshot::channel();
    let invoke = InvokeRequest {
        cmd: request.command,
        callback: CallbackFn(0),
        error: CallbackFn(0),
        url: server.origin,
        body: InvokeBody::Json(request.args),
        headers: Default::default(),
        invoke_key: server.webview.app_handle().invoke_key().to_owned(),
    };
    server.webview.on_message(
        invoke,
        Box::new(move |_, _, response, _, _| {
            let result = match response {
                InvokeResponse::Ok(body) => body
                    .deserialize()
                    .map(RpcResult::Ok)
                    .unwrap_or_else(|_| RpcResult::Error(json!("Invalid response from command"))),
                InvokeResponse::Err(error) => RpcResult::Error(error.0),
            };
            let _ = send.send(result);
        }),
    );
    match tokio::time::timeout(Duration::from_secs(60), receive).await {
        Ok(Ok(value)) => (StatusCode::OK, Json(value)),
        _ => (
            StatusCode::GATEWAY_TIMEOUT,
            Json(RpcResult::Error(json!("Remote command did not respond"))),
        ),
    }
}

async fn log_cursor(State(server): State<RemoteServer>) -> Result<Json<LogResume>, StatusCode> {
    let app = server.webview.app_handle();
    let state = app.state::<AppState>();
    let host = state.runtime_host();
    let owner = host.active_owner_id().ok_or(StatusCode::CONFLICT)?;
    let cursor = host.remote_game_log_cursor().filter(|cursor| {
        cursor
            .authenticated_user()
            .is_some_and(|user| user.user_id == owner.as_str())
    });
    Ok(Json(LogResume {
        owner: owner.as_str().into(),
        cursor,
    }))
}

async fn game_logs(State(server): State<RemoteServer>, Json(batch): Json<LogBatch>) -> Response {
    let result = tokio::task::spawn_blocking(move || {
        let state = server.webview.app_handle().state::<AppState>();
        server.logs.lock().expect("remote GameLog lock").ingest(
            state.runtime_host(),
            batch,
            chrono::Utc::now(),
        )
    })
    .await;
    match result {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(error)) => (StatusCode::CONFLICT, error).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn companion_snapshot(
    State(server): State<RemoteServer>,
    Json(status): Json<GameStatus>,
) -> Result<Json<OverlaySnapshot>, StatusCode> {
    let state = server.webview.app_handle().state::<AppState>();
    let host = state.runtime_host();
    let mut observed = server
        .game_status_time
        .lock()
        .expect("remote game status lock");
    if observed.is_none_or(|previous| status.observed_at_ms > previous)
        && chrono::Utc::now()
            .timestamp_millis()
            .abs_diff(status.observed_at_ms)
            < 30_000
    {
        host.apply_remote_game_process(status.running)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        *observed = Some(status.observed_at_ms);
    }
    let (activity, game_log) = host.remote_overlay_snapshot();
    Ok(Json(OverlaySnapshot { activity, game_log }))
}
