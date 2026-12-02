use std::collections::VecDeque;
use std::convert::Infallible;

use procorbit_core::{
    ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, CpuPercent,
    CpuSamplingWindow, IdentityChangeReason, MemoryBytes, Metric, MetricStatus, MonotonicTimestamp,
    ParentResolution, PrivateMemoryKind, ProcessApplication, ProcessIdentity, ProcessObservation,
    ProcessRelationships, ProcessSample, ProcessScan, ProcessSource, ProcessTransition,
};

// Small identity values are synthetic FILETIME ticks; precision cases below
// use epoch-scale values to model the Windows wire representation.

struct FixtureSource(VecDeque<ProcessScan>);

impl ProcessSource for FixtureSource {
    type Error = Infallible;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
        Ok(self.0.pop_front().expect("fixture has the requested scan"))
    }
}

fn counter(value: u64, domain: u64, monotonic_ns: u64, logical_cpus: u32) -> CpuCounterSample {
    CpuCounterSample::new(
        value,
        CpuCounterUnit::nanoseconds(),
        MonotonicTimestamp::new(ClockDomainId::new(domain), monotonic_ns),
        CpuNormalizationBasis::new(logical_cpus).unwrap(),
    )
}

fn observation(
    pid: u32,
    started_at_filetime_ticks: Option<u64>,
    cpu: Metric<CpuCounterSample>,
) -> ProcessObservation {
    ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(pid, started_at_filetime_ticks),
        Some(format!("fixture-{pid}")),
        cpu,
        Metric::unknown(MetricStatus::NotSampled),
    )
}

fn measured_observation(
    pid: u32,
    started_at_filetime_ticks: Option<u64>,
    cpu_value: u64,
    mono_ns: u64,
    wall_ms: u64,
) -> ProcessObservation {
    observation(
        pid,
        started_at_filetime_ticks,
        Metric::measured(counter(cpu_value, 1, mono_ns, 2), wall_ms),
    )
}

fn scan(wall_ms: u64, complete: bool, rows: Vec<ProcessObservation>) -> ProcessScan {
    ProcessScan::new(wall_ms, complete, rows).unwrap()
}

fn application(scans: Vec<ProcessScan>) -> ProcessApplication<FixtureSource> {
    ProcessApplication::new(FixtureSource(VecDeque::from(scans)))
}

#[test]
fn cpu_uses_cumulative_counter_monotonic_window_and_host_basis() {
    let mut app = application(vec![
        scan(
            5_000,
            true,
            vec![measured_observation(
                7,
                Some(70),
                2_000_000_000,
                2_000_000_000,
                5_000,
            )],
        ),
        scan(
            4_000,
            true,
            vec![measured_observation(
                7,
                Some(70),
                4_000_000_000,
                3_000_000_000,
                4_000,
            )],
        ),
    ]);

    let first = app.refresh().unwrap();
    assert_eq!(
        first.processes()[0].cpu().status(),
        Some(MetricStatus::WaitingForSecondSample)
    );

    let second = app.refresh().unwrap();
    let cpu = second.processes()[0].cpu();
    let measurement = cpu.value().unwrap();
    assert_eq!(measurement.utilization(), CpuPercent::new(100.0).unwrap());
    assert_eq!(cpu.sampled_at_unix_ms(), Some(4_000));
    assert_eq!(
        measurement.window(),
        CpuSamplingWindow::new(ClockDomainId::new(1), 2_000_000_000, 3_000_000_000).unwrap()
    );
}

#[test]
fn zero_delta_is_measured_zero_and_invalid_baselines_recover() {
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![measured_observation(8, Some(80), 9_000, 1_000, 1_000)],
        ),
        scan(
            2_000,
            true,
            vec![measured_observation(8, Some(80), 9_000, 2_000, 2_000)],
        ),
        scan(
            3_000,
            true,
            vec![measured_observation(8, Some(80), 1_000, 3_000, 3_000)],
        ),
        scan(
            4_000,
            true,
            vec![measured_observation(8, Some(80), 2_000, 4_000, 4_000)],
        ),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .unwrap()
            .utilization(),
        CpuPercent::new(0.0).unwrap()
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::CounterReset)
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .unwrap()
            .utilization(),
        CpuPercent::new(50.0).unwrap()
    );
}

