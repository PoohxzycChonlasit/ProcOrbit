"use client";

import * as React from "react";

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
import {
  formatCpuPercent,
  formatMemoryBytes,
  RSS_MEMORY_LABEL,
} from "../../lib/metric-presentation";
import { observationText, processIdentityKey } from "../../lib/process-presentation";
import type { ProcessDto, ProcessSnapshotDto } from "../../lib/tauri/process-snapshot";
import {
  buildProcessHierarchy,
  flattenProcessHierarchy,
  groupProcessesByApplicationIdentity,
  groupProcessesByName,
  indexProcessHierarchyNodes,
} from "./process-view";
import type {
  ProcessHierarchyNode,
  ProcessSort,
  ProcessSortField,
  RelationshipDisplayState,
} from "./process-view";

export interface ProcessTableProps {
  readonly processes: readonly ProcessDto[];
  readonly snapshot: ProcessSnapshotDto;
  readonly snapshotToken: number;
  readonly selectedKey: string | null;
  readonly sort: ProcessSort;
  readonly groupByName: boolean;
  readonly groupByApplication: boolean;
  readonly hierarchy: boolean;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly forceExpand: boolean;
  readonly maximumCpu: number | null;
  readonly maximumMemory: number | null;
  readonly onSort: (field: ProcessSortField) => void;
  readonly onSelect: (process: ProcessDto, button: HTMLButtonElement) => void;
  readonly registerButton: (key: string, button: HTMLButtonElement | null) => void;
  readonly onToggleCollapse: (key: string) => void;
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

function relationshipRowText(state: RelationshipDisplayState, process: ProcessDto, parent: ProcessDto | null): string {
  switch (state) {
    case "exact": return `Child of PID ${parent?.pid ?? "unknown"}`;
    case "candidate": return `Tentative parent · PID ${process.relationship.kind === "candidate" ? process.relationship.parent.pid : "unknown"}`;
    case "noParent": return "Source reported no parent";
    case "noEvidence": return "Parent relationship unknown";
    case "stale": return "Relationship not resolved for this retained row";
    case "unresolved": return "Parent relationship unresolved";
  }
}

interface ProcessRowProps {
  readonly process: ProcessDto;
  readonly snapshot: ProcessSnapshotDto;
  readonly snapshotToken: number;
  readonly selected: boolean;
  readonly maximumCpu: number | null;
  readonly maximumMemory: number | null;
  readonly onSelect: (process: ProcessDto, button: HTMLButtonElement) => void;
  readonly registerButton: (key: string, button: HTMLButtonElement | null) => void;
  readonly registerHierarchyButton: (key: string, button: HTMLButtonElement | null) => void;
  readonly node: ProcessHierarchyNode | null;
  readonly hasChildren: boolean;
  readonly disclosureEnabled: boolean;
  readonly collapsed: boolean;
  readonly onToggleCollapse: (key: string) => void;
  readonly onProcessKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
}

function ProcessRow({
  process,
  snapshot,
  snapshotToken,
  selected,
  maximumCpu,
  maximumMemory,
  onSelect,
  registerButton,
  registerHierarchyButton,
  node,
  hasChildren,
  disclosureEnabled,
  collapsed,
  onToggleCollapse,
  onProcessKeyDown,
}: ProcessRowProps) {
  const key = processIdentityKey(process, snapshotToken);
  const name = process.name ?? "Unknown process";
  const identityHint = process.identityVerified ? "" : ", lifetime identity unverified";
  const hierarchy = node !== null;

  return (
    <TableRow
      aria-selected={selected}
      data-selected={selected ? "true" : undefined}
      data-depth={node?.depth}
      data-context-only={node?.contextOnly ? "true" : undefined}
    >
      <TableCell className="process-name-cell">
        <div className="process-name-layout" style={hierarchy ? { paddingInlineStart: `${node.depth * 18}px` } : undefined}>
          {hierarchy && hasChildren && disclosureEnabled ? (
            <button
              className="tree-disclosure"
              type="button"
              aria-label={`${collapsed ? "Expand" : "Collapse"} children of ${name}, PID ${process.pid}`}
              aria-expanded={!collapsed}
              onClick={() => onToggleCollapse(key)}
            >
              <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
            </button>
          ) : hierarchy ? <span className="tree-disclosure-spacer" aria-hidden="true" /> : null}
          <button
            ref={(element) => {
              registerButton(key, element);
              registerHierarchyButton(key, element);
            }}
            className="process-select"
            type="button"
            aria-pressed={selected}
            aria-label={`Inspect ${name}, PID ${process.pid}${identityHint}${node?.contextOnly ? ", parent context for a matching process" : ""}`}
            onKeyDown={onProcessKeyDown}
            onClick={(event) => onSelect(process, event.currentTarget)}
          >
            <span className="process-name">{name}</span>
            {hierarchy && node && (
              <span className={`relationship-row-label relationship-${node.relationshipState}`}>
                {relationshipRowText(node.relationshipState, process, node.parent)}
              </span>
            )}
          </button>
        </div>
      </TableCell>
      <TableCell className="numeric-cell">{process.pid}</TableCell>
      <TableCell>
        <Measurement
          label="CPU"
          resource="cpu"
          compact
          metric={process.cpu}
          relativeMaximum={maximumCpu}
          snapshotAtUnixMs={snapshot.sampledAtUnixMs}
          formatValue={formatCpuPercent}
        />
      </TableCell>
      <TableCell>
        <Measurement
          label={RSS_MEMORY_LABEL}
          resource="memory"
          compact
          metric={process.memoryRss}
          relativeMaximum={maximumMemory}
          snapshotAtUnixMs={snapshot.sampledAtUnixMs}
          formatValue={formatMemoryBytes}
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

export function ProcessTable({
  processes,
  snapshot,
  snapshotToken,
  selectedKey,
  sort,
  groupByName,
  groupByApplication,
  hierarchy,
  collapsedKeys,
  forceExpand,
  maximumCpu,
  maximumMemory,
  onSort,
  onSelect,
  registerButton,
  onToggleCollapse,
}: ProcessTableProps) {
  const groups = groupByName ? groupProcessesByName(processes) : null;
  const applicationGrouping = groupByApplication
    ? groupProcessesByApplicationIdentity(processes)
    : null;
  const hierarchyRoots = React.useMemo(
    () => hierarchy
      ? buildProcessHierarchy(snapshot.processes, processes, snapshotToken, sort)
      : [],
    [hierarchy, snapshot.processes, processes, snapshotToken, sort],
  );
  const hierarchyRows = hierarchy
    ? flattenProcessHierarchy(hierarchyRoots, forceExpand ? new Set() : collapsedKeys)
    : [];
  const nodeByKey = React.useMemo(
    () => indexProcessHierarchyNodes(hierarchyRoots),
    [hierarchyRoots],
  );
  const buttonRefs = React.useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusKey = React.useRef<string | null>(null);
  React.useLayoutEffect(() => {
    if (!pendingFocusKey.current) return;
    buttonRefs.current.get(pendingFocusKey.current)?.focus();
    pendingFocusKey.current = null;
  }, [hierarchyRows]);

  const registerHierarchyButton = (key: string, button: HTMLButtonElement | null) => {
    if (button) buttonRefs.current.set(key, button);
    else buttonRefs.current.delete(key);
  };

  const processRow = (process: ProcessDto, node: ProcessHierarchyNode | null, onKeyDown: ProcessRowProps["onProcessKeyDown"]) => {
    const key = processIdentityKey(process, snapshotToken);
    return (
      <ProcessRow
        key={key}
        process={process}
        snapshot={snapshot}
        snapshotToken={snapshotToken}
        selected={selectedKey === key}
        maximumCpu={maximumCpu}
        maximumMemory={maximumMemory}
        onSelect={onSelect}
        registerButton={registerButton}
        registerHierarchyButton={registerHierarchyButton}
        node={node}
        hasChildren={Boolean(node && node.children.length > 0)}
        disclosureEnabled={!forceExpand}
        collapsed={Boolean(node && !forceExpand && collapsedKeys.has(key))}
        onToggleCollapse={onToggleCollapse}
        onProcessKeyDown={onKeyDown}
      />
    );
  };

  const hierarchyProcessRows = hierarchyRows.map((node, index) => {
    const key = node.key;
    const parentKey = node.parent ? processIdentityKey(node.parent, snapshotToken) : null;
    const focusRow = (row: ProcessHierarchyNode | undefined, event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (!row) return;
      event.preventDefault();
      buttonRefs.current.get(row.key)?.focus();
    };
    const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "ArrowDown") focusRow(hierarchyRows[index + 1], event);
      else if (event.key === "ArrowUp") focusRow(hierarchyRows[index - 1], event);
      else if (event.key === "Home") focusRow(hierarchyRows[0], event);
      else if (event.key === "End") focusRow(hierarchyRows[hierarchyRows.length - 1], event);
      else if (event.key === "ArrowRight" && node.children.length > 0) {
        event.preventDefault();
        const isCollapsed = !forceExpand && collapsedKeys.has(key);
        if (isCollapsed) {
          pendingFocusKey.current = node.children[0]?.key ?? null;
          onToggleCollapse(key);
        } else focusRow(hierarchyRows.find((row) => row.key === node.children[0]?.key), event);
      } else if (event.key === "ArrowLeft") {
        const isCollapsed = !forceExpand && collapsedKeys.has(key);
        if (!forceExpand && node.children.length > 0 && !isCollapsed) {
          event.preventDefault();
          onToggleCollapse(key);
        } else if (parentKey) focusRow(nodeByKey.get(parentKey), event);
      }
    };
    return processRow(node.process, node, onKeyDown);
  });

  return (
    <Table className="process-table">
      <TableCaption>
        Controlled process snapshot. All values are synthetic fixture data. Resource bars compare readable values with the largest readable value in this snapshot.
        {hierarchy ? " Nesting shows only exact, currently observed lifetime links from Rust; tentative and unresolved rows stay detached." : ""}
        {groupByName ? " Grouping uses displayed process name only; it does not verify application identity or process relationships." : ""}
        {groupByApplication ? " Application groups use explicit current Rust attribution. Fixture identities are synthetic; tentative, conflicting, unknown, and stale rows remain ungrouped." : ""}
      </TableCaption>
      <TableHeader>
        <TableRow>
          <SortHeading field="name" label="Process" sort={sort} onSort={onSort} />
          <SortHeading field="pid" label="PID" sort={sort} onSort={onSort} />
          <SortHeading field="cpu" label="CPU" sort={sort} onSort={onSort} />
          <SortHeading field="memory" label={RSS_MEMORY_LABEL} sort={sort} onSort={onSort} />
          <TableHead>Observation</TableHead>
        </TableRow>
      </TableHeader>
      {applicationGrouping
        ? <>
            {applicationGrouping.groups.map((group) => (
              <TableBody key={group.key}>
                <TableRow className="process-group-row">
                  <th className="process-group-heading" scope="rowgroup" colSpan={5}>
                    <span>{group.identity.displayName}</span>
                    <span className="process-group-count">
                      Synthetic attribution · {group.identity.id} · {group.processes.length} process rows
                    </span>
                  </th>
                </TableRow>
                {group.processes.map((process) => processRow(process, null, () => {}))}
              </TableBody>
            ))}
            {applicationGrouping.ungrouped.length > 0 && (
              <TableBody>
                <TableRow className="process-group-row">
                  <th className="process-group-heading" scope="rowgroup" colSpan={5}>
                    <span>Not grouped by application</span>
                    <span className="process-group-count">
                      Tentative, conflicting, unknown, or stale attribution · individual rows
                    </span>
                  </th>
                </TableRow>
                {applicationGrouping.ungrouped.map((process) => processRow(process, null, () => {}))}
              </TableBody>
            )}
          </>
        : groups
        ? groups.map((group, index) => (
            <TableBody key={`group:${index}`}>
              <TableRow className="process-group-row">
                <th className="process-group-heading" scope="rowgroup" colSpan={5}>
                  <span>{group.label}</span>
                  <span className="process-group-count">{group.processes.length} rows · same displayed name</span>
                </th>
              </TableRow>
              {group.processes.map((process) => processRow(process, null, () => {}))}
            </TableBody>
          ))
        : <TableBody>{hierarchy ? hierarchyProcessRows : processes.map((process) => processRow(process, null, () => {}))}</TableBody>}
    </Table>
  );
}
