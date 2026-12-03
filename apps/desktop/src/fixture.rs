use std::collections::VecDeque;

use procorbit_core::{
    ApplicationIdentity, ApplicationIdentityEvidence, ApplicationIdentityEvidenceKind,
    ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, MemoryBytes, Metric,
    MetricStatus, MonotonicTimestamp, ProcessApplication, ProcessIdentity, ProcessObservation,
    ProcessScan, ProcessSource,
};

const EDITOR_FILETIME_START_TICKS: u64 = 133_485_408_000_000_001;
const WORKER_FILETIME_START_TICKS: u64 = 133_485_408_000_000_002;
const CANDIDATE_FILETIME_START_TICKS: u64 = 133_485_408_000_000_003;
const ORPHAN_FILETIME_START_TICKS: u64 = 133_485_408_000_000_004;

pub(crate) struct FixtureProcessSource {
    outcomes: VecDeque<Result<ProcessScan, FixtureSourceError>>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum FixtureSourceError {
    ScriptedFailure,
    Exhausted,
}

impl std::fmt::Display for FixtureSourceError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ScriptedFailure => formatter.write_str("scripted source failure"),
            Self::Exhausted => formatter.write_str("controlled fixture exhausted"),
        }
    }
}

impl std::error::Error for FixtureSourceError {}

fn cpu(counter_ns: u64, monotonic_ns: u64, sampled_at_unix_ms: u64) -> Metric<CpuCounterSample> {
    Metric::measured(
        CpuCounterSample::new(
            counter_ns,
            CpuCounterUnit::nanoseconds(),
            MonotonicTimestamp::new(ClockDomainId::new(1), monotonic_ns),
            CpuNormalizationBasis::new(2).expect("fixture uses two logical CPUs"),
        ),
        sampled_at_unix_ms,
    )
}

fn memory(bytes: u64, sampled_at_unix_ms: u64) -> Metric<MemoryBytes> {
    Metric::measured(MemoryBytes::new(bytes), sampled_at_unix_ms)
}

fn editor_identity() -> ProcessIdentity {
    ProcessIdentity::from_filetime_ticks(4_200, Some(EDITOR_FILETIME_START_TICKS))
}

fn synthetic_application_evidence(
    process_identity: ProcessIdentity,
    application_id: &str,
    display_name: &str,
    kind: ApplicationIdentityEvidenceKind,
) -> ApplicationIdentityEvidence {
    ApplicationIdentityEvidence::new(
        process_identity,
        ApplicationIdentity::new(application_id, display_name)
            .expect("fixture application identity is nonempty"),
        kind,
    )
}

fn editor_observation(
    counter_ns: u64,
    monotonic_ns: u64,
    sampled_at_unix_ms: u64,
    rss: Metric<MemoryBytes>,
    private_commit: Metric<MemoryBytes>,
) -> ProcessObservation {
    ProcessObservation::new(
        editor_identity(),
        Some("Fixture Editor".to_owned()),
        cpu(counter_ns, monotonic_ns, sampled_at_unix_ms),
        rss,
    )
    .with_application_identity_evidence(vec![synthetic_application_evidence(
        editor_identity(),
        "fixture.ide",
        "Fixture IDE",
        ApplicationIdentityEvidenceKind::ExplicitSynthetic,
    )])
    .with_parent_pid(None)
    .with_private_working_set(Metric::unknown(MetricStatus::Unavailable))
    .with_private_commit(private_commit)
}

fn worker_observation(
    counter_ns: u64,
    monotonic_ns: u64,
    sampled_at_unix_ms: u64,
    rss_bytes: u64,
    private_commit_bytes: u64,
) -> ProcessObservation {
    let identity = ProcessIdentity::from_filetime_ticks(4_300, Some(WORKER_FILETIME_START_TICKS));
    ProcessObservation::new(
        identity,
        Some("Fixture Worker".to_owned()),
        cpu(counter_ns, monotonic_ns, sampled_at_unix_ms),
        memory(rss_bytes, sampled_at_unix_ms),
    )
    .with_application_identity_evidence(vec![synthetic_application_evidence(
        identity,
        "fixture.ide",
        "Fixture IDE",
        ApplicationIdentityEvidenceKind::ExplicitSynthetic,
    )])
    .with_parent_identity(Some(editor_identity()))
    .with_private_working_set(Metric::unknown(MetricStatus::Unavailable))
    .with_private_commit(memory(private_commit_bytes, sampled_at_unix_ms))
}

