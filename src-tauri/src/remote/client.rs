#![allow(non_snake_case)]

use std::time::Duration;

use serde_json::Value;
use tauri::{Manager, State};

use super::token_is_valid;

#[derive(Clone)]
pub(crate) struct Client {
    base: tauri::Url,
    token: String,
    http: reqwest::Client,
}

impl Client {
    pub(crate) fn from_env() -> Result<Option<Self>, Box<dyn std::error::Error>> {
        let Ok(url) = std::env::var("VRCX_REMOTE_URL") else {
            return Ok(None);
        };
        let mut base = tauri::Url::parse(&url)?;
        let loopback = matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(base.scheme() == "https" || (base.scheme() == "http" && loopback))
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || base.path() != "/"
        {
            return Err("VRCX_REMOTE_URL must be an HTTPS origin, or HTTP on loopback".into());
        }
        base.set_path("/remote/v1/");
        let token = std::env::var("VRCX_REMOTE_TOKEN")?;
        if !token_is_valid(&token) {
            return Err("VRCX_REMOTE_TOKEN must have at least 32 base64url characters".into());
        }
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(65))
            .build()?;
        Ok(Some(Self { base, token, http }))
    }

    pub(super) async fn post(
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
    app.try_state::<Client>().is_some()
}

#[tauri::command]
pub(crate) async fn remote__request(
    client: State<'_, Client>,
    path: String,
    body: Value,
) -> Result<Value, String> {
    if !matches!(path.as_str(), "rpc" | "events") {
        return Err("Unknown remote endpoint".into());
    }
    let response = client.post(&path, &body).await?;
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("Remote backend rejected VRCX_REMOTE_TOKEN".into());
    }
    response
        .json()
        .await
        .map_err(|error| format!("Remote backend HTTP {status}: {error}"))
}

#[tauri::command]
pub(crate) async fn remote__open_instance(
    client: State<'_, Client>,
    url: String,
) -> Result<bool, String> {
    let _ = client;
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
pub(crate) fn start_game_companion(app: &tauri::AppHandle, client: Client) {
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
                    match response.json::<super::server::EventPage>().await {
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
                                                .deliver_remote_hmd_notification(delivery);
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
                    if let Ok(resume) = response.json::<super::logs::LogResume>().await {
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
        let batch = super::logs::LogBatch {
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
