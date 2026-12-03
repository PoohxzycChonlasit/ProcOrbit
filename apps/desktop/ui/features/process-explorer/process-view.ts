import type {
  ApplicationIdentityDto,
  MetricDto,
  ProcessDto,
  ProcessSnapshotDto,
} from "../../lib/tauri/process-snapshot.ts";
import { compareProcessIdentity, processIdentityKey } from "../../lib/process-presentation.ts";
import { getMetricTimestampState } from "../../lib/metric-presentation.ts";

export type ProcessSortField = "name" | "pid" | "cpu" | "memory";
export type SortDirection = "asc" | "desc";

export interface ProcessSort {
  readonly field: ProcessSortField;
  readonly direction: SortDirection;
}

export type ObservationFilter = "all" | "observed" | "retained";
export type ReadingFilter = "all" | "unavailable";

export interface SnapshotMetricCoverage {
  readonly validSampleCount: number;
}

export interface SnapshotResourceCoverage {
  readonly totalRows: number;
  readonly observedRows: number;
  readonly retainedRows: number;
  readonly scanComplete: boolean;
  readonly cpu: SnapshotMetricCoverage;
  readonly memoryRss: SnapshotMetricCoverage;
  readonly memoryPrivateCommit: SnapshotMetricCoverage;
  readonly memoryPrivateWorkingSet: SnapshotMetricCoverage;
}

export function snapshotMetricCoverageText(validSampleCount: number, observedRows: number): string {
  return observedRows === 0 ? "Unavailable" : `${validSampleCount} of ${observedRows} rows`;
}

function hasTimestampValidValue(metric: MetricDto<number>, snapshotAtUnixMs: number): boolean {
  if (metric.value === null || !Number.isFinite(metric.value)) return false;
  const timestamp = getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs);
  return timestamp.kind === "same-millisecond" || timestamp.kind === "past";
}

/**
 * Count usable per-process values in the accepted snapshot without summing
 * resources. Valid older samples remain counted; their age stays visible per row.
 */
export function summarizeSnapshotCoverage(snapshot: ProcessSnapshotDto): SnapshotResourceCoverage {
  const observed = snapshot.processes.filter((process) => process.observedInSnapshot);
  const countValidSamples = (select: (process: ProcessDto) => MetricDto<number>) => ({
    validSampleCount: observed.filter((process) =>
      hasTimestampValidValue(select(process), snapshot.sampledAtUnixMs),
    ).length,
  });

  return {
    totalRows: snapshot.processes.length,
    observedRows: observed.length,
    retainedRows: snapshot.processes.length - observed.length,
    scanComplete: snapshot.complete,
    cpu: countValidSamples((process) => process.cpu),
    memoryRss: countValidSamples((process) => process.memoryRss),
    memoryPrivateCommit: countValidSamples((process) => process.memoryPrivateCommit),
    memoryPrivateWorkingSet: countValidSamples((process) => process.memoryPrivateWorkingSet),
  };
}

// Filter supported readings only; the current source does not measure Private Working Set.
const processMetrics = (process: ProcessDto): readonly MetricDto<number>[] => [
  process.cpu,
  process.memoryRss,
  process.memoryPrivateCommit,
];

