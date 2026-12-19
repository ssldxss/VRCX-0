#![allow(non_snake_case)]

use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use tauri::{Manager, State};
use tokio::sync::OnceCell;

use super::{privacy_scope::RemotePrivacyScope, token_is_valid};

#[derive(serde::Serialize)]
#[serde(tag = "code", content = "message", rename_all = "camelCase")]
pub(crate) enum ConnectionError {
    Unauthorized,
    Failed(String),
}

impl From<String> for ConnectionError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

#[derive(Default)]
pub(crate) struct Session {
    client: OnceCell<Client>,
    privacy_scope: Mutex<RemotePrivacyScope>,
}

#[derive(Clone)]
struct Client {
    base: tauri::Url,
    token: String,
    http: reqwest::Client,
}

impl Client {
    fn new(url: &str, token: String) -> Result<Self, String> {
        let mut base = tauri::Url::parse(url.trim())
            .map_err(|_| "Enter a complete server URL, including http:// or https://")?;
        let loopback = matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(base.scheme() == "https" || (base.scheme() == "http" && loopback))
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || base.path() != "/"
        {
            return Err("Enter an HTTPS origin, or an HTTP origin on this computer".into());
        }
        base.set_path("/remote/v1/");
        if !token_is_valid(&token) {
            return Err(
                "The remote access token must have at least 32 base64url characters".into(),
            );
        }
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(65))
            .build()
            .map_err(|error| error.to_string())?;
        Ok(Self { base, token, http })
    }

    async fn check_connection(&self) -> Result<(), ConnectionError> {
        tokio::time::timeout(Duration::from_secs(8), async {
            let response = self.post("events", &Option::<super::Cursor>::None).await?;
            let status = response.status();
            if status == reqwest::StatusCode::UNAUTHORIZED {
                return Err(ConnectionError::Unauthorized);
            }
            if !status.is_success() {
                return Err(format!("Remote backend returned HTTP {status}").into());
            }
            response
                .json::<super::EventPage>()
                .await
                .map_err(|_| "The address did not return a VRCX-0 remote response".to_owned())?;
            Ok(())
        })
        .await
        .map_err(|_| "The remote server did not respond within 8 seconds".to_owned())?
    }

    async fn post(
        &self,
        path: &str,
        body: &impl serde::Serialize,
    ) -> Result<reqwest::Response, String> {
        let url = self.base.join(path).map_err(|error| error.to_string())?;
        self.http
            .post(url)
            .bearer_auth(&self.token)
            .json(body)
            .send()
            .await
            .map_err(|error| error.to_string())
    }
}

#[tauri::command]
pub(crate) fn remote__enabled(app: tauri::AppHandle) -> bool {
    app.try_state::<Session>().is_some()
}