#[test]
fn clock_domain_and_normalization_changes_require_fresh_baselines() {
    let mut app = application(vec![
        scan(
            1,
            true,
            vec![observation(
                9,
                Some(90),
                Metric::measured(counter(10, 1, 10, 2), 1),
            )],
        ),
        scan(
            2,
            true,
            vec![observation(
                9,
                Some(90),
                Metric::measured(counter(20, 2, 20, 2), 2),
            )],
        ),
        scan(
            3,
            true,
            vec![observation(
                9,
                Some(90),
                Metric::measured(counter(30, 2, 30, 4), 3),
            )],
        ),
        scan(
            4,
            true,
            vec![observation(
                9,
                Some(90),
                Metric::measured(counter(40, 2, 40, 4), 4),
            )],
        ),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::ClockDomainChanged)
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::NormalizationBasisChanged)
    );
    assert!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .is_some()
    );
}

#[test]
fn equal_monotonic_time_and_counter_unit_changes_are_not_measured() {
    let mut app = application(vec![
        scan(
            1,
            true,
            vec![observation(
                91,
                Some(910),
                Metric::measured(counter(10, 1, 1_000, 2), 1),
            )],
        ),
        scan(
            2,
            true,
            vec![observation(
                91,
                Some(910),
                Metric::measured(counter(20, 1, 1_000, 2), 2),
            )],
        ),
        scan(
            3,
            true,
            vec![observation(
                91,
                Some(910),
                Metric::measured(
                    CpuCounterSample::new(
                        30,
                        CpuCounterUnit::hundred_nanoseconds(),
                        MonotonicTimestamp::new(ClockDomainId::new(1), 2_000),
                        CpuNormalizationBasis::new(2).unwrap(),
                    ),
                    3,
                ),
            )],
        ),
        scan(
            4,
            true,
            vec![observation(
                91,
                Some(910),
                Metric::measured(
                    CpuCounterSample::new(
                        10_000_030,
                        CpuCounterUnit::hundred_nanoseconds(),
                        MonotonicTimestamp::new(ClockDomainId::new(1), 1_000_002_000),
                        CpuNormalizationBasis::new(2).unwrap(),
                    ),
                    4,
                ),
            )],
        ),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::InvalidSamplingInterval)
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::CpuCounterUnitChanged)
    );
    assert!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .is_some()
    );
}

#[test]
fn regressing_monotonic_observation_does_not_discard_the_last_valid_baseline() {
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![measured_observation(92, Some(920), 0, 1_000_000_000, 1_000)],
        ),
        scan(
            2_000,
            true,
            vec![measured_observation(
                92,
                Some(920),
                1_000_000_000,
                500_000_000,
                2_000,
            )],
        ),
        scan(
            3_000,
            true,
            vec![measured_observation(
                92,
                Some(920),
                2_000_000_000,
                2_000_000_000,
                3_000,
            )],
        ),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::InvalidSamplingInterval)
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .unwrap()
            .utilization(),
        CpuPercent::new(100.0).unwrap(),
        "the next valid window includes CPU time since the last valid baseline"
    );
}

#[test]
fn stale_counter_baseline_is_replaced_without_inventing_utilization() {
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![measured_observation(10, Some(100), 10, 1, 1_000)],
        ),
        scan(
            40_000,
            true,
            vec![measured_observation(
                10,
                Some(100),
                20,
                30_000_000_002,
                40_000,
            )],
        ),
        scan(
            41_000,
            true,
            vec![measured_observation(
                10,
                Some(100),
                1_000_000_020,
                31_000_000_002,
                41_000,
            )],
        ),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::WaitingForFreshBaseline)
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .unwrap()
            .utilization(),
        CpuPercent::new(50.0).unwrap()
    );
}

