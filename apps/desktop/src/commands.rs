use std::sync::Mutex;

use procorbit_core::{
    CpuMeasurement, MemoryBytes, Metric, MetricStatus, ParentResolution, ProcessIdentity,
    ProcessRelationships, ProcessSnapshot,
};
use serde::Serialize;
use tauri::{State, WebviewWindow};

use crate::fixture::FixtureMonitor;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotResponse {
    sequence: u64,
    sampled_at_unix_ms: u64,
    complete: bool,
    processes: Vec<ProcessResponse>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessResponse {
    pid: u32,
    started_at_filetime_ticks: Option<String>,
    started_at_unix_ms: Option<u64>,
    identity_verified: bool,
    observed_in_snapshot: bool,
    name: Option<String>,
    cpu: MetricResponse<f64>,
    memory_rss: MetricResponse<u64>,
    memory_private_commit: MetricResponse<u64>,
    memory_private_working_set: MetricResponse<u64>,
    relationship: ProcessRelationshipResponse,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MetricResponse<T> {
    value: Option<T>,
    sampled_at_unix_ms: Option<u64>,
    status: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessIdentityResponse {
    pid: u32,
    started_at_filetime_ticks: Option<String>,
}

impl From<ProcessIdentity> for ProcessIdentityResponse {
    fn from(identity: ProcessIdentity) -> Self {
        Self {
            pid: identity.pid(),
            started_at_filetime_ticks: identity
                .started_at_filetime_ticks()
                .map(|ticks| ticks.to_string()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifiedProcessIdentityResponse {
    pid: u32,
    started_at_filetime_ticks: String,
}

impl From<ProcessIdentity> for VerifiedProcessIdentityResponse {
    fn from(identity: ProcessIdentity) -> Self {
        Self {
            pid: identity.pid(),
            started_at_filetime_ticks: identity
                .started_at_filetime_ticks()
                .expect("resolved relationships require verified parent identity")
                .to_string(),
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "kind")]
enum ProcessRelationshipResponse {
    #[serde(rename = "resolved")]
    Resolved {
        parent: VerifiedProcessIdentityResponse,
    },
    #[serde(rename = "candidate")]
    Candidate {
        parent: VerifiedProcessIdentityResponse,
    },
    #[serde(rename = "noParent")]
    NoParent,
    #[serde(rename = "noEvidence")]
    NoEvidence,
    #[serde(rename = "notObserved")]
    NotObserved {
        reason: &'static str,
        #[serde(rename = "parentPid", skip_serializing_if = "Option::is_none")]
        parent_pid: Option<u32>,
    },
    #[serde(rename = "unresolved")]
    Unresolved {
        reason: &'static str,
        #[serde(rename = "parentPid", skip_serializing_if = "Option::is_none")]
        parent_pid: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<ProcessIdentityResponse>,
        #[serde(rename = "expectedParent", skip_serializing_if = "Option::is_none")]
        expected_parent: Option<ProcessIdentityResponse>,
        #[serde(rename = "observedParent", skip_serializing_if = "Option::is_none")]
        observed_parent: Option<ProcessIdentityResponse>,
    },
}

impl From<ParentResolution> for ProcessRelationshipResponse {
    fn from(resolution: ParentResolution) -> Self {
        match resolution {
            ParentResolution::Resolved(parent) => Self::Resolved {
                parent: parent.into(),
            },
            ParentResolution::Candidate(parent) => Self::Candidate {
                parent: parent.into(),
            },
            ParentResolution::NoParent => Self::NoParent,
            ParentResolution::NoEvidence => Self::NoEvidence,
            ParentResolution::ChildNotObserved => Self::NotObserved {
                reason: "ChildNotObserved",
                parent_pid: None,
            },
            ParentResolution::ParentNotObserved(parent_pid) => Self::NotObserved {
                reason: "ParentNotObserved",
                parent_pid: Some(parent_pid),
            },
            ParentResolution::SelfReference => Self::unresolved("SelfReference"),
            ParentResolution::ParentNotFound(parent_pid) => {
                Self::unresolved_with_pid("ParentNotFound", parent_pid)
            }
            ParentResolution::ParentIdentityUnavailable(parent_pid) => {
                Self::unresolved_with_pid("ParentIdentityUnavailable", parent_pid)
            }
            ParentResolution::ChildIdentityUnverified => {
                Self::unresolved("ChildIdentityUnverified")
            }
            ParentResolution::ParentIdentityUnverified(parent) => {
                Self::unresolved_with_parent("ParentIdentityUnverified", parent)
            }
            ParentResolution::ParentStartedAfterChild(parent) => {
                Self::unresolved_with_parent("ParentStartedAfterChild", parent)
            }
            ParentResolution::ParentStartOrderAmbiguous(parent) => {
                Self::unresolved_with_parent("ParentStartOrderAmbiguous", parent)
            }
            ParentResolution::ParentIdentityMismatch { expected, observed } => Self::Unresolved {
                reason: "ParentIdentityMismatch",
                parent_pid: Some(expected.pid()),
                parent: None,
                expected_parent: Some(expected.into()),
                observed_parent: Some(observed.into()),
            },
            ParentResolution::CycleRejected(parent) => {
                Self::unresolved_with_parent("CycleRejected", parent)
            }
        }
    }
}

impl ProcessRelationshipResponse {
    fn unresolved(reason: &'static str) -> Self {
        Self::Unresolved {
            reason,
            parent_pid: None,
            parent: None,
            expected_parent: None,
            observed_parent: None,
        }
    }

    fn unresolved_with_pid(reason: &'static str, parent_pid: u32) -> Self {
        Self::Unresolved {
            reason,
            parent_pid: Some(parent_pid),
            parent: None,
            expected_parent: None,
            observed_parent: None,
        }
    }

    fn unresolved_with_parent(reason: &'static str, parent: ProcessIdentity) -> Self {
        Self::Unresolved {
            reason,
            parent_pid: Some(parent.pid()),
            parent: Some(parent.into()),
            expected_parent: None,
            observed_parent: None,
        }
    }
}

impl SnapshotResponse {
    fn from_snapshot(snapshot: &ProcessSnapshot) -> Self {
        let relationships = ProcessRelationships::new(snapshot);
        Self {
            sequence: snapshot.sequence(),
            sampled_at_unix_ms: snapshot.sampled_at_unix_ms(),
            complete: snapshot.is_complete(),
            processes: snapshot
                .processes()
                .iter()
                .map(|sample| {
                    ProcessResponse::from_sample(
                        sample,
                        snapshot.was_observed(sample.identity().pid()),
                        relationships
                            .parent_of(sample.identity())
                            .copied()
                            .expect("relationship builder covers every snapshot row"),
                    )
                })
                .collect(),
        }
    }
}

impl ProcessResponse {
    fn from_sample(
        sample: &procorbit_core::ProcessSample,
        observed_in_snapshot: bool,
        relationship: ParentResolution,
    ) -> Self {
        let identity = sample.identity();
        Self {
            pid: identity.pid(),
            started_at_filetime_ticks: identity
                .started_at_filetime_ticks()
                .map(|ticks| ticks.to_string()),
            started_at_unix_ms: identity.started_at_unix_ms(),
            identity_verified: identity.is_verified(),
            observed_in_snapshot,
            name: sample.name().map(str::to_owned),
            cpu: cpu_response(sample.cpu()),
            memory_rss: memory_response(sample.memory_rss()),
            memory_private_commit: memory_response(sample.memory_private_commit()),
            memory_private_working_set: memory_response(sample.memory_private_working_set()),
            relationship: relationship.into(),
        }
    }
}

fn cpu_response(metric: &Metric<CpuMeasurement>) -> MetricResponse<f64> {
    MetricResponse {
        value: metric.value().map(|value| value.utilization().value()),
        sampled_at_unix_ms: metric.sampled_at_unix_ms(),
        status: metric.status().map(MetricStatus::label),
    }
}

fn memory_response(metric: &Metric<MemoryBytes>) -> MetricResponse<u64> {
    MetricResponse {
        value: metric.value().map(|value| value.value()),
        sampled_at_unix_ms: metric.sampled_at_unix_ms(),
        status: metric.status().map(MetricStatus::label),
    }
}

fn allows_fixture_snapshot(window_label: &str) -> bool {
    window_label == "main"
}

fn current_snapshot(monitor: &FixtureMonitor) -> Result<SnapshotResponse, String> {
    let snapshot = monitor
        .state()
        .snapshot()
        .ok_or_else(|| "fixture snapshot is unavailable".to_owned())?;
    Ok(SnapshotResponse::from_snapshot(snapshot))
}

fn refresh_snapshot(monitor: &mut FixtureMonitor) -> Result<SnapshotResponse, String> {
    let snapshot = monitor.refresh().map_err(|error| error.to_string())?;
    Ok(SnapshotResponse::from_snapshot(snapshot))
}

#[tauri::command]
pub(crate) fn get_process_snapshot(
    window: WebviewWindow,
    state: State<'_, Mutex<FixtureMonitor>>,
) -> Result<SnapshotResponse, String> {
    if !allows_fixture_snapshot(window.label()) {
        return Err("fixture snapshot is only available to the main window".to_owned());
    }

    let monitor = state
        .lock()
        .map_err(|_| "fixture application state is unavailable".to_owned())?;
    current_snapshot(&monitor)
}

#[tauri::command]
pub(crate) fn refresh_process_snapshot(
    window: WebviewWindow,
    state: State<'_, Mutex<FixtureMonitor>>,
) -> Result<SnapshotResponse, String> {
    if !allows_fixture_snapshot(window.label()) {
        return Err("fixture refresh is only available to the main window".to_owned());
    }

    let mut monitor = state
        .lock()
        .map_err(|_| "fixture application state is unavailable".to_owned())?;
    refresh_snapshot(&mut monitor)
}

#[cfg(test)]
mod tests {
    use super::{
        ProcessRelationshipResponse, SnapshotResponse, allows_fixture_snapshot, cpu_response,
        current_snapshot, refresh_snapshot,
    };
    use crate::fixture::initialized_monitor;
    use procorbit_core::{Metric, MetricStatus, ParentResolution, ProcessIdentity};

    fn row_by_pid(rows: &[serde_json::Value], pid: u32) -> &serde_json::Value {
        rows.iter().find(|row| row["pid"] == pid).unwrap()
    }

    #[test]
    fn command_window_allowlist_is_explicit() {
        assert!(allows_fixture_snapshot("main"));
        assert!(!allows_fixture_snapshot("settings"));
        assert!(!allows_fixture_snapshot("remote"));
    }

    #[test]
    fn fixture_capability_is_limited_to_main_and_the_two_fixture_commands() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/main-fixture.json")).unwrap();

        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert_eq!(
            capability["permissions"],
            serde_json::json!([
                "allow-get-process-snapshot",
                "allow-refresh-process-snapshot"
            ])
        );
    }

    #[test]
    fn ipc_payload_maps_core_measurement_and_keeps_unknown_distinct() {
        let unknown = cpu_response(&Metric::unknown(MetricStatus::AccessDenied));
        let monitor = initialized_monitor().unwrap();
        let snapshot = monitor.state().snapshot().unwrap();
        let editor = snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_200)
            .unwrap();
        let measured = cpu_response(editor.cpu());

        assert_eq!(unknown.value, None);
        assert_eq!(unknown.status, Some("Access denied"));
        assert_eq!(measured.value, Some(17.5));
        assert_eq!(measured.status, None);
        assert_eq!(measured.sampled_at_unix_ms, Some(15_000));
    }

    #[test]
    fn ipc_preserves_exact_identity_and_row_and_metric_freshness_separately() {
        let monitor = initialized_monitor().unwrap();
        let snapshot = monitor.state().snapshot().unwrap();
        let payload = serde_json::to_value(SnapshotResponse::from_snapshot(snapshot)).unwrap();
        let processes = payload["processes"].as_array().unwrap();
        let retained = processes
            .iter()
            .find(|process| process["pid"] == 4_300)
            .unwrap();
        let observed = processes
            .iter()
            .find(|process| process["pid"] == 4_200)
            .unwrap();

        assert_eq!(retained["startedAtFiletimeTicks"], "133485408000000002");
        assert_eq!(retained["startedAtUnixMs"], 1_704_067_200_000_u64);
        assert_eq!(retained["observedInSnapshot"], false);
        assert_eq!(retained["memoryRss"]["value"], 0);
        assert_eq!(retained["memoryRss"]["sampledAtUnixMs"], 10_000);
        assert_eq!(retained["memoryPrivateCommit"]["value"], 0);
        assert_eq!(retained["memoryPrivateCommit"]["sampledAtUnixMs"], 10_000);
        assert_eq!(
            retained["memoryPrivateWorkingSet"]["value"],
            serde_json::Value::Null
        );
        assert_eq!(retained["memoryPrivateWorkingSet"]["status"], "Unavailable");
        assert_eq!(
            retained["memoryPrivateWorkingSet"]["sampledAtUnixMs"],
            serde_json::Value::Null
        );

        assert_eq!(observed["observedInSnapshot"], true);
        assert_eq!(observed["memoryRss"]["value"], serde_json::Value::Null);
        assert_eq!(observed["memoryRss"]["status"], "Access denied");
        assert_eq!(observed["memoryRss"]["sampledAtUnixMs"], 15_001);
        assert_eq!(observed["memoryPrivateCommit"]["value"], 91_750_400);
        assert_eq!(observed["memoryPrivateCommit"]["sampledAtUnixMs"], 15_000);
        assert_eq!(
            observed["memoryPrivateWorkingSet"]["value"],
            serde_json::Value::Null
        );
        assert_eq!(observed["memoryPrivateWorkingSet"]["status"], "Unavailable");
        assert_eq!(
            observed["memoryPrivateWorkingSet"]["sampledAtUnixMs"],
            serde_json::Value::Null
        );

        let restored_ticks = retained["startedAtFiletimeTicks"]
            .as_str()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        assert_eq!(restored_ticks, 133_485_408_000_000_002);
        assert!(restored_ticks > (1_u64 << 53));
    }

    #[test]
    fn ipc_relationships_distinguish_exact_candidate_and_stale_rows() {
        let mut monitor = initialized_monitor().unwrap();
        let initial = serde_json::to_value(current_snapshot(&monitor).unwrap()).unwrap();
        let initial_processes = initial["processes"].as_array().unwrap();
        let root = row_by_pid(initial_processes, 4_200);
        let retained_child = row_by_pid(initial_processes, 4_300);
        let candidate = row_by_pid(initial_processes, 4_400);
        let orphan = row_by_pid(initial_processes, 4_500);

        assert_eq!(
            root["relationship"],
            serde_json::json!({ "kind": "noParent" })
        );
        assert_eq!(retained_child["observedInSnapshot"], false);
        assert_eq!(
            retained_child["relationship"],
            serde_json::json!({
                "kind": "notObserved",
                "reason": "ChildNotObserved"
            })
        );
        assert_eq!(
            candidate["relationship"],
            serde_json::json!({
                "kind": "candidate",
                "parent": {
                    "pid": 4_200,
                    "startedAtFiletimeTicks": "133485408000000001"
                }
            })
        );
        assert_eq!(
            orphan["relationship"],
            serde_json::json!({
                "kind": "unresolved",
                "reason": "ParentNotFound",
                "parentPid": 4_999
            })
        );

        let complete = refresh_snapshot(&mut monitor).unwrap();
        let complete = serde_json::to_value(complete).unwrap();
        let complete_processes = complete["processes"].as_array().unwrap();
        let exact_child = row_by_pid(complete_processes, 4_300);
        let complete_candidate = row_by_pid(complete_processes, 4_400);
        let complete_orphan = row_by_pid(complete_processes, 4_500);
        assert_eq!(
            exact_child["relationship"],
            serde_json::json!({
                "kind": "resolved",
                "parent": {
                    "pid": 4_200,
                    "startedAtFiletimeTicks": "133485408000000001"
                }
            })
        );
        assert_eq!(
            complete_candidate["relationship"]["kind"], "candidate",
            "PID-only evidence must not become an exact link"
        );
        assert_eq!(complete_orphan["relationship"]["kind"], "unresolved");
        assert_eq!(complete_orphan["relationship"]["reason"], "ParentNotFound");
        assert_eq!(complete_orphan["relationship"]["parentPid"], 4_999);
    }

    #[test]
    fn ipc_relationship_reasons_preserve_core_variants_and_identity_evidence() {
        let exact_parent =
            ProcessIdentity::from_filetime_ticks(4_200, Some(133_485_408_000_000_001));
        let changed_lifetime =
            ProcessIdentity::from_filetime_ticks(4_200, Some(133_485_408_000_000_002));
        let later_parent =
            ProcessIdentity::from_filetime_ticks(4_500, Some(133_485_408_000_000_004));
        let unverified_parent = ProcessIdentity::from_filetime_ticks(4_600, None);
        let cases = [
            (ParentResolution::SelfReference, "SelfReference"),
            (ParentResolution::ParentNotFound(4_700), "ParentNotFound"),
            (
                ParentResolution::ParentIdentityUnavailable(4_800),
                "ParentIdentityUnavailable",
            ),
            (
                ParentResolution::ChildIdentityUnverified,
                "ChildIdentityUnverified",
            ),
            (
                ParentResolution::ParentIdentityUnverified(unverified_parent),
                "ParentIdentityUnverified",
            ),
            (
                ParentResolution::ParentStartedAfterChild(later_parent),
                "ParentStartedAfterChild",
            ),
            (
                ParentResolution::ParentStartOrderAmbiguous(exact_parent),
                "ParentStartOrderAmbiguous",
            ),
            (
                ParentResolution::ParentIdentityMismatch {
                    expected: exact_parent,
                    observed: changed_lifetime,
                },
                "ParentIdentityMismatch",
            ),
            (
                ParentResolution::CycleRejected(exact_parent),
                "CycleRejected",
            ),
        ];

        for (resolution, expected_reason) in cases {
            let payload = serde_json::to_value(ProcessRelationshipResponse::from(resolution))
                .expect("relationship response serializes");
            assert_eq!(payload["kind"], "unresolved");
            assert_eq!(payload["reason"], expected_reason);
        }

        let no_evidence = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::NoEvidence,
        ))
        .unwrap();
        assert_eq!(no_evidence, serde_json::json!({ "kind": "noEvidence" }));

        let parent_not_found = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::ParentNotFound(4_700),
        ))
        .unwrap();
        assert_eq!(parent_not_found["parentPid"], 4_700);

        let parent_identity_unavailable = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::ParentIdentityUnavailable(4_800),
        ))
        .unwrap();
        assert_eq!(parent_identity_unavailable["parentPid"], 4_800);

        let parent_not_observed = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::ParentNotObserved(4_200),
        ))
        .unwrap();
        assert_eq!(parent_not_observed["kind"], "notObserved");
        assert_eq!(parent_not_observed["reason"], "ParentNotObserved");
        assert_eq!(parent_not_observed["parentPid"], 4_200);

        let unverified_parent = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::ParentIdentityUnverified(unverified_parent),
        ))
        .unwrap();
        assert_eq!(unverified_parent["parent"]["pid"], 4_600);
        assert_eq!(
            unverified_parent["parent"]["startedAtFiletimeTicks"],
            serde_json::Value::Null
        );

        let later_parent = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::ParentStartedAfterChild(later_parent),
        ))
        .unwrap();
        assert_eq!(later_parent["parent"]["pid"], 4_500);
        assert_eq!(
            later_parent["parent"]["startedAtFiletimeTicks"],
            "133485408000000004"
        );

        let mismatch = serde_json::to_value(ProcessRelationshipResponse::from(
            ParentResolution::ParentIdentityMismatch {
                expected: exact_parent,
                observed: changed_lifetime,
            },
        ))
        .unwrap();
        assert_eq!(
            mismatch["expectedParent"]["startedAtFiletimeTicks"],
            "133485408000000001"
        );
        assert_eq!(
            mismatch["observedParent"]["startedAtFiletimeTicks"],
            "133485408000000002"
        );
    }

    #[test]
    fn passive_snapshot_reads_do_not_consume_controlled_observations() {
        let mut monitor = initialized_monitor().unwrap();
        let first = serde_json::to_value(current_snapshot(&monitor).unwrap()).unwrap();
        let second = serde_json::to_value(current_snapshot(&monitor).unwrap()).unwrap();

        assert_eq!(first, second);
        assert_eq!(first["sequence"], 2);
        assert_eq!(first["sampledAtUnixMs"], 15_000);

        let refreshed = refresh_snapshot(&mut monitor).unwrap();
        assert_eq!(refreshed.sequence, 3);
        assert!(refreshed.complete);
    }

    #[test]
    fn source_failure_is_visible_without_changing_the_last_ipc_snapshot() {
        let mut monitor = initialized_monitor().unwrap();
        refresh_snapshot(&mut monitor).unwrap();
        refresh_snapshot(&mut monitor).unwrap();
        let before = serde_json::to_value(current_snapshot(&monitor).unwrap()).unwrap();

        let error = refresh_snapshot(&mut monitor)
            .err()
            .expect("refresh returns the source failure");

        assert!(error.contains("scripted source failure"));
        assert_eq!(
            serde_json::to_value(current_snapshot(&monitor).unwrap()).unwrap(),
            before
        );
        assert_eq!(before["sequence"], 4);
        assert_eq!(before["sampledAtUnixMs"], 25_000);
    }
}
