import * as React from "react";

import { Button } from "../../components/ui/button";
import { CloseIcon } from "../../components/ui/icons";
import { Measurement } from "../../components/ui/measurement";
import { hasVerifiedLifetimeIdentity, observationText } from "../../lib/process-presentation";
import {
  formatCpuPercent,
  formatMemoryBytes,
  PRIVATE_COMMIT_LABEL,
  PRIVATE_WORKING_SET_LABEL,
  RSS_MEMORY_LABEL,
} from "../../lib/metric-presentation";
import type { ProcessDto, ProcessIdentityReferenceDto } from "../../lib/tauri/process-snapshot";

export interface ProcessInspectorProps {
  readonly process: ProcessDto | null;
  readonly processes: readonly ProcessDto[];
  readonly snapshotAtUnixMs: number;
  readonly compact: boolean;
  readonly closeButtonRef: React.RefObject<HTMLButtonElement | null>;
  readonly panelRef: React.RefObject<HTMLElement | null>;
  readonly onClose: () => void;
}

function findParentRow(
  identity: ProcessIdentityReferenceDto,
  processes: readonly ProcessDto[],
): ProcessDto | null {
  if (identity.startedAtFiletimeTicks === null) return null;
  return processes.find((candidate) =>
    candidate.pid === identity.pid
    && candidate.identityVerified
    && candidate.observedInSnapshot
    && candidate.startedAtFiletimeTicks === identity.startedAtFiletimeTicks,
  ) ?? null;
}

function relationshipSummary(process: ProcessDto, processes: readonly ProcessDto[]): {
  readonly text: string;
  readonly parent: ProcessDto | null;
  readonly candidate: boolean;
} {
  if (!process.observedInSnapshot || process.relationship.kind === "notObserved") {
    return {
      text: "This row was retained from an earlier partial scan. Its relationship was not resolved in the current observation.",
      parent: null,
      candidate: false,
    };
  }

  const relationship = process.relationship;
  switch (relationship.kind) {
    case "resolved":
      {
        const parent = findParentRow(relationship.parent, processes);
        if (!hasVerifiedLifetimeIdentity(process) || parent === null || process.pid === parent.pid) {
          return {
            text: "Rust marked an exact parent link, but the exact observed lifetime is not available for this row. The UI leaves it unresolved.",
            parent: null,
            candidate: false,
          };
        }
        return {
          text: "Exact parent lifetime supplied by the source and verified by Rust against this snapshot.",
          parent,
          candidate: false,
        };
      }
    case "candidate":
      return {
        text: "Tentative PID-only candidate. It is not treated as verified ancestry or included in hierarchy totals.",
        parent: findParentRow(relationship.parent, processes),
        candidate: true,
      };
    case "noParent":
      return { text: "The source explicitly reported that this process has no parent.", parent: null, candidate: false };
    case "noEvidence":
      return { text: "The source did not provide parent evidence.", parent: null, candidate: false };
    case "unresolved": {
      const descriptions: Record<typeof relationship.reason, string> = {
        SelfReference: "The source named this process as its own parent.",
        ParentNotFound: `Parent PID ${relationship.parentPid ?? "unknown"} was not present in the snapshot.`,
        ParentIdentityUnavailable: `Parent PID ${relationship.parentPid ?? "unknown"} has no verified lifetime identity.`,
        ChildIdentityUnverified: "This process lifetime could not be verified.",
        ParentIdentityUnverified: "The proposed parent lifetime could not be verified.",
        ParentStartedAfterChild: "The proposed parent started after this process.",
        ParentStartOrderAmbiguous: "Creation times do not establish parent-before-child order.",
        ParentIdentityMismatch: "The source's exact parent identity did not match the observed lifetime.",
        CycleRejected: "The proposed relationship would create a cycle.",
      };
      const identity = relationship.parent ?? relationship.expectedParent ?? relationship.observedParent ?? null;
      return {
        text: descriptions[relationship.reason],
        parent: identity ? findParentRow(identity, processes) : null,
        candidate: false,
      };
    }
  }
}

