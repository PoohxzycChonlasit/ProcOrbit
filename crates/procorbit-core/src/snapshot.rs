use std::collections::{BTreeSet, HashSet};
use std::error::Error;
use std::fmt::{Display, Formatter};

use crate::application_identity::{
    ApplicationAttribution, ApplicationIdentityEvidence, resolve_application_attribution,
};
use crate::host_metrics::{HostMetricsObservation, HostMetricsSnapshot};
use crate::workload_role::{
    WorkloadRoleAttribution, WorkloadRoleEvidence, resolve_workload_role_attribution,
};
use crate::{
    CpuCounterSample, CpuMeasurement, MemoryBytes, Metric, ProcessIdentity, WorkspaceAssociation,
};

/// Raw source observation. CPU input is a cumulative counter; utilization is
/// derived by the core from consecutive observations of one verified lifetime.
#[derive(Clone, Debug, PartialEq)]
pub struct ProcessObservation {
    identity: ProcessIdentity,
    name: Option<String>,
    application_identity_evidence: Vec<ApplicationIdentityEvidence>,
    workload_role_evidence: Vec<WorkloadRoleEvidence>,
    parent_evidence: ParentEvidence,
    cpu_counter: Metric<CpuCounterSample>,
    memory_rss: Metric<MemoryBytes>,
    memory_private_working_set: Metric<MemoryBytes>,
    memory_private_commit: Metric<MemoryBytes>,
}

impl ProcessObservation {
    pub fn new(
        identity: ProcessIdentity,
        name: Option<String>,
        cpu_counter: Metric<CpuCounterSample>,
        memory_rss: Metric<MemoryBytes>,
    ) -> Self {
        Self {
            identity,
            name,
            application_identity_evidence: Vec::new(),
            workload_role_evidence: Vec::new(),
            parent_evidence: ParentEvidence::Unknown,
            cpu_counter,
            memory_rss,
            memory_private_working_set: Metric::unknown(crate::MetricStatus::NotSampled),
            memory_private_commit: Metric::unknown(crate::MetricStatus::NotSampled),
        }
    }

    /// Attach explicit application identity evidence scoped to this exact
    /// process lifetime. Name and parent evidence are never promoted here.
    pub fn with_application_identity_evidence(
        mut self,
        evidence: Vec<ApplicationIdentityEvidence>,
    ) -> Self {
        self.application_identity_evidence = evidence;
        self
    }

    /// Attach explicit workload-role evidence scoped to this exact process
    /// lifetime. Role evidence is independent of application identity.
    pub fn with_workload_role_evidence(mut self, evidence: Vec<WorkloadRoleEvidence>) -> Self {
        self.workload_role_evidence = evidence;
        self
    }

    /// Attach parent PID evidence. This is a candidate lookup only; it is never
    /// promoted to exact lifetime evidence.
    pub fn with_parent_pid(mut self, parent_pid: Option<u32>) -> Self {
        self.parent_evidence = match parent_pid {
            Some(pid) => ParentEvidence::Pid(pid),
            None => ParentEvidence::NoParent,
        };
        self
    }

    /// Attach evidence naming one exact parent lifetime. The relationship is
    /// resolved only when that identity is also observed in the same scan.
    pub fn with_parent_identity(mut self, parent: Option<ProcessIdentity>) -> Self {
        self.parent_evidence = match parent {
            Some(identity) => ParentEvidence::Identity(identity),
            None => ParentEvidence::NoParent,
        };
        self
    }

    pub fn with_private_working_set(mut self, metric: Metric<MemoryBytes>) -> Self {
        self.memory_private_working_set = metric;
        self
    }

    pub fn with_private_commit(mut self, metric: Metric<MemoryBytes>) -> Self {
        self.memory_private_commit = metric;
        self
    }

    pub const fn identity(&self) -> ProcessIdentity {
        self.identity
    }

