use std::collections::BTreeSet;

use crate::ProcessIdentity;

/// Opaque application grouping identity. It is separate from process lifetime
/// identity, display names, and parent relationships.
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct ApplicationIdentity {
    id: String,
    display_name: String,
}

impl ApplicationIdentity {
    pub fn new(id: impl Into<String>, display_name: impl Into<String>) -> Option<Self> {
        let id = id.into();
        let display_name = display_name.into();
        if id.trim().is_empty() || display_name.trim().is_empty() {
            return None;
        }
        Some(Self { id, display_name })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn display_name(&self) -> &str {
        &self.display_name
    }
}

/// Provenance of an application identity claim.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum ApplicationIdentityEvidenceSource {
    SyntheticFixture,
    WindowsAumid,
}

/// Provenance and confidence of an application identity claim.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApplicationIdentityEvidenceKind {
    ExplicitSynthetic,
    ExplicitWindowsAumid,
    TentativeSynthetic,
}

impl ApplicationIdentityEvidenceKind {
    pub const fn evidence_source(self) -> ApplicationIdentityEvidenceSource {
        match self {
            Self::ExplicitSynthetic | Self::TentativeSynthetic => {
                ApplicationIdentityEvidenceSource::SyntheticFixture
            }
            Self::ExplicitWindowsAumid => ApplicationIdentityEvidenceSource::WindowsAumid,
        }
    }

    pub const fn is_explicit(self) -> bool {
        matches!(self, Self::ExplicitSynthetic | Self::ExplicitWindowsAumid)
    }
}

/// An application claim bound to one exact process lifetime.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApplicationIdentityEvidence {
    process_identity: ProcessIdentity,
    application: ApplicationIdentity,
    kind: ApplicationIdentityEvidenceKind,
}

