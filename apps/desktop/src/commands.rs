use std::sync::Arc;

use procorbit_core::{
    ApplicationAttribution, ApplicationAttributionUnknownReason, ApplicationIdentity,
    ApplicationIdentityEvidenceSource, CpuMeasurement, HostMetricsProvenance, HostMetricsSnapshot,
    MemoryBytes, Metric, MetricStatus, MonitoringCoordinator, ParentResolution, PrivateMemoryKind,
    ProcessApplication, ProcessIdentity, ProcessRelationships, ProcessSnapshot, ProcessSource,
    WorkloadRole, WorkloadRoleAttribution, WorkloadRoleUnknownReason, WorkspaceAssociation,
    WorkspaceAssociationUnavailableReason,
};
use serde::Serialize;
use tauri::{State, WebviewWindow};

use crate::fixture::FixtureCoordinator;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostMemoryMetricResponse {
    total_bytes: Option<String>,
    available_bytes: Option<String>,
    used_bytes: Option<String>,
    sampled_at_unix_ms: Option<u64>,
    status: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostMetricsResponse {
    provenance: &'static str,
    processor_group_count: Option<u16>,
    cpu: MetricResponse<f64>,
    memory: HostMemoryMetricResponse,
}

impl From<&HostMetricsSnapshot> for HostMetricsResponse {
    fn from(metrics: &HostMetricsSnapshot) -> Self {
        let provenance = match metrics.provenance() {
            HostMetricsProvenance::SyntheticFixture => "syntheticFixture",
            HostMetricsProvenance::WindowsSystemApi => "windowsSystemApi",
            HostMetricsProvenance::Unavailable => "unavailable",
        };
        let cpu = MetricResponse {
            value: metrics.cpu().value().map(|value| value.value()),
            sampled_at_unix_ms: metrics.cpu().sampled_at_unix_ms(),
            status: metrics.cpu().status().map(MetricStatus::label),
        };
        let memory = match metrics.memory().value() {
            Some(sample) => HostMemoryMetricResponse {
                total_bytes: Some(sample.total_bytes().to_string()),
                available_bytes: Some(sample.available_bytes().to_string()),
                used_bytes: Some(sample.used_bytes().to_string()),
                sampled_at_unix_ms: metrics.memory().sampled_at_unix_ms(),
                status: None,
            },
            None => HostMemoryMetricResponse {
                total_bytes: None,
                available_bytes: None,
                used_bytes: None,
                sampled_at_unix_ms: metrics.memory().sampled_at_unix_ms(),
                status: metrics.memory().status().map(MetricStatus::label),
            },
        };
        Self {
            provenance,
            processor_group_count: metrics.processor_group_count(),
            cpu,
            memory,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotResponse {
    sequence: u64,
    sampled_at_unix_ms: u64,
    complete: bool,
    processes: Vec<ProcessResponse>,
    host_metrics: HostMetricsResponse,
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
    application_attribution: ApplicationAttributionResponse,
    workload_role_attribution: WorkloadRoleAttributionResponse,
    workspace_association: WorkspaceAssociationResponse,
    cpu: MetricResponse<f64>,
    memory_rss: MetricResponse<u64>,
    memory_private_commit: MetricResponse<u64>,
    memory_private_working_set: MetricResponse<u64>,
    relationship: ProcessRelationshipResponse,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplicationIdentityResponse {
    id: String,
    display_name: String,
}

impl From<&ApplicationIdentity> for ApplicationIdentityResponse {
    fn from(identity: &ApplicationIdentity) -> Self {
        Self {
            id: identity.id().to_owned(),
            display_name: identity.display_name().to_owned(),
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ApplicationAttributionResponse {
    Attributed {
        identity: ApplicationIdentityResponse,
        #[serde(rename = "evidenceSource")]
        evidence_source: &'static str,
    },
    Tentative {
        identity: ApplicationIdentityResponse,
        #[serde(rename = "evidenceSource")]
        evidence_source: &'static str,
    },
    Conflicting {
        candidates: Vec<ApplicationIdentityResponse>,
    },
    Unknown {
        reason: &'static str,
    },
    Stale {
        reason: &'static str,
    },
}

fn application_evidence_source_label(
    evidence_source: ApplicationIdentityEvidenceSource,
) -> &'static str {
    match evidence_source {
        ApplicationIdentityEvidenceSource::SyntheticFixture => "syntheticFixture",
        ApplicationIdentityEvidenceSource::WindowsAumid => "windowsAumid",
    }
}

fn application_attribution_response(
    attribution: &ApplicationAttribution,
    observed_in_snapshot: bool,
) -> ApplicationAttributionResponse {
    if !observed_in_snapshot {
        return ApplicationAttributionResponse::Stale {
            reason: "rowNotObserved",
        };
    }
    match attribution {
        ApplicationAttribution::Attributed {
            identity,
            evidence_source,
        } => ApplicationAttributionResponse::Attributed {
            identity: identity.into(),
            evidence_source: application_evidence_source_label(*evidence_source),
        },
        ApplicationAttribution::Tentative {
            identity,
            evidence_source,
        } => ApplicationAttributionResponse::Tentative {
            identity: identity.into(),
            evidence_source: application_evidence_source_label(*evidence_source),
        },
        ApplicationAttribution::Conflicting(candidates) => {
            ApplicationAttributionResponse::Conflicting {
                candidates: candidates.iter().map(Into::into).collect(),
            }
        }
        ApplicationAttribution::Unknown(reason) => ApplicationAttributionResponse::Unknown {
            reason: match reason {
                ApplicationAttributionUnknownReason::MissingEvidence => "missingEvidence",
                ApplicationAttributionUnknownReason::StaleEvidence => "staleEvidence",
                ApplicationAttributionUnknownReason::UnverifiedProcessIdentity => {
                    "identityUnverified"
                }
                ApplicationAttributionUnknownReason::ConflictingEvidenceSource => {
                    "conflictingEvidenceSource"
                }
            },
        },
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum WorkloadRoleAttributionResponse {
    Attributed {
        role: &'static str,
        #[serde(rename = "evidenceSource")]
        evidence_source: &'static str,
    },
    Conflicting {
        candidates: Vec<&'static str>,
    },
    Unknown {
        reason: &'static str,
    },
    Stale {
        reason: &'static str,
    },
}

fn workload_role_attribution_response(
    attribution: &WorkloadRoleAttribution,
    observed_in_snapshot: bool,
) -> WorkloadRoleAttributionResponse {
    if !observed_in_snapshot {
        return WorkloadRoleAttributionResponse::Stale {
            reason: "rowNotObserved",
        };
    }
    match attribution {
        WorkloadRoleAttribution::Attributed(role) => WorkloadRoleAttributionResponse::Attributed {
            role: workload_role_name(*role),
            evidence_source: "syntheticFixture",
        },
        WorkloadRoleAttribution::Conflicting(candidates) => {
            WorkloadRoleAttributionResponse::Conflicting {
                candidates: candidates.iter().copied().map(workload_role_name).collect(),
            }
        }
        WorkloadRoleAttribution::Unknown(reason) => WorkloadRoleAttributionResponse::Unknown {
            reason: match reason {
                WorkloadRoleUnknownReason::MissingEvidence => "missingEvidence",
                WorkloadRoleUnknownReason::StaleEvidence => "staleEvidence",
                WorkloadRoleUnknownReason::UnverifiedProcessIdentity => "identityUnverified",
            },
        },
    }
}

fn workload_role_name(role: WorkloadRole) -> &'static str {
    match role {
        WorkloadRole::Editor => "editor",
        WorkloadRole::BuildTool => "buildTool",
        WorkloadRole::CodingAgent => "codingAgent",
        WorkloadRole::Worker => "worker",
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum WorkspaceAssociationResponse {
    Unavailable { reason: &'static str },
    Stale { reason: &'static str },
}

fn workspace_association_response(
    association: &WorkspaceAssociation,
    observed_in_snapshot: bool,
) -> WorkspaceAssociationResponse {
    if !observed_in_snapshot {
        return WorkspaceAssociationResponse::Stale {
            reason: "rowNotObserved",
        };
    }
    match association {
        WorkspaceAssociation::Unavailable(
            WorkspaceAssociationUnavailableReason::EvidenceNotCollected,
        ) => WorkspaceAssociationResponse::Unavailable {
            reason: "evidenceNotCollected",
        },
    }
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
pub(crate) struct ResourceAggregateResponse {
    cpu: CpuAggregateResponse,
    private_commit: PrivateMemoryAggregateResponse,
    private_working_set: PrivateMemoryAggregateResponse,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnknownCountResponse {
    status: &'static str,
    count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CpuAggregateResponse {
    member_count: usize,
    measured_member_count: usize,
    unknown_counts: Vec<UnknownCountResponse>,
    buckets: Vec<CpuBucketResponse>,
    scan_complete: bool,
    membership_complete: bool,
    coverage_complete: bool,
    unresolved_relationship_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CpuBucketResponse {
    clock_domain_id: String,
    window_start_ns: String,
    window_end_ns: String,
    logical_processor_count: u32,
    measured_process_count: usize,
    group_member_count: usize,
    sum_percent: Option<f64>,
    overflowed: bool,
    oldest_wall_sampled_at_unix_ms: Option<u64>,
    newest_wall_sampled_at_unix_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PrivateMemoryAggregateResponse {
    member_count: usize,
    observed_member_count: usize,
    measured_member_count: usize,
    unknown_counts: Vec<UnknownCountResponse>,
    known_subtotal_bytes: Option<String>,
    overflowed: bool,
    oldest_sampled_at_unix_ms: Option<u64>,
    newest_sampled_at_unix_ms: Option<u64>,
    scan_complete: bool,
    membership_complete: bool,
    coverage_complete: bool,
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
            host_metrics: HostMetricsResponse::from(snapshot.host_metrics()),
        }
    }
}

impl From<procorbit_core::CpuAggregate> for CpuAggregateResponse {
    fn from(aggregate: procorbit_core::CpuAggregate) -> Self {
        let scan_complete = aggregate.scan_complete();
        let membership_complete = aggregate.membership_complete();
        Self {
            member_count: aggregate.process_count(),
            measured_member_count: aggregate.measured_process_count(),
            unknown_counts: unknown_counts_response(|status| aggregate.unknown_count(status)),
            buckets: aggregate
                .buckets()
                .iter()
                .map(|bucket| {
                    let window = bucket.window();
                    CpuBucketResponse {
                        clock_domain_id: window.clock_domain().value().to_string(),
                        window_start_ns: window.start_ns().to_string(),
                        window_end_ns: window.end_ns().to_string(),
                        logical_processor_count: bucket.normalization().logical_cpu_count(),
                        measured_process_count: bucket.process_count(),
                        group_member_count: bucket.group_member_count(),
                        sum_percent: bucket.sum().map(|sum| sum.value()),
                        overflowed: bucket.overflowed(),
                        oldest_wall_sampled_at_unix_ms: bucket.oldest_wall_sampled_at_unix_ms(),
                        newest_wall_sampled_at_unix_ms: bucket.newest_wall_sampled_at_unix_ms(),
                    }
                })
                .collect(),
            scan_complete,
            membership_complete,
            coverage_complete: scan_complete
                && membership_complete
                && aggregate.measured_process_count() == aggregate.observed_member_count(),
            unresolved_relationship_count: aggregate.unresolved_relationship_count(),
        }
    }
}

impl From<procorbit_core::PrivateMemoryAggregate> for PrivateMemoryAggregateResponse {
    fn from(aggregate: procorbit_core::PrivateMemoryAggregate) -> Self {
        Self {
            member_count: aggregate.member_count(),
            observed_member_count: aggregate.observed_member_count(),
            measured_member_count: aggregate.measured_member_count(),
            unknown_counts: unknown_counts_response(|status| aggregate.unknown_count(status)),
            known_subtotal_bytes: aggregate
                .known_sum()
                .map(|subtotal| subtotal.value().to_string()),
            overflowed: aggregate.overflowed(),
            oldest_sampled_at_unix_ms: aggregate.oldest_sampled_at_unix_ms(),
            newest_sampled_at_unix_ms: aggregate.newest_sampled_at_unix_ms(),
            scan_complete: aggregate.scan_complete(),
            membership_complete: aggregate.membership_complete(),
            coverage_complete: aggregate.coverage_complete(),
        }
    }
}

fn unknown_counts_response(
    count_for_status: impl Fn(MetricStatus) -> usize,
) -> Vec<UnknownCountResponse> {
    const STATUSES: [MetricStatus; 11] = [
        MetricStatus::AccessDenied,
        MetricStatus::Unavailable,
        MetricStatus::WaitingForSecondSample,
        MetricStatus::WaitingForFreshBaseline,
        MetricStatus::IdentityUnverified,
        MetricStatus::CounterReset,
        MetricStatus::ClockDomainChanged,
        MetricStatus::CpuCounterUnitChanged,
        MetricStatus::NormalizationBasisChanged,
        MetricStatus::InvalidSamplingInterval,
        MetricStatus::NotSampled,
    ];

    STATUSES
        .into_iter()
        .filter_map(|status| {
            let count = count_for_status(status);
            (count > 0).then_some(UnknownCountResponse {
                status: status.label(),
                count,
            })
        })
        .collect()
}

fn resource_aggregate_for_snapshot(
    snapshot: &ProcessSnapshot,
    pid: u32,
    started_at_filetime_ticks: &str,
    snapshot_sequence: u64,
) -> Result<ResourceAggregateResponse, String> {
    let ticks = started_at_filetime_ticks
        .parse::<u64>()
        .map_err(|_| "startedAtFiletimeTicks must be a canonical decimal FILETIME".to_owned())?;
    if ticks == 0 || ticks.to_string() != started_at_filetime_ticks {
        return Err(
            "startedAtFiletimeTicks must be a canonical nonzero decimal FILETIME".to_owned(),
        );
    }
    if snapshot.sequence() != snapshot_sequence {
        return Err("snapshot sequence is stale".to_owned());
    }
    if !snapshot.was_observed(pid) {
        return Err("process was not observed in the current snapshot".to_owned());
    }

    let identity = ProcessIdentity::from_filetime_ticks(pid, Some(ticks));
    if !identity.is_verified()
        || !snapshot
            .processes()
            .iter()
            .any(|process| process.identity() == identity)
    {
        return Err("process lifetime identity does not match the current snapshot".to_owned());
    }

    let relationships = ProcessRelationships::new(snapshot);
    let cpu = relationships
        .cpu_aggregate(identity)
        .ok_or_else(|| "process identity cannot be an aggregate root".to_owned())?;
    let private_commit = relationships
        .private_memory_aggregate(identity, PrivateMemoryKind::Commit)
        .ok_or_else(|| "process identity cannot be an aggregate root".to_owned())?;
    let private_working_set = relationships
        .private_memory_aggregate(identity, PrivateMemoryKind::WorkingSet)
        .ok_or_else(|| "process identity cannot be an aggregate root".to_owned())?;

    Ok(ResourceAggregateResponse {
        cpu: cpu.into(),
        private_commit: private_commit.into(),
        private_working_set: private_working_set.into(),
    })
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
            application_attribution: application_attribution_response(
                sample.application_attribution(),
                observed_in_snapshot,
            ),
            workload_role_attribution: workload_role_attribution_response(
                sample.workload_role_attribution(),
                observed_in_snapshot,
            ),
            workspace_association: workspace_association_response(
                sample.workspace_association(),
                observed_in_snapshot,
            ),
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

fn current_snapshot<S: ProcessSource>(
    monitor: &ProcessApplication<S>,
) -> Result<SnapshotResponse, String> {
    let snapshot = monitor
        .state()
        .snapshot()
        .ok_or_else(|| "fixture snapshot is unavailable".to_owned())?;
    Ok(SnapshotResponse::from_snapshot(snapshot))
}

fn refresh_snapshot<S: ProcessSource>(
    monitor: &mut ProcessApplication<S>,
) -> Result<SnapshotResponse, String>
where
    S::Error: std::fmt::Display,
{
    let snapshot = monitor.refresh().map_err(|error| error.to_string())?;
    Ok(SnapshotResponse::from_snapshot(snapshot))
}

fn coordinated_snapshot<S: ProcessSource>(
    coordinator: &MonitoringCoordinator<S>,
) -> Result<SnapshotResponse, String> {
    let snapshot = coordinator
        .latest_snapshot()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "fixture snapshot is unavailable".to_owned())?;
    Ok(SnapshotResponse::from_snapshot(&snapshot))
}

fn coordinated_refresh<S: ProcessSource>(
    coordinator: &MonitoringCoordinator<S>,
) -> Result<SnapshotResponse, String>
where
    S::Error: std::fmt::Display,
{
    let snapshot = coordinator.refresh().map_err(|error| error.to_string())?;
    Ok(SnapshotResponse::from_snapshot(&snapshot))
}

async fn coordinated_refresh_async<S>(
    coordinator: &Arc<MonitoringCoordinator<S>>,
) -> Result<SnapshotResponse, String>
where
    S: ProcessSource + Send + 'static,
    S::Error: std::fmt::Display + Send + 'static,
{
    let permit = coordinator
        .try_begin_refresh()
        .map_err(|error| error.to_string())?;
    let snapshot = tauri::async_runtime::spawn_blocking(move || permit.execute())
        .await
        .map_err(|_| "process refresh task failed".to_owned())?
        .map_err(|error| error.to_string())?;
    Ok(SnapshotResponse::from_snapshot(&snapshot))
}

#[tauri::command]
pub(crate) fn get_process_snapshot(
    window: WebviewWindow,
    state: State<'_, Arc<FixtureCoordinator>>,
) -> Result<SnapshotResponse, String> {
    if !allows_fixture_snapshot(window.label()) {
        return Err("fixture snapshot is only available to the main window".to_owned());
    }

    coordinated_snapshot(state.inner())
}

#[tauri::command]
pub(crate) async fn refresh_process_snapshot(
    window: WebviewWindow,
    state: State<'_, Arc<FixtureCoordinator>>,
) -> Result<SnapshotResponse, String> {
    if !allows_fixture_snapshot(window.label()) {
        return Err("fixture refresh is only available to the main window".to_owned());
    }

    coordinated_refresh_async(state.inner()).await
}

#[tauri::command]
pub(crate) fn get_process_resource_aggregate(
    window: WebviewWindow,
    state: State<'_, Arc<FixtureCoordinator>>,
    pid: u32,
    started_at_filetime_ticks: String,
    snapshot_sequence: u64,
) -> Result<ResourceAggregateResponse, String> {
    if !allows_fixture_snapshot(window.label()) {
        return Err("resource aggregate is only available to the main window".to_owned());
    }

    let snapshot = state
        .inner()
        .latest_snapshot()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "fixture snapshot is unavailable".to_owned())?;
    resource_aggregate_for_snapshot(
        &snapshot,
        pid,
        &started_at_filetime_ticks,
        snapshot_sequence,
    )
}

#[cfg(test)]
mod tests {
    use super::{
        ProcessRelationshipResponse, SnapshotResponse, allows_fixture_snapshot,
        application_attribution_response, coordinated_refresh, coordinated_refresh_async,
        coordinated_snapshot, cpu_response, current_snapshot, refresh_snapshot,
        resource_aggregate_for_snapshot, workload_role_attribution_response,
    };
    use crate::fixture::{initialized_coordinator, initialized_monitor};
    use procorbit_core::{
        ApplicationAttribution, ApplicationAttributionUnknownReason, ApplicationIdentity,
        ApplicationIdentityEvidenceSource, Metric, MetricStatus, ParentResolution, ProcessIdentity,
        WorkloadRole, WorkloadRoleAttribution, WorkloadRoleUnknownReason,
    };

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
    fn fixture_capability_is_limited_to_main_and_the_three_fixture_commands() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/main-fixture.json")).unwrap();

        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert_eq!(
            capability["permissions"],
            serde_json::json!([
                "allow-get-process-snapshot",
                "allow-refresh-process-snapshot",
                "allow-get-process-resource-aggregate"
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
            .find(|process| process["pid"] == 4_600)
            .unwrap();
        let worker = processes
            .iter()
            .find(|process| process["pid"] == 4_300)
            .unwrap();
        let observed = processes
            .iter()
            .find(|process| process["pid"] == 4_200)
            .unwrap();

        assert_eq!(retained["startedAtFiletimeTicks"], "133485408000000005");
        assert_eq!(retained["startedAtUnixMs"], 1_704_067_200_000_u64);
        assert_eq!(retained["observedInSnapshot"], false);
        assert_eq!(
            retained["applicationAttribution"],
            serde_json::json!({ "kind": "stale", "reason": "rowNotObserved" })
        );
        assert_eq!(
            retained["workloadRoleAttribution"],
            serde_json::json!({ "kind": "stale", "reason": "rowNotObserved" })
        );
        assert_eq!(
            retained["workspaceAssociation"],
            serde_json::json!({ "kind": "stale", "reason": "rowNotObserved" })
        );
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
        assert_eq!(
            observed["workspaceAssociation"],
            serde_json::json!({ "kind": "unavailable", "reason": "evidenceNotCollected" })
        );
        assert_eq!(
            observed["applicationAttribution"],
            serde_json::json!({
                "kind": "attributed",
                "identity": { "id": "fixture.ide", "displayName": "Fixture IDE" },
                "evidenceSource": "syntheticFixture"
            })
        );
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
        assert_eq!(restored_ticks, 133_485_408_000_000_005);
        assert!(restored_ticks > (1_u64 << 53));
        assert_eq!(worker["observedInSnapshot"], true);
        assert_eq!(
            worker["workloadRoleAttribution"],
            serde_json::json!({
                "kind": "attributed",
                "role": "worker",
                "evidenceSource": "syntheticFixture"
            })
        );
        assert_eq!(
            worker["applicationAttribution"]["identity"]["id"],
            observed["applicationAttribution"]["identity"]["id"],
            "the Worker and Editor share application identity while role differs"
        );
    }

    #[test]
    fn ipc_relationships_distinguish_exact_candidate_and_stale_rows() {
        let mut monitor = initialized_monitor().unwrap();
        let initial = serde_json::to_value(current_snapshot(&monitor).unwrap()).unwrap();
        let initial_processes = initial["processes"].as_array().unwrap();
        let root = row_by_pid(initial_processes, 4_200);
        let worker = row_by_pid(initial_processes, 4_300);
        let retained = row_by_pid(initial_processes, 4_600);
        let candidate = row_by_pid(initial_processes, 4_400);
        let orphan = row_by_pid(initial_processes, 4_500);

        assert_eq!(
            root["relationship"],
            serde_json::json!({ "kind": "noParent" })
        );
        assert_eq!(worker["observedInSnapshot"], true);
        assert_eq!(
            worker["relationship"],
            serde_json::json!({
                "kind": "resolved",
                "parent": {
                    "pid": 4_200,
                    "startedAtFiletimeTicks": "133485408000000001"
                }
            })
        );
        assert_eq!(retained["observedInSnapshot"], false);
        assert_eq!(
            retained["applicationAttribution"],
            serde_json::json!({ "kind": "stale", "reason": "rowNotObserved" })
        );
        assert_eq!(
            retained["workloadRoleAttribution"],
            serde_json::json!({ "kind": "stale", "reason": "rowNotObserved" })
        );
        assert_eq!(
            retained["relationship"],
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
        assert_eq!(candidate["applicationAttribution"]["kind"], "tentative");
        assert_eq!(
            candidate["applicationAttribution"]["evidenceSource"],
            "syntheticFixture"
        );
        assert_eq!(
            candidate["workloadRoleAttribution"],
            serde_json::json!({
                "kind": "attributed",
                "role": "buildTool",
                "evidenceSource": "syntheticFixture"
            })
        );
        assert_eq!(orphan["applicationAttribution"]["kind"], "unknown");
        assert_eq!(
            orphan["applicationAttribution"]["reason"],
            "missingEvidence"
        );
        assert_eq!(
            orphan["workloadRoleAttribution"],
            serde_json::json!({
                "kind": "attributed",
                "role": "codingAgent",
                "evidenceSource": "syntheticFixture"
            })
        );
        assert_eq!(
            worker["workloadRoleAttribution"],
            serde_json::json!({
                "kind": "attributed",
                "role": "worker",
                "evidenceSource": "syntheticFixture"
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
        assert_eq!(exact_child["applicationAttribution"]["kind"], "attributed");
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
    fn resource_aggregate_command_serializes_exact_subtree_and_rejects_stale_requests() {
        let mut monitor = initialized_monitor().unwrap();
        let editor_ticks = "133485408000000001";

        let partial_snapshot = monitor.state().snapshot().unwrap();
        let partial = serde_json::to_value(
            resource_aggregate_for_snapshot(
                partial_snapshot,
                4_200,
                editor_ticks,
                partial_snapshot.sequence(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(partial["cpu"]["memberCount"], 2);
        assert_eq!(partial["cpu"]["scanComplete"], false);
        assert_eq!(partial["cpu"]["coverageComplete"], false);
        assert_eq!(partial["privateCommit"]["memberCount"], 2);
        assert_eq!(partial["privateCommit"]["knownSubtotalBytes"], "92798976");
        assert_eq!(
            partial["privateWorkingSet"]["knownSubtotalBytes"],
            serde_json::Value::Null
        );
        assert_eq!(
            partial["privateWorkingSet"]["unknownCounts"],
            serde_json::json!([{ "status": "Unavailable", "count": 2 }])
        );
        assert!(
            resource_aggregate_for_snapshot(
                partial_snapshot,
                4_300,
                "133485408000000002",
                partial_snapshot.sequence(),
            )
            .is_ok(),
            "the currently observed child is an eligible aggregate root"
        );

        let complete_response = refresh_snapshot(&mut monitor).unwrap();
        let complete_snapshot = monitor.state().snapshot().unwrap();
        assert!(complete_response.complete);
        let complete = serde_json::to_value(
            resource_aggregate_for_snapshot(
                complete_snapshot,
                4_200,
                editor_ticks,
                complete_snapshot.sequence(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(complete.as_object().unwrap().len(), 3);

        let cpu = &complete["cpu"];
        assert_eq!(cpu["memberCount"], 2);
        assert_eq!(cpu["measuredMemberCount"], 2);
        assert_eq!(cpu["scanComplete"], true);
        assert_eq!(cpu["buckets"].as_array().unwrap().len(), 1);
        let buckets = cpu["buckets"].as_array().unwrap();
        let shared_window = &buckets[0];
        assert_eq!(shared_window["clockDomainId"], "1");
        assert_eq!(shared_window["windowStartNs"], "15000000000");
        assert_eq!(shared_window["windowEndNs"], "20000000000");
        assert_eq!(shared_window["logicalProcessorCount"], 2);
        assert_eq!(shared_window["measuredProcessCount"], 2);
        assert_eq!(shared_window["groupMemberCount"], 2);
        assert_eq!(shared_window["sumPercent"], 27.5);

        assert_eq!(complete["privateCommit"]["memberCount"], 2);
        assert_eq!(complete["privateCommit"]["measuredMemberCount"], 2);
        assert_eq!(complete["privateCommit"]["knownSubtotalBytes"], "102760448");
        assert_eq!(complete["privateWorkingSet"]["memberCount"], 2);
        assert_eq!(complete["privateWorkingSet"]["measuredMemberCount"], 0);
        assert_eq!(
            complete["privateWorkingSet"]["knownSubtotalBytes"],
            serde_json::Value::Null
        );
        assert_eq!(
            complete["privateWorkingSet"]["unknownCounts"],
            serde_json::json!([{ "status": "Unavailable", "count": 2 }])
        );

        assert!(
            resource_aggregate_for_snapshot(
                complete_snapshot,
                4_200,
                editor_ticks,
                complete_snapshot.sequence() - 1,
            )
            .is_err(),
            "a stale snapshot sequence is rejected"
        );
        assert!(
            resource_aggregate_for_snapshot(
                complete_snapshot,
                4_200,
                "133485408000000002",
                complete_snapshot.sequence(),
            )
            .is_err(),
            "a different lifetime identity is rejected"
        );
        assert!(
            resource_aggregate_for_snapshot(
                complete_snapshot,
                4_200,
                "0133485408000000001",
                complete_snapshot.sequence(),
            )
            .is_err(),
            "non-canonical FILETIME strings are rejected"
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
    fn ipc_preserves_unverified_application_identity_reason() {
        let attribution = ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::UnverifiedProcessIdentity,
        );
        let response = application_attribution_response(&attribution, true);

        assert_eq!(
            serde_json::to_value(response).expect("attribution serializes"),
            serde_json::json!({ "kind": "unknown", "reason": "identityUnverified" })
        );
    }

    #[test]
    fn ipc_preserves_synthetic_workload_role_variants_and_row_freshness() {
        let roles = [
            (WorkloadRole::Editor, "editor"),
            (WorkloadRole::BuildTool, "buildTool"),
            (WorkloadRole::CodingAgent, "codingAgent"),
            (WorkloadRole::Worker, "worker"),
        ];
        for (role, expected) in roles {
            let response = workload_role_attribution_response(
                &WorkloadRoleAttribution::Attributed(role),
                true,
            );
            assert_eq!(
                serde_json::to_value(response).expect("role serializes"),
                serde_json::json!({
                    "kind": "attributed",
                    "role": expected,
                    "evidenceSource": "syntheticFixture"
                }),
            );
        }

        let conflict = workload_role_attribution_response(
            &WorkloadRoleAttribution::Conflicting(vec![
                WorkloadRole::CodingAgent,
                WorkloadRole::Worker,
            ]),
            true,
        );
        assert_eq!(
            serde_json::to_value(conflict).expect("conflict serializes"),
            serde_json::json!({
                "kind": "conflicting",
                "candidates": ["codingAgent", "worker"]
            }),
        );

        for (reason, expected) in [
            (
                WorkloadRoleUnknownReason::MissingEvidence,
                "missingEvidence",
            ),
            (WorkloadRoleUnknownReason::StaleEvidence, "staleEvidence"),
            (
                WorkloadRoleUnknownReason::UnverifiedProcessIdentity,
                "identityUnverified",
            ),
        ] {
            let response =
                workload_role_attribution_response(&WorkloadRoleAttribution::Unknown(reason), true);
            assert_eq!(
                serde_json::to_value(response).expect("unknown role serializes"),
                serde_json::json!({ "kind": "unknown", "reason": expected }),
            );
        }

        let retained = workload_role_attribution_response(
            &WorkloadRoleAttribution::Attributed(WorkloadRole::Worker),
            false,
        );
        assert_eq!(
            serde_json::to_value(retained).expect("stale role serializes"),
            serde_json::json!({ "kind": "stale", "reason": "rowNotObserved" }),
        );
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

    #[test]
    fn ipc_preserves_windows_aumid_and_conflicting_provenance_without_hardcoding() {
        let aumid_identity = ApplicationIdentity::new(
            "windows:aumid:Contoso.Editor_8wekyb3d8bbwe!App",
            "Windows application (Contoso.Editor_8wekyb3d8bbwe!App)",
        )
        .expect("nonempty AUMID identity");
        let aumid_response = application_attribution_response(
            &ApplicationAttribution::Attributed {
                identity: aumid_identity,
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            },
            true,
        );
        assert_eq!(
            serde_json::to_value(aumid_response).expect("AUMID attribution serializes"),
            serde_json::json!({
                "kind": "attributed",
                "identity": {
                    "id": "windows:aumid:Contoso.Editor_8wekyb3d8bbwe!App",
                    "displayName": "Windows application (Contoso.Editor_8wekyb3d8bbwe!App)"
                },
                "evidenceSource": "windowsAumid"
            }),
        );

        let mixed_provenance = application_attribution_response(
            &ApplicationAttribution::Unknown(
                ApplicationAttributionUnknownReason::ConflictingEvidenceSource,
            ),
            true,
        );
        assert_eq!(
            serde_json::to_value(mixed_provenance).expect("conflicting provenance serializes"),
            serde_json::json!({
                "kind": "unknown",
                "reason": "conflictingEvidenceSource"
            }),
        );

        let stale_aumid = application_attribution_response(
            &ApplicationAttribution::Attributed {
                identity: ApplicationIdentity::new(
                    "windows:aumid:Contoso.Editor_8wekyb3d8bbwe!App",
                    "Windows application (Contoso.Editor_8wekyb3d8bbwe!App)",
                )
                .expect("nonempty AUMID identity"),
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            },
            false,
        );
        assert_eq!(
            serde_json::to_value(stale_aumid).expect("stale AUMID attribution serializes"),
            serde_json::json!({
                "kind": "stale",
                "reason": "rowNotObserved"
            }),
        );
    }

    #[test]
    fn fixture_coordinator_preserves_sequencing_and_rejects_post_shutdown_refresh() {
        let coordinator = initialized_coordinator().expect("fixture coordinator initializes");
        let initial = serde_json::to_value(coordinated_snapshot(&coordinator).unwrap()).unwrap();
        assert_eq!(initial["sequence"], 2);

        let refreshed = serde_json::to_value(coordinated_refresh(&coordinator).unwrap()).unwrap();
        assert_eq!(refreshed["sequence"], 3);

        coordinator.shutdown_and_wait();
        let err = coordinated_refresh(&coordinator)
            .err()
            .expect("refresh after shutdown is rejected");
        assert!(err.contains("shutting down"));
        let after_shutdown =
            serde_json::to_value(coordinated_snapshot(&coordinator).unwrap()).unwrap();
        assert_eq!(after_shutdown["sequence"], 3);
    }

    #[test]
    fn async_refresh_dispatches_off_caller_thread_and_preserves_fixture_semantics() {
        let coordinator = std::sync::Arc::new(
            initialized_coordinator().expect("fixture coordinator initializes"),
        );
        let refreshed = tauri::async_runtime::block_on(coordinated_refresh_async(&coordinator))
            .expect("async fixture refresh succeeds");
        let value = serde_json::to_value(refreshed).expect("snapshot serializes");
        assert_eq!(value["sequence"], 3);

        coordinator.shutdown_and_wait();
        let err = tauri::async_runtime::block_on(coordinated_refresh_async(&coordinator))
            .err()
            .expect("post-shutdown async refresh is rejected before scheduling");
        assert!(err.contains("shutting down"));
    }
}
