use chrono::{DateTime, TimeDelta, Utc};
use vrcx_0_application_game::{
    GameLogEvent, GameLogEventOrigin, GameLogIngestEngine, GameLogScanCursor,
};
use vrcx_0_core::game_log_parser::GameLogEventKind;
use vrcx_0_runtime_host_desktop::DesktopRuntimeHostState;

use super::LogBatch;

#[derive(Default)]
pub(super) struct LogIngest {
    history: Option<(String, GameLogScanCursor, GameLogIngestEngine)>,
}

impl LogIngest {
    pub fn ingest(
        &mut self,
        host: &DesktopRuntimeHostState,
        mut batch: LogBatch,
        now: DateTime<Utc>,
    ) -> Result<(), String> {
        let owner = host
            .active_owner_id()
            .ok_or("VRChat session is unavailable")?;
        if !batch
            .cursor
            .authenticated_user()
            .is_some_and(|user| user.user_id == owner.as_str())
        {
            return Err("Log account does not match the server session".into());
        }
        if vrcx_0_core::vrchat_log_reader::parse_output_log_file_timestamp(&batch.cursor.file_name)
            .is_none()
            || batch.cursor.start_position > batch.cursor.position()
            || batch.events.iter().any(|event| {
                event.file_name != batch.cursor.file_name
                    || vrcx_0_application_game::parse_event_time_ms(&event.created_at)
                        .is_none_or(|time| time > (now + TimeDelta::minutes(2)).timestamp_millis())
            })
        {
            return Err("Invalid game log scan".into());
        }
        // The server must never run commands or access paths extracted from the game's local log.
        batch.events.retain(|event| {
            !matches!(
                event.kind,
                GameLogEventKind::ApiRequest { .. } | GameLogEventKind::Screenshot { .. }
            )
        });
        host.retry_remote_game_log()
            .map_err(|error| error.to_string())?;
        let live_cursor = host.remote_game_log_cursor();
        let same_file = |left: &GameLogScanCursor, right: &GameLogScanCursor| {
            left.file_name == right.file_name && left.file_created_at == right.file_created_at
        };
        if live_cursor.as_ref().is_some_and(|cursor| {
            same_file(cursor, &batch.cursor) && batch.cursor.position() <= cursor.position()
        }) {
            return Ok(());
        }
        let newest = batch
            .events
            .iter()
            .max_by_key(|event| vrcx_0_application_game::parse_event_time_ms(&event.created_at));
        let watermark = live_cursor
            .as_ref()
            .and_then(|cursor| cursor.latest_event_ms);
        let live = batch.publish
            && newest.is_some_and(|event| {
                can_publish(&event.created_at, now)
                    && watermark.is_none_or(|previous| {
                        vrcx_0_application_game::parse_event_time_ms(&event.created_at)
                            .is_some_and(|time| time >= previous)
                    })
            })
            && live_cursor
                .as_ref()
                .is_none_or(|cursor| batch.cursor.file_name >= cursor.file_name);
        if live {
            batch.cursor.latest_event_ms = newest
                .and_then(|event| vrcx_0_application_game::parse_event_time_ms(&event.created_at));
            // Everything from a reconnect is replay activity. Authoritative roster and history
            // are still processed by the same upstream worker as the normal desktop watcher.
            let origin = if batch.initial_scan
                || batch
                    .events
                    .iter()
                    .any(|event| !can_publish(&event.created_at, now))
            {
                GameLogEventOrigin::InitialScan
            } else {
                GameLogEventOrigin::Live
            };
            if let Some(previous) = live_cursor
                .as_ref()
                .filter(|cursor| same_file(cursor, &batch.cursor))
            {
                if batch.cursor.start_position < previous.position() {
                    return Err("Game log scan overlaps the committed cursor".into());
                }
            }
            let (current, historical) = partition_events(batch.events, watermark, now);
            if !historical.is_empty() {
                self.write_history(host, &owner, &batch.cursor, &historical)?;
            }
            return host
                .ingest_remote_game_log(&current, origin, batch.cursor)
                .map_err(|error| error.to_string());
        }
        self.write_history(host, &owner, &batch.cursor, &batch.events)
    }

    fn write_history(
        &mut self,
        host: &DesktopRuntimeHostState,
        owner: &vrcx_0_core::OwnerId,
        batch_cursor: &GameLogScanCursor,
        events: &[GameLogEvent],
    ) -> Result<(), String> {
        let same_file = |left: &GameLogScanCursor, right: &GameLogScanCursor| {
            left.file_name == right.file_name && left.file_created_at == right.file_created_at
        };
        let mut engine = None;
        if let Some((history_owner, cursor, history)) = &self.history {
            if history_owner == owner.as_str() && same_file(cursor, batch_cursor) {
                if batch_cursor.position() <= cursor.position() {
                    return Ok(());
                }
                if batch_cursor.start_position == cursor.position() {
                    engine = Some(history.clone());
                }
            }
        }
        let mut engine =
            engine.unwrap_or_else(|| host.remote_game_log_history_engine(batch_cursor));
        host.write_remote_game_log_history(owner, &mut engine, events)
            .map_err(|error| error.to_string())?;
        self.history = Some((owner.as_str().into(), batch_cursor.clone(), engine));
        Ok(())
    }
}