export function hasUnavailableReading(process: ProcessDto, snapshotAtUnixMs: number): boolean {
  return processMetrics(process).some((metric) => {
    if (metric.value === null) return true;
    const timestamp = getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs);
    return timestamp.kind === "missing" || timestamp.kind === "invalid" || timestamp.kind === "future";
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function resolveSelectedProcess(
  snapshot: ProcessSnapshotDto,
  selectedKey: string,
  snapshotToken: number,
): ProcessDto | null {
  return snapshot.processes.find(
    (process) => processIdentityKey(process, snapshotToken) === selectedKey,
  ) ?? null;
}

export function filterProcesses(
  processes: readonly ProcessDto[],
  query: string,
  observation: ObservationFilter = "all",
  readings: ReadingFilter = "all",
  snapshotAtUnixMs = Number.NaN,
): ProcessDto[] {
  const normalized = query.trim().toLowerCase();
  return processes.filter((process) => {
    const matchesQuery = normalized.length === 0
      || `${process.name ?? "unknown process"} ${process.pid}`.toLowerCase().includes(normalized);
    const matchesObservation = observation === "all"
      || (observation === "observed" ? process.observedInSnapshot : !process.observedInSnapshot);
    const matchesReadings = readings === "all"
      || hasUnavailableReading(process, snapshotAtUnixMs);
    return matchesQuery && matchesObservation && matchesReadings;
  });
}

export function pruneCollapsedProcessKeys(
  collapsedKeys: ReadonlySet<string>,
  currentProcesses: readonly ProcessDto[],
  snapshotToken: number,
): Set<string> {
  const currentKeys = new Set(currentProcesses.map((process) => processIdentityKey(process, snapshotToken)));
  return new Set([...collapsedKeys].filter((key) => currentKeys.has(key)));
}

export interface ProcessNameGroup {
  readonly label: string;
  readonly processes: readonly ProcessDto[];
}

export interface ProcessApplicationGroup {
  readonly key: string;
  readonly identity: ApplicationIdentityDto;
  readonly processes: readonly ProcessDto[];
}

export interface ProcessApplicationGrouping {
  readonly groups: readonly ProcessApplicationGroup[];
  readonly ungrouped: readonly ProcessDto[];
}

export type RelationshipDisplayState = "exact" | "candidate" | "noParent" | "noEvidence" | "stale" | "unresolved";

export interface ProcessHierarchyNode {
  readonly process: ProcessDto;
  readonly key: string;
  readonly depth: number;
  readonly contextOnly: boolean;
  readonly relationshipState: RelationshipDisplayState;
  readonly parent: ProcessDto | null;
  readonly children: readonly ProcessHierarchyNode[];
}

interface MutableProcessHierarchyNode extends Omit<ProcessHierarchyNode, "children"> {
  children: MutableProcessHierarchyNode[];
}

function exactIdentityKey(pid: number, ticks: string): string {
  return `pid:${pid}:filetime:${ticks}`;
}

function isCurrentExactRelationship(
  process: ProcessDto,
  byIdentity: ReadonlyMap<string, ProcessDto>,
): ProcessDto | null {
  const relationship = process.relationship;
  if (relationship.kind !== "resolved" || !process.observedInSnapshot || !process.identityVerified) return null;
  const childTicks = process.startedAtFiletimeTicks;
  const parentTicks = relationship.parent.startedAtFiletimeTicks;
  if (!childTicks || !parentTicks || process.pid === relationship.parent.pid) return null;
  const parent = byIdentity.get(exactIdentityKey(relationship.parent.pid, parentTicks));
  if (!parent || !parent.observedInSnapshot || !parent.identityVerified) return null;
  if (parent.startedAtFiletimeTicks !== parentTicks || childTicks === parentTicks) return null;
  return parent;
}

function relationshipDisplayState(
  process: ProcessDto,
  parent: ProcessDto | null,
): RelationshipDisplayState {
  if (!process.observedInSnapshot || process.relationship.kind === "notObserved") return "stale";
  if (parent) return "exact";
  switch (process.relationship.kind) {
    case "resolved":
    case "unresolved":
      return "unresolved";
    case "candidate":
      return "candidate";
    case "noParent":
      return "noParent";
    case "noEvidence":
      return "noEvidence";
  }
}

/**
 * Arrange Rust-resolved identity edges for display. This only validates that
 * a resolved edge still names an observed exact lifetime in this snapshot;
 * it never resolves a PID, name, or tentative candidate into ancestry.
 */
export function buildProcessHierarchy(
  allProcesses: readonly ProcessDto[],
  matchingProcesses: readonly ProcessDto[],
  snapshotToken: number,
  sort: ProcessSort,
): ProcessHierarchyNode[] {
  const byIdentity = new Map<string, ProcessDto>();
  for (const process of allProcesses) {
    if (process.identityVerified && process.startedAtFiletimeTicks) {
      byIdentity.set(exactIdentityKey(process.pid, process.startedAtFiletimeTicks), process);
    }
  }

  const parentByKey = new Map<string, ProcessDto>();
  for (const process of allProcesses) {
    const key = processIdentityKey(process, snapshotToken);
    const parent = isCurrentExactRelationship(process, byIdentity);
    if (parent) parentByKey.set(key, parent);
  }

  // Rust rejects cycles; this second check prevents a malformed IPC payload
  // from becoming a cyclic view if that contract is ever violated.
  const cyclicKeys = new Set<string>();
  const settledKeys = new Set<string>();
  for (const start of parentByKey.keys()) {
    if (settledKeys.has(start)) continue;
    const path: string[] = [];
    const indexByKey = new Map<string, number>();
    let current: string | undefined = start;
    while (current && parentByKey.has(current) && !settledKeys.has(current)) {
      const prior = indexByKey.get(current);
      if (prior !== undefined) {
        for (const key of path.slice(prior)) cyclicKeys.add(key);
        break;
      }
      indexByKey.set(current, path.length);
      path.push(current);
      const parent = parentByKey.get(current);
      current = parent ? processIdentityKey(parent, snapshotToken) : undefined;
    }
    for (const key of path) settledKeys.add(key);
  }
  for (const key of cyclicKeys) parentByKey.delete(key);

  const matchingKeys = new Set(matchingProcesses.map((process) => processIdentityKey(process, snapshotToken)));
  const includedKeys = new Set(matchingKeys);
  for (const key of matchingKeys) {
    let cursor = key;
    const visited = new Set<string>();
    while (!visited.has(cursor)) {
      visited.add(cursor);
      const parent = parentByKey.get(cursor);
      if (!parent) break;
      cursor = processIdentityKey(parent, snapshotToken);
      if (includedKeys.has(cursor)) break;
      includedKeys.add(cursor);
    }
  }

  const childrenByParent = new Map<string, ProcessDto[]>();
  for (const process of allProcesses) {
    const key = processIdentityKey(process, snapshotToken);
    if (!includedKeys.has(key)) continue;
    const parent = parentByKey.get(key);
    if (!parent) continue;
    const parentKey = processIdentityKey(parent, snapshotToken);
    if (!includedKeys.has(parentKey)) continue;
    const children = childrenByParent.get(parentKey) ?? [];
    children.push(process);
    childrenByParent.set(parentKey, children);
  }

  const ordered = sortProcesses(
    allProcesses.filter((process) => includedKeys.has(processIdentityKey(process, snapshotToken))),
    sort,
  );
  const roots = ordered.filter((process) => !parentByKey.has(processIdentityKey(process, snapshotToken)));
  const buildNode = (process: ProcessDto, depth: number): MutableProcessHierarchyNode => {
    const key = processIdentityKey(process, snapshotToken);
    const parent = parentByKey.get(key) ?? null;
    return {
      process,
      key,
      depth,
      contextOnly: !matchingKeys.has(key),
      relationshipState: relationshipDisplayState(process, parent),
      parent,
      children: [],
    };
  };

  const rootNodes: MutableProcessHierarchyNode[] = roots.map((root) => buildNode(root, 0));
  const visitedKeys = new Set(rootNodes.map((root) => root.key));
  const pending = [...rootNodes].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    const children = sortProcesses(childrenByParent.get(node.key) ?? [], sort);
    for (const child of children) {
      const key = processIdentityKey(child, snapshotToken);
      if (visitedKeys.has(key)) continue;
      visitedKeys.add(key);
      node.children.push(buildNode(child, node.depth + 1));
    }
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child) pending.push(child);
    }
  }
  return rootNodes;
}