fn candidate_observation(
    counter_ns: u64,
    monotonic_ns: u64,
    sampled_at_unix_ms: u64,
    rss_bytes: u64,
    private_commit_bytes: u64,
) -> ProcessObservation {
    let identity =
        ProcessIdentity::from_filetime_ticks(4_400, Some(CANDIDATE_FILETIME_START_TICKS));
    ProcessObservation::new(
        identity,
        Some("Fixture Candidate".to_owned()),
        cpu(counter_ns, monotonic_ns, sampled_at_unix_ms),
        memory(rss_bytes, sampled_at_unix_ms),
    )
    .with_application_identity_evidence(vec![synthetic_application_evidence(
        identity,
        "fixture.build",
        "Fixture Build Tool",
        ApplicationIdentityEvidenceKind::TentativeSynthetic,
    )])
    .with_parent_pid(Some(4_200))
    .with_private_working_set(Metric::unknown(MetricStatus::Unavailable))
    .with_private_commit(memory(private_commit_bytes, sampled_at_unix_ms))
}

fn orphan_observation(
    counter_ns: u64,
    monotonic_ns: u64,
    sampled_at_unix_ms: u64,
    rss_bytes: u64,
    private_commit_bytes: u64,
) -> ProcessObservation {
    ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(4_500, Some(ORPHAN_FILETIME_START_TICKS)),
        Some("Fixture Orphan".to_owned()),
        cpu(counter_ns, monotonic_ns, sampled_at_unix_ms),
        memory(rss_bytes, sampled_at_unix_ms),
    )
    .with_parent_pid(Some(4_999))
    .with_private_working_set(Metric::unknown(MetricStatus::Unavailable))
    .with_private_commit(memory(private_commit_bytes, sampled_at_unix_ms))
}

impl FixtureProcessSource {
    fn new() -> Self {
        let initial = ProcessScan::new(
            10_000,
            true,
            vec![
                editor_observation(
                    0,
                    10_000_000_000,
                    10_000,
                    memory(58_720_256, 10_000),
                    memory(83_886_080, 10_000),
                ),
                worker_observation(0, 10_000_000_000, 10_000, 0, 0),
                candidate_observation(0, 10_000_000_000, 10_000, 2_097_152, 4_194_304),
                orphan_observation(0, 10_000_000_000, 10_000, 1_048_576, 2_097_152),
            ],
        )
        .expect("fixture PIDs are unique");
        let partial = ProcessScan::new(
            15_000,
            false,
            vec![
                editor_observation(
                    1_750_000_000,
                    15_000_000_000,
                    15_000,
                    Metric::unknown_at(MetricStatus::AccessDenied, 15_001),
                    memory(91_750_400, 15_000),
                ),
                candidate_observation(1_750_000_000, 15_000_000_000, 15_000, 2_621_440, 5_242_880),
                orphan_observation(1_750_000_000, 15_000_000_000, 15_000, 1_572_864, 3_145_728),
            ],
        )
        .expect("fixture PIDs are unique");
        let complete = ProcessScan::new(
            20_000,
            true,
            vec![
                editor_observation(
                    3_500_000_000,
                    20_000_000_000,
                    20_000,
                    memory(62_914_560, 20_000),
                    memory(100_663_296, 20_000),
                ),
                worker_observation(1_000_000_000, 20_000_000_000, 20_000, 1_048_576, 2_097_152),
                candidate_observation(3_500_000_000, 20_000_000_000, 20_000, 3_145_728, 6_291_456),
                orphan_observation(3_500_000_000, 20_000_000_000, 20_000, 2_097_152, 4_194_304),
            ],
        )
        .expect("fixture PIDs are unique");
        let next_partial = ProcessScan::new(
            25_000,
            false,
            vec![editor_observation(
                5_250_000_000,
                25_000_000_000,
                25_000,
                memory(65_011_712, 25_000),
                memory(110_100_480, 25_000),
            )],
        )
        .expect("fixture PIDs are unique");
        let recovery = ProcessScan::new(
            30_000,
            true,
            vec![
                editor_observation(
                    7_250_000_000,
                    30_000_000_000,
                    30_000,
                    memory(67_108_864, 30_000),
                    memory(120_586_240, 30_000),
                ),
                worker_observation(3_000_000_000, 30_000_000_000, 30_000, 2_097_152, 4_194_304),
                candidate_observation(7_250_000_000, 30_000_000_000, 30_000, 4_194_304, 8_388_608),
                orphan_observation(7_250_000_000, 30_000_000_000, 30_000, 3_145_728, 6_291_456),
            ],
        )
        .expect("fixture PIDs are unique");

        Self {
            outcomes: VecDeque::from([
                Ok(initial),
                Ok(partial),
                Ok(complete),
                Ok(next_partial),
                Err(FixtureSourceError::ScriptedFailure),
                Ok(recovery),
            ]),
        }
    }
}

