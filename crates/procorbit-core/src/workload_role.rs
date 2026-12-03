use std::collections::BTreeSet;

use crate::ProcessIdentity;

/// A synthetic workload role, independent of application identity.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum WorkloadRole {
    Editor,
    BuildTool,
    CodingAgent,
    Worker,
}

/// One explicit synthetic role claim bound to an exact process lifetime.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WorkloadRoleEvidence {
    process_identity: ProcessIdentity,
    role: WorkloadRole,
}

impl WorkloadRoleEvidence {
    pub const fn synthetic_fixture(process_identity: ProcessIdentity, role: WorkloadRole) -> Self {
        Self {
            process_identity,
            role,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkloadRoleUnknownReason {
    MissingEvidence,
    StaleEvidence,
    UnverifiedProcessIdentity,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkloadRoleAttribution {
    Attributed(WorkloadRole),
    Conflicting(Vec<WorkloadRole>),
    Unknown(WorkloadRoleUnknownReason),
}

pub(crate) fn resolve_workload_role_attribution(
    process_identity: ProcessIdentity,
    evidence: &[WorkloadRoleEvidence],
) -> WorkloadRoleAttribution {
    if !process_identity.is_verified() {
        return WorkloadRoleAttribution::Unknown(
            WorkloadRoleUnknownReason::UnverifiedProcessIdentity,
        );
    }
    if evidence.is_empty() {
        return WorkloadRoleAttribution::Unknown(WorkloadRoleUnknownReason::MissingEvidence);
    }
    if evidence
        .iter()
        .any(|item| item.process_identity != process_identity)
    {
        return WorkloadRoleAttribution::Unknown(WorkloadRoleUnknownReason::StaleEvidence);
    }

    let roles: BTreeSet<_> = evidence.iter().map(|item| item.role).collect();
    if roles.len() > 1 {
        return WorkloadRoleAttribution::Conflicting(roles.into_iter().collect());
    }
    match roles.into_iter().next() {
        Some(role) => WorkloadRoleAttribution::Attributed(role),
        None => WorkloadRoleAttribution::Unknown(WorkloadRoleUnknownReason::MissingEvidence),
    }
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;

    use crate::{
        ApplicationIdentity, ApplicationIdentityEvidence, ApplicationIdentityEvidenceKind, Metric,
        MetricStatus, ProcessApplication, ProcessIdentity, ProcessObservation, ProcessScan,
        ProcessSnapshot, ProcessSource, WorkloadRole, WorkloadRoleAttribution,
        WorkloadRoleEvidence, WorkloadRoleUnknownReason, WorkspaceAssociation,
        WorkspaceAssociationUnavailableReason,
    };

    struct OneScan(Option<ProcessScan>);

    impl ProcessSource for OneScan {
        type Error = Infallible;

        fn scan(&mut self) -> Result<ProcessScan, Self::Error> {
            Ok(self.0.take().expect("the test source has one scan"))
        }
    }

    fn observation(
        identity: ProcessIdentity,
        name: &str,
        evidence: Vec<WorkloadRoleEvidence>,
    ) -> ProcessObservation {
        ProcessObservation::new(
            identity,
            Some(name.to_owned()),
            Metric::unknown(MetricStatus::NotSampled),
            Metric::unknown(MetricStatus::NotSampled),
        )
        .with_workload_role_evidence(evidence)
    }

    fn evidence(identity: ProcessIdentity, role: WorkloadRole) -> WorkloadRoleEvidence {
        WorkloadRoleEvidence::synthetic_fixture(identity, role)
    }

    fn accepted_snapshot(processes: Vec<ProcessObservation>) -> ProcessSnapshot {
        let scan = ProcessScan::new(10_000, true, processes).expect("test PIDs are unique");
        let mut application = ProcessApplication::new(OneScan(Some(scan)));
        application
            .refresh()
            .expect("the test scan succeeds")
            .clone()
    }

    fn attribution(snapshot: &ProcessSnapshot, pid: u32) -> &WorkloadRoleAttribution {
        snapshot
            .processes()
            .iter()
            .find(|process| process.identity().pid() == pid)
            .expect("the requested process is present")
            .workload_role_attribution()
    }

    #[test]
    fn explicit_evidence_attributes_each_suggested_role() {
        let cases = [
            (4_200, 100, WorkloadRole::Editor),
            (4_300, 200, WorkloadRole::BuildTool),
            (4_400, 300, WorkloadRole::CodingAgent),
            (4_500, 400, WorkloadRole::Worker),
        ];
        let snapshot = accepted_snapshot(
            cases
                .iter()
                .map(|(pid, ticks, role)| {
                    let identity = ProcessIdentity::from_filetime_ticks(*pid, Some(*ticks));
                    observation(identity, "same-name.exe", vec![evidence(identity, *role)])
                })
                .collect(),
        );

        for (pid, _, role) in cases {
            assert_eq!(
                attribution(&snapshot, pid),
                &WorkloadRoleAttribution::Attributed(role),
            );
        }
    }

    #[test]
    fn same_name_without_evidence_stays_unknown_and_does_not_inherit_a_role() {
        let identified = ProcessIdentity::from_filetime_ticks(4_200, Some(100));
        let unrelated = ProcessIdentity::from_filetime_ticks(4_300, Some(200));
        let snapshot = accepted_snapshot(vec![
            observation(
                identified,
                "editor.exe",
                vec![evidence(identified, WorkloadRole::Editor)],
            ),
            observation(unrelated, "editor.exe", vec![]),
        ]);

        assert_eq!(
            attribution(&snapshot, 4_300),
            &WorkloadRoleAttribution::Unknown(WorkloadRoleUnknownReason::MissingEvidence),
        );
    }

    #[test]
    fn role_evidence_requires_the_exact_verified_process_lifetime() {
        let reused_pid = ProcessIdentity::from_filetime_ticks(4_200, Some(101));
        let prior_lifetime = ProcessIdentity::from_filetime_ticks(4_200, Some(100));
        let snapshot = accepted_snapshot(vec![
            observation(
                reused_pid,
                "worker.exe",
                vec![evidence(prior_lifetime, WorkloadRole::Worker)],
            ),
            observation(
                ProcessIdentity::from_filetime_ticks(4_300, None),
                "unknown.exe",
                vec![evidence(
                    ProcessIdentity::from_filetime_ticks(4_300, None),
                    WorkloadRole::Worker,
                )],
            ),
            observation(
                ProcessIdentity::from_filetime_ticks(4_400, Some(0)),
                "unknown.exe",
                vec![evidence(
                    ProcessIdentity::from_filetime_ticks(4_400, Some(0)),
                    WorkloadRole::Worker,
                )],
            ),
        ]);

        assert_eq!(
            attribution(&snapshot, 4_200),
            &WorkloadRoleAttribution::Unknown(WorkloadRoleUnknownReason::StaleEvidence),
        );
        for pid in [4_300, 4_400] {
            assert_eq!(
                attribution(&snapshot, pid),
                &WorkloadRoleAttribution::Unknown(
                    WorkloadRoleUnknownReason::UnverifiedProcessIdentity,
                ),
            );
        }
    }

    #[test]
    fn conflicting_roles_remain_unresolved_in_deterministic_order() {
        let identity = ProcessIdentity::from_filetime_ticks(4_200, Some(100));
        let snapshot = accepted_snapshot(vec![observation(
            identity,
            "agent.exe",
            vec![
                evidence(identity, WorkloadRole::Worker),
                evidence(identity, WorkloadRole::CodingAgent),
                evidence(identity, WorkloadRole::Worker),
            ],
        )]);

        assert_eq!(
            attribution(&snapshot, 4_200),
            &WorkloadRoleAttribution::Conflicting(vec![
                WorkloadRole::CodingAgent,
                WorkloadRole::Worker,
            ]),
        );
    }

    #[test]
    fn workspace_association_stays_unavailable_without_workspace_evidence() {
        let identity = ProcessIdentity::from_filetime_ticks(4_200, Some(100));
        let application = ApplicationIdentity::new("fixture.ide", "Fixture IDE")
            .expect("fixture application identity is valid");
        let sample = accepted_snapshot(vec![
            observation(
                identity,
                "same-name.exe",
                vec![evidence(identity, WorkloadRole::Editor)],
            )
            .with_application_identity_evidence(vec![ApplicationIdentityEvidence::new(
                identity,
                application,
                ApplicationIdentityEvidenceKind::ExplicitSynthetic,
            )])
            .with_parent_pid(Some(4_100)),
        ])
        .processes()[0]
            .clone();

        assert_eq!(
            sample.workspace_association(),
            &WorkspaceAssociation::Unavailable(
                WorkspaceAssociationUnavailableReason::EvidenceNotCollected,
            ),
            "application identity, workload role, and parent PID do not prove a workspace",
        );
    }
}