export function flattenProcessHierarchy(
  roots: readonly ProcessHierarchyNode[],
  collapsedKeys: ReadonlySet<string>,
): ProcessHierarchyNode[] {
  const rows: ProcessHierarchyNode[] = [];
  const pending = [...roots].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    rows.push(node);
    if (collapsedKeys.has(node.key)) continue;
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child) pending.push(child);
    }
  }
  return rows;
}

export function indexProcessHierarchyNodes(
  roots: readonly ProcessHierarchyNode[],
): Map<string, ProcessHierarchyNode> {
  const nodes = new Map<string, ProcessHierarchyNode>();
  const pending = [...roots].reverse();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    nodes.set(node.key, node);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child) pending.push(child);
    }
  }
  return nodes;
}


export function groupProcessesByName(processes: readonly ProcessDto[]): ProcessNameGroup[] {
  const groups = new Map<string, { label: string; processes: ProcessDto[] }>();
  let unnamedIndex = 0;
  for (const process of processes) {
    const name = process.name?.trim();
    const label = name || "Unknown process name";
    const key = name ? name.toLocaleLowerCase() : `unknown-row:${unnamedIndex++}`;
    const group = groups.get(key);
    if (group) group.processes.push(process);
    else groups.set(key, { label, processes: [process] });
  }
  return [...groups.values()];
}