#[test]
fn partial_retention_does_not_refresh_cpu_baseline_and_reobservation_uses_raw_delta() {
    let root = ProcessIdentity::from_filetime_ticks(15, Some(150));
    let child = ProcessIdentity::from_filetime_ticks(16, Some(160));
    let initial_root = measured_observation(15, Some(150), 0, 1_000_000_000, 1_000);
    let initial_child = measured_observation(16, Some(160), 0, 1_000_000_000, 1_000)
        .with_parent_identity(Some(root));
    let partial_root = measured_observation(15, Some(150), 100_000_000, 2_000_000_000, 2_000);
    let current_root = measured_observation(15, Some(150), 200_000_000, 3_000_000_000, 3_000);
    let current_child = measured_observation(16, Some(160), 2_000_000_000, 3_000_000_000, 3_000)
        .with_parent_identity(Some(root));
    let mut app = application(vec![
        scan(1_000, true, vec![initial_root, initial_child]),
        scan(2_000, false, vec![partial_root]),
        scan(3_000, true, vec![current_root, current_child]),
    ]);

    app.refresh().unwrap();
    let partial = app.refresh().unwrap();
    assert!(!partial.was_observed(child.pid()));
    let partial_group = ProcessRelationships::new(partial)
        .cpu_aggregate(root)
        .unwrap();
    assert_eq!(partial_group.process_count(), 1);
    assert_eq!(partial_group.measured_process_count(), 1);

    let reobserved = app.refresh().unwrap();
    assert!(reobserved.was_observed(child.pid()));
    let child_row = reobserved
        .processes()
        .iter()
        .find(|row| row.identity() == child)
        .unwrap();
    let measurement = child_row.cpu().value().unwrap();
    assert_eq!(measurement.utilization(), CpuPercent::new(50.0).unwrap());
    assert_eq!(measurement.window().start_ns(), 1_000_000_000);
    assert_eq!(measurement.window().end_ns(), 3_000_000_000);
}

#[test]
fn pid_match_is_a_tentative_parent_candidate_and_not_a_group_edge() {
    let parent = measured_observation(20, Some(200), 0, 1_000, 1_000);
    let child = measured_observation(21, Some(210), 0, 1_000, 1_000).with_parent_pid(Some(20));
    let next_parent = measured_observation(20, Some(200), 1_000_000_000, 2_000_000_000, 2_000);
    let next_child = measured_observation(21, Some(210), 1_000_000_000, 2_000_000_000, 2_000)
        .with_parent_pid(Some(20));
    let mut app = application(vec![
        scan(1_000, true, vec![parent, child]),
        scan(2_000, true, vec![next_parent, next_child]),
    ]);

    app.refresh().unwrap();
    let snapshot = app.refresh().unwrap();
    let root = ProcessIdentity::from_filetime_ticks(20, Some(200));
    let child = ProcessIdentity::from_filetime_ticks(21, Some(210));
    let relationships = ProcessRelationships::new(snapshot);

    assert_eq!(
        relationships.parent_of(child),
        Some(&ParentResolution::Candidate(root))
    );
    assert_eq!(
        relationships.cpu_aggregate(root).unwrap().process_count(),
        1
    );
    assert!(
        !relationships
            .cpu_aggregate(root)
            .unwrap()
            .membership_complete()
    );
}

#[test]
fn retained_parent_pid_rows_are_stale_and_cannot_form_candidates() {
    let parent = observation(22, Some(220), Metric::unknown(MetricStatus::NotSampled));
    let initial_child = observation(23, Some(230), Metric::unknown(MetricStatus::NotSampled))
        .with_parent_pid(Some(22));
    let current_child = observation(23, Some(230), Metric::unknown(MetricStatus::NotSampled))
        .with_parent_pid(Some(22));
    let mut app = application(vec![
        scan(1_000, true, vec![parent, initial_child]),
        scan(2_000, false, vec![current_child]),
    ]);

    app.refresh().unwrap();
    let partial = app.refresh().unwrap();
    assert!(!partial.was_observed(22));
    assert_eq!(
        ProcessRelationships::new(partial)
            .parent_of(ProcessIdentity::from_filetime_ticks(23, Some(230))),
        Some(&ParentResolution::ParentNotObserved(22))
    );
}

