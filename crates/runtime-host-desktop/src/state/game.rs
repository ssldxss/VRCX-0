use std::sync::{atomic::Ordering, Arc};

use crate::vr_overlay::VrOverlayRuntimeSnapshot;
use serde_json::Value;
use vrcx_0_composition::Result;

use super::DesktopRuntimeHostState;

impl DesktopRuntimeHostState {
    #[cfg(feature = "test-utils")]
    pub fn establish_remote_test_identity(&self, user_id: &str) {
        self.runtime.desktop_assembly().auth_scope().set(
            user_id,
            vrcx_0_core::vrchat_endpoints::VRCHAT_API_DEFAULT_ENDPOINT,
        );
    }

    pub fn remote_game_log_cursor(&self) -> Option<vrcx_0_application_game::GameLogScanCursor> {
        self.game.game_log_runtime.replay_cursor()
    }

    pub fn ingest_remote_game_log(
        &self,
        events: &[vrcx_0_application_game::GameLogEvent],
        origin: vrcx_0_application_game::GameLogEventOrigin,
        cursor: vrcx_0_application_game::GameLogScanCursor,
    ) -> Result<()> {
        use vrcx_0_application_game::GameLogEventSink;
        self.game
            .game_log_runtime
            .ingest_game_log_scan(events, origin, cursor, true)?;
        Ok(())
    }

    pub fn retry_remote_game_log(&self) -> Result<()> {
        use vrcx_0_application_game::GameLogEventSink;
        self.game.game_log_runtime.retry_pending_game_log()?;
        Ok(())
    }

    pub fn remote_game_log_history_engine(
        &self,
        cursor: &vrcx_0_application_game::GameLogScanCursor,
    ) -> vrcx_0_application_game::GameLogIngestEngine {
        vrcx_0_application_game::GameLogIngestEngine::for_history_scan(
            self.runtime.desktop_assembly().config_store().as_ref(),
            cursor,
        )
    }

    pub fn write_remote_game_log_history(
        &self,
        owner: &vrcx_0_core::OwnerId,
        engine: &mut vrcx_0_application_game::GameLogIngestEngine,
        events: &[vrcx_0_application_game::GameLogEvent],
    ) -> Result<()> {
        let context = self.runtime.desktop_assembly();
        if context.config_store().get_bool("gameLogDisabled", false)? {
            return Ok(());
        }
        let store =
            crate::game_state_store::PersistenceGameStateStore::new(Arc::clone(context.database()));
        let count = vrcx_0_application_game::write_game_log_history(
            &store,
            &store,
            context.config_store().as_ref(),
            owner,
            engine,
            events,
        )?;
        if count != 0 {
            self.runtime.publish_game_log_persisted(count);
        }
        Ok(())
    }

    pub fn start_remote_game_detection(&self, watcher: vrcx_0_application_game::LogWatcher) {
        use vrcx_0_application_core::GameProcessEventSink;
        let sinks: Vec<Arc<dyn GameProcessEventSink>> = vec![
            self.game.session_runtime.clone(),
            self.game.game_client_runtime.clone(),
            Arc::new(super::VrOverlayProcessSink {
                runtime: Arc::clone(&self.desktop.vr_overlay_runtime),
            }),
        ];
        self.game.process_monitor.start(
            crate::HostGameProcessMonitorActions::new(self.game.auto_launch.clone()),
            watcher,
            sinks,
        );
    }

    pub fn remote_overlay_snapshot(
        &self,
    ) -> (
        vrcx_0_application_activity::ActivitySnapshot,
        vrcx_0_application_game::RuntimeSnapshot,
    ) {
        (
            self.desktop.services.activity_router().snapshot(),
            self.desktop.services.game_log_snapshot().as_ref().clone(),
        )
    }

    pub fn add_remote_activity_sink(
        &self,
        sink: Arc<dyn vrcx_0_application_activity::ActivitySink>,
    ) {
        self.desktop.services.set_overlay_activity_extra_sink(sink);
    }

    pub fn apply_remote_overlay_snapshot(
        &self,
        activity: vrcx_0_application_activity::ActivitySnapshot,
        game_log: vrcx_0_application_game::RuntimeSnapshot,
    ) {
        if let Ok(mut snapshot) = self.desktop.services.remote_wrist_activity.lock() {
            *snapshot = Some(activity);
        }
        self.desktop
            .services
            .game_log_snapshot_handle()
            .replace(game_log);
        self.desktop.vr_overlay_runtime.reconcile_current();
    }

    pub fn deliver_remote_desktop_notification(
        &self,
        mut delivery: vrcx_0_application_activity::ActivityDelivery,
    ) {
        use vrcx_0_application_activity::ActivitySink;
        delivery.webhook = false;
        self.desktop
            .services
            .activity_sinks()
            .emit_overlay_activity_delivery(delivery);
    }

