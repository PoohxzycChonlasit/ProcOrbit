use std::collections::{BTreeMap, BTreeSet};

use crate::{
    Metric, MetricStatus, ProcessIdentity, ProcessSample, ProcessSnapshot,
    host_metrics::HostCpuBaseline, metrics::CpuBaseline, snapshot::ProcessSnapshotInput,
};

/// Why an identity changed while the PID remained the same.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IdentityChangeReason {
    /// Both observations have creation times and those times differ.
    VerifiedPidReuse,
    /// At least one observation lacked enough evidence to confirm PID reuse.
    UnverifiedIdentityChange,
}

/// A deterministic lifecycle change emitted by an accepted snapshot.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessTransition {
    /// No matching row was retained when this PID was observed. This does not
    /// assert process creation or first-ever observation by this state.
    Appeared(ProcessIdentity),
    /// The same verified lifetime appeared in consecutive accepted scans.
    Continued(ProcessIdentity),
    /// The same unverified PID appeared in consecutive accepted scans, but
    /// process-lifetime continuity cannot be established.
    ContinuityUnverified(ProcessIdentity),
    /// A retained row returned after one or more partial-scan omissions.
    ReobservedAfterPartial {
        identity: ProcessIdentity,
        missed_scans: u8,
        lifetime_verified: bool,
    },
    /// A PID now refers to a different identity.
    IdentityChanged {
        previous: ProcessIdentity,
        current: ProcessIdentity,
        reason: IdentityChangeReason,
    },
    /// The PID was absent from a complete scan.
    AbsentFromComplete(ProcessIdentity),
    /// An unseen row remains available after a partial scan, marked stale.
    RetainedAfterPartial {
        identity: ProcessIdentity,
        consecutive_misses: u8,
    },
    /// A row missed two consecutive partial scans and was evicted without
    /// claiming that the process exited.
    ExpiredAfterPartial(ProcessIdentity),
}

impl ProcessTransition {
    fn pid(self) -> u32 {
        match self {
            Self::Appeared(identity)
            | Self::Continued(identity)
            | Self::ContinuityUnverified(identity)
            | Self::AbsentFromComplete(identity)
            | Self::ExpiredAfterPartial(identity) => identity.pid(),
            Self::IdentityChanged { previous, .. } => previous.pid(),
            Self::RetainedAfterPartial { identity, .. } => identity.pid(),
            Self::ReobservedAfterPartial { identity, .. } => identity.pid(),
        }
    }
}

/// Current in-memory view of process state. Only `ProcessApplication` may
/// mutate it, using raw scan input rather than an already reconciled snapshot.
/// It owns sequence acceptance, lifecycle transitions, stale-row retention
/// and bounded partial reconciliation.
///
/// Reconciled snapshots are output-only and cannot be replayed into state:
///
/// ```compile_fail
/// use procorbit_core::{ProcessSnapshot, ProcessState};
///
/// fn replay(state: &mut ProcessState, snapshot: ProcessSnapshot) {
///     state.apply(snapshot);
/// }
/// ```
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProcessState {
    latest: Option<ProcessSnapshot>,
    transitions: Vec<ProcessTransition>,
    partial_misses: BTreeMap<u32, u8>,
    cpu_baselines: BTreeMap<ProcessIdentity, CpuBaseline>,
    host_cpu_baseline: HostCpuBaseline,
}

impl ProcessState {
    /// Unseen rows survive one partial scan and expire after a second
    /// consecutive partial omission. This bounds retention to the current
    /// scan plus at most one prior scan's rows.
    pub const PARTIAL_RETENTION_SCANS: u8 = 1;

    pub const fn new() -> Self {
        Self {
            latest: None,
            transitions: Vec::new(),
            partial_misses: BTreeMap::new(),
            cpu_baselines: BTreeMap::new(),
            host_cpu_baseline: HostCpuBaseline::new(),
        }
    }

