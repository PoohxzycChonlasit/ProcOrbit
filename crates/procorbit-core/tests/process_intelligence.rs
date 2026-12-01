use std::collections::VecDeque;
use std::convert::Infallible;

use procorbit_core::{
    ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, IdentityChangeReason,
    Metric, MetricStatus, MonotonicTimestamp, ParentEvidence, ParentResolution, ProcessApplication,
    ProcessIdentity, ProcessObservation, ProcessRelationships, ProcessScan, ProcessSnapshot,
    ProcessSource, ProcessTransition,
};

struct FixtureSource(VecDeque<ProcessScan>);

impl ProcessSource for FixtureSource {
    type Error = Infallible;

    fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
        Ok(self.0.pop_front().expect("fixture has another scan"))
    }
}

fn process(
    pid: u32,
    started_at: Option<u64>,
    parent_pid: Option<u32>,
    cpu: Metric<CpuCounterSample>,
) -> ProcessObservation {
    ProcessObservation::new(
        ProcessIdentity::new(pid, started_at),
        Some(format!("p{pid}")),
        cpu,
        Metric::unknown(MetricStatus::NotSampled),
    )
    .with_parent_pid(parent_pid)
}

fn process_with_parent_identity(
    pid: u32,
    started_at: Option<u64>,
    parent: ProcessIdentity,
    cpu: Metric<CpuCounterSample>,
) -> ProcessObservation {
    ProcessObservation::new(
        ProcessIdentity::new(pid, started_at),
        Some(format!("p{pid}")),
        cpu,
        Metric::unknown(MetricStatus::NotSampled),
    )
    .with_parent_identity(Some(parent))
}

fn unknown_cpu() -> Metric<CpuCounterSample> {
    Metric::unknown(MetricStatus::Unavailable)
}

fn counter_cpu(counter_ns: u64, monotonic_ns: u64, sampled_at: u64) -> Metric<CpuCounterSample> {
    Metric::measured(
        CpuCounterSample::new(
            counter_ns,
            CpuCounterUnit::nanoseconds(),
            MonotonicTimestamp::new(ClockDomainId::new(1), monotonic_ns),
            CpuNormalizationBasis::new(2).unwrap(),
        ),
        sampled_at,
    )
}

fn scan(sampled_at: u64, complete: bool, processes: Vec<ProcessObservation>) -> ProcessScan {
    ProcessScan::new(sampled_at, complete, processes).unwrap()
}

fn application(scans: Vec<ProcessScan>) -> ProcessApplication<FixtureSource> {
    ProcessApplication::new(FixtureSource(scans.into()))
}

fn next_snapshot(application: &mut ProcessApplication<FixtureSource>) -> ProcessSnapshot {
    application.refresh().unwrap().clone()
}

#[test]
fn lifecycle_distinguishes_first_observation_continuation_reuse_and_confirmed_absence() {
    let identity = ProcessIdentity::new(7, Some(70));
    let replacement = ProcessIdentity::new(7, Some(170));
    let mut app = application(vec![
        scan(1_000, true, vec![process(7, Some(70), None, unknown_cpu())]),
        scan(2_000, true, vec![process(7, Some(70), None, unknown_cpu())]),
        scan(
            3_000,
            true,
            vec![process(7, Some(170), None, unknown_cpu())],
        ),
        scan(4_000, true, vec![]),
    ]);

    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::Appeared(identity)]
    );
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::Continued(identity)]
    );
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::IdentityChanged {
            previous: identity,
            current: replacement,
            reason: IdentityChangeReason::VerifiedPidReuse,
        }]
    );
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::AbsentFromComplete(replacement)]
    );
}

#[test]
fn unverified_pid_change_is_not_reported_as_confirmed_reuse() {
    let previous = ProcessIdentity::new(8, None);
    let current = ProcessIdentity::new(8, Some(180));
    let mut app = application(vec![
        scan(1_000, true, vec![process(8, None, None, unknown_cpu())]),
        scan(
            2_000,
            true,
            vec![process(8, Some(180), None, unknown_cpu())],
        ),
    ]);
    next_snapshot(&mut app);
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::IdentityChanged {
            previous,
            current,
            reason: IdentityChangeReason::UnverifiedIdentityChange,
        }]
    );
}

