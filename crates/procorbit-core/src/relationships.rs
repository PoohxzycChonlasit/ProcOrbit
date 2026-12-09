use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::{
    CpuNormalizationBasis, CpuPercent, CpuSamplingWindow, MemoryBytes, Metric, MetricStatus,
    ParentEvidence, ProcessIdentity, ProcessSnapshot,
};

/// Why an observed PID could not establish an exact parent relationship.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParentResolution {
    /// The sample did not carry parent PID evidence.
    NoEvidence,
    /// The source explicitly observed no parent process.
    NoParent,
    /// The child is a retained row from an earlier partial scan.
    ChildNotObserved,
    /// The child named itself as parent.
    SelfReference,
    /// No row with this parent PID exists in the reconciled snapshot.
    ParentNotFound(u32),
    /// A matching row is retained from an earlier partial scan, not observed
    /// alongside the child.
    ParentNotObserved(u32),
    /// Only a parent PID was supplied and no safe lifetime candidate exists.
    ParentIdentityUnavailable(u32),
    /// The child's creation time is unavailable.
    ChildIdentityUnverified,
    /// The parent's creation time is unavailable.
    ParentIdentityUnverified(ProcessIdentity),
    /// The parent FILETIME creation time is later than the child's.
    ParentStartedAfterChild(ProcessIdentity),
    /// Exact creation ticks are equal, so parent-before-child
    /// ordering cannot be established.
    ParentStartOrderAmbiguous(ProcessIdentity),
    /// The exact parent identity supplied by the source differs from the
    /// process currently observed with that PID.
    ParentIdentityMismatch {
        expected: ProcessIdentity,
        observed: ProcessIdentity,
    },
    /// A PID-only lookup and strict time ordering identify a plausible parent,
    /// but the source did not provide exact lifetime evidence. This candidate
    /// is never used for verified ancestry or resource attribution.
    Candidate(ProcessIdentity),
    /// The proposed edge would create a cycle in the observed parent graph.
    CycleRejected(ProcessIdentity),
    /// Both process lifetimes and their ordering support this exact parent link.
    Resolved(ProcessIdentity),
}

/// Parent relationships are resolved only from evidence in the current scan.
/// A PID match may yield a tentative candidate, while only exact lifetime
/// evidence creates edges used for subtree aggregation.
#[derive(Debug)]
pub struct ProcessRelationships<'snapshot> {
    snapshot: &'snapshot ProcessSnapshot,
    parents: BTreeMap<ProcessIdentity, ParentResolution>,
}

impl<'snapshot> ProcessRelationships<'snapshot> {
    pub fn new(snapshot: &'snapshot ProcessSnapshot) -> Self {
        let by_pid: BTreeMap<_, _> = snapshot
            .processes()
            .iter()
            .map(|process| (process.identity().pid(), process))
            .collect();
        let mut parents = BTreeMap::new();
        let mut candidate_edges = BTreeMap::new();

        for child in snapshot.processes() {
            let child_identity = child.identity();
            let resolution = if !snapshot.was_observed(child_identity.pid()) {
                ParentResolution::ChildNotObserved
            } else {
                match child.parent_evidence() {
                    ParentEvidence::Unknown => ParentResolution::NoEvidence,
                    ParentEvidence::NoParent => ParentResolution::NoParent,
                    ParentEvidence::Pid(parent_pid) => {
                        if parent_pid == child_identity.pid() {
                            ParentResolution::SelfReference
                        } else if let Some(parent) = by_pid.get(&parent_pid).copied() {
                            let parent_identity = parent.identity();
                            if !snapshot.was_observed(parent_pid) {
                                ParentResolution::ParentNotObserved(parent_pid)
                            } else if !child_identity.is_verified() {
                                ParentResolution::ChildIdentityUnverified
                            } else if !parent_identity.is_verified() {
                                ParentResolution::ParentIdentityUnavailable(parent_pid)
                            } else if parent_identity.started_at_filetime_ticks()
                                > child_identity.started_at_filetime_ticks()
                            {
                                ParentResolution::ParentStartedAfterChild(parent_identity)
                            } else if parent_identity.started_at_filetime_ticks()
                                == child_identity.started_at_filetime_ticks()
                            {
                                ParentResolution::ParentStartOrderAmbiguous(parent_identity)
                            } else {
                                candidate_edges.insert(child_identity, parent_identity);
                                ParentResolution::Candidate(parent_identity)
                            }
                        } else {
                            ParentResolution::ParentNotFound(parent_pid)
                        }
                    }
                    ParentEvidence::Identity(parent_identity) => {
                        let parent_pid = parent_identity.pid();
                        if parent_pid == child_identity.pid() {
                            ParentResolution::SelfReference
                        } else if !child_identity.is_verified() {
                            ParentResolution::ChildIdentityUnverified
                        } else if !parent_identity.is_verified() {
                            ParentResolution::ParentIdentityUnverified(parent_identity)
                        } else if let Some(parent) = by_pid.get(&parent_pid).copied() {
                            let observed_identity = parent.identity();
                            if !snapshot.was_observed(parent_pid) {
                                ParentResolution::ParentNotObserved(parent_pid)
                            } else if observed_identity != parent_identity {
                                ParentResolution::ParentIdentityMismatch {
                                    expected: parent_identity,
                                    observed: observed_identity,
                                }
                            } else if parent_identity.started_at_filetime_ticks()
                                > child_identity.started_at_filetime_ticks()
                            {
                                ParentResolution::ParentStartedAfterChild(parent_identity)
                            } else if parent_identity.started_at_filetime_ticks()
                                == child_identity.started_at_filetime_ticks()
                            {
                                ParentResolution::ParentStartOrderAmbiguous(parent_identity)
                            } else {
                                candidate_edges.insert(child_identity, parent_identity);
                                ParentResolution::Resolved(parent_identity)
                            }
                        } else {
                            ParentResolution::ParentNotFound(parent_pid)
                        }
                    }
                }
            };
            parents.insert(child_identity, resolution);
        }

        for child in cycle_members(&candidate_edges) {
            if let Some(parent) = candidate_edges.get(&child).copied() {
                parents.insert(child, ParentResolution::CycleRejected(parent));
            }
        }

        Self { snapshot, parents }
    }