#[test]
fn exact_windows_are_aggregated_separately_and_report_group_coverage() {
    let root = ProcessIdentity::from_filetime_ticks(30, Some(300));
    let exact_child = ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(31, Some(310)),
        Some("child".to_owned()),
        Metric::measured(counter(1_000_000_000, 1, 2_000_000_000, 2), 2_500),
        Metric::unknown(MetricStatus::NotSampled),
    )
    .with_parent_identity(Some(root));
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![
                measured_observation(30, Some(300), 0, 1_000_000_000, 1_000),
                ProcessObservation::new(
                    ProcessIdentity::from_filetime_ticks(31, Some(310)),
                    Some("child".to_owned()),
                    Metric::measured(counter(0, 1, 1_000_000_000, 2), 1_000),
                    Metric::unknown(MetricStatus::NotSampled),
                )
                .with_parent_identity(Some(root)),
            ],
        ),
        scan(
            2_500,
            true,
            vec![
                measured_observation(30, Some(300), 1_000_000_000, 2_000_000_000, 2_500),
                exact_child,
            ],
        ),
    ]);

    app.refresh().unwrap();
    let snapshot = app.refresh().unwrap();
    let aggregate = ProcessRelationships::new(snapshot)
        .cpu_aggregate(root)
        .unwrap();
    assert_eq!(aggregate.observed_member_count(), 2);
    assert_eq!(aggregate.measured_process_count(), 2);
    assert_eq!(aggregate.buckets().len(), 1);
    assert_eq!(aggregate.buckets()[0].process_count(), 2);
    assert_eq!(aggregate.buckets()[0].group_member_count(), 2);
    assert_eq!(
        aggregate.buckets()[0].oldest_wall_sampled_at_unix_ms(),
        Some(2_500)
    );
    assert_eq!(aggregate.buckets()[0].sum().unwrap().value(), 100.0);
}

#[test]
fn private_memory_semantics_stay_distinct_and_unknown_members_are_not_zero() {
    let root = ProcessIdentity::from_filetime_ticks(40, Some(400));
    let first = ProcessObservation::new(
        root,
        Some("root".to_owned()),
        Metric::unknown(MetricStatus::Unavailable),
        Metric::measured(MemoryBytes::new(100), 1_000),
    )
    .with_private_working_set(Metric::measured(MemoryBytes::new(0), 1_000))
    .with_private_commit(Metric::unknown(MetricStatus::AccessDenied));
    let second = ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(41, Some(410)),
        Some("child".to_owned()),
        Metric::unknown(MetricStatus::Unavailable),
        Metric::measured(MemoryBytes::new(200), 1_000),
    )
    .with_parent_identity(Some(root))
    .with_private_working_set(Metric::unknown_at(MetricStatus::Unavailable, 2_000))
    .with_private_commit(Metric::measured(MemoryBytes::new(70), 1_000));
    let mut app = application(vec![scan(2_000, true, vec![first, second])]);

    let snapshot = app.refresh().unwrap();
    assert_eq!(
        snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == 41)
            .unwrap()
            .memory_private_working_set()
            .sampled_at_unix_ms(),
        Some(2_000),
        "the failed read timestamp stays on the unknown process metric"
    );
    let relationships = ProcessRelationships::new(snapshot);
    let working_set = relationships
        .private_memory_aggregate(root, PrivateMemoryKind::WorkingSet)
        .unwrap();
    assert_eq!(working_set.known_sum(), Some(MemoryBytes::new(0)));
    assert_eq!(working_set.observed_member_count(), 2);
    assert_eq!(working_set.measured_member_count(), 1);
    assert_eq!(working_set.unknown_count(MetricStatus::Unavailable), 1);
    assert_eq!(working_set.oldest_sampled_at_unix_ms(), Some(1_000));
    assert_eq!(working_set.newest_sampled_at_unix_ms(), Some(1_000));
    assert!(!working_set.coverage_complete());

    let private_commit = relationships
        .private_memory_aggregate(root, PrivateMemoryKind::Commit)
        .unwrap();
    assert_eq!(private_commit.known_sum(), Some(MemoryBytes::new(70)));
    assert_eq!(private_commit.measured_member_count(), 1);
    assert_eq!(private_commit.unknown_count(MetricStatus::AccessDenied), 1);
}