#[test]
fn unverified_continuity_and_reobservation_after_partial_are_not_called_continued() {
    let identity = ProcessIdentity::new(8, None);
    let mut app = application(vec![
        scan(1_000, true, vec![process(8, None, None, unknown_cpu())]),
        scan(2_000, true, vec![process(8, None, None, unknown_cpu())]),
        scan(3_000, false, vec![]),
        scan(4_000, false, vec![process(8, None, None, unknown_cpu())]),
    ]);

    next_snapshot(&mut app);
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::ContinuityUnverified(identity)]
    );
    next_snapshot(&mut app);
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::ReobservedAfterPartial {
            identity,
            missed_scans: 1,
            lifetime_verified: false,
        }]
    );
}

#[test]
fn verified_lifetime_returning_after_partial_is_reobserved_not_continued() {
    let identity = ProcessIdentity::new(18, Some(180));
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![process(18, Some(180), None, unknown_cpu())],
        ),
        scan(2_000, false, vec![]),
        scan(
            3_000,
            false,
            vec![process(18, Some(180), None, unknown_cpu())],
        ),
    ]);

    next_snapshot(&mut app);
    next_snapshot(&mut app);
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::ReobservedAfterPartial {
            identity,
            missed_scans: 1,
            lifetime_verified: true,
        }]
    );
    assert!(app.state().snapshot().unwrap().was_observed(18));
}

#[test]
fn complete_absence_confirms_removal_after_a_partial_retention() {
    let identity = ProcessIdentity::new(9, Some(90));
    let mut app = application(vec![
        scan(1_000, true, vec![process(9, Some(90), None, unknown_cpu())]),
        scan(2_000, false, vec![]),
        scan(3_000, true, vec![]),
    ]);

    next_snapshot(&mut app);
    next_snapshot(&mut app);
    assert!(matches!(
        app.state().transitions(),
        [ProcessTransition::RetainedAfterPartial { identity: seen, .. }] if *seen == identity
    ));
    next_snapshot(&mut app);
    assert_eq!(
        app.state().transitions(),
        &[ProcessTransition::AbsentFromComplete(identity)]
    );
}

#[test]
fn partial_scan_retention_expires_after_one_missed_scan_and_stays_bounded_under_churn() {
    let mut app = application(vec![
        scan(1_000, true, vec![process(1, Some(10), None, unknown_cpu())]),
        scan(
            2_000,
            false,
            vec![process(2, Some(20), None, unknown_cpu())],
        ),
        scan(
            3_000,
            false,
            vec![process(3, Some(30), None, unknown_cpu())],
        ),
        scan(
            4_000,
            false,
            vec![process(4, Some(40), None, unknown_cpu())],
        ),
    ]);
    next_snapshot(&mut app);

    next_snapshot(&mut app);
    assert_eq!(app.state().snapshot().unwrap().processes().len(), 2);
    assert!(
        app.state()
            .transitions()
            .contains(&ProcessTransition::RetainedAfterPartial {
                identity: ProcessIdentity::new(1, Some(10)),
                consecutive_misses: 1,
            })
    );

    next_snapshot(&mut app);
    assert_eq!(app.state().snapshot().unwrap().processes().len(), 2);
    assert!(
        app.state()
            .transitions()
            .contains(&ProcessTransition::ExpiredAfterPartial(
                ProcessIdentity::new(1, Some(10))
            ))
    );

    next_snapshot(&mut app);
    assert_eq!(app.state().snapshot().unwrap().processes().len(), 2);
}

#[test]
fn sequence_uses_monotonic_cpu_time_and_preserves_regressing_wall_time() {
    let mut app = application(vec![
        scan(
            2_000,
            true,
            vec![process(
                1,
                Some(10),
                None,
                counter_cpu(0, 1_000_000_000, 1_900),
            )],
        ),
        scan(
            1_000,
            true,
            vec![process(
                1,
                Some(10),
                None,
                counter_cpu(100_000_000, 2_000_000_000, 1_500),
            )],
        ),
    ]);
    next_snapshot(&mut app);

    next_snapshot(&mut app);
    let current = app.state().snapshot().unwrap();
    assert_eq!(current.sequence(), 2);
    assert_eq!(current.sampled_at_unix_ms(), 1_000);
    assert_eq!(
        current.processes()[0].cpu().sampled_at_unix_ms(),
        Some(1_500)
    );
    assert_eq!(
        current.processes()[0]
            .cpu()
            .age_ms_at(current.sampled_at_unix_ms()),
        None,
        "a future wall timestamp after clock rollback is not reported as fresh"
    );
}

