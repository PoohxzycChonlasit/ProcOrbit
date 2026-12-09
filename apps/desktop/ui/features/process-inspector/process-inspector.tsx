import * as React from "react";

import { Button } from "../../components/ui/button";
import { CloseIcon } from "../../components/ui/icons";
import { Measurement } from "../../components/ui/measurement";
import {
  hasVerifiedLifetimeIdentity,
  observationText,
  resourceAggregateRequestKey,
  selectResourceAggregateState,
} from "../../lib/process-presentation";
import {
  formatExactMemoryBytes,
  formatMonotonicWindowDuration,
  formatCpuPercent,
  formatMemoryBytes,
  getMetricTimestampState,
  metricTimestampText,
  PRIVATE_COMMIT_LABEL,
  PRIVATE_WORKING_SET_LABEL,
  RSS_MEMORY_LABEL,
  cpuAggregateBucketKey,
} from "../../lib/metric-presentation";
import {
  getProcessResourceAggregate,
} from "../../lib/tauri/process-snapshot";
import type {
  ProcessDto,
  ProcessIdentityReferenceDto,
  ProcessResourceAggregateDto,
  WorkloadRoleDto,
} from "../../lib/tauri/process-snapshot";

export interface ProcessInspectorProps {
  readonly process: ProcessDto | null;
  readonly processes: readonly ProcessDto[];
  readonly snapshotAtUnixMs: number;
  readonly snapshotSequence: number;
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

function applicationAttributionSummary(process: ProcessDto): string {
  const attribution = process.applicationAttribution;
  switch (attribution.kind) {
    case "attributed":
      return attribution.evidenceSource === "windowsAumid"
        ? `Windows AUMID attribution · ${attribution.identity.displayName} · ${attribution.identity.id}`
        : `Explicit synthetic attribution · ${attribution.identity.displayName} · ${attribution.identity.id}`;
    case "tentative":
      return `Tentative synthetic candidate · ${attribution.identity.displayName} · not grouped`;
    case "conflicting":
      return `Conflicting application evidence · ${attribution.candidates.map((candidate) => candidate.displayName).join(", ")}`;
    case "unknown":
      if (attribution.reason === "staleEvidence") {
        return "Unknown · evidence belongs to a different process lifetime";
      }
      if (attribution.reason === "identityUnverified") {
        return "Unknown · process lifetime identity is unverified";
      }
      if (attribution.reason === "conflictingEvidenceSource") {
        return "Unknown · conflicting application evidence provenance";
      }
      return "Unknown · no application identity evidence";
    case "stale":
      return "Stale · row was not observed in the current snapshot; attribution is withheld";
  }
}

function workloadRoleAttributionSummary(process: ProcessDto): string {
  const attribution = process.workloadRoleAttribution;
  const roleNames: Record<WorkloadRoleDto, string> = {
    editor: "Editor",
    buildTool: "Build tool",
    codingAgent: "Coding agent",
    worker: "Worker",
  };
  switch (attribution.kind) {
    case "attributed":
      return `Synthetic fixture evidence · ${roleNames[attribution.role]}`;
    case "conflicting":
      return `Conflicting synthetic role evidence · ${attribution.candidates.map((role) => roleNames[role]).join(", ")}`;
    case "unknown":
      if (attribution.reason === "staleEvidence") {
        return "Unknown · evidence belongs to a different process lifetime";
      }
      if (attribution.reason === "identityUnverified") {
        return "Unknown · process lifetime identity is unverified";
      }
      return "Unknown · no workload role evidence";
    case "stale":
      return "Stale · row was not observed in the current snapshot; workload role is withheld";
  }
}

function workspaceAssociationSummary(process: ProcessDto): string {
  switch (process.workspaceAssociation.kind) {
    case "unavailable":
      return "Unavailable · workspace evidence is not collected";
    case "stale":
      return "Stale · row was not observed in the current snapshot; association is withheld";
  }
}

type ResourceAggregateState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly aggregate: ProcessResourceAggregateDto }
  | { readonly kind: "unavailable"; readonly message: string }
  | { readonly kind: "error" };

interface ResourceAggregateResult {
  readonly requestKey: string | null;
  readonly state: ResourceAggregateState;
}

function initialResourceAggregateState(process: ProcessDto | null): ResourceAggregateState {
  if (process === null) return { kind: "idle" };
  if (!process.observedInSnapshot) {
    return {
      kind: "unavailable",
      message: "A retained process row is not included in a current subtree summary.",
    };
  }
  if (!hasVerifiedLifetimeIdentity(process)) {
    return {
      kind: "unavailable",
      message: "A subtree summary requires verified process lifetime identity.",
    };
  }
  return { kind: "loading" };
}

function coverageText(
  measured: number,
  members: number,
  scanComplete: boolean,
  membershipComplete: boolean,
  unresolvedRelationshipCount?: number,
): string {
  if (scanComplete && membershipComplete && measured === members) {
    return `Complete coverage · ${measured} of ${members} members measured`;
  }
  const reasons = [`${measured} of ${members} members measured`];
  if (!scanComplete) reasons.push("partial process scan");
  if (!membershipComplete) {
    reasons.push(unresolvedRelationshipCount && unresolvedRelationshipCount > 0
      ? `${unresolvedRelationshipCount} unresolved relationships in snapshot`
      : "subtree membership incomplete");
  }
  return `Partial coverage · ${reasons.join(" · ")}`;
}

