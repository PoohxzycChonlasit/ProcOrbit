"use client";

import * as React from "react";

import { Button } from "../../components/ui/button";
import { ReloadIcon } from "../../components/ui/icons";
import {
  formatCpuPercent,
  formatMemoryBytes,
  getMetricTimestampState,
} from "../../lib/metric-presentation";
import type { ProcessDto, ProcessSnapshotDto } from "../../lib/tauri/process-snapshot";
import type { summarizeSnapshotCoverage } from "../process-explorer/process-view";
import { formatHostBytes, hostMemorySummary, rankTopConsumers } from "./overview-view";

export interface OverviewDashboardProps {
  readonly snapshot: ProcessSnapshotDto | null;
  readonly snapshotCoverage: ReturnType<typeof summarizeSnapshotCoverage> | null;
  readonly busy: boolean;
  readonly lifecycleStatus: "idle" | "loading" | "ready" | "refreshing" | "error";
  readonly visibleError: string | null;
  readonly browserPreview: boolean;
  readonly onRefresh: () => void;
  readonly onInspectProcess: (process: ProcessDto) => void;
  readonly onOpenProcesses: () => void;
}

function provenanceLabel(provenance: string | undefined, browserPreview: boolean): string {
  if (provenance === "windowsSystemApi") return "Windows API";
  if (provenance === "syntheticFixture") {
    return browserPreview ? "Synthetic preview" : "Synthetic fixture";
  }
  return browserPreview ? "Synthetic preview" : "Fixture";
}