    pub fn parent_of(&self, child: ProcessIdentity) -> Option<&ParentResolution> {
        self.parents.get(&child)
    }

    /// Sum CPU values only when every member in a bucket has the exact same
    /// monotonic window and logical-CPU normalization basis. Wall timestamps
    /// are preserved on each metric but do not establish compatible windows.
    /// RSS is not aggregated because shared pages make its sum an invalid
    /// estimate of unique physical memory.
    pub fn cpu_aggregate(&self, root: ProcessIdentity) -> Option<CpuAggregate> {
        let members = self.exact_subtree_members(root)?;
        let mut buckets: BTreeMap<(CpuSamplingWindow, CpuNormalizationBasis), BucketAccumulator> =
            BTreeMap::new();
        let mut unknown_counts = BTreeMap::new();
        let mut measured_process_count = 0;

        for process in self
            .snapshot
            .processes()
            .iter()
            .filter(|process| members.contains(&process.identity()))
        {
            match process.cpu() {
                Metric::Measured {
                    value,
                    sampled_at_unix_ms,
                } => {
                    measured_process_count += 1;
                    buckets
                        .entry((value.window(), value.normalization()))
                        .or_default()
                        .add(value.utilization().value(), *sampled_at_unix_ms);
                }
                Metric::Unknown { status, .. } => {
                    *unknown_counts.entry(*status).or_insert(0) += 1;
                }
            }
        }

        let buckets = buckets
            .into_iter()
            .map(|((window, normalization), bucket)| CpuSampleBucket {
                window,
                normalization,
                process_count: bucket.process_count,
                group_member_count: members.len(),
                sum: if bucket.overflowed {
                    None
                } else {
                    CpuPercent::new(bucket.sum).ok()
                },
                overflowed: bucket.overflowed,
                oldest_wall_sampled_at_unix_ms: bucket.oldest_wall_sampled_at_unix_ms,
                newest_wall_sampled_at_unix_ms: bucket.newest_wall_sampled_at_unix_ms,
            })
            .collect();
        let unresolved_relationship_count = self.unresolved_relationship_count();

        Some(CpuAggregate {
            process_count: members.len(),
            observed_member_count: members.len(),
            measured_process_count,
            unknown_counts,
            buckets,
            scan_complete: self.snapshot.is_complete(),
            unresolved_relationship_count,
            membership_complete: self.snapshot.is_complete() && unresolved_relationship_count == 0,
        })
    }