#[test]
fn parent_links_require_verified_lifetimes_and_non_reversed_creation_order() {
    let mut app = application(vec![scan(
        1_000,
        true,
        vec![
            process(10, Some(100), None, unknown_cpu()),
            process_with_parent_identity(
                11,
                Some(200),
                ProcessIdentity::new(10, Some(100)),
                unknown_cpu(),
            ),
            process_with_parent_identity(
                12,
                None,
                ProcessIdentity::new(10, Some(100)),
                unknown_cpu(),
            ),
            process_with_parent_identity(
                13,
                Some(90),
                ProcessIdentity::new(10, Some(100)),
                unknown_cpu(),
            ),
            process_with_parent_identity(
                14,
                Some(100),
                ProcessIdentity::new(10, Some(100)),
                unknown_cpu(),
            ),
        ],
    )]);
    let snapshot = next_snapshot(&mut app);
    let relationships = ProcessRelationships::new(&snapshot);

    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(11, Some(200))),
        Some(&ParentResolution::Resolved(ProcessIdentity::new(
            10,
            Some(100)
        )))
    );
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(10, Some(100))),
        Some(&ParentResolution::NoParent)
    );
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(12, None)),
        Some(&ParentResolution::ChildIdentityUnverified)
    );
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(13, Some(90))),
        Some(&ParentResolution::ParentStartedAfterChild(
            ProcessIdentity::new(10, Some(100))
        ))
    );
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(14, Some(100))),
        Some(&ParentResolution::ParentStartOrderAmbiguous(
            ProcessIdentity::new(10, Some(100))
        ))
    );
}

#[test]
fn pid_only_parent_evidence_never_becomes_exact_when_creation_order_is_ambiguous() {
    let parent = process(10, Some(100), None, unknown_cpu());
    let child = process(11, Some(100), Some(10), unknown_cpu());
    let mut app = application(vec![scan(1_000, true, vec![parent, child])]);
    let snapshot = next_snapshot(&mut app);
    let relationships = ProcessRelationships::new(&snapshot);

    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(11, Some(100))),
        Some(&ParentResolution::ParentStartOrderAmbiguous(
            ProcessIdentity::new(10, Some(100))
        ))
    );
}

#[test]
fn parent_pid_reuse_and_partial_absence_never_attach_to_an_unobserved_or_later_process() {
    let mut reused_app = application(vec![scan(
        1_000,
        true,
        vec![
            process(10, Some(300), None, unknown_cpu()),
            process_with_parent_identity(
                11,
                Some(200),
                ProcessIdentity::new(10, Some(100)),
                unknown_cpu(),
            ),
        ],
    )]);
    let reused = next_snapshot(&mut reused_app);
    let relationships = ProcessRelationships::new(&reused);
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(11, Some(200))),
        Some(&ParentResolution::ParentIdentityMismatch {
            expected: ProcessIdentity::new(10, Some(100)),
            observed: ProcessIdentity::new(10, Some(300)),
        })
    );

    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![
                process(20, Some(100), None, unknown_cpu()),
                process_with_parent_identity(
                    21,
                    Some(200),
                    ProcessIdentity::new(20, Some(100)),
                    unknown_cpu(),
                ),
            ],
        ),
        scan(
            2_000,
            false,
            vec![process_with_parent_identity(
                21,
                Some(200),
                ProcessIdentity::new(20, Some(100)),
                unknown_cpu(),
            )],
        ),
    ]);
    next_snapshot(&mut app);
    next_snapshot(&mut app);
    let current = app.state().snapshot().unwrap();
    let relationships = ProcessRelationships::new(current);
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(21, Some(200))),
        Some(&ParentResolution::ParentNotObserved(20))
    );
}

#[test]
fn retained_rows_are_excluded_from_relationships_and_cpu_contributions() {
    let root = ProcessIdentity::new(30, Some(300));
    let child = ProcessIdentity::new(31, Some(310));
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![
                process(30, Some(300), None, counter_cpu(0, 1_000_000_000, 900)),
                process_with_parent_identity(
                    31,
                    Some(310),
                    root,
                    counter_cpu(0, 1_000_000_000, 900),
                ),
            ],
        ),
        scan(
            2_000,
            false,
            vec![process(
                30,
                Some(300),
                None,
                counter_cpu(120_000_000, 2_000_000_000, 1_900),
            )],
        ),
    ]);
    next_snapshot(&mut app);
    let snapshot = next_snapshot(&mut app);
    assert!(!snapshot.was_observed(child.pid()));

    let relationships = ProcessRelationships::new(&snapshot);
    assert_eq!(
        relationships.parent_of(child),
        Some(&ParentResolution::ChildNotObserved)
    );
    let aggregate = relationships.cpu_aggregate(root).unwrap();
    assert_eq!(aggregate.process_count(), 1);
    assert_eq!(aggregate.measured_process_count(), 1);
    assert_eq!(aggregate.buckets().len(), 1);
    assert_eq!(aggregate.buckets()[0].sum().unwrap().value(), 6.0);
    assert!(!aggregate.scan_complete());
    assert!(!aggregate.membership_complete());
}