export function OverviewDashboard({
  snapshot,
  snapshotCoverage,
  busy,
  lifecycleStatus,
  visibleError,
  browserPreview,
  onRefresh,
  onInspectProcess,
  onOpenProcesses,
}: OverviewDashboardProps) {
  const hostMetrics = snapshot?.hostMetrics;
  const snapshotAt = snapshot?.sampledAtUnixMs ?? Number.NaN;

  const hostCpuValid = React.useMemo(() => {
    if (!hostMetrics || !snapshot) return null;
    const cpu = hostMetrics.cpu;
    if (cpu.status !== null || cpu.value === null || !Number.isFinite(cpu.value)) return null;
    const ts = getMetricTimestampState(snapshotAt, cpu.sampledAtUnixMs);
    if (ts.kind !== "same-millisecond" && ts.kind !== "past") return null;
    return Math.max(0, Math.min(100, cpu.value));
  }, [hostMetrics, snapshot, snapshotAt]);

  const memorySummary = React.useMemo(() => {
    if (!snapshot) return null;
    const summary = hostMemorySummary(hostMetrics);
    if (!summary) return null;
    const ts = getMetricTimestampState(snapshotAt, summary.sampledAtUnixMs);
    if (ts.kind !== "same-millisecond" && ts.kind !== "past") return null;
    return summary;
  }, [hostMetrics, snapshot, snapshotAt]);

  const topCpu = React.useMemo(
    () => (snapshot ? rankTopConsumers(snapshot.processes, "cpu", snapshotAt, 5) : []),
    [snapshot, snapshotAt],
  );
  const topMemory = React.useMemo(
    () => (snapshot ? rankTopConsumers(snapshot.processes, "memory", snapshotAt, 5) : []),
    [snapshot, snapshotAt],
  );
  const maxCpu = topCpu[0]?.value ?? 0;
  const maxMemory = topMemory[0]?.value ?? 0;

  const snapshotStatus = snapshot
    ? `${snapshot.complete ? "Complete" : "Partial"} · #${snapshot.sequence}`
    : lifecycleStatus === "loading"
      ? "Loading…"
      : "Unavailable";

  return (
    <div className="overview-page">
      <header className="page-header">
        <div className="page-title-block">
          <div className="title-line">
            <h1>Overview</h1>
            <span className="fixture-badge">
              {provenanceLabel(hostMetrics?.provenance, browserPreview)}
            </span>
          </div>
        </div>
        <div className="page-actions">
          <Button variant="quiet" onClick={onOpenProcesses}>
            All Processes
          </Button>
          <Button onClick={onRefresh} disabled={busy} aria-label="Refresh snapshot">
            <ReloadIcon className="icon-size" />
            <span>Refresh</span>
          </Button>
        </div>
      </header>

      {visibleError && <div className="error-banner" role="alert">{visibleError}</div>}

      <section className="telemetry-strip" aria-label="Snapshot status and coverage">
        <div className="telemetry-status" role="status" aria-live="polite">
          <span className={`snapshot-indicator snapshot-${lifecycleStatus}`} aria-hidden="true" />
          <span className="telemetry-state">{snapshotStatus}</span>
          {snapshotCoverage && (
            <span className="telemetry-rows">
              {snapshotCoverage.observedRows}/{snapshotCoverage.totalRows} observed
              {snapshotCoverage.retainedRows > 0 ? ` · ${snapshotCoverage.retainedRows} stale` : ""}
            </span>
          )}
          {lifecycleStatus === "refreshing" && <span className="snapshot-substatus">Updating…</span>}
        </div>

        <details className="info-disclosure">
          <summary aria-label="Overview metric details">Details</summary>
          <div className="info-disclosure-body">
            <p>
              Host CPU and physical memory are read independently from process RSS.
              Only observed rows with valid timestamps appear in top consumer rankings.
            </p>
            <p>
              Fixture values are synthetic and remain in memory. Unknown readings are not zero.
            </p>
          </div>
        </details>
      </section>

      <div className="overview-grid">
        <section className="overview-card" aria-label="Host CPU utilization">
          <div className="overview-card-header">
            <h2>Host CPU</h2>
            <span className="overview-card-meta">
              {hostMetrics?.processorGroupCount
                ? `${hostMetrics.processorGroupCount} group`
                : "Scope unknown"}
            </span>
          </div>
          <div className="overview-primary-value">
            {hostCpuValid !== null
              ? formatCpuPercent(hostCpuValid)
              : hostMetrics?.cpu.status ?? "Unavailable"}
          </div>
          <div className="overview-bar-track" aria-hidden="true">
            <div
              className="overview-bar-fill overview-bar-cpu"
              style={{ width: `${hostCpuValid ?? 0}%` }}
            />
          </div>
        </section>

        <section className="overview-card" aria-label="Host physical memory">
          <div className="overview-card-header">
            <h2>Physical Memory</h2>
            <span className="overview-card-meta">
              {memorySummary ? `${memorySummary.usedPercent.toFixed(1)}% used` : "Unavailable"}
            </span>
          </div>
          <div className="overview-primary-value">
            {memorySummary
              ? `${formatHostBytes(memorySummary.usedBytes)} / ${formatHostBytes(memorySummary.totalBytes)}`
              : hostMetrics?.memory.status ?? "Unavailable"}
          </div>
          <div className="overview-bar-track" aria-hidden="true">
            <div
              className="overview-bar-fill overview-bar-memory"
              style={{ width: `${memorySummary ? Math.min(100, memorySummary.usedPercent) : 0}%` }}
            />
          </div>
          {memorySummary && (
            <div className="overview-card-foot">
              Available: {formatHostBytes(memorySummary.availableBytes)}
            </div>
          )}
        </section>
      </div>

      <div className="overview-grid">
        <section className="overview-card" aria-label="Top CPU consumers">
          <div className="overview-card-header">
            <h2>Top CPU</h2>
            <span className="overview-card-meta">{topCpu.length} eligible</span>
          </div>
          {topCpu.length === 0 ? (
            <p className="overview-empty">No eligible CPU readings.</p>
          ) : (
            <ul className="consumer-list">
              {topCpu.map(({ process, value }) => (
                <li key={`${process.pid}:${process.startedAtFiletimeTicks ?? "unverified"}`}>
                  <button
                    type="button"
                    className="consumer-row"
                    onClick={() => onInspectProcess(process)}
                  >
                    <span className="consumer-name">
                      {process.name ?? `PID ${process.pid}`}
                      <span className="consumer-pid">#{process.pid}</span>
                    </span>
                    <span className="consumer-bar-wrap" aria-hidden="true">
                      <span
                        className="consumer-bar overview-bar-cpu"
                        style={{ width: `${maxCpu > 0 ? Math.min(100, (value / maxCpu) * 100) : 0}%` }}
                      />
                    </span>
                    <span className="consumer-value">{formatCpuPercent(value)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="overview-card" aria-label="Top Memory consumers">
          <div className="overview-card-header">
            <h2>Top Memory (RSS)</h2>
            <span className="overview-card-meta">{topMemory.length} eligible</span>
          </div>
          {topMemory.length === 0 ? (
            <p className="overview-empty">No eligible memory readings.</p>
          ) : (
            <ul className="consumer-list">
              {topMemory.map(({ process, value }) => (
                <li key={`${process.pid}:${process.startedAtFiletimeTicks ?? "unverified"}`}>
                  <button
                    type="button"
                    className="consumer-row"
                    onClick={() => onInspectProcess(process)}
                  >
                    <span className="consumer-name">
                      {process.name ?? `PID ${process.pid}`}
                      <span className="consumer-pid">#{process.pid}</span>
                    </span>
                    <span className="consumer-bar-wrap" aria-hidden="true">
                      <span
                        className="consumer-bar overview-bar-memory"
                        style={{ width: `${maxMemory > 0 ? Math.min(100, (value / maxMemory) * 100) : 0}%` }}
                      />
                    </span>
                    <span className="consumer-value">{formatMemoryBytes(value)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