    /// Aggregate one private memory semantic over currently observed members
    /// in the exact-identity subtree. Known values remain an explicitly named
    /// subtotal; unknown members are counted, never treated as zero. Sample
    /// timestamps are retained as a range so time skew remains visible.
    pub fn private_memory_aggregate(
        &self,
        root: ProcessIdentity,
        kind: PrivateMemoryKind,
    ) -> Option<PrivateMemoryAggregate> {
        let members = self.exact_subtree_members(root)?;
        let mut known_sum = 0_u64;
        let mut measured_member_count = 0;
        let mut unknown_counts = BTreeMap::new();
        let mut oldest_sampled_at_unix_ms = None;
        let mut newest_sampled_at_unix_ms = None;
        let mut overflowed = false;

        for process in self
            .snapshot
            .processes()
            .iter()
            .filter(|process| members.contains(&process.identity()))
        {
            let metric = match kind {
                PrivateMemoryKind::WorkingSet => process.memory_private_working_set(),
                PrivateMemoryKind::Commit => process.memory_private_commit(),
            };
            match metric {
                Metric::Measured {
                    value,
                    sampled_at_unix_ms,
                } => {
                    oldest_sampled_at_unix_ms = Some(
                        oldest_sampled_at_unix_ms.map_or(*sampled_at_unix_ms, |oldest: u64| {
                            oldest.min(*sampled_at_unix_ms)
                        }),
                    );
                    newest_sampled_at_unix_ms = Some(
                        newest_sampled_at_unix_ms.map_or(*sampled_at_unix_ms, |newest: u64| {
                            newest.max(*sampled_at_unix_ms)
                        }),
                    );
                    measured_member_count += 1;
                    match known_sum.checked_add(value.value()) {
                        Some(sum) => known_sum = sum,
                        None => overflowed = true,
                    }
                }
                Metric::Unknown { status, .. } => {
                    *unknown_counts.entry(*status).or_insert(0) += 1;
                }
            }
        }

        let unresolved_relationship_count = self.unresolved_relationship_count();
        let membership_complete = self.snapshot.is_complete() && unresolved_relationship_count == 0;
        Some(PrivateMemoryAggregate {
            kind,
            member_count: members.len(),
            observed_member_count: members.len(),
            measured_member_count,
            unknown_counts,
            known_sum: (!overflowed && measured_member_count > 0)
                .then_some(MemoryBytes::new(known_sum)),
            overflowed,
            oldest_sampled_at_unix_ms,
            newest_sampled_at_unix_ms,
            scan_complete: self.snapshot.is_complete(),
            membership_complete,
        })
    }

    fn exact_subtree_members(&self, root: ProcessIdentity) -> Option<BTreeSet<ProcessIdentity>> {
        if !root.is_verified()
            || !self.snapshot.was_observed(root.pid())
            || !self
                .snapshot
                .processes()
                .iter()
                .any(|process| process.identity() == root)
        {
            return None;
        }

        let mut children: BTreeMap<ProcessIdentity, Vec<ProcessIdentity>> = BTreeMap::new();
        for (child, parent) in &self.parents {
            if let ParentResolution::Resolved(parent) = parent {
                children.entry(*parent).or_default().push(*child);
            }
        }

        let mut members = BTreeSet::new();
        let mut pending = VecDeque::from([root]);
        while let Some(identity) = pending.pop_front() {
            if !members.insert(identity) {
                continue;
            }
            if let Some(descendants) = children.get(&identity) {
                pending.extend(descendants.iter().copied());
            }
        }
        Some(members)
    }

    fn unresolved_relationship_count(&self) -> usize {
        self.snapshot
            .processes()
            .iter()
            .filter(|process| self.snapshot.was_observed(process.identity().pid()))
            .filter(|process| {
                !matches!(
                    self.parent_of(process.identity()),
                    Some(ParentResolution::NoParent | ParentResolution::Resolved(_))
                )
            })
            .count()
    }
}

/// Distinct private memory semantics. RSS deliberately has no aggregate kind.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PrivateMemoryKind {
    WorkingSet,
    Commit,
}

/// Coverage-aware subtotal for one private memory semantic.
#[derive(Clone, Debug, PartialEq)]
pub struct PrivateMemoryAggregate {
    kind: PrivateMemoryKind,
    member_count: usize,
    observed_member_count: usize,
    measured_member_count: usize,
    unknown_counts: BTreeMap<MetricStatus, usize>,
    known_sum: Option<MemoryBytes>,
    overflowed: bool,
    oldest_sampled_at_unix_ms: Option<u64>,
    newest_sampled_at_unix_ms: Option<u64>,
    scan_complete: bool,
    membership_complete: bool,
}

impl PrivateMemoryAggregate {
    pub const fn kind(&self) -> PrivateMemoryKind {
        self.kind
    }