export function groupProcessesByApplicationIdentity(
  processes: readonly ProcessDto[],
): ProcessApplicationGrouping {
  const groups = new Map<string, { identity: ApplicationIdentityDto; processes: ProcessDto[] }>();
  const ungrouped: ProcessDto[] = [];
  for (const process of processes) {
    const attribution = process.applicationAttribution;
    if (!process.identityVerified || !process.observedInSnapshot || attribution.kind !== "attributed") {
      ungrouped.push(process);
      continue;
    }
    const identity = attribution.identity;
    const key = `${identity.id.length}:${identity.id}${identity.displayName}`;
    const existing = groups.get(key);
    if (existing) existing.processes.push(process);
    else groups.set(key, { identity, processes: [process] });
  }
  return {
    groups: [...groups.entries()]
      .map(([key, group]) => ({ key, ...group }))
      .sort((left, right) =>
        collator.compare(left.identity.displayName, right.identity.displayName)
        || collator.compare(left.identity.id, right.identity.id)),
    ungrouped,
  };
}

export function maximumReadableMetric(
  processes: readonly ProcessDto[],
  field: "cpu" | "memory",
  snapshotAtUnixMs: number,
): number | null {
  let maximum: number | null = null;
  for (const process of processes) {
    const metric = field === "cpu" ? process.cpu : process.memoryRss;
    const timestamp = getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs);
    if (timestamp.kind === "missing" || timestamp.kind === "invalid" || timestamp.kind === "future") continue;
    const value = metricSortValue(metric, field);
    if (value !== null && (maximum === null || value > maximum)) maximum = value;
  }
  return maximum;
}

function metricSortValue(metric: MetricDto<number>, field: "cpu" | "memory"): number | null {
  const value = metric.value;
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  if (field === "memory" && !Number.isSafeInteger(value)) return null;
  return value;
}

function comparePrimary(left: ProcessDto, right: ProcessDto, field: ProcessSortField): number {
  if (field === "name") {
    const leftName = left.name;
    const rightName = right.name;
    if (leftName === null) return rightName === null ? 0 : 1;
    if (rightName === null) return -1;
    return collator.compare(leftName, rightName);
  }
  if (field === "pid") return left.pid - right.pid;

  const metricField = field === "cpu" ? "cpu" : "memory";
  const leftValue = metricSortValue(field === "cpu" ? left.cpu : left.memoryRss, metricField);
  const rightValue = metricSortValue(field === "cpu" ? right.cpu : right.memoryRss, metricField);
  if (leftValue === null) return rightValue === null ? 0 : 1;
  if (rightValue === null) return -1;
  return leftValue - rightValue;
}

export function sortProcesses(
  processes: readonly ProcessDto[],
  sort: ProcessSort,
): ProcessDto[] {
  const direction = sort.direction === "asc" ? 1 : -1;
  return [...processes].sort((left, right) => {
    const primary = comparePrimary(left, right, sort.field);
    if (primary !== 0) {
      const leftUnknown = sort.field === "cpu"
        ? metricSortValue(left.cpu, "cpu") === null
        : sort.field === "memory"
          ? metricSortValue(left.memoryRss, "memory") === null
          : sort.field === "name" && left.name === null;
      const rightUnknown = sort.field === "cpu"
        ? metricSortValue(right.cpu, "cpu") === null
        : sort.field === "memory"
          ? metricSortValue(right.memoryRss, "memory") === null
          : sort.field === "name" && right.name === null;
      if (leftUnknown || rightUnknown) return primary;
      return primary * direction;
    }

    const pidTie = left.pid - right.pid;
    return pidTie !== 0 ? pidTie : compareProcessIdentity(left, right);
  });
}
