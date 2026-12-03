/// Why this process currently has no supported workspace association.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceAssociationUnavailableReason {
    /// The current source does not collect workspace evidence.
    EvidenceNotCollected,
}

/// Workspace attribution is separate from process, application, role, and
/// parent identity. It remains unavailable until direct workspace evidence is
/// collected and validated.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceAssociation {
    Unavailable(WorkspaceAssociationUnavailableReason),
}

impl WorkspaceAssociation {
    pub const fn evidence_not_collected() -> Self {
        Self::Unavailable(WorkspaceAssociationUnavailableReason::EvidenceNotCollected)
    }
}