#[test]
fn self_parent_and_ambiguous_timestamp_cycles_are_rejected() {
    let mut app = application(vec![scan(
        1_000,
        true,
        vec![
            process(1, Some(10), Some(1), unknown_cpu()),
            process_with_parent_identity(
                2,
                Some(10),
                ProcessIdentity::new(3, Some(10)),
                unknown_cpu(),
            ),
            process_with_parent_identity(
                3,
                Some(10),
                ProcessIdentity::new(2, Some(10)),
                unknown_cpu(),
            ),
        ],
    )]);
    let snapshot = next_snapshot(&mut app);
    let relationships = ProcessRelationships::new(&snapshot);

    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(1, Some(10))),
        Some(&ParentResolution::SelfReference)
    );
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(2, Some(10))),
        Some(&ParentResolution::ParentStartOrderAmbiguous(
            ProcessIdentity::new(3, Some(10))
        ))
    );
    assert_eq!(
        relationships.parent_of(ProcessIdentity::new(3, Some(10))),
        Some(&ParentResolution::ParentStartOrderAmbiguous(
            ProcessIdentity::new(2, Some(10))
        ))
    );
}

#[test]
fn group_cpu_aggregates_only_identical_monotonic_windows_and_reports_coverage() {
    let root = ProcessIdentity::new(10, Some(100));
    let mut app = application(vec![
        scan(
            1_000,
            true,
            vec![
                process(10, Some(100), None, counter_cpu(0, 1_000_000_000, 1_000)),
                process_with_parent_identity(
                    11,
                    Some(200),
                    root,
                    counter_cpu(0, 1_000_000_000, 1_000),
                ),
                process_with_parent_identity(
                    12,
                    Some(300),
                    root,
                    Metric::unknown_at(MetricStatus::AccessDenied, 1_000),
                ),
                process_with_parent_identity(
                    13,
                    Some(400),
                    root,
                    counter_cpu(0, 500_000_000, 1_000),
                ),
                process(14, Some(500), None, counter_cpu(0, 1_000_000_000, 1_000)),
            ],
        ),
        scan(
            3_000,
            true,
            vec![
                process(
                    10,
                    Some(100),
                    None,
                    counter_cpu(100_000_000, 2_000_000_000, 2_500),
                ),
                process_with_parent_identity(
                    11,
                    Some(200),
                    root,
                    counter_cpu(210_000_000, 2_000_000_000, 2_500),
                ),
                process_with_parent_identity(
                    12,
                    Some(300),
                    root,
                    Metric::unknown_at(MetricStatus::AccessDenied, 2_500),
                ),
                process_with_parent_identity(
                    13,
                    Some(400),
                    root,
                    counter_cpu(140_000_000, 1_500_000_000, 2_500),
                ),
                process(
                    14,
                    Some(500),
                    None,
                    counter_cpu(1_000_000_000, 2_000_000_000, 2_500),
                ),
            ],
        ),
    ]);
    next_snapshot(&mut app);
    let snapshot = next_snapshot(&mut app);
    let relationships = ProcessRelationships::new(&snapshot);
    let aggregate = relationships.cpu_aggregate(root).unwrap();

    assert_eq!(aggregate.process_count(), 4);
    assert_eq!(aggregate.observed_member_count(), 4);
    assert_eq!(aggregate.measured_process_count(), 3);
    assert_eq!(aggregate.unknown_count(MetricStatus::AccessDenied), 1);
    assert!(aggregate.scan_complete());
    assert!(aggregate.membership_complete());
    assert_eq!(aggregate.observed_process_count(), 4);
    assert_eq!(aggregate.unresolved_relationship_count(), 0);
    assert_eq!(aggregate.buckets().len(), 2);
    assert_eq!(aggregate.buckets()[0].window().start_ns(), 500_000_000);
    assert_eq!(aggregate.buckets()[0].process_count(), 1);
    assert_eq!(aggregate.buckets()[0].group_member_count(), 4);
    assert!((aggregate.buckets()[0].sum().unwrap().value() - 7.0).abs() < 1e-12);
    assert_eq!(aggregate.buckets()[1].window().start_ns(), 1_000_000_000);
    assert_eq!(aggregate.buckets()[1].process_count(), 2);
    assert_eq!(aggregate.buckets()[1].group_member_count(), 4);
    assert_eq!(
        aggregate.buckets()[1].oldest_wall_sampled_at_unix_ms(),
        Some(2_500)
    );
    assert_eq!(
        aggregate.buckets()[1].newest_wall_sampled_at_unix_ms(),
        Some(2_500)
    );
    assert_eq!(aggregate.buckets()[1].sum().unwrap().value(), 15.5);
}

