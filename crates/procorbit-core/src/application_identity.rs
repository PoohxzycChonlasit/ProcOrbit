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

/// Confidence carried by explicitly supplied synthetic fixture evidence.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApplicationIdentityEvidenceKind {
    ExplicitSynthetic,
    TentativeSynthetic,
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
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ApplicationAttribution {
    Attributed(ApplicationIdentity),
    Tentative(ApplicationIdentity),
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
    let mut has_explicit = false;
    for item in evidence {
        candidates.insert(item.application.clone());
        has_explicit |= item.kind == ApplicationIdentityEvidenceKind::ExplicitSynthetic;
    }

    if candidates.len() > 1 {
        return ApplicationAttribution::Conflicting(candidates.into_iter().collect());
    }
    let Some(identity) = candidates.into_iter().next() else {
        return ApplicationAttribution::Unknown(
            ApplicationAttributionUnknownReason::MissingEvidence,
        );
    };
    if has_explicit {
        ApplicationAttribution::Attributed(identity)
    } else {
        ApplicationAttribution::Tentative(identity)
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
            ApplicationAttribution::Attributed(app)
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
            ApplicationAttribution::Tentative(app)
        );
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
