use serde::{Deserialize, Serialize};
use vrcx_0_application_activity::ActivitySnapshot;
use vrcx_0_application_game::RuntimeSnapshot;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OverlaySnapshot {
    pub activity: ActivitySnapshot,
    pub game_log: RuntimeSnapshot,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GameStatus {
    pub running: bool,
    pub observed_at: chrono::DateTime<chrono::Utc>,
}
