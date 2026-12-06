mod client;
mod logs;
mod overlay;
mod server;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(windows)]
pub(crate) use client::start_game_companion;
pub(crate) use client::Client;

pub(crate) fn is_local_client_command(command: &str) -> bool {
    include_str!("client-commands.txt")
        .lines()
        .any(|name| name == command)
}

pub(crate) fn handle_client(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        client::remote__enabled,
        client::remote__request,
        client::remote__open_instance
    ];
    handler(invoke)
}
pub(crate) use server::setup as setup_server;

#[derive(Deserialize, Serialize)]
struct RpcRequest {
    command: String,
    #[serde(default = "empty_args")]
    args: Value,
}

fn empty_args() -> Value {
    serde_json::json!({})
}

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