impl ProcessSource for FixtureProcessSource {
    type Error = FixtureSourceError;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
        self.outcomes
            .pop_front()
            .unwrap_or(Err(FixtureSourceError::Exhausted))
    }
}

pub(crate) type FixtureMonitor = ProcessApplication<FixtureProcessSource>;

pub(crate) fn initialized_monitor() -> Result<FixtureMonitor, String> {
    let mut monitor = ProcessApplication::new(FixtureProcessSource::new());
    monitor.refresh().map_err(|error| error.to_string())?;
    monitor.refresh().map_err(|error| error.to_string())?;
    Ok(monitor)
}

#[cfg(test)]
mod tests {
    use super::initialized_monitor;
    use procorbit_core::{ParentResolution, ProcessRelationships, ProcessSnapshot};

    fn utilization(snapshot: &ProcessSnapshot, pid: u32) -> Option<f64> {
        snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == pid)?
            .cpu()
            .value()
            .map(|measurement| measurement.utilization().value())
    }

    #[test]
    fn controlled_fixture_distinguishes_exact_candidate_and_stale_parent_evidence() {
        let mut monitor = initialized_monitor().expect("initial fixture observations are valid");

        {
            let snapshot = monitor.state().snapshot().expect("initial snapshot exists");
            let root = snapshot
                .processes()
                .iter()
                .find(|process| process.identity().pid() == 4_200)
                .expect("fixture root is present")
                .identity();
            let worker = snapshot
                .processes()
                .iter()
                .find(|process| process.identity().pid() == 4_300)
                .expect("retained exact child is present")
                .identity();
            let candidate = snapshot
                .processes()
                .iter()
                .find(|process| process.identity().pid() == 4_400)
                .expect("PID-only candidate is present")
                .identity();
            let orphan = snapshot
                .processes()
                .iter()
                .find(|process| process.identity().pid() == 4_500)
                .expect("unresolved parent observation is present")
                .identity();
            let relationships = ProcessRelationships::new(snapshot);

            assert!(matches!(
                relationships.parent_of(root),
                Some(ParentResolution::NoParent)
            ));
            assert!(matches!(
                relationships.parent_of(worker),
                Some(ParentResolution::ChildNotObserved)
            ));
            assert!(matches!(
                relationships.parent_of(candidate),
                Some(ParentResolution::Candidate(parent)) if *parent == root
            ));
            assert!(matches!(
                relationships.parent_of(orphan),
                Some(ParentResolution::ParentNotFound(4_999))
            ));
            assert_eq!(
                relationships.cpu_aggregate(root).unwrap().process_count(),
                1,
                "stale children and PID-only candidates are not exact descendants"
            );
        }

        monitor
            .refresh()
            .expect("the complete scan restores all fixture rows");

        let snapshot = monitor
            .state()
            .snapshot()
            .expect("refreshed snapshot exists");
        let root = snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_200)
            .expect("fixture root is present")
            .identity();
        let worker = snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_300)
            .expect("exact child is present")
            .identity();
        let candidate = snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_400)
            .expect("PID-only candidate is present")
            .identity();
        let orphan = snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_500)
            .expect("unresolved parent observation is present")
            .identity();
        let relationships = ProcessRelationships::new(snapshot);

        assert!(matches!(
            relationships.parent_of(worker),
            Some(ParentResolution::Resolved(parent)) if *parent == root
        ));
        assert!(matches!(
            relationships.parent_of(candidate),
            Some(ParentResolution::Candidate(parent)) if *parent == root
        ));
        assert!(matches!(
            relationships.parent_of(orphan),
            Some(ParentResolution::ParentNotFound(4_999))
        ));
        assert_eq!(
            relationships.cpu_aggregate(root).unwrap().process_count(),
            2,
            "the exact child is included while the candidate remains outside the subtree"
        );

        monitor
            .refresh()
            .expect("the next partial scan omits child rows");
        let partial = monitor.state().snapshot().expect("partial snapshot exists");
        let root = partial
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_200)
            .expect("fixture root remains observed")
            .identity();
        let stale_orphan = partial
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_500)
            .expect("omitted orphan remains retained")
            .identity();
        let relationships = ProcessRelationships::new(partial);
        assert!(!partial.was_observed(stale_orphan.pid()));
        assert!(matches!(
            relationships.parent_of(stale_orphan),
            Some(ParentResolution::ChildNotObserved)
        ));
        assert_eq!(
            relationships.cpu_aggregate(root).unwrap().process_count(),
            1,
            "retained stale rows are excluded from exact descendant membership"
        );
    }

    #[test]
    fn controlled_refreshes_preserve_snapshot_and_cpu_baseline_across_failures() {
        let mut monitor = initialized_monitor().expect("initial fixture observations are valid");
        let initial = monitor.state().snapshot().expect("initial snapshot exists");
        assert_eq!(initial.sequence(), 2);
        assert!(!initial.is_complete());
        assert_eq!(utilization(initial, 4_200), Some(17.5));

        let complete = monitor
            .refresh()
            .expect("next fixture observation succeeds");
        assert_eq!(complete.sequence(), 3);
        assert!(complete.is_complete());
        assert_eq!(utilization(complete, 4_200), Some(17.5));

        let partial = monitor
            .refresh()
            .expect("partial fixture observation succeeds");
        assert_eq!(partial.sequence(), 4);
        assert!(!partial.is_complete());
        assert_eq!(partial.sampled_at_unix_ms(), 25_000);
        assert_eq!(utilization(partial, 4_200), Some(17.5));
        let retained_worker = partial
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 4_300)
            .expect("partial scan retains the unseen worker");
        assert!(!partial.was_observed(retained_worker.identity().pid()));

        let failed = monitor
            .refresh()
            .err()
            .expect("scripted source failure is returned");
        assert!(failed.to_string().contains("scripted source failure"));
        let after_failure = monitor
            .state()
            .snapshot()
            .expect("last snapshot remains available");
        assert_eq!(after_failure.sequence(), 4);
        assert_eq!(after_failure.sampled_at_unix_ms(), 25_000);
        assert_eq!(utilization(after_failure, 4_200), Some(17.5));

        let recovered = monitor
            .refresh()
            .expect("fixture recovers after the scripted failure");
        assert_eq!(recovered.sequence(), 5);
        assert!(recovered.is_complete());
        assert_eq!(recovered.sampled_at_unix_ms(), 30_000);
        assert_eq!(utilization(recovered, 4_200), Some(20.0));

        let exhausted = monitor
            .refresh()
            .err()
            .expect("exhaustion is returned, not replayed");
        assert!(exhausted.to_string().contains("fixture exhausted"));
        let after_exhaustion = monitor
            .state()
            .snapshot()
            .expect("last snapshot remains available");
        assert_eq!(after_exhaustion.sequence(), 5);
        assert_eq!(after_exhaustion.sampled_at_unix_ms(), 30_000);
    }
}