#[test]
fn retained_memory_rows_are_not_fresh_aggregate_contributions() {
    let root = ProcessIdentity::from_filetime_ticks(70, Some(700));
    let child = ProcessIdentity::from_filetime_ticks(71, Some(710));
    let initial_root = ProcessObservation::new(
        root,
        Some("root".to_owned()),
        Metric::unknown(MetricStatus::NotSampled),
        Metric::measured(MemoryBytes::new(500), 1_000),
    )
    .with_parent_identity(None)
    .with_private_commit(Metric::measured(MemoryBytes::new(100), 1_000));
    let initial_child = ProcessObservation::new(
        child,
        Some("child".to_owned()),
        Metric::unknown(MetricStatus::NotSampled),
        Metric::measured(MemoryBytes::new(900), 1_000),
    )
    .with_parent_identity(Some(root))
    .with_private_commit(Metric::measured(MemoryBytes::new(800), 1_000));
    let current_root = ProcessObservation::new(
        root,
        Some("root".to_owned()),
        Metric::unknown(MetricStatus::NotSampled),
        Metric::measured(MemoryBytes::new(600), 2_000),
    )
    .with_parent_identity(None)
    .with_private_commit(Metric::measured(MemoryBytes::new(200), 2_000));
    let mut app = application(vec![
        scan(1_000, true, vec![initial_root, initial_child]),
        scan(2_000, false, vec![current_root]),
    ]);

    app.refresh().unwrap();
    let partial = app.refresh().unwrap();
    let aggregate = ProcessRelationships::new(partial)
        .private_memory_aggregate(root, PrivateMemoryKind::Commit)
        .unwrap();
    assert_eq!(aggregate.member_count(), 1);
    assert_eq!(aggregate.observed_member_count(), 1);
    assert_eq!(aggregate.measured_member_count(), 1);
    assert_eq!(aggregate.known_sum(), Some(MemoryBytes::new(200)));
    assert!(!aggregate.coverage_complete());
    assert_eq!(aggregate.newest_sampled_at_unix_ms(), Some(2_000));
}

#[test]
fn unverified_process_lifetimes_do_not_produce_cpu_measurements() {
    let mut app = application(vec![
        scan(1, true, vec![measured_observation(50, None, 10, 1, 1)]),
        scan(2, true, vec![measured_observation(50, None, 20, 2, 2)]),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::IdentityUnverified)
    );
}

#[test]
fn creation_ticks_in_the_same_millisecond_are_distinct_process_lifetimes() {
    const FILETIME_UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
    const FIRST_CREATION_TICKS: u64 = 133_485_408_000_000_001;
    const SECOND_CREATION_TICKS: u64 = 133_485_408_000_000_002;

    let first_millisecond = (FIRST_CREATION_TICKS - FILETIME_UNIX_EPOCH_TICKS) / 10_000;
    let second_millisecond = (SECOND_CREATION_TICKS - FILETIME_UNIX_EPOCH_TICKS) / 10_000;
    assert_eq!(first_millisecond, second_millisecond);

    assert_ne!(
        ProcessIdentity::from_filetime_ticks(52, Some(FIRST_CREATION_TICKS)),
        ProcessIdentity::from_filetime_ticks(52, Some(SECOND_CREATION_TICKS)),
        "same-PID creation times in one display millisecond must retain distinct identities"
    );
    assert_eq!(
        ProcessIdentity::from_filetime_ticks(52, Some(FIRST_CREATION_TICKS)).started_at_unix_ms(),
        Some(first_millisecond)
    );
    assert_eq!(
        ProcessIdentity::from_filetime_ticks(52, Some(SECOND_CREATION_TICKS)).started_at_unix_ms(),
        Some(first_millisecond)
    );
}

#[test]
fn zero_or_missing_creation_time_is_not_verified_identity_evidence() {
    assert!(!ProcessIdentity::from_filetime_ticks(54, None).is_verified());
    assert!(!ProcessIdentity::from_filetime_ticks(54, Some(0)).is_verified());
}

