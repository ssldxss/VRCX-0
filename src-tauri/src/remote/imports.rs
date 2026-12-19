use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use tempfile::TempDir;
use tokio::io::AsyncWriteExt;
use vrcx_0_application::profile::{run_database_upgrade, DatabaseUpgradeRunStatus};
use vrcx_0_application_game::GameLogImportConsent;
use vrcx_0_local_server::generate_token;
use vrcx_0_outbound_adapters::LocalDatabaseUpgradeStore;
use vrcx_0_persistence::legacy_vrcx::{
    read_legacy_database_version, validate_legacy_source, LegacyVrcxSource,
};
use vrcx_0_persistence::profile_backup::{
    create_backup_archive, read_profile_database_version, ProfileBackupKind,
    ProfileBackupManifestMetadata, ProfileRestoreFailureCode, ProfileRestoreValidationOutcome,
};
use vrcx_0_persistence::DatabaseService;

use crate::state::AppState;

const LOG_LIMIT: usize = 256 * 1024 * 1024;
const LOG_STAGING_LIMIT: usize = 512 * 1024 * 1024;
const PROFILE_LIMIT: usize = 512 * 1024 * 1024;
const STAGING_TTL: Duration = Duration::from_secs(30 * 60);

pub(super) struct ImportStaging {
    logs: Mutex<HashMap<String, Arc<StagedFile>>>,
    uploads: tokio::sync::Semaphore,
}

impl ImportStaging {
    pub fn new() -> Self {
        Self {
            logs: Mutex::default(),
            uploads: tokio::sync::Semaphore::new(2),
        }
    }

    pub fn expire(&self) {
        self.logs
            .lock()
            .expect("log upload staging lock")
            .retain(|_, file| file.created_at.elapsed() < STAGING_TTL);
    }

    pub async fn upload(
        &self,
        state: &AppState,
        kind: &str,
        name: &str,
        body: Body,
    ) -> Result<Value, String> {
        let (extensions, limit): (&[&str], _) = match kind {
            "log" => (&["txt"], LOG_LIMIT),
            "profile" => (&["vrcx0backup", "sqlite3"], PROFILE_LIMIT),
            _ => return Err("Unknown import type".into()),
        };
        let valid_name = !name.is_empty()
            && name.len() <= 240
            && !name.contains(['/', '\\', ':'])
            && !name.chars().any(char::is_control)
            && name.rsplit_once('.').is_some_and(|(_, ext)| {
                extensions
                    .iter()
                    .any(|allowed| ext.eq_ignore_ascii_case(allowed))
            });
        if !valid_name {
            return Err(format!("Choose a .{} file", extensions.join(" or .")));
        }
        let _permit = self
            .uploads
            .try_acquire()
            .map_err(|_| "Another file is uploading")?;
        let file = stage_file(name, body, limit).await?;
        let host = state.runtime_host();
        if kind == "profile" {
            let runtime = host.profile_backup().clone();
            let result = tokio::task::spawn_blocking(move || {
                let mut source = file.path.clone();
                if source
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("sqlite3"))
                {
                    let Some(db_version) = import_database_version(&source)? else {
                        return Ok(ProfileRestoreValidationOutcome::rejected(
                            ProfileRestoreFailureCode::NotProfileDatabase,
                            None,
                        ));
                    };
                    let archive = source.with_extension("sqlite3.vrcx0backup");
                    create_backup_archive(
                        &source,
                        &archive,
                        ProfileBackupManifestMetadata {
                            app_version: env!("CARGO_PKG_VERSION").into(),
                            db_version,
                            created_at: chrono::Utc::now().to_rfc3339(),
                            platform: std::env::consts::OS.into(),
                            kind: ProfileBackupKind::Manual,
                        },
                    )
                    .map_err(|error| error.to_string())?;
                    source = archive;
                }
                runtime.register_target_grant(&source);
                let mut outcome = runtime
                    .validate_restore(source.to_string_lossy().into_owned())
                    .map_err(|error| error.to_string())?;
                if let Some(validation) = outcome.validation.as_mut() {
                    validation.source_file_name = file
                        .path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned();
                }
                Ok::<_, String>(outcome)
            })
            .await
            .map_err(|error| error.to_string())??;
            return serde_json::to_value(result).map_err(|error| error.to_string());
        }

