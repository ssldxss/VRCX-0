mod client;
#[cfg(windows)]
mod credentials;
#[cfg(not(feature = "remote-client-only"))]
mod imports;
#[cfg(not(feature = "remote-client-only"))]
mod logs;
mod overlay;
mod privacy_scope;
#[cfg(not(feature = "remote-client-only"))]
mod server;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

pub(crate) use client::Session;

pub(crate) fn is_packaged_client(config: &tauri::Config) -> bool {
    cfg!(feature = "remote-client-only") || config.identifier == "com.vrcx-0.remote"
}

pub(crate) fn resolve_client_data_dir(
) -> Result<vrcx_0_platform::app_paths::AppDataDirResolution, vrcx_0_platform::error::Error> {
    use vrcx_0_platform::app_paths;
    let directory = match std::env::var_os("LOCALAPPDATA") {
        Some(dir) => std::path::PathBuf::from(dir).join("VRCX-0-remote"),
        None => app_paths::default_app_data_dir()?.with_file_name("VRCX-0-remote"),
    };
    app_paths::resolve_app_data_dir_with_default(directory)
}

pub(crate) fn is_local_client_command(command: &str) -> bool {
    include_str!("client-commands.txt")
        .lines()
        .any(|name| name == command)
}

pub(crate) fn handle_client(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        client::remote__enabled,
        client::remote__connect,
        client::remote__forget_connection,
        client::remote__request,
        client::remote__select_game_log_files,
        client::remote__upload_file,
        client::remote__stage_legacy_database,
        client::remote__open_instance
    ];
    handler(invoke)
}
#[cfg(not(feature = "remote-client-only"))]
pub(crate) use server::setup as setup_server;

#[derive(Clone, Deserialize, Serialize)]
struct Event {
    name: String,
    payload: Value,
}

#[derive(Deserialize, Serialize)]
struct Cursor {
    epoch: String,
    sequence: u64,
}

#[derive(Deserialize, Serialize)]
struct EventPage {
    cursor: Cursor,
    events: Vec<Arc<Event>>,
    reset: bool,
}

#[derive(Deserialize, Serialize)]
struct LogBatch {
    events: Vec<vrcx_0_application_game::GameLogEvent>,
    cursor: vrcx_0_application_game::GameLogScanCursor,
    initial_scan: bool,
    publish: bool,
}

#[derive(Deserialize, Serialize)]
struct LogResume {
    owner: String,
    cursor: Option<vrcx_0_application_game::GameLogScanCursor>,
}

#[cfg(not(feature = "remote-client-only"))]
#[derive(Deserialize, Serialize)]
struct RpcRequest {
    command: String,
    #[serde(default = "empty_args")]
    args: Value,
}

#[cfg(not(feature = "remote-client-only"))]
fn empty_args() -> Value {
    serde_json::json!({})
}

#[cfg(not(feature = "remote-client-only"))]
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum RpcResult {
    Ok(Value),
    Error(Value),
}

fn token_is_valid(token: &str) -> bool {
    token.len() >= 32
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
