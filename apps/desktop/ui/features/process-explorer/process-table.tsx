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
import { groupProcessesByName } from "./process-view";
import type { ProcessSort, ProcessSortField } from "./process-view";

export interface ProcessTableProps {
  readonly processes: readonly ProcessDto[];
  readonly snapshot: ProcessSnapshotDto;
  readonly snapshotToken: number;
  readonly selectedKey: string | null;
  readonly sort: ProcessSort;
  readonly groupByName: boolean;
  readonly maximumCpu: number | null;
  readonly maximumMemory: number | null;
  readonly onSort: (field: ProcessSortField) => void;
  readonly onSelect: (process: ProcessDto, button: HTMLButtonElement) => void;
  readonly registerButton: (key: string, button: HTMLButtonElement | null) => void;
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
  readonly snapshotToken: number;
  readonly selected: boolean;
  readonly maximumCpu: number | null;
  readonly maximumMemory: number | null;
  readonly onSelect: (process: ProcessDto, button: HTMLButtonElement) => void;
  readonly registerButton: (key: string, button: HTMLButtonElement | null) => void;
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
}: ProcessRowProps) {
  const key = processIdentityKey(process, snapshotToken);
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
        </button>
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
  maximumCpu,
  maximumMemory,
  onSort,
  onSelect,
  registerButton,
}: ProcessTableProps) {
  const groups = groupByName ? groupProcessesByName(processes) : null;
  const processRows = (rows: readonly ProcessDto[]) => rows.map((process) => {
    const key = processIdentityKey(process, snapshotToken);
    return (
      <ProcessRow
        key={key}
        process={process}
        snapshot={snapshot}
        snapshotToken={snapshotToken}
        selected={selectedKey === key}
        onSelect={onSelect}
        registerButton={registerButton}
        maximumCpu={maximumCpu}
        maximumMemory={maximumMemory}
      />
    );
  });

  return (
    <Table className="process-table">
      <TableCaption>
        Controlled process snapshot. All values are synthetic fixture data. Resource bars compare readable values with the largest readable value in this snapshot.
        {groupByName ? " Grouping uses displayed process name only; it does not verify application identity or process relationships." : ""}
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
      {groups
        ? groups.map((group, index) => (
            <TableBody key={`group:${index}`}>
              <TableRow className="process-group-row">
                <th className="process-group-heading" scope="rowgroup" colSpan={5}>
                  <span>{group.label}</span>
                  <span className="process-group-count">{group.processes.length} rows · same displayed name</span>
                </th>
              </TableRow>
              {processRows(group.processes)}
            </TableBody>
          ))
        : <TableBody>{processRows(processes)}</TableBody>}
    </Table>
  );
}
