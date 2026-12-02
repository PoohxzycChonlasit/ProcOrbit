import type {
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

export interface ProcessNameGroup {
  readonly label: string;
  readonly processes: readonly ProcessDto[];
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