#[test]
fn partial_group_aggregation_exposes_incomplete_scan_and_unknown_metric_statuses() {
    let root = ProcessIdentity::new(1, Some(10));
    let child = ProcessIdentity::new(2, Some(20));
    let mut app = application(vec![
        scan(
            2_000,
            true,
            vec![
                process(1, Some(10), None, counter_cpu(0, 1_000_000_000, 1_000)),
                process_with_parent_identity(
                    2,
                    Some(20),
                    root,
                    Metric::unknown_at(MetricStatus::AccessDenied, 1_000),
                ),
            ],
        ),
        scan(
            3_000,
            false,
            vec![
                process(
                    1,
                    Some(10),
                    None,
                    counter_cpu(100_000_000, 2_000_000_000, 2_500),
                ),
                process_with_parent_identity(
                    2,
                    Some(20),
                    root,
                    Metric::unknown_at(MetricStatus::AccessDenied, 2_500),
                ),
            ],
        ),
    ]);
    next_snapshot(&mut app);
    let snapshot = next_snapshot(&mut app);
    let relationships = ProcessRelationships::new(&snapshot);
    let aggregate = relationships.cpu_aggregate(root).unwrap();

    assert_eq!(aggregate.process_count(), 2);
    assert_eq!(aggregate.measured_process_count(), 1);
    assert_eq!(aggregate.unknown_count(MetricStatus::AccessDenied), 1);
    assert!(!aggregate.scan_complete());
    assert!(!aggregate.membership_complete());
    assert_eq!(aggregate.unresolved_relationship_count(), 0);
    assert_eq!(aggregate.buckets()[0].process_count(), 1);
    assert_eq!(
        relationships.parent_of(child),
        Some(&ParentResolution::Resolved(root))
    );
}

#[test]
fn missing_parent_evidence_keeps_group_membership_incomplete() {
    let root = ProcessObservation::new(
        ProcessIdentity::new(1, Some(10)),
        Some("root".to_owned()),
        counter_cpu(0, 1_000_000_000, 1_000),
        Metric::unknown(MetricStatus::NotSampled),
    );
    assert_eq!(root.parent_evidence(), ParentEvidence::Unknown);
    let mut app = application(vec![scan(1_000, true, vec![root])]);
    let snapshot = next_snapshot(&mut app);
    let relationships = ProcessRelationships::new(&snapshot);
    let aggregate = relationships
        .cpu_aggregate(ProcessIdentity::new(1, Some(10)))
        .unwrap();

    assert!(aggregate.scan_complete());
    assert!(!aggregate.membership_complete());
    assert_eq!(aggregate.unresolved_relationship_count(), 1);
    assert_eq!(aggregate.process_count(), 1);
    assert!(
        relationships
            .cpu_aggregate(ProcessIdentity::new(1, None))
            .is_none()
    );

    let unverified_root = process(2, None, None, counter_cpu(0, 1_000_000_000, 1_000));
    let mut unverified_app = application(vec![scan(1_000, true, vec![unverified_root])]);
    let unverified_snapshot = next_snapshot(&mut unverified_app);
    let unverified_relationships = ProcessRelationships::new(&unverified_snapshot);
    assert!(
        unverified_relationships
            .cpu_aggregate(ProcessIdentity::new(2, None))
            .is_none()
    );
}

#[test]
fn unknown_memory_is_not_coerced_during_state_reconciliation() {
    let sample = ProcessObservation::new(
        ProcessIdentity::new(1, Some(10)),
        None,
        unknown_cpu(),
        Metric::unknown(MetricStatus::AccessDenied),
    );
    let mut app = application(vec![scan(1_000, true, vec![sample])]);
    next_snapshot(&mut app);
    assert_eq!(
        app.state().snapshot().unwrap().processes()[0]
            .memory_rss()
            .status(),
        Some(MetricStatus::AccessDenied)
    );
}