function displayStartTime(value: number | null): string | null {
  if (value === null || !Number.isSafeInteger(value) || Math.abs(value) > 8.64e15) return null;
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

export function ProcessInspector({
  process,
  processes,
  snapshotAtUnixMs,
  compact,
  closeButtonRef,
  panelRef,
  onClose,
}: ProcessInspectorProps) {
  if (process === null) {
    return (
      <aside className="inspector-panel inspector-empty" aria-label="Process inspector">
        <h2>Process inspector</h2>
        <p>Select a process to inspect its identity and resource readings.</p>
      </aside>
    );
  }

  const identityVerified = hasVerifiedLifetimeIdentity(process);
  const startTime = displayStartTime(process.startedAtUnixMs);
  const relationship = relationshipSummary(process, processes);

  return (
    <aside
      ref={panelRef}
      className={`inspector-panel${compact ? " inspector-compact" : ""}`}
      aria-label="Process inspector"
      aria-labelledby="inspector-title"
      data-open="true"
    >
      <header className="inspector-header">
        <div className="inspector-title-group">
          <h2 id="inspector-title" className="inspector-title">
            {process.name ?? "Unknown process"}
          </h2>
          <p className="inspector-pid">PID {process.pid}</p>
        </div>
        <Button
          ref={closeButtonRef}
          className="inspector-close"
          variant="quiet"
          size="icon"
          aria-label="Close process inspector"
          onClick={onClose}
        >
          <CloseIcon className="icon-size" />
        </Button>
      </header>

      <section className="inspector-section" aria-labelledby="identity-heading">
        <h3 id="identity-heading" className="inspector-section-title">Identity</h3>
        <dl className="detail-list">
          <div className="detail-row">
            <dt>Lifetime identity</dt>
            <dd>{identityVerified ? "Verified · PID and creation time" : "Creation time unavailable · lifetime unverified"}</dd>
          </div>
          {startTime && (
            <div className="detail-row">
              <dt>Start time (display)</dt>
              <dd>{startTime}</dd>
            </div>
          )}
          <div className="detail-row">
            <dt>Observation</dt>
            <dd>{observationText(process.observedInSnapshot)}</dd>
          </div>
          <div className="detail-row">
            <dt>Parent relationship</dt>
            <dd>{relationship.text}</dd>
          </div>
          {relationship.parent && (
            <div className="detail-row">
              <dt>{relationship.candidate ? "Candidate parent" : "Parent process"}</dt>
              <dd>
                {relationship.parent.name ?? "Unknown process"} · PID {relationship.parent.pid}
                {relationship.candidate ? " · tentative" : " · exact lifetime"}
              </dd>
            </div>
          )}
        </dl>
      </section>

      <section className="inspector-section" aria-labelledby="measurements-heading">
        <h3 id="measurements-heading" className="inspector-section-title">Resource readings</h3>
        <Measurement
          label="CPU"
          resource="cpu"
          metric={process.cpu}
          snapshotAtUnixMs={snapshotAtUnixMs}
          formatValue={formatCpuPercent}
        />
        <Measurement
          label={RSS_MEMORY_LABEL}
          resource="memory"
          metric={process.memoryRss}
          snapshotAtUnixMs={snapshotAtUnixMs}
          formatValue={formatMemoryBytes}
        />
        <Measurement
          label={PRIVATE_COMMIT_LABEL}
          resource="memory"
          metric={process.memoryPrivateCommit}
          snapshotAtUnixMs={snapshotAtUnixMs}
          formatValue={formatMemoryBytes}
        />
        <Measurement
          label={PRIVATE_WORKING_SET_LABEL}
          resource="memory"
          metric={process.memoryPrivateWorkingSet}
          snapshotAtUnixMs={snapshotAtUnixMs}
          formatValue={formatMemoryBytes}
        />
      </section>

      <p className="inspector-fixture-note">Synthetic fixture data · read only</p>
    </aside>
  );
}