    pub const fn parent_evidence(&self) -> ParentEvidence {
        self.parent_evidence
    }

    pub fn name(&self) -> Option<&str> {
        self.name.as_deref()
    }

    pub const fn parent_pid(&self) -> Option<u32> {
        match self.parent_evidence {
            ParentEvidence::Pid(pid) => Some(pid),
            ParentEvidence::Identity(identity) => Some(identity.pid()),
            ParentEvidence::Unknown | ParentEvidence::NoParent => None,
        }
    }

    pub const fn cpu_counter(&self) -> &Metric<CpuCounterSample> {
        &self.cpu_counter
    }

    pub const fn memory_rss(&self) -> &Metric<MemoryBytes> {
        &self.memory_rss
    }

    pub const fn memory_private_working_set(&self) -> &Metric<MemoryBytes> {
        &self.memory_private_working_set
    }

    pub const fn memory_private_commit(&self) -> &Metric<MemoryBytes> {
        &self.memory_private_commit
    }
}

/// Reconciled process row. CPU utilization is derived by the core; each memory
/// field retains its distinct operating-system metric semantics.
#[derive(Clone, Debug, PartialEq)]
pub struct ProcessSample {
    identity: ProcessIdentity,
    name: Option<String>,
    application_attribution: ApplicationAttribution,
    workload_role_attribution: WorkloadRoleAttribution,
    workspace_association: WorkspaceAssociation,
    parent_evidence: ParentEvidence,
    cpu: Metric<CpuMeasurement>,
    memory_rss: Metric<MemoryBytes>,
    memory_private_working_set: Metric<MemoryBytes>,
    memory_private_commit: Metric<MemoryBytes>,
}

impl ProcessSample {
    pub(crate) fn from_observation(
        observation: &ProcessObservation,
        cpu: Metric<CpuMeasurement>,
    ) -> Self {
        Self {
            identity: observation.identity,
            name: observation.name.clone(),
            application_attribution: resolve_application_attribution(
                observation.identity,
                &observation.application_identity_evidence,
            ),
            workload_role_attribution: resolve_workload_role_attribution(
                observation.identity,
                &observation.workload_role_evidence,
            ),
            workspace_association: WorkspaceAssociation::evidence_not_collected(),
            parent_evidence: observation.parent_evidence,
            cpu,
            memory_rss: observation.memory_rss.clone(),
            memory_private_working_set: observation.memory_private_working_set.clone(),
            memory_private_commit: observation.memory_private_commit.clone(),
        }
    }

    pub const fn identity(&self) -> ProcessIdentity {
        self.identity
    }

    pub fn name(&self) -> Option<&str> {
        self.name.as_deref()
    }

    pub const fn application_attribution(&self) -> &ApplicationAttribution {
        &self.application_attribution
    }

    pub const fn workload_role_attribution(&self) -> &WorkloadRoleAttribution {
        &self.workload_role_attribution
    }

    pub const fn workspace_association(&self) -> &WorkspaceAssociation {
        &self.workspace_association
    }

    pub const fn parent_pid(&self) -> Option<u32> {
        match self.parent_evidence {
            ParentEvidence::Pid(pid) => Some(pid),
            ParentEvidence::Identity(identity) => Some(identity.pid()),
            ParentEvidence::Unknown | ParentEvidence::NoParent => None,
        }
    }

    pub const fn parent_evidence(&self) -> ParentEvidence {
        self.parent_evidence
    }

    pub const fn cpu(&self) -> &Metric<CpuMeasurement> {
        &self.cpu
    }

    pub const fn memory_rss(&self) -> &Metric<MemoryBytes> {
        &self.memory_rss
    }

    pub const fn memory_private_working_set(&self) -> &Metric<MemoryBytes> {
        &self.memory_private_working_set
    }

    pub const fn memory_private_commit(&self) -> &Metric<MemoryBytes> {
        &self.memory_private_commit
    }
}