    /// Apply a raw source scan with a strictly newer application sequence.
    /// Reconciled output snapshots cannot be passed back as scan input.
    /// Sequence is the ordering authority; wall-clock timestamps may move
    /// backward and are preserved as supplied. Partial scans retain unseen
    /// rows once; complete scans remove them. A changed identity for an
    /// existing PID replaces it.
    pub(crate) fn apply(&mut self, input: ProcessSnapshotInput) -> bool {
        let sequence = input.sequence();
        let scan = input.scan();
        if self
            .latest
            .as_ref()
            .is_some_and(|current| sequence <= current.sequence())
        {
            return false;
        }

        let mut previous_by_pid = BTreeMap::new();
        if let Some(current) = self.latest.take() {
            previous_by_pid.extend(
                current
                    .processes()
                    .iter()
                    .cloned()
                    .map(|process| (process.identity().pid(), process)),
            );
        }

        let mut merged = BTreeMap::new();
        let mut observed_pids = BTreeSet::new();
        let mut transitions = Vec::new();

        for observation in scan.processes() {
            let identity = observation.identity();
            let pid = identity.pid();
            observed_pids.insert(pid);
            let missed_scans = self.partial_misses.remove(&pid).unwrap_or(0);

            if let Some(previous) = previous_by_pid.remove(&pid) {
                let previous_identity = previous.identity();
                if previous_identity == identity {
                    if missed_scans > 0 {
                        transitions.push(ProcessTransition::ReobservedAfterPartial {
                            identity,
                            missed_scans,
                            lifetime_verified: identity.is_verified(),
                        });
                    } else if identity.is_verified() {
                        transitions.push(ProcessTransition::Continued(identity));
                    } else {
                        transitions.push(ProcessTransition::ContinuityUnverified(identity));
                    }
                } else {
                    let reason = if previous_identity.is_verified() && identity.is_verified() {
                        IdentityChangeReason::VerifiedPidReuse
                    } else {
                        IdentityChangeReason::UnverifiedIdentityChange
                    };
                    transitions.push(ProcessTransition::IdentityChanged {
                        previous: previous_identity,
                        current: identity,
                        reason,
                    });
                }
            } else {
                transitions.push(ProcessTransition::Appeared(identity));
            }
            let cpu = match observation.cpu_counter() {
                Metric::Measured {
                    value,
                    sampled_at_unix_ms,
                } if identity.is_verified() => {
                    let metric = if let Some(baseline) = self.cpu_baselines.get(&identity).copied()
                    {
                        let metric = baseline.measure(*value, *sampled_at_unix_ms);
                        if baseline.should_replace(*value) {
                            self.cpu_baselines
                                .insert(identity, CpuBaseline::new(*value));
                        }
                        metric
                    } else {
                        self.cpu_baselines
                            .insert(identity, CpuBaseline::new(*value));
                        Metric::unknown_at(
                            MetricStatus::WaitingForSecondSample,
                            *sampled_at_unix_ms,
                        )
                    };
                    metric
                }
                Metric::Measured {
                    sampled_at_unix_ms, ..
                } => Metric::unknown_at(MetricStatus::IdentityUnverified, *sampled_at_unix_ms),
                Metric::Unknown {
                    status,
                    sampled_at_unix_ms: Some(sampled_at_unix_ms),
                } => Metric::unknown_at(*status, *sampled_at_unix_ms),
                Metric::Unknown {
                    status,
                    sampled_at_unix_ms: None,
                } => Metric::unknown(*status),
            };
            merged.insert(pid, ProcessSample::from_observation(observation, cpu));
        }

        for (pid, previous) in previous_by_pid {
            let identity = previous.identity();
            if scan.is_complete() {
                self.partial_misses.remove(&pid);
                transitions.push(ProcessTransition::AbsentFromComplete(identity));
            } else {
                let misses = self.partial_misses.get(&pid).copied().unwrap_or(0) + 1;
                if misses <= Self::PARTIAL_RETENTION_SCANS {
                    self.partial_misses.insert(pid, misses);
                    transitions.push(ProcessTransition::RetainedAfterPartial {
                        identity,
                        consecutive_misses: misses,
                    });
                    merged.insert(pid, previous);
                } else {
                    self.partial_misses.remove(&pid);
                    transitions.push(ProcessTransition::ExpiredAfterPartial(identity));
                }
            }
        }

        self.transitions = transitions;
        let retained_identities: BTreeSet<_> =
            merged.values().map(ProcessSample::identity).collect();
        self.cpu_baselines
            .retain(|identity, _| retained_identities.contains(identity));
        self.transitions.sort_by_key(|transition| transition.pid());
        let host_metrics = self.host_cpu_baseline.reconcile(scan.host_metrics());
        self.latest = Some(ProcessSnapshot::from_reconciled(
            sequence,
            scan.sampled_at_unix_ms(),
            scan.is_complete(),
            merged.into_values().collect(),
            observed_pids,
            host_metrics,
        ));
        true
    }

