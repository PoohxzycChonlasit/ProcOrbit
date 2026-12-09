"use client";

import * as React from "react";

import { Button } from "../../components/ui/button";
import { ReloadIcon, SearchIcon } from "../../components/ui/icons";
import { Input } from "../../components/ui/input";
import type { DesktopSection } from "../../components/shell/desktop-shell";
import { OverviewDashboard } from "../overview/overview-dashboard";
import { ProcessInspector } from "../process-inspector/process-inspector";
import {
  PRIVATE_COMMIT_LABEL,
  PRIVATE_WORKING_SET_LABEL,
  RSS_MEMORY_LABEL,
} from "../../lib/metric-presentation";
import {
  getProcessSnapshot,
  isSyntheticBrowserPreviewActive,
  refreshProcessSnapshot,
} from "../../lib/tauri/process-snapshot";
import type { ProcessDto, ProcessSnapshotDto } from "../../lib/tauri/process-snapshot";
import { processIdentityKey } from "../../lib/process-presentation";
import {
  filterProcesses,
  maximumReadableMetric,
  pruneCollapsedProcessKeys,
  resolveSelectedProcess,
  snapshotMetricCoverageText,
  sortProcesses,
  summarizeSnapshotCoverage,
} from "./process-view";
import type {
  ObservationFilter,
  ProcessSort,
  ProcessSortField,
  ReadingFilter,
} from "./process-view";
import { ProcessTable } from "./process-table";
import {
  initialSnapshotLifecycleState,
  reduceSnapshotLifecycle,
} from "./snapshot-lifecycle";
import type { SnapshotLoadError } from "./snapshot-lifecycle";

function errorMessage(error: SnapshotLoadError): string | null {
  if (error === "initial") return "Could not load the process snapshot.";
  if (error === "refresh") return "Refresh failed; the previous snapshot remains visible.";
  return null;
}

const SNAPSHOT_COVERAGE_EXPLANATION =
  "Counts include finite observed readings with valid timestamps, including zero. Retained or invalid readings are excluded. Older samples show their age, and partial snapshots may omit processes.";

export interface ProcessExplorerProps {
  readonly activeSection?: DesktopSection;
  readonly onSelectSection?: (section: DesktopSection) => void;
}