/// How much parent information the source established for a process row.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParentEvidence {
    /// The source did not determine whether this process has a parent.
    Unknown,
    /// The source explicitly observed no parent process.
    NoParent,
    /// The source observed a parent PID; lifetime resolution remains pending.
    Pid(u32),
    /// The source supplied the exact parent process lifetime.
    Identity(ProcessIdentity),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProcessScan {
    sampled_at_unix_ms: u64,
    complete: bool,
    processes: Vec<ProcessObservation>,
    host_metrics: HostMetricsObservation,
}

impl ProcessScan {
    pub fn new(
        sampled_at_unix_ms: u64,
        complete: bool,
        processes: Vec<ProcessObservation>,
    ) -> Result<Self, ScanError> {
        let mut seen_pids = HashSet::with_capacity(processes.len());
        for process in &processes {
            let pid = process.identity().pid();
            if !seen_pids.insert(pid) {
                return Err(ScanError::DuplicatePid(pid));
            }
        }

        Ok(Self {
            sampled_at_unix_ms,
            complete,
            processes,
            host_metrics: HostMetricsObservation::unavailable(),
        })
    }

    pub fn with_host_metrics(mut self, host_metrics: HostMetricsObservation) -> Self {
        self.host_metrics = host_metrics;
        self
    }

    pub const fn host_metrics(&self) -> &HostMetricsObservation {
        &self.host_metrics
    }

    pub const fn sampled_at_unix_ms(&self) -> u64 {
        self.sampled_at_unix_ms
    }

    pub const fn is_complete(&self) -> bool {
        self.complete
    }

    pub fn processes(&self) -> &[ProcessObservation] {
        &self.processes
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScanError {
    DuplicatePid(u32),
}

impl Display for ScanError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::DuplicatePid(pid) => write!(formatter, "scan contains duplicate PID {pid}"),
        }
    }
}

impl Error for ScanError {}

/// A raw source observation assigned a sequence by the application. This
/// input type cannot represent rows retained by reconciliation.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ProcessSnapshotInput {
    sequence: u64,
    scan: ProcessScan,
}

impl ProcessSnapshotInput {
    pub(crate) const fn sequence(&self) -> u64 {
        self.sequence
    }

    pub(crate) const fn scan(&self) -> &ProcessScan {
        &self.scan
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProcessSnapshot {
    sequence: u64,
    sampled_at_unix_ms: u64,
    complete: bool,
    processes: Vec<ProcessSample>,
    observed_pids: BTreeSet<u32>,
    host_metrics: HostMetricsSnapshot,
}

impl ProcessSnapshot {
    pub(crate) fn from_scan(sequence: u64, scan: ProcessScan) -> ProcessSnapshotInput {
        ProcessSnapshotInput { sequence, scan }
    }

    pub(crate) fn from_reconciled(
        sequence: u64,
        sampled_at_unix_ms: u64,
        complete: bool,
        processes: Vec<ProcessSample>,
        observed_pids: BTreeSet<u32>,
        host_metrics: HostMetricsSnapshot,
    ) -> Self {
        Self {
            sequence,
            sampled_at_unix_ms,
            complete,
            processes,
            observed_pids,
            host_metrics,
        }
    }

    pub const fn host_metrics(&self) -> &HostMetricsSnapshot {
        &self.host_metrics
    }

    pub const fn sequence(&self) -> u64 {
        self.sequence
    }

    pub const fn sampled_at_unix_ms(&self) -> u64 {
        self.sampled_at_unix_ms
    }

    pub const fn is_complete(&self) -> bool {
        self.complete
    }

    pub fn processes(&self) -> &[ProcessSample] {
        &self.processes
    }

    /// Whether this PID was present in the scan that produced this snapshot.
    /// A retained row from an earlier partial scan is not considered observed.
    pub fn was_observed(&self, pid: u32) -> bool {
        self.observed_pids.contains(&pid)
    }
}