fn partition_events(
    events: Vec<GameLogEvent>,
    watermark: Option<i64>,
    now: DateTime<Utc>,
) -> (Vec<GameLogEvent>, Vec<GameLogEvent>) {
    let mut latest = watermark.unwrap_or(i64::MIN);
    events.into_iter().partition(|event| {
        let time =
            vrcx_0_application_game::parse_event_time_ms(&event.created_at).unwrap_or(i64::MIN);
        if time < latest || !can_publish(&event.created_at, now) {
            return false;
        }
        latest = time;
        true
    })
}

fn can_publish(timestamp: &str, now: DateTime<Utc>) -> bool {
    let Some(time) = vrcx_0_application_game::parse_event_time_ms(timestamp) else {
        return false;
    };
    let age = now.timestamp_millis() - time;
    (-5_000..=120_000).contains(&age)
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use vrcx_0_core::game_log_parser::{GameLogEvent, GameLogEventKind};

    #[test]
    fn a_delayed_log_can_only_fill_history() {
        let now = Utc.with_ymd_and_hms(2026, 12, 6, 10, 0, 0).unwrap();
        let location = |created_at: &str, location: &str| GameLogEvent {
            file_name: "output_log_2026-12-06_17-30-00.txt".into(),
            created_at: created_at.into(),
            kind: GameLogEventKind::Location {
                location: location.into(),
                world_name: String::new(),
            },
        };
        let current = location("2026-12-06T09:59:55Z", "wrld_current:2");
        let delayed = location("2026-12-06T09:59:25Z", "wrld_old:1");
        let (live, history) =
            super::partition_events(vec![current.clone(), delayed.clone()], None, now);
        assert_eq!(live, vec![current]);
        assert_eq!(history, vec![delayed]);
    }

    use serde_json::json;
    use std::sync::Arc;
    use vrcx_0_application_core::{
        NoopUpdaterPort, RuntimeTask, RuntimeTaskExecutor, RuntimeTaskHandle, TokioTaskHandle,
    };
    use vrcx_0_contracts::game_log_query::{GameLogQuery, GameLogQueryOutput};
    use vrcx_0_platform::app_paths::{AppDataDirResolution, AppDataDirSource};
    use vrcx_0_runtime_host_desktop::{DesktopRuntimeHostOptions, DesktopRuntimeHostState};

    struct Executor;
    impl RuntimeTaskExecutor for Executor {
        fn spawn(&self, task: RuntimeTask) -> Box<dyn RuntimeTaskHandle> {
            Box::new(TokioTaskHandle::new(
                tokio::runtime::Handle::current().spawn(task),
                |_| None,
            ))
        }
    }
    struct Profile(std::path::PathBuf);
    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn new_host() -> (Profile, DesktopRuntimeHostState) {
        crate::bootstrap::init_tls_crypto_provider();
        let profile = Profile(std::env::temp_dir().join(format!(
            "vrcx-remote-test-{}",
            vrcx_0_local_server::generate_token().unwrap()
        )));
        std::fs::create_dir_all(&profile.0).unwrap();
        let host = DesktopRuntimeHostState::new(DesktopRuntimeHostOptions {
            realtime_origin: "http://localhost:9000".into(),
            launched_from_autostart: false,
            app_data_dir: AppDataDirResolution {
                current_dir: profile.0.clone(),
                default_dir: profile.0.clone(),
                persisted_dir: None,
                cli_dir: Some(profile.0.clone()),
                source: AppDataDirSource::Cli,
            },
            app_version: "2.36.0".into(),
            app_update_build_label: String::new(),
            app_update_build_badge: String::new(),
            app_update_check_disabled: true,
            updater_port: Arc::new(NoopUpdaterPort),
            database_maintenance_cache_dir: None,
            task_executor: Arc::new(Executor),
        })
        .unwrap();
        host.establish_remote_test_identity("usr_test");
        host.apply_remote_game_process(true).unwrap();
        (profile, host)
    }

    fn location_batch(created_at: &str, file_name: &str, location: &str) -> super::LogBatch {
        super::LogBatch {
        events: vec![GameLogEvent { file_name: file_name.into(), created_at: created_at.into(), kind: GameLogEventKind::Location { location: location.into(), world_name: "Test world".into() } }],
        cursor: serde_json::from_value(json!({
            "file_name": file_name, "start_position": 0, "file_created_at": 1,
            "context": {
                "position": 200, "file_created_at": 1,
                "authenticated_user": { "user_id": "usr_test", "display_name": "Test" },
                "recent_world_name": "", "location_destination": "", "video_errors": [],
                "shader_keywords_limit_reached": false, "last_audio_device": "", "audio_device_changed": false
            },
            "cutoff": "1970-01-01T00:00:00Z", "rebuild": true
        })).unwrap(),
        initial_scan: true,
        publish: true,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn resuming_a_room_log_keeps_the_players_location_and_time() {
        let (_profile, host) = new_host();
        host.disable_local_game_services();
        let file_name = "output_log_2026-12-06_09-59-50.txt";
        let room = "wrld_current:2";
        let player = || ("Test player".to_owned(), "usr_player".to_owned());
        let (display_name, user_id) = player();
        let mut first = location_batch("2026-12-06T09:59:55Z", file_name, room);
        first.events.push(GameLogEvent {
            file_name: file_name.into(),
            created_at: "2026-12-06T09:59:56Z".into(),
            kind: GameLogEventKind::PlayerJoined {
                display_name,
                user_id,
            },
        });
        let mut logs = super::LogIngest::default();
        logs.ingest(
            &host,
            first,
            Utc.with_ymd_and_hms(2026, 12, 6, 10, 0, 0).unwrap(),
        )
        .unwrap();
        host.expire_remote_game_status().unwrap();
        assert!(!host.is_game_running());

        let mut resumed = location_batch("2026-12-06T10:03:01Z", file_name, room);
        let (display_name, user_id) = player();
        resumed.events[0].kind = GameLogEventKind::PlayerLeft {
            display_name,
            user_id,
        };
        let mut cursor = serde_json::to_value(&resumed.cursor).unwrap();
        cursor["start_position"] = json!(200);
        cursor["context"]["position"] = json!(400);
        resumed.cursor = serde_json::from_value(cursor).unwrap();
        logs.ingest(
            &host,
            resumed,
            Utc.with_ymd_and_hms(2026, 12, 6, 10, 6, 0).unwrap(),
        )
        .unwrap();

        let GameLogQueryOutput::LookupRows(rows) = host
            .local_data()
            .game_log_query(GameLogQuery::LookupRows {
                filters: vec!["OnPlayerLeft".into()],
                vip_list: vec![],
                max_entries: None,
                max_rows: None,
            })
            .unwrap()
        else {
            panic!("Expected game log rows");
        };
        assert_eq!(rows.len(), 1, "Missing heartbeats cannot create departures");
        let left = rows
            .iter()
            .find(|row| row.r#type == "OnPlayerLeft")
            .unwrap();
        assert_eq!(left.location.as_deref(), Some(room));
        assert_eq!(left.time, Some(185_000));
        assert_eq!(host.remote_overlay_snapshot().1.location, room);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn delayed_scan_is_written_once_and_does_not_rewind_the_current_room() {
        let (_profile, host) = new_host();
        host.disable_local_game_services();
        let now = Utc.with_ymd_and_hms(2026, 12, 6, 10, 0, 0).unwrap();
        let mut logs = super::LogIngest::default();
        let current = "wrld_current:2";
        let old = "wrld_old:1";
        logs.ingest(
            &host,
            location_batch(
                "2026-12-06T09:59:55.000Z",
                "output_log_2026-12-06_09-59-50.txt",
                current,
            ),
            now,
        )
        .unwrap();
        assert_eq!(host.remote_overlay_snapshot().1.location, current);
        for _ in 0..2 {
            logs.ingest(
                &host,
                location_batch(
                    "2026-12-06T09:30:00.000Z",
                    "output_log_2026-12-06_09-29-50.txt",
                    old,
                ),
                now,
            )
            .unwrap();
        }
        assert_eq!(host.remote_overlay_snapshot().1.location, current);
        let history = host
            .local_data()
            .game_log_query(GameLogQuery::VisitCount {
                world_id: "wrld_old".into(),
            })
            .unwrap();
        assert!(
            matches!(&history, GameLogQueryOutput::VisitCount(value) if value.visit_count == 1),
            "{history:?}"
        );

        // The original ingester reads the same two scans in file order. The remote path
        // receives the current room first and retries the older file during catch-up.
        let (_desktop_profile, desktop) = new_host();
        for scan in [
            location_batch(
                "2026-12-06T09:30:00.000Z",
                "output_log_2026-12-06_09-29-50.txt",
                old,
            ),
            location_batch(
                "2026-12-06T09:59:55.000Z",
                "output_log_2026-12-06_09-59-50.txt",
                current,
            ),
        ] {
            desktop
                .ingest_remote_game_log(
                    &scan.events,
                    super::GameLogEventOrigin::InitialScan,
                    scan.cursor,
                )
                .unwrap();
        }
        assert_eq!(
            host.remote_overlay_snapshot().1.location,
            desktop.remote_overlay_snapshot().1.location
        );
        let desktop_history = desktop
            .local_data()
            .game_log_query(GameLogQuery::VisitCount {
                world_id: "wrld_old".into(),
            })
            .unwrap();
        assert_eq!(
            serde_json::to_value(history).unwrap(),
            serde_json::to_value(desktop_history).unwrap()
        );
    }
}