    pub fn snapshot(&self) -> Option<&ProcessSnapshot> {
        self.latest.as_ref()
    }

    /// Lifecycle changes from the most recently accepted sequence. A rejected
    /// duplicate or stale sequence leaves the prior transition set intact.
    pub fn transitions(&self) -> &[ProcessTransition] {
        &self.transitions
    }
}

#[cfg(test)]
mod tests {
    use super::{ProcessSnapshotInput, ProcessState};
    use crate::{
        ClockDomainId, CpuCounterSample, CpuCounterUnit, CpuNormalizationBasis, CpuPercent, Metric,
        MetricStatus, MonotonicTimestamp, ProcessIdentity, ProcessObservation, ProcessScan,
        ProcessSnapshot,
    };

    // Unit-only identity values are synthetic FILETIME ticks.

    fn snapshot(sequence: u64, cpu_counter: u64, monotonic_ns: u64) -> ProcessSnapshotInput {
        let process = ProcessObservation::new(
            ProcessIdentity::from_filetime_ticks(5, Some(50)),
            Some("worker.exe".to_owned()),
            Metric::measured(
                CpuCounterSample::new(
                    cpu_counter,
                    CpuCounterUnit::nanoseconds(),
                    MonotonicTimestamp::new(ClockDomainId::new(1), monotonic_ns),
                    CpuNormalizationBasis::new(2).unwrap(),
                ),
                sequence * 1_000,
            ),
            Metric::unknown(MetricStatus::Unavailable),
        );
        let scan = ProcessScan::new(sequence * 1_000, true, vec![process]).unwrap();
        ProcessSnapshot::from_scan(sequence, scan)
    }

    #[test]
    fn duplicate_and_out_of_order_sequences_are_rejected() {
        let mut state = ProcessState::new();
        assert!(state.apply(snapshot(2, 0, 1_000_000_000)));
        let accepted = state.snapshot().unwrap().clone();
        let transitions = state.transitions().to_vec();

        assert!(!state.apply(snapshot(2, 1_000_000_000, 2_000_000_000)));
        assert!(!state.apply(snapshot(1, 1_000_000_000, 2_000_000_000)));
        assert_eq!(state.snapshot(), Some(&accepted));
        assert_eq!(state.transitions(), transitions);

        assert!(state.apply(snapshot(3, 1_000_000_000, 2_000_000_000)));
        assert_eq!(
            state.snapshot().unwrap().processes()[0]
                .cpu()
                .value()
                .unwrap()
                .utilization(),
            CpuPercent::new(50.0).unwrap(),
            "rejected sequences must not advance the accepted CPU baseline"
        );
    }

    #[test]
    fn reconciled_snapshot_is_output_only_and_retained_rows_stay_stale() {
        let mut original = ProcessState::new();
        assert!(original.apply(snapshot(1, 0, 1_000_000_000)));
        let partial = ProcessScan::new(2_000, false, vec![]).unwrap();
        assert!(original.apply(ProcessSnapshot::from_scan(2, partial)));

        let reconciled = original.snapshot().unwrap().clone();
        assert!(!reconciled.was_observed(5));

        let _ = reconciled;

        // The apply function accepts the raw input type only. A reconciled
        // ProcessSnapshot has no conversion back to ProcessSnapshotInput.
        let apply: fn(&mut ProcessState, ProcessSnapshotInput) -> bool = ProcessState::apply;
        let _ = apply;
    }

    #[test]
    fn cpu_baselines_are_bounded_by_retained_process_lifetimes() {
        let mut state = ProcessState::new();
        for sequence in 1..=20 {
            let identity =
                ProcessIdentity::from_filetime_ticks(sequence as u32, Some(sequence * 100));
            let observation = ProcessObservation::new(
                identity,
                None,
                Metric::measured(
                    CpuCounterSample::new(
                        sequence,
                        CpuCounterUnit::nanoseconds(),
                        MonotonicTimestamp::new(ClockDomainId::new(1), sequence * 1_000_000_000),
                        CpuNormalizationBasis::new(2).unwrap(),
                    ),
                    sequence * 1_000,
                ),
                Metric::unknown(MetricStatus::NotSampled),
            );
            let scan = ProcessScan::new(sequence * 1_000, true, vec![observation]).unwrap();
            assert!(state.apply(ProcessSnapshot::from_scan(sequence, scan)));
            assert!(state.cpu_baselines.len() <= state.snapshot().unwrap().processes().len());
        }
    }
}
