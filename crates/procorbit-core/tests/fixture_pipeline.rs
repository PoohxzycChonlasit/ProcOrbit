use std::collections::VecDeque;
use std::convert::Infallible;

use procorbit_core::{
    ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, CpuPercent,
    MemoryBytes, Metric, MetricStatus, MonotonicTimestamp, ProcessApplication, ProcessIdentity,
    ProcessObservation, ProcessScan, ProcessSource,
};

// These small FILETIME values are synthetic ordering tokens, not OS readings.

struct FixtureSource(VecDeque<ProcessScan>);

impl ProcessSource for FixtureSource {
    type Error = Infallible;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
        Ok(self.0.pop_front().expect("fixture contains enough scans"))
    }
}

fn process(
    pid: u32,
    started_at_filetime_ticks: Option<u64>,
    name: &str,
    cpu: Metric<CpuCounterSample>,
    memory: Metric<MemoryBytes>,
) -> ProcessObservation {
    ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(pid, started_at_filetime_ticks),
        Some(name.to_owned()),
        cpu,
        memory,
    )
}

fn scan(at: u64, complete: bool, processes: Vec<ProcessObservation>) -> ProcessScan {
    ProcessScan::new(at, complete, processes).expect("fixture PIDs are unique")
}

#[test]
fn fixture_pipeline_preserves_identity_unknowns_partial_rows_and_sample_age() {
    let first = scan(
        1_000,
        true,
        vec![
            process(
                10,
                Some(100),
                "editor.exe",
                Metric::unknown(MetricStatus::WaitingForSecondSample),
                Metric::measured(MemoryBytes::new(1_048_576), 1_000),
            ),
            process(
                11,
                Some(110),
                "worker.exe",
                Metric::measured(
                    CpuCounterSample::new(
                        0,
                        CpuCounterUnit::nanoseconds(),
                        MonotonicTimestamp::new(ClockDomainId::new(1), 1_000_000_000),
                        CpuNormalizationBasis::new(2).unwrap(),
                    ),
                    1_000,
                ),
                Metric::measured(MemoryBytes::new(0), 1_000),
            ),
        ],
    );
    let partial = scan(
        2_000,
        false,
        vec![process(
            10,
            Some(2_000),
            "editor-restarted.exe",
            Metric::measured(
                CpuCounterSample::new(
                    10,
                    CpuCounterUnit::nanoseconds(),
                    MonotonicTimestamp::new(ClockDomainId::new(1), 1_500_000_000),
                    CpuNormalizationBasis::new(2).unwrap(),
                ),
                1_500,
            ),
            Metric::unknown(MetricStatus::AccessDenied),
        )],
    );
    let complete_empty = scan(3_000, true, vec![]);
    let source = FixtureSource(VecDeque::from([first, partial, complete_empty]));
    let mut application = ProcessApplication::new(source);

    let initial = application.refresh().unwrap();
    assert_eq!(initial.sequence(), 1);
    assert_eq!(initial.processes().len(), 2);
    assert!(initial.processes()[0].cpu().value().is_none());
    assert_eq!(
        initial.processes()[1].cpu().status(),
        Some(MetricStatus::WaitingForSecondSample)
    );
    assert_eq!(
        initial.processes()[1].memory_rss().value(),
        Some(&MemoryBytes::new(0))
    );

    let current = application.refresh().unwrap();
    assert_eq!(current.sequence(), 2);
    assert!(!current.is_complete());
    assert_eq!(
        current.processes().len(),
        2,
        "unseen rows remain during partial scans"
    );

    let restarted = current
        .processes()
        .iter()
        .find(|item| item.identity().pid() == 10)
        .unwrap();
    assert_eq!(
        restarted.identity().started_at_filetime_ticks(),
        Some(2_000)
    );
    assert_eq!(restarted.name(), Some("editor-restarted.exe"));
    assert_eq!(
        restarted.cpu().status(),
        Some(MetricStatus::WaitingForSecondSample)
    );
    assert_eq!(
        restarted.cpu().age_ms_at(current.sampled_at_unix_ms()),
        Some(500)
    );
    assert_eq!(restarted.memory_rss().value(), None);
    assert_eq!(
        restarted.memory_rss().status(),
        Some(MetricStatus::AccessDenied)
    );

    let retained = current
        .processes()
        .iter()
        .find(|item| item.identity().pid() == 11)
        .unwrap();
    assert_eq!(
        retained.cpu().status(),
        Some(MetricStatus::WaitingForSecondSample)
    );
    assert_eq!(retained.memory_rss().value(), Some(&MemoryBytes::new(0)));

    let terminated = application.refresh().unwrap();
    assert_eq!(terminated.sequence(), 3);
    assert!(terminated.is_complete());
    assert!(
        terminated.processes().is_empty(),
        "complete scans remove unseen rows"
    );
}

#[test]
fn pid_without_creation_time_is_explicitly_unverified() {
    let identity = ProcessIdentity::from_filetime_ticks(42, None);
    assert!(!identity.is_verified());
    assert_eq!(identity.started_at_unix_ms(), None);
    assert_ne!(
        ProcessIdentity::from_filetime_ticks(42, Some(1_000)),
        ProcessIdentity::from_filetime_ticks(42, Some(2_000))
    );
}

#[test]
fn duplicate_pid_in_one_scan_is_rejected() {
    let duplicate = ProcessScan::new(
        1_000,
        true,
        vec![
            process(
                42,
                Some(1),
                "first.exe",
                Metric::unknown(MetricStatus::Unavailable),
                Metric::unknown(MetricStatus::Unavailable),
            ),
            process(
                42,
                Some(2),
                "second.exe",
                Metric::unknown(MetricStatus::Unavailable),
                Metric::unknown(MetricStatus::Unavailable),
            ),
        ],
    );
    assert!(duplicate.is_err());
}

#[test]
fn cpu_percent_rejects_unknown_numeric_values() {
    assert!(CpuPercent::new(f64::NAN).is_err());
    assert!(CpuPercent::new(f64::INFINITY).is_err());
    assert!(CpuPercent::new(-0.1).is_err());
    assert_eq!(CpuPercent::new(0.0).unwrap().value(), 0.0);
}
