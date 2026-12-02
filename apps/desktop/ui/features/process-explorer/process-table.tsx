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
import type { ProcessSort, ProcessSortField } from "./process-view";

export interface ProcessTableProps {
  readonly processes: readonly ProcessDto[];
  readonly snapshot: ProcessSnapshotDto;
  readonly snapshotToken: number;
  readonly selectedKey: string | null;
  readonly sort: ProcessSort;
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
  readonly onSelect: (process: ProcessDto, button: HTMLButtonElement) => void;
  readonly registerButton: (key: string, button: HTMLButtonElement | null) => void;
}

function ProcessRow({
  process,
  snapshot,
  snapshotToken,
  selected,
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
          <span className={`observation-label${process.observedInSnapshot ? "" : " observation-retained"}`}>
            {observationText(process.observedInSnapshot)}
          </span>
        </button>
      </TableCell>
      <TableCell className="numeric-cell">{process.pid}</TableCell>
      <TableCell>
        <Measurement
          label="CPU"
          resource="cpu"
          compact
          metric={process.cpu}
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
  onSort,
  onSelect,
  registerButton,
}: ProcessTableProps) {
  return (
    <Table className="process-table">
      <TableCaption>Controlled process snapshot. All values are synthetic fixture data.</TableCaption>
      <TableHeader>
        <TableRow>
          <SortHeading field="name" label="Process" sort={sort} onSort={onSort} />
          <SortHeading field="pid" label="PID" sort={sort} onSort={onSort} />
          <SortHeading field="cpu" label="CPU" sort={sort} onSort={onSort} />
          <SortHeading field="memory" label={RSS_MEMORY_LABEL} sort={sort} onSort={onSort} />
          <TableHead>Observation</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {processes.map((process) => {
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
            />
          );
        })}
      </TableBody>
    </Table>
  );
}
