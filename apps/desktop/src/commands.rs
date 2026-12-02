use std::sync::Mutex;

use procorbit_core::{CpuMeasurement, MemoryBytes, Metric, MetricStatus, ProcessSnapshot};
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MetricResponse<T> {
    value: Option<T>,
    sampled_at_unix_ms: Option<u64>,
    status: Option<&'static str>,
}

impl SnapshotResponse {
    fn from_snapshot(snapshot: &ProcessSnapshot) -> Self {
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
                    )
                })
                .collect(),
        }
    }
}

impl ProcessResponse {
    fn from_sample(sample: &procorbit_core::ProcessSample, observed_in_snapshot: bool) -> Self {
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
    let snapshot = monitor
        .state()
        .snapshot()
        .ok_or_else(|| "fixture snapshot is unavailable".to_owned())?;
    Ok(SnapshotResponse::from_snapshot(snapshot))
}

#[cfg(test)]
mod tests {
    use super::{SnapshotResponse, allows_fixture_snapshot, cpu_response};
    use crate::fixture::initialized_monitor;
    use procorbit_core::{Metric, MetricStatus};

    #[test]
    fn command_window_allowlist_is_explicit() {
        assert!(allows_fixture_snapshot("main"));
        assert!(!allows_fixture_snapshot("settings"));
        assert!(!allows_fixture_snapshot("remote"));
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

        assert_eq!(observed["observedInSnapshot"], true);
        assert_eq!(observed["memoryRss"]["value"], serde_json::Value::Null);
        assert_eq!(observed["memoryRss"]["status"], "Access denied");
        assert_eq!(observed["memoryRss"]["sampledAtUnixMs"], 15_001);

        let restored_ticks = retained["startedAtFiletimeTicks"]
            .as_str()
            .unwrap()
            .parse::<u64>()
            .unwrap();
        assert_eq!(restored_ticks, 133_485_408_000_000_002);
        assert!(restored_ticks > (1_u64 << 53));
    }
}
