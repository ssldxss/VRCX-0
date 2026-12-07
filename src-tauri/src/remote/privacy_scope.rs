use serde_json::Value;
use vrcx_0_runtime_host_desktop::PrivacyLockRuntime;

#[derive(Default)]
pub(super) struct RemotePrivacyScope {
    epoch: String,
    revision: Option<u64>,
}

impl RemotePrivacyScope {
    pub(super) fn epoch(&self) -> &str {
        &self.epoch
    }

    pub(super) fn observe_events(&mut self, page: &Value, runtime: &PrivacyLockRuntime) {
        let Some(epoch) = page.pointer("/cursor/epoch").and_then(Value::as_str) else {
            return;
        };
        if self.epoch != epoch {
            self.epoch = epoch.to_owned();
            self.revision = None;
            runtime.set_active_user("");
        }
        if let Some(events) = page["events"].as_array() {
            for event in events {
                if event["name"] == "authenticatedSessionProjection" {
                    self.project(&event["payload"], runtime);
                }
            }
        }
    }

    pub(super) fn project(&mut self, projection: &Value, runtime: &PrivacyLockRuntime) {
        let Some(revision) = projection["revision"].as_u64() else {
            return;
        };
        if self.revision.is_some_and(|previous| revision <= previous) {
            return;
        }
        let user_id = match projection.get("session") {
            Some(Value::Null) => "",
            Some(session) => match session["userId"].as_str().filter(|id| !id.is_empty()) {
                Some(user_id) => user_id,
                None => return,
            },
            None => return,
        };
        self.revision = Some(revision);
        runtime.set_active_user(user_id);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use std::sync::Arc;
    use vrcx_0_application_core::{MemoryConfigStore, RuntimeEventBus};
    use vrcx_0_runtime_host_desktop::{PrivacyLockOutcome, PrivacyLockRuntime};

    use super::RemotePrivacyScope;

    #[test]
    fn the_same_remote_account_recovers_its_local_password_and_locked_state() {
        let runtime = PrivacyLockRuntime::new(
            Arc::new(MemoryConfigStore::default()),
            RuntimeEventBus::new(),
            None,
        )
        .unwrap();
        let mut scope = RemotePrivacyScope::default();
        let first = json!({"revision": 6, "session": {"userId": "usr_one"}});
        scope.project(&first, &runtime);
        assert_eq!(runtime.snapshot().user_id, "usr_one");
        assert!(matches!(
            runtime.set_password("1234").unwrap(),
            PrivacyLockOutcome::Ok { .. }
        ));
        runtime.engage().unwrap();

        scope.project(&json!({"revision": 7, "session": null}), &runtime);
        scope.project(&first, &runtime);
        assert_eq!(runtime.snapshot().user_id, "");

        scope.project(
            &json!({"revision": 8, "session": {"userId": "usr_two"}}),
            &runtime,
        );
        assert!(!runtime.snapshot().has_password);
        scope.project(
            &json!({"revision": 9, "session": {"userId": "usr_one"}}),
            &runtime,
        );
        assert!(runtime.is_locked());
        assert_eq!(
            runtime.unlock("wrong").unwrap(),
            PrivacyLockOutcome::WrongPassword
        );
        assert!(matches!(
            runtime.unlock("1234").unwrap(),
            PrivacyLockOutcome::Ok { .. }
        ));
    }

    #[test]
    fn a_restarted_server_can_resume_the_same_lock_with_a_lower_revision() {
        let runtime = PrivacyLockRuntime::new(
            Arc::new(MemoryConfigStore::default()),
            RuntimeEventBus::new(),
            None,
        )
        .unwrap();
        let mut scope = RemotePrivacyScope::default();
        scope.observe_events(
            &json!({
                "cursor": {"epoch": "before"},
                "events": [{
                    "name": "authenticatedSessionProjection",
                    "payload": {"revision": 25, "session": {"userId": "usr_one"}}
                }]
            }),
            &runtime,
        );
        runtime.set_password("1234").unwrap();
        runtime.engage().unwrap();

        scope.observe_events(
            &json!({"cursor": {"epoch": "after"}, "events": [], "reset": true}),
            &runtime,
        );
        assert_eq!(runtime.snapshot().user_id, "");
        scope.project(
            &json!({"revision": 1, "session": {"userId": "usr_one"}}),
            &runtime,
        );
        assert!(runtime.is_locked());
    }
}