        if host.active_owner_id().is_none() {
            return Err("Sign in to VRChat before importing game logs".into());
        }
        let data = host.local_data().clone();
        let path = file.path_string();
        let mut inspected =
            tokio::task::spawn_blocking(move || data.game_log_import_inspect(vec![path], false))
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?
                .into_iter()
                .next()
                .ok_or("Could not inspect the game log")?;
        let id = generate_token().map_err(|error| error.to_string())?;
        {
            let mut logs = self.logs.lock().expect("log upload staging lock");
            let total: usize = logs.values().map(|file| file.bytes).sum();
            if logs.len() >= 32 || total + file.bytes > LOG_STAGING_LIMIT {
                return Err(format!(
                    "Staged game logs are limited to 32 files and {} MiB total. Try selecting fewer files.",
                    LOG_STAGING_LIMIT / 1024 / 1024
                ));
            }
            logs.insert(id.clone(), Arc::new(file));
        }
        inspected.path = id;
        serde_json::to_value(inspected).map_err(|error| error.to_string())
    }

    pub async fn import_logs(&self, state: &AppState, args: Value) -> Result<Value, String> {
        #[derive(Deserialize)]
        struct Selection {
            paths: Vec<String>,
            consent: GameLogImportConsent,
        }
        let selection: Selection =
            serde_json::from_value(args).map_err(|error| error.to_string())?;
        if selection.paths.is_empty() || selection.paths.len() > 32 {
            return Err("Select between one and 32 game logs".into());
        }
        let files = {
            let logs = self.logs.lock().expect("log upload staging lock");
            selection
                .paths
                .iter()
                .map(|id| {
                    logs.get(id)
                        .filter(|file| file.created_at.elapsed() < STAGING_TTL)
                        .cloned()
                        .ok_or("File selection expired. Select the logs again.")
                })
                .collect::<Result<Vec<_>, _>>()?
        };
        let host = state.runtime_host();
        if host.active_owner_id().is_none() {
            return Err("Sign in to VRChat before importing game logs".into());
        }
        let data = host.local_data().clone();
        let paths = files.iter().map(|file| file.path_string()).collect();
        let mut results = tokio::task::spawn_blocking(move || {
            let _keep_alive = files;
            data.game_log_import(paths, selection.consent, false)
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        let mut logs = self.logs.lock().expect("log upload staging lock");
        for (result, id) in results.iter_mut().zip(selection.paths) {
            logs.remove(&id);
            result.path = id;
        }
        serde_json::to_value(results).map_err(|error| error.to_string())
    }
}

fn import_database_version(source: &Path) -> Result<Option<i64>, String> {
    if let Ok(version) = read_profile_database_version(source) {
        return Ok(Some(version));
    }
    let Ok(version) = read_legacy_database_version(source) else {
        return Ok(None);
    };
    validate_legacy_source(&LegacyVrcxSource {
        db_path: source.to_owned(),
        config_path: None,
        version,
    })?;
    // The file is an isolated upload. Convert it before handing it to the
    // regular profile restore flow, which stages the database until confirmation.
    let database = Arc::new(DatabaseService::new(source).map_err(|error| error.to_string())?);
    let upgrade = LocalDatabaseUpgradeStore::new(Arc::clone(&database));
    let result = run_database_upgrade(&upgrade);
    if !matches!(
        result.status,
        DatabaseUpgradeRunStatus::Current | DatabaseUpgradeRunStatus::Upgraded
    ) {
        return Err(result
            .error
            .unwrap_or_else(|| "Legacy VRCX database migration failed".into()));
    }
    database
        .checkpoint_wal()
        .map_err(|error| error.to_string())?;
    read_profile_database_version(source)
        .map(Some)
        .map_err(|error| error.to_string())
}

struct StagedFile {
    _directory: TempDir,
    path: PathBuf,
    bytes: usize,
    created_at: Instant,
}

impl StagedFile {
    fn path_string(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

async fn stage_file(name: &str, body: Body, limit: usize) -> Result<StagedFile, String> {
    let directory = tempfile::tempdir().map_err(|error| error.to_string())?;
    let path = directory.path().join(name);
    let mut output = tokio::fs::File::create(&path)
        .await
        .map_err(|error| error.to_string())?;
    let mut stream = body.into_data_stream();
    let mut bytes = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| error.to_string())?;
        bytes += chunk.len();
        if bytes > limit {
            return Err(format!("The upload exceeds {} MiB", limit / 1024 / 1024));
        }
        output
            .write_all(&chunk)
            .await
            .map_err(|error| error.to_string())?;
    }
    output.flush().await.map_err(|error| error.to_string())?;
    if bytes == 0 {
        return Err("The selected file is empty".into());
    }
    Ok(StagedFile {
        _directory: directory,
        path,
        bytes,
        created_at: Instant::now(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use serde_json::json;
    use std::convert::Infallible;
    use vrcx_0_application_core::{DiscardTaskExecutor, NoopUpdaterPort};
    use vrcx_0_contracts::game_log_query::{GameLogQuery, GameLogQueryOutput};
    use vrcx_0_platform::app_paths::{AppDataDirResolution, AppDataDirSource};

    #[tokio::test]
    async fn stages_game_logs_larger_than_64_mib() {
        let chunk = Bytes::from(vec![b'\n'; 1024 * 1024]);
        let chunks =
            futures_util::stream::iter((0..65).map(move |_| Ok::<_, Infallible>(chunk.clone())));

        let file = stage_file("output_log.txt", Body::from_stream(chunks), LOG_LIMIT)
            .await
            .unwrap();

        assert_eq!(file.bytes, 65 * 1024 * 1024);
        assert_eq!(
            tokio::fs::metadata(file.path).await.unwrap().len(),
            file.bytes as u64
        );
    }

    #[tokio::test]
    async fn confirmed_log_upload_appears_once_in_shared_room_history() {
        crate::bootstrap::init_tls_crypto_provider();
        let profile = tempfile::tempdir().unwrap();
        let state = AppState::new(
            AppDataDirResolution {
                current_dir: profile.path().to_owned(),
                default_dir: profile.path().to_owned(),
                persisted_dir: None,
                cli_dir: Some(profile.path().to_owned()),
                source: AppDataDirSource::Cli,
            },
            None,
            Arc::new(NoopUpdaterPort),
            Arc::new(DiscardTaskExecutor),
        )
        .unwrap();
        let host = state.runtime_host();
        host.establish_remote_test_identity("usr_test");
        let staging = ImportStaging::new();
        let log = concat!(
            "2026.06.21 22:00:00 Debug      -  User Authenticated: Me (usr_test)\n",
            "2026.06.21 22:10:00 Log        -  [Behaviour] Entering Room: Rooftop\n",
            "2026.06.21 22:10:05 Log        -  [Behaviour] Joining wrld_abc:123\n",
            "2026.06.21 22:20:01 Log        -  [Behaviour] OnLeftRoom\n",
        );

        for expected in [1, 0] {
            let preview = staging
                .upload(
                    &state,
                    "log",
                    "output_log_2026-06-21_22-00-00.txt",
                    Body::from(log),
                )
                .await
                .unwrap();
            assert_eq!(preview["status"], "ready");
            let inserted = staging
                .import_logs(
                    &state,
                    json!({
                        "paths": [preview["path"]],
                        "consent": { "unverifiedAccount": false, "accountMismatch": false }
                    }),
                )
                .await
                .unwrap();
            assert_eq!(inserted[0]["imported"], true);
            assert_eq!(inserted[0]["insertedCount"], expected);
        }

        match host.local_data().game_log_query(GameLogQuery::VisitCount {
            world_id: "wrld_abc".into(),
        }) {
            Ok(GameLogQueryOutput::VisitCount(output)) => assert_eq!(output.visit_count, 1),
            output => panic!("Expected shared room history, got {output:?}"),
        }
    }
}