#[test]
fn pid_reuse_within_one_millisecond_starts_a_new_cpu_baseline() {
    const FILETIME_UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
    const FIRST_CREATION_TICKS: u64 = 133_485_408_000_000_001;
    const SECOND_CREATION_TICKS: u64 = 133_485_408_000_000_002;
    let first_millisecond = (FIRST_CREATION_TICKS - FILETIME_UNIX_EPOCH_TICKS) / 10_000;
    let second_millisecond = (SECOND_CREATION_TICKS - FILETIME_UNIX_EPOCH_TICKS) / 10_000;

    let mut app = application(vec![
        scan(
            first_millisecond,
            true,
            vec![measured_observation(
                53,
                Some(FIRST_CREATION_TICKS),
                0,
                1_000_000_000,
                first_millisecond,
            )],
        ),
        scan(
            second_millisecond,
            true,
            vec![measured_observation(
                53,
                Some(SECOND_CREATION_TICKS),
                1_000_000_000,
                2_000_000_000,
                second_millisecond,
            )],
        ),
        scan(
            second_millisecond + 1,
            true,
            vec![measured_observation(
                53,
                Some(SECOND_CREATION_TICKS),
                2_000_000_000,
                3_000_000_000,
                second_millisecond + 1,
            )],
        ),
    ]);

    app.refresh().unwrap();
    let replacement = app.refresh().unwrap();
    assert_eq!(
        replacement.processes()[0].cpu().status(),
        Some(MetricStatus::WaitingForSecondSample),
        "a replacement lifetime must not derive CPU from the prior PID lifetime"
    );
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::IdentityChanged {
            previous: ProcessIdentity::from_filetime_ticks(53, Some(FIRST_CREATION_TICKS)),
            current: ProcessIdentity::from_filetime_ticks(53, Some(SECOND_CREATION_TICKS)),
            reason: IdentityChangeReason::VerifiedPidReuse,
        }]
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .unwrap()
            .utilization(),
        CpuPercent::new(50.0).unwrap()
    );
}

#[test]
fn pid_reuse_starts_a_new_cpu_baseline_for_the_new_lifetime() {
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![measured_observation(51, Some(510), 0, 1_000_000_000, 1_000)],
        ),
        scan(
            2_000,
            true,
            vec![measured_observation(
                51,
                Some(520),
                1_000_000_000,
                2_000_000_000,
                2_000,
            )],
        ),
        scan(
            3_000,
            true,
            vec![measured_observation(
                51,
                Some(520),
                2_000_000_000,
                3_000_000_000,
                3_000,
            )],
        ),
    ]);

    app.refresh().unwrap();
    assert_eq!(
        app.refresh().unwrap().processes()[0].cpu().status(),
        Some(MetricStatus::WaitingForSecondSample)
    );
    assert_eq!(
        app.refresh().unwrap().processes()[0]
            .cpu()
            .value()
            .unwrap()
            .utilization(),
        CpuPercent::new(50.0).unwrap()
    );
}

#[test]
fn process_samples_expose_three_separate_memory_metrics() {
    let observation = ProcessObservation::new(
        ProcessIdentity::from_filetime_ticks(60, Some(600)),
        None,
        Metric::unknown(MetricStatus::Unavailable),
        Metric::measured(MemoryBytes::new(1), 1),
    )
    .with_private_working_set(Metric::measured(MemoryBytes::new(2), 1))
    .with_private_commit(Metric::measured(MemoryBytes::new(3), 1));
    let mut app = application(vec![scan(1, true, vec![observation])]);

    let row = &app.refresh().unwrap().processes()[0];
    assert_eq!(row.memory_rss().value(), Some(&MemoryBytes::new(1)));
    assert_eq!(
        row.memory_private_working_set().value(),
        Some(&MemoryBytes::new(2))
    );
    assert_eq!(
        row.memory_private_commit().value(),
        Some(&MemoryBytes::new(3))
    );
    let _: &ProcessSample = row;
}
