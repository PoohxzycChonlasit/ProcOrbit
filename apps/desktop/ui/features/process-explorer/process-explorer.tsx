"use client";

import * as React from "react";

import { Button } from "../../components/ui/button";
import { SearchIcon, ReloadIcon } from "../../components/ui/icons";
import { Input } from "../../components/ui/input";
import { Measurement } from "../../components/ui/measurement";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../../components/ui/table";
import { getProcessSnapshot } from "../../lib/tauri/process-snapshot";
import type { ProcessDto, ProcessSnapshotDto } from "../../lib/tauri/process-snapshot";
import { observationText, processIdentityKey } from "../../lib/process-presentation";
import {
  filterProcesses,
  resolveSelectedProcess,
  sortProcesses,
} from "./process-view";
import type { ProcessSort, ProcessSortField } from "./process-view";
import { ProcessInspector } from "../process-inspector/process-inspector";

type LoadState = "loading" | "refreshing" | "ready" | "error";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected snapshot error.";
}

function formatCpu(value: number): string {
  return `${new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)}%`;
}

function formatMemory(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

interface SortHeadingProps {
  readonly field: ProcessSortField;
  readonly label: string;
  readonly sort: ProcessSort;
  readonly onSort: (field: ProcessSortField) => void;
}

function SortHeading({ field, label, sort, onSort }: SortHeadingProps) {
  const active = sort.field === field;
  const direction = active ? sort.direction : null;
  const ariaSort = direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none";

  return (
    <TableHead aria-sort={ariaSort}>
      <button
        className="sort-button"
        type="button"
        aria-label={`Sort by ${label}${direction ? `, ${ariaSort}` : ""}`}
        onClick={() => onSort(field)}
      >
        <span>{label}</span>
        <span className="sort-indicator" aria-hidden="true">{direction === "asc" ? "↑" : direction === "desc" ? "↓" : "↕"}</span>
      </button>
    </TableHead>
  );
}

interface ProcessRowProps {
  readonly process: ProcessDto;
  readonly snapshot: ProcessSnapshotDto;
  readonly selected: boolean;
  readonly onSelect: (process: ProcessDto, button: HTMLButtonElement) => void;
  readonly registerButton: (key: string, button: HTMLButtonElement | null) => void;
}

function ProcessRow({ process, snapshot, selected, onSelect, registerButton }: ProcessRowProps) {
  const key = processIdentityKey(process, snapshot.sequence);
  const name = process.name ?? "Unknown process";
  const identityHint = process.identityVerified ? "" : ", lifetime identity unverified";

  return (
    <TableRow aria-selected={selected} data-selected={selected ? "true" : undefined}>
      <TableCell className="process-name-cell">
        <button
          ref={(element) => registerButton(key, element)}
          className="process-select"
          type="button"
          aria-pressed={selected}
          aria-label={`Inspect ${name}, PID ${process.pid}${identityHint}`}
          onClick={(event) => onSelect(process, event.currentTarget)}
        >
          <span className="process-name">{name}</span>
          <span className={`observation-label${process.observedInSnapshot ? "" : " observation-retained"}`}>
            {observationText(process.observedInSnapshot)}
          </span>
        </button>
      </TableCell>
      <TableCell className="numeric-cell">{process.pid}</TableCell>
      <TableCell>
        <Measurement
          label="CPU"
          compact
          metric={process.cpu}
          snapshotAtUnixMs={snapshot.sampledAtUnixMs}
          formatValue={formatCpu}
        />
      </TableCell>
      <TableCell>
        <Measurement
          label="Memory"
          compact
          metric={process.memoryRss}
          snapshotAtUnixMs={snapshot.sampledAtUnixMs}
          formatValue={formatMemory}
        />
      </TableCell>
      <TableCell className="observation-cell">
        <span className={`observation-label${process.observedInSnapshot ? "" : " observation-retained"}`}>
          {observationText(process.observedInSnapshot)}
        </span>
      </TableCell>
    </TableRow>
  );
}

export function ProcessExplorer() {
  const [snapshot, setSnapshot] = React.useState<ProcessSnapshotDto | null>(null);
  const snapshotRef = React.useRef<ProcessSnapshotDto | null>(null);
  const requestRef = React.useRef(0);
  const [loadState, setLoadState] = React.useState<LoadState>("loading");
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [sort, setSort] = React.useState<ProcessSort>({ field: "name", direction: "asc" });
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const [compact, setCompact] = React.useState(false);
  const processButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const searchInput = React.useRef<HTMLInputElement>(null);
  const closeButton = React.useRef<HTMLButtonElement>(null);
  const focusReturnKey = React.useRef<string | null>(null);
  const previousSelectedKey = React.useRef<string | null>(null);

  const loadSnapshot = React.useCallback(async () => {
    const requestId = ++requestRef.current;
    const hadSnapshot = snapshotRef.current !== null;
    setLoadState(hadSnapshot ? "refreshing" : "loading");
    setLoadError(null);

    try {
      const nextSnapshot = await getProcessSnapshot();
      if (requestId !== requestRef.current) return;
      snapshotRef.current = nextSnapshot;
      setSnapshot(nextSnapshot);
      setSelectedKey((current) => current && resolveSelectedProcess(nextSnapshot, current) ? current : null);
      setLoadState("ready");
    } catch (error) {
      if (requestId !== requestRef.current) return;
      setLoadError(errorText(error));
      setLoadState(snapshotRef.current ? "ready" : "error");
    }
  }, []);

  React.useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  React.useEffect(() => {
    const media = window.matchMedia("(max-width: 1279px)");
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const dismissInspector = React.useCallback(() => {
    focusReturnKey.current = selectedKey;
    setSelectedKey(null);
  }, [selectedKey]);

  React.useEffect(() => {
    if (previousSelectedKey.current && selectedKey === null && !focusReturnKey.current) {
      focusReturnKey.current = previousSelectedKey.current;
    }
    previousSelectedKey.current = selectedKey;
  }, [selectedKey]);

  React.useEffect(() => {
    if (selectedKey && compact) {
      closeButton.current?.focus();
      return;
    }
    if (selectedKey === null && focusReturnKey.current) {
      const trigger = processButtons.current.get(focusReturnKey.current);
      if (trigger?.isConnected) trigger.focus();
      else searchInput.current?.focus();
      focusReturnKey.current = null;
    }
  }, [compact, selectedKey]);

  React.useEffect(() => {
    if (!selectedKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismissInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dismissInspector, selectedKey]);

  const visibleProcesses = React.useMemo(() => {
    if (!snapshot) return [];
    return sortProcesses(filterProcesses(snapshot.processes, query), sort);
  }, [query, snapshot, sort]);

  const selectedProcess = React.useMemo(() => {
    if (!snapshot || !selectedKey) return null;
    return resolveSelectedProcess(snapshot, selectedKey);
  }, [selectedKey, snapshot]);

  const onSort = (field: ProcessSortField) => {
    setSort((current) => current.field === field
      ? { field, direction: current.direction === "asc" ? "desc" : "asc" }
      : { field, direction: "asc" });
  };

  const onSelect = (process: ProcessDto) => {
    if (!snapshot) return;
    setSelectedKey(processIdentityKey(process, snapshot.sequence));
  };

  const registerButton = (key: string, button: HTMLButtonElement | null) => {
    if (button) processButtons.current.set(key, button);
    else processButtons.current.delete(key);
  };

  const busy = loadState === "loading" || loadState === "refreshing";
  const snapshotStatus = snapshot
    ? `${snapshot.complete ? "Complete" : "Partial"} snapshot · ${snapshot.processes.length} process rows · sequence ${snapshot.sequence}`
    : loadState === "loading"
      ? "Loading the controlled fixture snapshot…"
      : "Snapshot unavailable";

  return (
    <div className="process-explorer-page">
      <header className="page-header">
        <div className="page-title-block">
          <div className="title-line">
            <h1>Process Explorer</h1>
            <span className="fixture-badge">Synthetic fixture</span>
          </div>
          <p className="page-subtitle">Local process snapshot · read only</p>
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
          <Button onClick={() => void loadSnapshot()} disabled={busy} aria-label="Reload snapshot">
            <ReloadIcon className="icon-size" />
            <span>Reload snapshot</span>
          </Button>
        </div>
      </header>

      <div className="snapshot-banner" role="status" aria-live="polite">
        <span className={`snapshot-indicator snapshot-${loadState}`} aria-hidden="true" />
        <span>{snapshotStatus}</span>
        {loadState === "refreshing" && <span className="snapshot-substatus">Existing snapshot remains visible</span>}
      </div>

      {loadError && (
        <div className="error-banner" role="alert">
          <span>{snapshot ? "Reload failed; the previous snapshot remains visible." : "Could not load the process snapshot."}</span>
          <span className="error-detail">{loadError}</span>
        </div>
      )}

      <div className={`process-workspace${compact ? " process-workspace-compact" : ""}`}>
        <section className="process-list-panel" aria-label="Process snapshot">
          {!snapshot && loadState === "loading" ? (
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
                <span className="result-count">{visibleProcesses.length} shown</span>
              </div>
              {visibleProcesses.length === 0 ? (
                <div className="empty-state empty-filter-state" role="status">
                  <h3>No matching processes</h3>
                  <p>Try another name or PID.</p>
                </div>
              ) : (
                <Table className="process-table">
                  <TableCaption>Controlled process snapshot. All values are synthetic fixture data.</TableCaption>
                  <TableHeader>
                    <TableRow>
                      <SortHeading field="name" label="Process" sort={sort} onSort={onSort} />
                      <SortHeading field="pid" label="PID" sort={sort} onSort={onSort} />
                      <SortHeading field="cpu" label="CPU" sort={sort} onSort={onSort} />
                      <SortHeading field="memory" label="Memory" sort={sort} onSort={onSort} />
                      <TableHead>Observation</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleProcesses.map((process) => {
                      const key = processIdentityKey(process, snapshot.sequence);
                      return (
                        <ProcessRow
                          key={key}
                          process={process}
                          snapshot={snapshot}
                          selected={selectedKey === key}
                          onSelect={(selected, button) => {
                            registerButton(key, button);
                            onSelect(selected);
                          }}
                          registerButton={registerButton}
                        />
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </>
          )}
        </section>

        <ProcessInspector
          process={selectedProcess}
          snapshotAtUnixMs={snapshot?.sampledAtUnixMs ?? Number.NaN}
          compact={compact}
          closeButtonRef={closeButton}
          onClose={dismissInspector}
        />
      </div>

      <footer className="page-footer">
        <span>Fixture values are synthetic and remain in memory.</span>
        {snapshot && !snapshot.complete && <span>Rows not observed in this partial scan are retained and marked stale.</span>}
      </footer>
    </div>
  );
}