function unknownCountText(counts: readonly { readonly status: string; readonly count: number }[]): string | null {
  if (counts.length === 0) return null;
  return counts.map(({ status, count }) => `${status}: ${count}`).join(" · ");
}

function sampleRangeText(snapshotAtUnixMs: number, oldest: number | null, newest: number | null): string {
  if (oldest === null && newest === null) return "Sample timestamps unavailable";
  const oldestText = metricTimestampText(getMetricTimestampState(snapshotAtUnixMs, oldest));
  const newestText = metricTimestampText(getMetricTimestampState(snapshotAtUnixMs, newest));
  return oldest === newest
    ? `Sample time · ${newestText.toLowerCase()}`
    : `Sample range · ${oldestText.toLowerCase()} to ${newestText.toLowerCase()}`;
}

function ResourceAggregateSummary({
  state,
  snapshotAtUnixMs,
}: {
  readonly state: ResourceAggregateState;
  readonly snapshotAtUnixMs: number;
}) {
  return (
    <section className="inspector-section resource-aggregate-section" aria-labelledby="subtree-resources-heading">
      <h3 id="subtree-resources-heading" className="inspector-section-title">Process subtree resources</h3>
      <p className="resource-aggregate-note">
        Includes this process and exact observed descendants only.
      </p>
      {state.kind === "loading" && <p className="resource-aggregate-state" role="status">Loading resource summary…</p>}
      {state.kind === "unavailable" && <p className="resource-aggregate-state" role="status">{state.message}</p>}
      {state.kind === "error" && (
        <p className="resource-aggregate-state" role="status">
          Summary unavailable for this snapshot. Refresh the snapshot and try again.
        </p>
      )}
      {state.kind === "ready" && (
        <>
          <div className="resource-aggregate-metric" data-resource="cpu">
            <span className="resource-aggregate-label">Host-normalized CPU</span>
            {state.aggregate.cpu.buckets.length > 1 && (
              <p className="resource-aggregate-note">Different sampling windows are not added together.</p>
            )}
            {state.aggregate.cpu.buckets.length > 0 ? (
              <ul className="resource-aggregate-buckets">
                {state.aggregate.cpu.buckets.map((bucket, index) => {
                  const duration = formatMonotonicWindowDuration(bucket.windowStartNs, bucket.windowEndNs);
                  return (
                    <li
                      className="resource-aggregate-bucket"
                      key={cpuAggregateBucketKey(bucket)}
                    >
                      <div className="resource-aggregate-value-row">
                        <span>Window {index + 1}</span>
                        <strong>
                          {bucket.sumPercent === null
                            ? bucket.overflowed ? "Unavailable · overflow" : "Unknown"
                            : formatCpuPercent(bucket.sumPercent)}
                        </strong>
                      </div>
                      <span className="resource-aggregate-meta">
                        {bucket.measuredProcessCount} of {bucket.groupMemberCount} members · {duration ?? "Window unavailable"} · {bucket.logicalProcessorCount} logical CPUs
                      </span>
                      <span className="resource-aggregate-meta">
                        {sampleRangeText(
                          snapshotAtUnixMs,
                          bucket.oldestWallSampledAtUnixMs,
                          bucket.newestWallSampledAtUnixMs,
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <strong className="resource-aggregate-value">Unknown</strong>
            )}
            <span className="resource-aggregate-meta">
              {coverageText(
                state.aggregate.cpu.measuredMemberCount,
                state.aggregate.cpu.memberCount,
                state.aggregate.cpu.scanComplete,
                state.aggregate.cpu.membershipComplete,
                state.aggregate.cpu.unresolvedRelationshipCount,
              )}
            </span>
            {unknownCountText(state.aggregate.cpu.unknownCounts) && (
              <span className="resource-aggregate-status">{unknownCountText(state.aggregate.cpu.unknownCounts)}</span>
            )}
          </div>

          <div className="resource-aggregate-metric" data-resource="memory">
            <span className="resource-aggregate-label">{PRIVATE_COMMIT_LABEL} known subtotal</span>
            <strong className="resource-aggregate-value">
              {state.aggregate.privateCommit.overflowed
                ? "Unavailable · subtotal overflow"
                : formatExactMemoryBytes(state.aggregate.privateCommit.knownSubtotalBytes) ?? "Unknown"}
            </strong>
            <span className="resource-aggregate-meta">
              {coverageText(
                state.aggregate.privateCommit.measuredMemberCount,
                state.aggregate.privateCommit.observedMemberCount,
                state.aggregate.privateCommit.scanComplete,
                state.aggregate.privateCommit.membershipComplete,
              )}
            </span>
            <span className="resource-aggregate-meta">
              {sampleRangeText(
                snapshotAtUnixMs,
                state.aggregate.privateCommit.oldestSampledAtUnixMs,
                state.aggregate.privateCommit.newestSampledAtUnixMs,
              )}
            </span>
            {unknownCountText(state.aggregate.privateCommit.unknownCounts) && (
              <span className="resource-aggregate-status">{unknownCountText(state.aggregate.privateCommit.unknownCounts)}</span>
            )}
          </div>

          <div className="resource-aggregate-metric" data-resource="memory">
            <span className="resource-aggregate-label">{PRIVATE_WORKING_SET_LABEL}</span>
            <strong className="resource-aggregate-value">
              {state.aggregate.privateWorkingSet.overflowed
                ? "Unavailable · subtotal overflow"
                : formatExactMemoryBytes(state.aggregate.privateWorkingSet.knownSubtotalBytes) ?? "Unknown"}
            </strong>
            <span className="resource-aggregate-meta">
              {coverageText(
                state.aggregate.privateWorkingSet.measuredMemberCount,
                state.aggregate.privateWorkingSet.observedMemberCount,
                state.aggregate.privateWorkingSet.scanComplete,
                state.aggregate.privateWorkingSet.membershipComplete,
              )}
            </span>
            <span className="resource-aggregate-meta">
              {sampleRangeText(
                snapshotAtUnixMs,
                state.aggregate.privateWorkingSet.oldestSampledAtUnixMs,
                state.aggregate.privateWorkingSet.newestSampledAtUnixMs,
              )}
            </span>
            {unknownCountText(state.aggregate.privateWorkingSet.unknownCounts) && (
              <span className="resource-aggregate-status">{unknownCountText(state.aggregate.privateWorkingSet.unknownCounts)}</span>
            )}
          </div>
          <p className="resource-aggregate-note">
            RSS is per process; shared pages make its sum non-unique.
          </p>
        </>
      )}
    </section>
  );
}

export function ProcessInspector({
  process,
  processes,
  snapshotAtUnixMs,
  snapshotSequence,
  compact,
  closeButtonRef,
  panelRef,
  onClose,
}: ProcessInspectorProps) {
  const [resourceAggregateResult, setResourceAggregateResult] = React.useState<ResourceAggregateResult>({
    requestKey: null,
    state: { kind: "idle" },
  });
  const resourceRequest = React.useRef(0);
  const requestedResourceKey = resourceAggregateRequestKey(process, snapshotSequence);
  const resourceAggregateState = selectResourceAggregateState(
    resourceAggregateResult.requestKey,
    requestedResourceKey,
    resourceAggregateResult.state,
    initialResourceAggregateState(process),
  );

  React.useEffect(() => {
    const request = ++resourceRequest.current;
    const requestKey = resourceAggregateRequestKey(process, snapshotSequence);
    if (process === null) {
      setResourceAggregateResult({ requestKey, state: { kind: "idle" } });
      return;
    }
    if (!process.observedInSnapshot) {
      setResourceAggregateResult({ requestKey, state: initialResourceAggregateState(process) });
      return;
    }
    if (!hasVerifiedLifetimeIdentity(process)) {
      setResourceAggregateResult({ requestKey, state: initialResourceAggregateState(process) });
      return;
    }

    setResourceAggregateResult({ requestKey, state: { kind: "loading" } });
    void getProcessResourceAggregate(process, snapshotSequence).then((aggregate) => {
      if (resourceRequest.current === request) {
        setResourceAggregateResult({ requestKey, state: { kind: "ready", aggregate } });
      }
    }).catch(() => {
      if (resourceRequest.current === request) {
        setResourceAggregateResult({ requestKey, state: { kind: "error" } });
      }
    });

    return () => {
      if (resourceRequest.current === request) resourceRequest.current += 1;
    };
  }, [process, snapshotSequence]);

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
      tabIndex={0}
      aria-label="Process inspector"
      aria-labelledby="inspector-title"
      data-open="true"
    >
      <header className="inspector-header">
        <div className="inspector-title-group">
          <h2 id="inspector-title" className="inspector-title">
            {process.name ?? "Unknown process"}
          </h2>
          <div className="inspector-header-meta">
            <span className="inspector-pid">PID {process.pid}</span>
            <span className="inspector-observation" data-observed={process.observedInSnapshot ? "true" : "false"}>
              {observationText(process.observedInSnapshot)}
            </span>
          </div>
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
        <h3 id="identity-heading" className="inspector-section-title">Attribution</h3>
        <dl className="detail-list inspector-attribution">
          <div className="detail-row">
            <dt>Application</dt>
            <dd>{applicationAttributionSummary(process)}</dd>
          </div>
          <div className="detail-row">
            <dt>Workload role</dt>
            <dd>{workloadRoleAttributionSummary(process)}</dd>
          </div>
          <div className="detail-row">
            <dt>Workspace</dt>
            <dd>{workspaceAssociationSummary(process)}</dd>
          </div>
        </dl>
        <details className="inspector-evidence">
          <summary>Identity and relationship evidence</summary>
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
        </details>
      </section>

      <ResourceAggregateSummary
        state={resourceAggregateState}
        snapshotAtUnixMs={snapshotAtUnixMs}
      />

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
    </aside>
  );
}