export function ProcessExplorer({
  activeSection = "processes",
  onSelectSection,
}: ProcessExplorerProps = {}) {
  const [lifecycle, dispatch] = React.useReducer(
    reduceSnapshotLifecycle,
    initialSnapshotLifecycleState,
  );
  const [query, setQuery] = React.useState("");
  const [sort, setSort] = React.useState<ProcessSort>({ field: "name", direction: "asc" });
  const [observationFilter, setObservationFilter] = React.useState<ObservationFilter>("all");
  const [readingFilter, setReadingFilter] = React.useState<ReadingFilter>("all");
  const [groupByName, setGroupByName] = React.useState(false);
  const [groupByApplication, setGroupByApplication] = React.useState(false);
  const [hierarchyMode, setHierarchyMode] = React.useState(true);
  const [collapsedKeys, setCollapsedKeys] = React.useState<ReadonlySet<string>>(() => new Set());
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const selectedKeyRef = React.useRef<string | null>(null);
  const requestRef = React.useRef(0);
  const refreshInFlightRef = React.useRef(false);
  const snapshotTokenRef = React.useRef(0);
  const [snapshotToken, setSnapshotToken] = React.useState(0);
  const [compact, setCompact] = React.useState(false);
  const processButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const searchInput = React.useRef<HTMLInputElement>(null);
  const closeButton = React.useRef<HTMLButtonElement>(null);
  const inspectorPanel = React.useRef<HTMLElement>(null);
  const focusReturnKey = React.useRef<string | null>(null);
  const previousSelectedKey = React.useRef<string | null>(null);

  const updateSelectedKey = React.useCallback((key: string | null) => {
    selectedKeyRef.current = key;
    setSelectedKey(key);
  }, []);

  const loadSnapshot = React.useCallback(async (kind: "passive" | "refresh") => {
    if (kind === "refresh") {
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
    }

    const requestId = ++requestRef.current;
    dispatch({ type: "started", requestId });

    try {
      const nextSnapshot = await (kind === "refresh"
        ? refreshProcessSnapshot()
        : getProcessSnapshot());
      if (requestId !== requestRef.current) return;

      const nextToken = ++snapshotTokenRef.current;
      dispatch({ type: "succeeded", requestId, snapshot: nextSnapshot });
      setSnapshotToken(nextToken);
      setCollapsedKeys((current) => pruneCollapsedProcessKeys(current, nextSnapshot.processes, nextToken));

      const currentKey = selectedKeyRef.current;
      if (currentKey) {
        const remainsSelected = resolveSelectedProcess(nextSnapshot, currentKey, nextToken) !== null;
        if (!remainsSelected && inspectorPanel.current?.contains(document.activeElement)) {
          focusReturnKey.current = currentKey;
        }
        updateSelectedKey(remainsSelected ? currentKey : null);
      }
    } catch {
      if (requestId !== requestRef.current) return;
      dispatch({ type: "failed", requestId });
    } finally {
      if (kind === "refresh") refreshInFlightRef.current = false;
    }
  }, [updateSelectedKey]);

  React.useEffect(() => {
    void loadSnapshot("passive");
    return () => {
      requestRef.current += 1;
    };
  }, [loadSnapshot]);

  React.useEffect(() => {
    const media = window.matchMedia("(max-width: 1279px)");
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const dismissInspector = React.useCallback(() => {
    const key = selectedKeyRef.current;
    if (!key) return;
    focusReturnKey.current = key;
    updateSelectedKey(null);
  }, [updateSelectedKey]);

  React.useEffect(() => {
    const selectionChanged = previousSelectedKey.current !== selectedKey;
    previousSelectedKey.current = selectedKey;

    if (selectedKey && compact && selectionChanged) {
      closeButton.current?.focus();
      return;
    }
    if (selectedKey === null && focusReturnKey.current) {
      const trigger = processButtons.current.get(focusReturnKey.current);
      if (trigger?.isConnected && trigger.getClientRects().length > 0) trigger.focus();
      else searchInput.current?.focus();
      focusReturnKey.current = null;
    }
  }, [compact, selectedKey]);

  React.useEffect(() => {
    if (activeSection !== "processes" || !selectedKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismissInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeSection, dismissInspector, selectedKey]);

  const snapshot = lifecycle.snapshot;
  const snapshotCoverage = React.useMemo(
    () => snapshot ? summarizeSnapshotCoverage(snapshot) : null,
    [snapshot],
  );
  const visibleProcesses = React.useMemo(() => {
    if (!snapshot) return [];
    return sortProcesses(
      filterProcesses(
        snapshot.processes,
        query,
        observationFilter,
        readingFilter,
        snapshot.sampledAtUnixMs,
      ),
      sort,
    );
  }, [observationFilter, query, readingFilter, snapshot, sort]);
  const forceExpand = query.trim().length > 0
    || observationFilter !== "all"
    || readingFilter !== "all";
  const maximumCpu = snapshot
    ? maximumReadableMetric(snapshot.processes, "cpu", snapshot.sampledAtUnixMs)
    : null;
  const maximumMemory = snapshot
    ? maximumReadableMetric(snapshot.processes, "memory", snapshot.sampledAtUnixMs)
    : null;

  const selectedProcess = React.useMemo(() => {
    if (!snapshot || !selectedKey) return null;
    return resolveSelectedProcess(snapshot, selectedKey, snapshotToken);
  }, [selectedKey, snapshot, snapshotToken]);

  const onSort = (field: ProcessSortField) => {
    setSort((current) => current.field === field
      ? { field, direction: current.direction === "asc" ? "desc" : "asc" }
      : { field, direction: "asc" });
  };

  const onSelect = (process: ProcessDto) => {
    updateSelectedKey(processIdentityKey(process, snapshotToken));
  };

  const registerButton = (key: string, button: HTMLButtonElement | null) => {
    if (button) processButtons.current.set(key, button);
    else processButtons.current.delete(key);
  };

  const toggleCollapse = (key: string) => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const busy = lifecycle.status === "loading" || lifecycle.status === "refreshing";
  const snapshotStatus = snapshot
    ? `${snapshot.complete ? "Complete" : "Partial"} · #${snapshot.sequence}`
    : lifecycle.status === "loading"
      ? "Loading…"
      : "Unavailable";
  const activeModeNote = groupByName
    ? "Groups match displayed names only; they do not confirm process or application identity."
    : groupByApplication
      ? "Only explicit current attribution is grouped; tentative, conflicting, unknown, and retained rows stay separate."
      : hierarchyMode
        ? "Only exact parent lifetimes observed in this snapshot are nested; candidates and retained rows stay separate."
        : "Flat list of all matching snapshot rows.";
  const visibleError = errorMessage(lifecycle.error);
  const browserPreview = isSyntheticBrowserPreviewActive();
  const coverageItems = snapshotCoverage
    ? [
        {
          label: "CPU",
          title: "Host-normalized CPU coverage",
          value: snapshotMetricCoverageText(snapshotCoverage.cpu.validSampleCount, snapshotCoverage.observedRows),
        },
        {
          label: "RSS",
          title: RSS_MEMORY_LABEL,
          value: snapshotMetricCoverageText(snapshotCoverage.memoryRss.validSampleCount, snapshotCoverage.observedRows),
        },
        {
          label: "Commit",
          title: PRIVATE_COMMIT_LABEL,
          value: snapshotMetricCoverageText(snapshotCoverage.memoryPrivateCommit.validSampleCount, snapshotCoverage.observedRows),
        },
        {
          label: "Private WS",
          title: PRIVATE_WORKING_SET_LABEL,
          value: snapshotMetricCoverageText(snapshotCoverage.memoryPrivateWorkingSet.validSampleCount, snapshotCoverage.observedRows),
        },
      ]
    : null;

  const onInspectFromOverview = (process: ProcessDto) => {
    updateSelectedKey(processIdentityKey(process, snapshotToken));
    onSelectSection?.("processes");
  };

  if (activeSection === "overview") {
    return (
      <OverviewDashboard
        snapshot={snapshot}
        snapshotCoverage={snapshotCoverage}
        busy={busy}
        lifecycleStatus={lifecycle.status}
        visibleError={visibleError}
        browserPreview={
          process.env.NODE_ENV === "development"
          && process.env.NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW === "1"
          && browserPreview
        }
        onRefresh={() => void loadSnapshot("refresh")}
        onInspectProcess={onInspectFromOverview}
        onOpenProcesses={() => onSelectSection?.("processes")}
      />
    );
  }

  return (
    <div className="process-explorer-page">
      <header className="page-header">
        <div className="page-title-block">
          <div className="title-line">
            <h1>Process Explorer</h1>
            <span className="fixture-badge">
              {process.env.NODE_ENV === "development"
                && process.env.NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW === "1"
                && browserPreview
                ? "Synthetic preview"
                : "Fixture"}
            </span>
          </div>
        </div>
        <div className="page-actions">
          <label className="search-control">
            <span className="visually-hidden">Search process name or PID</span>
            <SearchIcon className="search-icon" />
            <Input
              ref={searchInput}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder="Search name or PID"
              autoComplete="off"
              aria-label="Search process name or PID"
            />
          </label>
          <Button onClick={() => void loadSnapshot("refresh")} disabled={busy} aria-label="Refresh snapshot">
            <ReloadIcon className="icon-size" />
            <span>Refresh</span>
          </Button>
        </div>
      </header>

      {visibleError && <div className="error-banner" role="alert">{visibleError}</div>}

      <section className="telemetry-strip" aria-label="Snapshot status and coverage">
        <div className="telemetry-status" role="status" aria-live="polite">
          <span className={`snapshot-indicator snapshot-${lifecycle.status}`} aria-hidden="true" />
          <span className="telemetry-state">{snapshotStatus}</span>
          {snapshotCoverage && (
            <span className="telemetry-rows">
              {snapshotCoverage.observedRows}/{snapshotCoverage.totalRows} observed
              {snapshotCoverage.retainedRows > 0 ? ` · ${snapshotCoverage.retainedRows} stale` : ""}
            </span>
          )}
          {lifecycle.status === "refreshing" && <span className="snapshot-substatus">Updating…</span>}
        </div>

        {coverageItems && (
          <dl className="telemetry-metrics">
            {coverageItems.map((item) => (
              <div key={item.label} className="telemetry-chip" title={item.title}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        )}

        <details className="info-disclosure">
          <summary aria-label="Reading and grouping details">Details</summary>
          <div className="info-disclosure-body">
            {coverageItems && (
              <dl className="telemetry-metrics-disclosure" aria-label="Metric coverage">
                {coverageItems.map((item) => (
                  <div key={item.label} className="telemetry-chip" title={item.title}>
                    <dt>{item.label}</dt>
                    <dd>{item.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            <p>{SNAPSHOT_COVERAGE_EXPLANATION}</p>
            <p>{activeModeNote}</p>
            <p>
              Fixture values are synthetic and remain in memory. Unknown readings are not zero.
              {snapshot && !snapshot.complete ? " Rows not observed during this partial scan are retained and marked stale." : ""}
            </p>
          </div>
        </details>
      </section>

      <div
        className={`process-workspace${compact ? " process-workspace-compact" : ""}`}
        data-inspector-open={selectedProcess ? "true" : "false"}
      >
        <section className="process-list-panel" aria-label="Process snapshot">
          {!snapshot && lifecycle.status === "loading" ? (
            <div className="loading-state" role="status">Loading the controlled fixture…</div>
          ) : !snapshot ? (
            <div className="empty-state" role="status">
              <h2>Snapshot unavailable</h2>
              <p>Open the controlled desktop fixture and reload the snapshot.</p>
            </div>
          ) : snapshot.processes.length === 0 ? (
            <div className="empty-state" role="status">
              <h2>No process rows in this snapshot</h2>
              <p>The controlled fixture returned an empty list.</p>
            </div>
          ) : (
            <>
              <div className="list-heading">
                <h2>Processes</h2>
                <span className="result-count">{visibleProcesses.length}/{snapshot.processes.length}</span>
              </div>
              <div className="process-controls" role="group" aria-label="Process view controls">
                <div className="process-filters" role="group" aria-label="Process filters">
                  <label className="filter-control">
                    <span>Observation</span>
                    <select
                      value={observationFilter}
                      onChange={(event) => setObservationFilter(event.currentTarget.value as ObservationFilter)}
                    >
                      <option value="all">All rows</option>
                      <option value="observed">Observed in snapshot</option>
                      <option value="retained">Retained rows</option>
                    </select>
                  </label>
                  <label className="filter-control">
                    <span>Readings</span>
                    <select
                      value={readingFilter}
                      onChange={(event) => setReadingFilter(event.currentTarget.value as ReadingFilter)}
                    >
                      <option value="all">All readings</option>
                      <option value="unavailable">Unavailable / invalid (CPU, RSS, commit)</option>
                    </select>
                  </label>
                </div>
                <div className="process-view-mode" role="group" aria-label="Process display mode">
                  <Button
                    className="group-toggle"
                    variant="quiet"
                    aria-pressed={!hierarchyMode && !groupByName && !groupByApplication}
                    onClick={() => {
                      setHierarchyMode(false);
                      setGroupByName(false);
                      setGroupByApplication(false);
                    }}
                  >List</Button>
                  <Button
                    className="group-toggle"
                    variant="quiet"
                    aria-pressed={hierarchyMode}
                    onClick={() => {
                      setHierarchyMode(true);
                      setGroupByName(false);
                      setGroupByApplication(false);
                    }}
                  >Relationships</Button>
                  <Button
                    className="group-toggle"
                    variant="quiet"
                    aria-pressed={groupByName}
                    onClick={() => {
                      setGroupByName(true);
                      setHierarchyMode(false);
                      setGroupByApplication(false);
                    }}
                  >Group names</Button>
                  <Button
                    className="group-toggle"
                    variant="quiet"
                    aria-pressed={groupByApplication}
                    onClick={() => {
                      setGroupByApplication(true);
                      setGroupByName(false);
                      setHierarchyMode(false);
                    }}
                  >Applications</Button>
                </div>
              </div>
              {visibleProcesses.length === 0 ? (
                <div className="empty-state empty-filter-state" role="status">
                  <h3>No matching processes</h3>
                  <p>Try another name or PID.</p>
                </div>
              ) : (
                <ProcessTable
                  processes={visibleProcesses}
                  snapshot={snapshot}
                  snapshotToken={snapshotToken}
                  selectedKey={selectedKey}
                  sort={sort}
                  groupByName={groupByName}
                  groupByApplication={groupByApplication}
                  hierarchy={hierarchyMode}
                  collapsedKeys={collapsedKeys}
                  forceExpand={forceExpand}
                  maximumCpu={maximumCpu}
                  maximumMemory={maximumMemory}
                  onSort={onSort}
                  onSelect={(process) => onSelect(process)}
                  registerButton={registerButton}
                  onToggleCollapse={toggleCollapse}
                />
              )}
            </>
          )}
        </section>

        <ProcessInspector
          process={selectedProcess}
          processes={snapshot?.processes ?? []}
          snapshotAtUnixMs={snapshot?.sampledAtUnixMs ?? Number.NaN}
          snapshotSequence={snapshot?.sequence ?? 0}
          compact={compact}
          closeButtonRef={closeButton}
          panelRef={inspectorPanel}
          onClose={dismissInspector}
        />
      </div>
    </div>
  );
}
