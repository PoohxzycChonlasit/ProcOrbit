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
import type { ProcessDto } from "../../lib/tauri/process-snapshot";

export interface ProcessInspectorProps {
  readonly process: ProcessDto | null;
  readonly snapshotAtUnixMs: number;
  readonly compact: boolean;
  readonly closeButtonRef: React.RefObject<HTMLButtonElement | null>;
  readonly panelRef: React.RefObject<HTMLElement | null>;
  readonly onClose: () => void;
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
            <dd>Unavailable in this snapshot</dd>
          </div>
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