#[tauri::command]
pub(crate) async fn remote__connect(
    app: tauri::AppHandle,
    session: State<'_, Session>,
    url: Option<String>,
    token: Option<String>,
    remember: Option<bool>,
) -> Result<bool, ConnectionError> {
    if session.client.get().is_some() {
        return Ok(true);
    }
    #[cfg(windows)]
    let identifier = app.config().identifier.as_str();
    let (url, token, entered, saved) = match (url, token) {
        (Some(url), Some(token)) => (url, token, true, false),
        (None, None) => match std::env::var("VRCX_REMOTE_URL") {
            Ok(url) => (
                url,
                std::env::var("VRCX_REMOTE_TOKEN").unwrap_or_default(),
                false,
                false,
            ),
            Err(_) => {
                #[cfg(windows)]
                {
                    let Some(credentials) = super::credentials::read(identifier)
                        .map_err(|error| format!("Could not read saved connection: {error}"))?
                    else {
                        return Ok(false);
                    };
                    (credentials.url, credentials.token, false, true)
                }
                #[cfg(not(windows))]
                return Ok(false);
            }
        },
        _ => {
            return Err(ConnectionError::Failed(
                "Both a server URL and access token are required".into(),
            ));
        }
    };
    session
        .client
        .get_or_try_init(|| async {
            let client = Client::new(&url, token.trim().into())?;
            let result = client.check_connection().await;
            #[cfg(windows)]
            {
                if saved && matches!(result, Err(ConnectionError::Unauthorized)) {
                    super::credentials::remove(identifier)
                        .map_err(|error| format!("Could not remove saved connection: {error}"))?;
                }
                result?;
                if entered {
                    let persistence = if remember.unwrap_or(true) {
                        super::credentials::write(identifier, url.trim(), &client.token)
                    } else {
                        super::credentials::remove(identifier)
                    };
                    persistence.map_err(|error| {
                        format!("Could not save connection preference: {error}")
                    })?;
                }
                start_game_companion(&app, client.clone());
            }
            #[cfg(not(windows))]
            {
                let _ = (app, remember, entered, saved);
                result?;
            }
            Ok::<_, ConnectionError>(client)
        })
        .await?;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn remote__forget_connection(
    app: tauri::AppHandle,
    _session: State<'_, Session>,
) -> Result<(), String> {
    #[cfg(windows)]
    super::credentials::remove(&app.config().identifier)
        .map_err(|error| format!("Could not remove saved connection: {error}"))?;
    crate::commands::host::window::restart_now(&app)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn remote__request(
    app: tauri::AppHandle,
    session: State<'_, Session>,
    path: String,
    body: Value,
) -> Result<Value, ConnectionError> {
    if !matches!(path.as_str(), "rpc" | "events") {
        return Err(ConnectionError::Failed("Unknown remote endpoint".into()));
    }
    let client = session
        .client
        .get()
        .ok_or_else(|| ConnectionError::Failed("Remote server is not connected".into()))?;
    let events = path == "events";
    let auth_snapshot = body["command"] == "app__backend_runtime_combined_snapshot_get";
    let requested_epoch = (events || auth_snapshot).then(|| {
        session
            .privacy_scope
            .lock()
            .expect("remote privacy scope")
            .epoch()
            .to_owned()
    });
    let response = client.post(&path, &body).await?;
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(ConnectionError::Unauthorized);
    }
    let result: Value = response.json().await.map_err(|error| {
        ConnectionError::Failed(format!("Remote backend HTTP {status}: {error}"))
    })?;
    if let Some(epoch) = requested_epoch {
        let mut scope = session.privacy_scope.lock().expect("remote privacy scope");
        if scope.epoch() == epoch {
            let state = app.state::<crate::state::AppState>();
            let local_lock = state.runtime_host().privacy_lock();
            if events {
                scope.observe_events(&result, &local_lock);
            } else {
                scope.project(&result["ok"]["authenticatedSession"], &local_lock);
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn remote__select_game_log_files(
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    let paths = crate::commands::local::game_log::select_game_log_paths(&app)
        .await
        .map_err(|error| error.to_string())?;
    let state = app.state::<crate::state::AppState>();
    for path in &paths {
        state.runtime_host().register_host_file_access(path);
    }
    Ok(paths)
}

#[tauri::command]
pub(crate) async fn remote__upload_file(
    app: tauri::AppHandle,
    session: State<'_, Session>,
    kind: String,
    path: String,
) -> Result<Value, String> {
    let client = session
        .client
        .get()
        .ok_or("Remote server is not connected")?;
    if !matches!(kind.as_str(), "log" | "profile") {
        return Err("Unknown import type".into());
    }
    let path = std::path::PathBuf::from(path);
    app.state::<crate::state::AppState>()
        .runtime_host()
        .ensure_host_read_allowed(&path)
        .map_err(|error| error.to_string())?;
    if kind == "profile"
        && path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("sqlite3"))
    {
        let (directory, snapshot) = tokio::task::spawn_blocking(move || {
            let name = path.file_name().ok_or("Invalid database file name")?;
            let directory = tempfile::tempdir().map_err(|error| error.to_string())?;
            let snapshot = directory.path().join(name);
            vrcx_0_persistence::snapshot_database_file(&path, &snapshot, |_, _| {})
                .map_err(|error| error.to_string())?;
            Ok::<_, String>((directory, snapshot))
        })
        .await
        .map_err(|error| error.to_string())??;
        let result = upload_file(client, &kind, &snapshot).await;
        drop(directory);
        return result;
    }
    upload_file(client, &kind, &path).await
}

#[tauri::command]
pub(crate) async fn remote__stage_legacy_database(
    session: State<'_, Session>,
    allow_running_legacy_vrcx: bool,
) -> Result<Value, String> {
    use vrcx_0_contracts::LegacyMigrationPaths;
    use vrcx_0_host_desktop::process_status::detect_legacy_vrcx_running;
    use vrcx_0_persistence::legacy_migration::{
        consume_pending_legacy_migration, prepare_legacy_migration,
    };
    use vrcx_0_persistence::legacy_vrcx::discover_supported_legacy_source;

    let client = session
        .client
        .get()
        .ok_or("Remote server is not connected")?;
    let (directory, paths) = tokio::task::spawn_blocking(move || {
        if !allow_running_legacy_vrcx && detect_legacy_vrcx_running() {
            return Err(
                "VRCX is still running. Close it before retrying the migration.".to_owned(),
            );
        }
        let discovery = discover_supported_legacy_source();
        let mut source = discovery.importable_source.ok_or_else(|| {
            discovery
                .status
                .reason
                .unwrap_or_else(|| "Legacy VRCX database not found".into())
        })?;
        let directory = tempfile::tempdir().map_err(|error| error.to_string())?;
        let paths = LegacyMigrationPaths::from_app_data(directory.path().to_owned());
        // Only the database travels to the server. The original VRCX JSON and paths
        // belong to the game computer.
        source.config_path = None;
        prepare_legacy_migration(&paths, &source, |_| {}).map_err(|error| error.to_string())?;
        consume_pending_legacy_migration(&paths).map_err(|error| error.to_string())?;
        Ok::<_, String>((directory, paths))
    })
    .await
    .map_err(|error| error.to_string())??;
    let path = directory.path().join("VRCX.sqlite3");
    tokio::fs::rename(paths.db_file, &path)
        .await
        .map_err(|error| error.to_string())?;
    upload_file(client, "profile", &path).await
}

async fn upload_file(client: &Client, kind: &str, path: &std::path::Path) -> Result<Value, String> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid file name")?;
    let mut endpoint = client
        .base
        .join(&format!("import/{kind}"))
        .map_err(|error| error.to_string())?;
    endpoint.query_pairs_mut().append_pair("name", name);
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|error| error.to_string())?;
    let response = client
        .http
        .post(endpoint)
        .bearer_auth(&client.token)
        .timeout(Duration::from_secs(300))
        .body(reqwest::Body::wrap_stream(
            tokio_util::io::ReaderStream::new(file),
        ))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("Remote backend rejected the access token".into());
    }
    response
        .json()
        .await
        .map_err(|error| format!("Remote backend HTTP {status}: {error}"))
}

#[tauri::command]
pub(crate) async fn remote__open_instance(
    session: State<'_, Session>,
    url: String,
) -> Result<bool, String> {
    session
        .client
        .get()
        .ok_or("Remote server is not connected")?;
    let parsed = tauri::Url::parse(&url).map_err(|error| error.to_string())?;
    if parsed.scheme() != "vrchat"
        || parsed.host_str() != Some("launch")
        || !parsed.path().is_empty()
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || !parsed
            .query_pairs()
            .any(|(key, value)| key == "id" && value.starts_with("wrld_"))
    {
        return Err("Invalid VRChat instance launch URL".into());
    }
    tokio::task::spawn_blocking(move || {
        vrcx_0_host_desktop::vrchat_ipc::vrcipc_send_with_result(&url).accepted
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(windows)]
fn start_game_companion(app: &tauri::AppHandle, client: Client) {
    use std::sync::Arc;
    use vrcx_0_application_game::LogWatcher;

    let owner = Arc::new(std::sync::RwLock::new(String::new()));
    let watcher = LogWatcher::new(Some(Arc::new(LogForwarder {
        client: client.clone(),
        owner: Arc::clone(&owner),
    })));
    app.state::<crate::state::AppState>()
        .runtime_host()
        .start_remote_game_detection(watcher.clone());
    let companion_app = app.clone();
    let companion_client = client.clone();
    tauri::async_runtime::spawn(async move {
        let mut cursor = None;
        loop {
            match companion_client.post("events", &cursor).await {
                Ok(response) if response.status().is_success() => {
                    match response.json::<super::EventPage>().await {
                        Ok(page) => {
                            cursor = Some(page.cursor);
                            let state = companion_app.state::<crate::state::AppState>();
                            for event in page.events {
                                if event.name == "remoteHmdDelivery" {
                                    if let Ok(delivery) = serde_json::from_value::<
                                        vrcx_0_application_activity::ActivityDelivery,
                                    >(
                                        event.payload.clone()
                                    ) {
                                        if vrcx_0_application_game::parse_event_time_ms(
                                            &delivery.entry.created_at,
                                        )
                                        .is_some_and(
                                            |time| {
                                                chrono::Utc::now().timestamp_millis() - time
                                                    < 30_000
                                            },
                                        ) {
                                            state
                                                .runtime_host()
                                                .deliver_remote_desktop_notification(delivery);
                                        }
                                    }
                                }
                            }
                            continue;
                        }
                        Err(error) => tracing::warn!(%error, "could not decode remote events"),
                    }
                }
                _ => {}
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
    let companion_app = app.clone();
    let companion_client = client.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let state = companion_app.state::<crate::state::AppState>();
            let host = state.runtime_host();
            let status = super::overlay::GameStatus {
                running: host.is_game_running(),
                observed_at_ms: chrono::Utc::now().timestamp_millis(),
            };
            if let Ok(response) = companion_client.post("companion", &status).await {
                if response.status().is_success() {
                    if let Ok(snapshot) = response.json::<super::overlay::OverlaySnapshot>().await {
                        host.apply_remote_overlay_snapshot(snapshot.activity, snapshot.game_log);
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    });
    let Some(directory) = vrcx_0_host_desktop::vrchat_paths::windows_vrchat_app_data() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let mut started = false;
        loop {
            if let Ok(response) = client.post("log-cursor", &()).await {
                if response.status().is_success() {
                    if let Ok(resume) = response.json::<super::LogResume>().await {
                        *owner.write().expect("GameLog owner lock") = resume.owner;
                        if !started {
                            watcher.set_date_till("1970-01-01T00:00:00Z");
                            if let Some(cursor) = resume.cursor {
                                watcher.resume_from(cursor);
                            }
                            watcher.start_remote_forwarding(directory.clone());
                            started = true;
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });
}

#[cfg(windows)]
struct LogForwarder {
    client: Client,
    owner: std::sync::Arc<std::sync::RwLock<String>>,
}

#[cfg(windows)]
impl vrcx_0_application_game::GameLogEventSink for LogForwarder {
    fn ingest_game_log_event(
        &self,
        _: &vrcx_0_application_game::GameLogEvent,
    ) -> vrcx_0_application_core::Result<()> {
        Err(vrcx_0_application_core::Error::Custom(
            "Remote logs require a scan cursor".into(),
        ))
    }

    fn ingest_game_log_scan(
        &self,
        events: &[vrcx_0_application_game::GameLogEvent],
        origin: vrcx_0_application_game::GameLogEventOrigin,
        cursor: vrcx_0_application_game::GameLogScanCursor,
        publish: bool,
    ) -> vrcx_0_application_core::Result<()> {
        let expected = self.owner.read().expect("GameLog owner lock");
        if !cursor
            .authenticated_user()
            .is_some_and(|user| user.user_id == *expected)
        {
            return Ok(());
        }
        drop(expected);
        let batch = super::LogBatch {
            events: events.to_vec(),
            cursor,
            initial_scan: origin == vrcx_0_application_game::GameLogEventOrigin::InitialScan,
            publish,
        };
        tauri::async_runtime::block_on(async {
            let response = self
                .client
                .post("logs", &batch)
                .await
                .map_err(vrcx_0_application_core::Error::Custom)?;
            if response.status().is_success() {
                return Ok(());
            }
            Err(vrcx_0_application_core::Error::Custom(format!(
                "Remote GameLog HTTP {}: {}",
                response.status(),
                response.text().await.unwrap_or_default()
            )))
        })
    }
}