    pub fn apply_remote_game_process(&self, running: bool) -> Result<()> {
        self.update_remote_game_status(running, true)
    }

    pub fn expire_remote_game_status(&self) -> Result<()> {
        // A disconnected companion does not establish that VRChat closed.
        self.update_remote_game_status(false, false)
    }

    fn update_remote_game_status(&self, running: bool, process_observed: bool) -> Result<()> {
        use vrcx_0_application_core::GameProcessEventSink;
        let changed = self.host_session_projection().is_game_running != running;
        if !changed {
            return Ok(());
        }
        let event = vrcx_0_core::game_process::GameProcessEvent {
            is_game_running: running,
            is_steamvr_running: false,
            game_changed: changed,
        };
        self.game.session_runtime.on_game_process_event(event)?;
        if process_observed {
            self.game.game_log_runtime.on_game_process_event(event)?;
        }
        Ok(())
    }

    pub fn is_game_running(&self) -> bool {
        if self
            .extension
            .local_game_services_disabled
            .load(Ordering::Acquire)
        {
            return self.host_session_projection().is_game_running;
        }
        self.game.process_monitor.is_game_running()
    }

    pub fn current_player_list_snapshot(
        &self,
        requested_location: &str,
    ) -> vrcx_0_application_game::PlayerListSnapshotOutput {
        let snapshot = if (self.is_game_running() || self.host_session_projection().is_game_running)
            && !self.desktop.services.game_isolation().is_enabled()
        {
            self.desktop.services.game_log_snapshot()
        } else {
            Arc::new(vrcx_0_application_game::RuntimeSnapshot::default())
        };
        vrcx_0_application_game::player_list_runtime_snapshot(&snapshot, requested_location)
    }

    pub fn current_log_location_snapshot(
        &self,
    ) -> Option<vrcx_0_application_game::LogLocationSnapshot> {
        if self.desktop.services.game_isolation().is_enabled() {
            return None;
        }
        self.game.log_watcher.current_location_snapshot()
    }

    pub fn now_playing_snapshot(&self) -> vrcx_0_application_game::NowPlayingSnapshot {
        if self.desktop.services.game_isolation().is_enabled() {
            return vrcx_0_application_game::NowPlayingSnapshot::default();
        }
        self.desktop.services.now_playing().as_ref().clone()
    }

    pub fn set_game_log_persistence_disabled(&self, disabled: bool) -> Result<()> {
        self.game
            .game_log_runtime
            .set_persistence_disabled(&self.game.log_watcher, disabled)
    }

    pub(crate) fn game_client_debug_logging_status(
        &self,
    ) -> Option<vrcx_0_application_game::DebugLoggingOutcome> {
        self.game.game_client_runtime.debug_logging_outcome()
    }

    pub fn add_game_log_entries(
        &self,
        kind: vrcx_0_contracts::game_log::GameLogWriteKind,
        entries: Vec<Value>,
    ) -> Result<()> {
        let affected_count = self.local_data.game_log_entries_add(kind, entries)?;
        self.runtime.publish_game_log_persisted(affected_count);
        Ok(())
    }

    pub fn start_game_from_path(&self, path: String, launch_arguments: String) -> Result<bool> {
        let path = crate::ensure_vrchat_launch_path_allowed(
            &self.desktop.host_file_access,
            self.runtime.paths(),
            &path,
        )?;
        vrcx_0_host_desktop::game_launch::start_game_from_path(&path, &launch_arguments)
            .map_err(|error| vrcx_0_application_core::Error::Custom(error.to_string()).into())
    }

    pub fn request_discord_reconcile(&self) -> u64 {
        self.extension
            .discord_reconcile_generation
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1)
    }

    pub fn set_vr_overlay_enabled(&self, enabled: bool) -> Result<VrOverlayRuntimeSnapshot> {
        self.desktop.vr_overlay_runtime.set_enabled(enabled)
    }

    pub fn set_vr_overlay_test_mode(&self, test_mode: bool) -> Result<VrOverlayRuntimeSnapshot> {
        self.desktop.vr_overlay_runtime.set_test_mode(test_mode)
    }

    pub fn game_isolation_snapshot(&self) -> crate::GameIsolationSnapshot {
        self.desktop.services.game_isolation().snapshot()
    }

    pub fn set_game_isolation_enabled(
        &self,
        enabled: bool,
    ) -> vrcx_0_application_core::Result<crate::GameIsolationSnapshot> {
        self.desktop.services.game_isolation().set_enabled(enabled)
    }
}