impl ApplicationIdentityEvidence {
    pub const fn new(
        process_identity: ProcessIdentity,
        application: ApplicationIdentity,
        kind: ApplicationIdentityEvidenceKind,
    ) -> Self {
        Self {
            process_identity,
            application,
            kind,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApplicationAttributionUnknownReason {
    MissingEvidence,
    StaleEvidence,
    UnverifiedProcessIdentity,
    ConflictingEvidenceSource,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ApplicationAttribution {
    Attributed {
        identity: ApplicationIdentity,
        evidence_source: ApplicationIdentityEvidenceSource,
    },
    Tentative {
        identity: ApplicationIdentity,
        evidence_source: ApplicationIdentityEvidenceSource,
    },
    Conflicting(Vec<ApplicationIdentity>),
    Unknown(ApplicationAttributionUnknownReason),
}

pub(crate) fn resolve_application_attribution(
    process_identity: ProcessIdentity,
    evidence: &[ApplicationIdentityEvidence],
) -> ApplicationAttribution {
    if !process_identity.is_verified() {
        return ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::UnverifiedProcessIdentity,
        );
    }
    if evidence.is_empty() {
        return ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::MissingEvidence,
        );
    }
    if evidence
        .iter()
        .any(|item| item.process_identity != process_identity)
    {
        return ApplicationAttribution::Unknown(ApplicationAttributionUnknownReason::StaleEvidence);
    }

    let mut candidates = BTreeSet::new();
    let mut sources = BTreeSet::new();
    let mut has_explicit = false;
    for item in evidence {
        candidates.insert(item.application.clone());
        sources.insert(item.kind.evidence_source());
        has_explicit |= item.kind.is_explicit();
    }

    if candidates.len() > 1 {
        return ApplicationAttribution::Conflicting(candidates.into_iter().collect());
    }
    let Some(identity) = candidates.into_iter().next() else {
        return ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::MissingEvidence,
        );
    };
    if sources.len() > 1 {
        return ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::ConflictingEvidenceSource,
        );
    }
    let Some(evidence_source) = sources.into_iter().next() else {
        return ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::MissingEvidence,
        );
    };
    if has_explicit {
        ApplicationAttribution::Attributed {
            identity,
            evidence_source,
        }
    } else {
        ApplicationAttribution::Tentative {
            identity,
            evidence_source,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process_identity(pid: u32, ticks: u64) -> ProcessIdentity {
        ProcessIdentity::from_filetime_ticks(pid, Some(ticks))
    }

    fn application(id: &str, name: &str) -> ApplicationIdentity {
        ApplicationIdentity::new(id, name).expect("fixture identity is nonempty")
    }

    fn evidence(
        identity: ProcessIdentity,
        application: ApplicationIdentity,
        kind: ApplicationIdentityEvidenceKind,
    ) -> ApplicationIdentityEvidence {
        ApplicationIdentityEvidence::new(identity, application, kind)
    }

    #[test]
    fn explicit_synthetic_evidence_attributes_only_its_exact_lifetime() {
        let process = process_identity(4_200, 100);
        let app = application("fixture.editor", "Fixture IDE");
        let evidence = [evidence(
            process,
            app.clone(),
            ApplicationIdentityEvidenceKind::ExplicitSynthetic,
        )];

        assert_eq!(
            resolve_application_attribution(process, &evidence),
            ApplicationAttribution::Attributed {
                identity: app,
                evidence_source: ApplicationIdentityEvidenceSource::SyntheticFixture,
            }
        );
    }

    #[test]
    fn tentative_evidence_is_not_promoted_to_attributed() {
        let process = process_identity(4_200, 100);
        let app = application("fixture.editor", "Fixture IDE");
        let evidence = [evidence(
            process,
            app.clone(),
            ApplicationIdentityEvidenceKind::TentativeSynthetic,
        )];

        assert_eq!(
            resolve_application_attribution(process, &evidence),
            ApplicationAttribution::Tentative {
                identity: app,
                evidence_source: ApplicationIdentityEvidenceSource::SyntheticFixture,
            }
        );
    }

    #[test]
    fn operating_system_application_identity_is_explicit_for_one_exact_lifetime() {
        let process = process_identity(4_200, 100);
        let app = application(
            "windows:aumid:PackageFamily!Editor",
            "Windows application (PackageFamily!Editor)",
        );
        let evidence = [evidence(
            process,
            app.clone(),
            ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
        )];

        assert_eq!(
            resolve_application_attribution(process, &evidence),
            ApplicationAttribution::Attributed {
                identity: app,
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            }
        );
        assert_eq!(
            resolve_application_attribution(process_identity(4_200, 101), &evidence),
            ApplicationAttribution::Unknown(ApplicationAttributionUnknownReason::StaleEvidence),
        );
    }

    #[test]
    fn mixed_provenance_for_same_identity_remains_conservatively_unknown() {
        let process = process_identity(4_200, 100);
        let app = application("shared.id", "Shared App");
        let evidence = [
            evidence(
                process,
                app.clone(),
                ApplicationIdentityEvidenceKind::ExplicitSynthetic,
            ),
            evidence(
                process,
                app,
                ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
            ),
        ];

        assert_eq!(
            resolve_application_attribution(process, &evidence),
            ApplicationAttribution::Unknown(
                ApplicationAttributionUnknownReason::ConflictingEvidenceSource
            ),
        );
    }

    #[test]
    fn same_display_label_does_not_merge_distinct_application_ids() {
        let first = application("windows:aumid:PackageFamily!Editor", "Fixture Editor");
        let second = application("windows:aumid:PackageFamily!Worker", "Fixture Editor");
        let first_process = process_identity(4_200, 100);
        let second_process = process_identity(4_201, 101);

        let first_attribution = resolve_application_attribution(
            first_process,
            &[evidence(
                first_process,
                first.clone(),
                ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
            )],
        );
        let second_attribution = resolve_application_attribution(
            second_process,
            &[evidence(
                second_process,
                second.clone(),
                ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
            )],
        );

        assert_eq!(
            first_attribution,
            ApplicationAttribution::Attributed {
                identity: first,
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            }
        );
        assert_eq!(
            second_attribution,
            ApplicationAttribution::Attributed {
                identity: second,
                evidence_source: ApplicationIdentityEvidenceSource::WindowsAumid,
            }
        );
        assert_ne!(first_attribution, second_attribution);
    }

    #[test]
    fn conflicting_explicit_evidence_is_sorted_and_not_resolved() {
        let process = process_identity(4_200, 100);
        let first = application("fixture.alpha", "Fixture Alpha");
        let second = application("fixture.beta", "Fixture Beta");
        let evidence = [
            evidence(
                process,
                second.clone(),
                ApplicationIdentityEvidenceKind::ExplicitSynthetic,
            ),
            evidence(
                process,
                first.clone(),
                ApplicationIdentityEvidenceKind::ExplicitSynthetic,
            ),
        ];

        assert_eq!(
            resolve_application_attribution(process, &evidence),
            ApplicationAttribution::Conflicting(vec![first, second]),
        );
    }

    #[test]
    fn conflicting_operating_system_application_ids_remain_unresolved() {
        let process = process_identity(4_200, 100);
        let first = application(
            "windows:aumid:Contoso!Editor",
            "Windows app (Contoso!Editor)",
        );
        let second = application(
            "windows:aumid:Contoso!Worker",
            "Windows app (Contoso!Worker)",
        );
        let evidence = [
            evidence(
                process,
                second.clone(),
                ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
            ),
            evidence(
                process,
                first.clone(),
                ApplicationIdentityEvidenceKind::ExplicitWindowsAumid,
            ),
        ];

        assert_eq!(
            resolve_application_attribution(process, &evidence),
            ApplicationAttribution::Conflicting(vec![first, second]),
        );
    }

    #[test]
    fn absent_and_pid_reuse_evidence_remain_unknown() {
        let current = process_identity(4_200, 101);
        let old_lifetime = process_identity(4_200, 100);
        let old_evidence = [evidence(
            old_lifetime,
            application("fixture.editor", "Fixture IDE"),
            ApplicationIdentityEvidenceKind::ExplicitSynthetic,
        )];

        assert_eq!(
            resolve_application_attribution(current, &[]),
            ApplicationAttribution::Unknown(ApplicationAttributionUnknownReason::MissingEvidence),
        );
        assert_eq!(
            resolve_application_attribution(current, &old_evidence),
            ApplicationAttribution::Unknown(ApplicationAttributionUnknownReason::StaleEvidence),
        );
    }

    #[test]
    fn unverified_same_pid_evidence_remains_unknown() {
        let app = application("fixture.editor", "Fixture IDE");
        for ticks in [None, Some(0)] {
            let process = ProcessIdentity::from_filetime_ticks(4_200, ticks);
            assert!(!process.is_verified());
            let evidence = [evidence(
                process,
                app.clone(),
                ApplicationIdentityEvidenceKind::ExplicitSynthetic,
            )];

            assert_eq!(
                resolve_application_attribution(process, &evidence),
                ApplicationAttribution::Unknown(
                    ApplicationAttributionUnknownReason::UnverifiedProcessIdentity
                ),
                "PID-only identity must not validate evidence for an unknown lifetime",
            );
        }
    }

    #[test]
    fn blank_application_identity_is_rejected() {
        assert!(ApplicationIdentity::new(" ", "Fixture IDE").is_none());
        assert!(ApplicationIdentity::new("fixture.editor", " ").is_none());
    }
}