    pub const fn member_count(&self) -> usize {
        self.member_count
    }

    pub const fn observed_member_count(&self) -> usize {
        self.observed_member_count
    }

    pub const fn measured_member_count(&self) -> usize {
        self.measured_member_count
    }

    pub const fn known_sum(&self) -> Option<MemoryBytes> {
        self.known_sum
    }

    pub const fn overflowed(&self) -> bool {
        self.overflowed
    }

    pub const fn oldest_sampled_at_unix_ms(&self) -> Option<u64> {
        self.oldest_sampled_at_unix_ms
    }

    pub const fn newest_sampled_at_unix_ms(&self) -> Option<u64> {
        self.newest_sampled_at_unix_ms
    }

    pub const fn scan_complete(&self) -> bool {
        self.scan_complete
    }

    pub const fn membership_complete(&self) -> bool {
        self.membership_complete
    }

    pub const fn coverage_complete(&self) -> bool {
        self.scan_complete
            && self.membership_complete
            && self.measured_member_count == self.observed_member_count
    }

    pub fn unknown_count(&self, status: MetricStatus) -> usize {
        self.unknown_counts.get(&status).copied().unwrap_or(0)
    }
}

/// CPU aggregate across exact-identity subtree members.
#[derive(Clone, Debug, PartialEq)]
pub struct CpuAggregate {
    process_count: usize,
    observed_member_count: usize,
    measured_process_count: usize,
    unknown_counts: BTreeMap<MetricStatus, usize>,
    buckets: Vec<CpuSampleBucket>,
    scan_complete: bool,
    unresolved_relationship_count: usize,
    membership_complete: bool,
}

impl CpuAggregate {
    pub const fn process_count(&self) -> usize {
        self.process_count
    }

    pub const fn measured_process_count(&self) -> usize {
        self.measured_process_count
    }

    /// Number of currently observed members in this exact-identity subtree.
    pub const fn observed_member_count(&self) -> usize {
        self.observed_member_count
    }

    /// Backwards-compatible alias for the observed members in this subtree.
    pub const fn observed_process_count(&self) -> usize {
        self.observed_member_count
    }

    pub const fn scan_complete(&self) -> bool {
        self.scan_complete
    }

    /// Whether complete enumeration and exact parent evidence establish
    /// subtree membership. Tentative PID candidates keep this false.
    pub const fn membership_complete(&self) -> bool {
        self.membership_complete
    }

    pub const fn unresolved_relationship_count(&self) -> usize {
        self.unresolved_relationship_count
    }

    pub fn unknown_count(&self, status: MetricStatus) -> usize {
        self.unknown_counts.get(&status).copied().unwrap_or(0)
    }

    pub fn buckets(&self) -> &[CpuSampleBucket] {
        &self.buckets
    }
}

/// Sum over members sharing one complete monotonic sampling window and basis.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CpuSampleBucket {
    window: CpuSamplingWindow,
    normalization: CpuNormalizationBasis,
    process_count: usize,
    group_member_count: usize,
    sum: Option<CpuPercent>,
    overflowed: bool,
    oldest_wall_sampled_at_unix_ms: Option<u64>,
    newest_wall_sampled_at_unix_ms: Option<u64>,
}

impl CpuSampleBucket {
    pub const fn window(&self) -> CpuSamplingWindow {
        self.window
    }

    pub const fn normalization(&self) -> CpuNormalizationBasis {
        self.normalization
    }

    pub const fn process_count(&self) -> usize {
        self.process_count
    }

    /// Number of currently observed subtree members used as the coverage
    /// denominator for this compatible-window bucket.
    pub const fn group_member_count(&self) -> usize {
        self.group_member_count
    }

    pub const fn oldest_wall_sampled_at_unix_ms(&self) -> Option<u64> {
        self.oldest_wall_sampled_at_unix_ms
    }

    pub const fn newest_wall_sampled_at_unix_ms(&self) -> Option<u64> {
        self.newest_wall_sampled_at_unix_ms
    }

    pub const fn sum(&self) -> Option<CpuPercent> {
        self.sum
    }

    pub const fn overflowed(&self) -> bool {
        self.overflowed
    }
}

#[derive(Default)]
struct BucketAccumulator {
    sum: f64,
    process_count: usize,
    overflowed: bool,
    oldest_wall_sampled_at_unix_ms: Option<u64>,
    newest_wall_sampled_at_unix_ms: Option<u64>,
}

impl BucketAccumulator {
    fn add(&mut self, value: f64, sampled_at_unix_ms: u64) {
        self.process_count += 1;
        self.sum += value;
        self.overflowed |= !self.sum.is_finite();
        self.oldest_wall_sampled_at_unix_ms = Some(
            self.oldest_wall_sampled_at_unix_ms
                .map_or(sampled_at_unix_ms, |oldest| oldest.min(sampled_at_unix_ms)),
        );
        self.newest_wall_sampled_at_unix_ms = Some(
            self.newest_wall_sampled_at_unix_ms
                .map_or(sampled_at_unix_ms, |newest| newest.max(sampled_at_unix_ms)),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{BucketAccumulator, ParentResolution, ProcessRelationships, cycle_members};
    use crate::{
        CpuCounterSample, MemoryBytes, Metric, MetricStatus, ProcessIdentity, ProcessObservation,
        ProcessSample, ProcessSnapshot,
    };
    use std::collections::{BTreeMap, BTreeSet};

    // Unit-only identity values are synthetic FILETIME ticks.

    #[test]
    fn cycle_detector_marks_only_members_of_a_cycle() {
        let first = ProcessIdentity::from_filetime_ticks(1, Some(10));
        let second = ProcessIdentity::from_filetime_ticks(2, Some(20));
        let third = ProcessIdentity::from_filetime_ticks(3, Some(30));
        let descendant = ProcessIdentity::from_filetime_ticks(4, Some(40));
        let edges = BTreeMap::from([
            (first, second),
            (second, first),
            (third, second),
            (descendant, third),
        ]);

        assert_eq!(cycle_members(&edges), BTreeSet::from([first, second]));
    }

    #[test]
    fn deep_exact_parent_chain_resolves_all_observed_relationships() {
        let count = 5_000_usize;
        let base_ticks = 133_485_408_000_000_001_u64;
        let mut observed_pids = BTreeSet::new();
        let samples = (0..count)
            .map(|index| {
                let pid = 10_000 + index as u32;
                let identity = ProcessIdentity::from_filetime_ticks(
                    pid,
                    Some(base_ticks + index as u64 * 10_000),
                );
                observed_pids.insert(pid);
                let parent = (index > 0).then(|| {
                    ProcessIdentity::from_filetime_ticks(
                        pid - 1,
                        Some(base_ticks + (index as u64 - 1) * 10_000),
                    )
                });
                let observation = ProcessObservation::new(
                    identity,
                    Some(format!("Process {index}")),
                    Metric::<CpuCounterSample>::unknown(MetricStatus::NotSampled),
                    Metric::<MemoryBytes>::unknown(MetricStatus::NotSampled),
                )
                .with_parent_identity(parent);
                ProcessSample::from_observation(
                    &observation,
                    Metric::unknown(MetricStatus::NotSampled),
                )
            })
            .collect();
        let snapshot = ProcessSnapshot::from_reconciled(
            1,
            1,
            true,
            samples,
            observed_pids,
            crate::HostMetricsSnapshot::unavailable(),
        );
        let relationships = ProcessRelationships::new(&snapshot);
        let resolved = snapshot
            .processes()
            .iter()
            .filter(|process| {
                matches!(
                    relationships.parent_of(process.identity()),
                    Some(ParentResolution::Resolved(_))
                )
            })
            .count();

        assert_eq!(resolved, count - 1);
    }

    #[test]
    fn cpu_bucket_accumulator_reports_overflow() {
        let mut bucket = BucketAccumulator::default();
        bucket.add(f64::MAX, 1);
        bucket.add(f64::MAX, 2);
        assert!(bucket.overflowed);
        assert_eq!(bucket.process_count, 2);
    }
}

fn cycle_members(edges: &BTreeMap<ProcessIdentity, ProcessIdentity>) -> BTreeSet<ProcessIdentity> {
    let mut cycle_members = BTreeSet::new();
    let mut settled = BTreeSet::new();
    for start in edges.keys().copied() {
        if settled.contains(&start) {
            continue;
        }
        let mut path = Vec::new();
        let mut positions = BTreeMap::new();
        let mut current = start;
        loop {
            if let Some(cycle_start) = positions.get(&current).copied() {
                cycle_members.extend(path[cycle_start..].iter().copied());
                break;
            }
            if settled.contains(&current) {
                break;
            }
            positions.insert(current, path.len());
            path.push(current);
            let Some(parent) = edges.get(&current).copied() else {
                break;
            };
            current = parent;
        }
        settled.extend(path);
    }
    cycle_members
}
