import { getMetricTimestampState } from "../../lib/metric-presentation.ts";
import type { MetricTimestampState } from "../../lib/metric-presentation.ts";
import { compareProcessIdentity } from "../../lib/process-presentation.ts";
import type { HostMetricsDto, MetricDto, ProcessDto } from "../../lib/tauri/process-snapshot";

export interface RankedConsumer {
  readonly process: ProcessDto;
  readonly value: number;
}

export interface RankedConsumersSummary {
  readonly items: readonly RankedConsumer[];
  readonly eligibleCount: number;
}

export interface HostCpuSummary {
  readonly value: number;
  readonly timestampState: MetricTimestampState;
}

export interface HostMemorySummary {
  readonly totalBytes: bigint;
  readonly availableBytes: bigint;
  readonly usedBytes: bigint;
  readonly usedPercent: number;
  readonly sampledAtUnixMs: number;
}

function isEligibleMetric(
  metric: MetricDto<number>,
  snapshotAtUnixMs: number,
): metric is MetricDto<number> & { readonly value: number } {
  if (metric.status !== null || metric.value === null) return false;
  if (metric.precisionIssue || metric.integrityIssue) return false;
  if (!Number.isFinite(metric.value) || metric.value < 0) return false;
  const timestampState = getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs);
  return timestampState.kind === "same-millisecond" || timestampState.kind === "past";
}

export function rankTopConsumersSummary(
  processes: readonly ProcessDto[],
  metricKind: "cpu" | "memory",
  snapshotAtUnixMs: number,
  limit = 5,
): RankedConsumersSummary {
  const eligible: RankedConsumer[] = [];
  for (const process of processes) {
    if (!process.observedInSnapshot) continue;
    const metric = metricKind === "cpu" ? process.cpu : process.memoryRss;
    if (!isEligibleMetric(metric, snapshotAtUnixMs)) continue;
    eligible.push({ process, value: metric.value });
  }
  eligible.sort((left, right) => {
    if (left.value !== right.value) return right.value - left.value;
    if (left.process.pid !== right.process.pid) return left.process.pid - right.process.pid;
    return compareProcessIdentity(left.process, right.process);
  });
  return {
    items: limit <= 0 ? [] : eligible.slice(0, limit),
    eligibleCount: eligible.length,
  };
}

export function rankTopConsumers(
  processes: readonly ProcessDto[],
  metricKind: "cpu" | "memory",
  snapshotAtUnixMs: number,
  limit = 5,
): readonly RankedConsumer[] {
  return rankTopConsumersSummary(processes, metricKind, snapshotAtUnixMs, limit).items;
}

export function hostCpuSummary(
  hostMetrics: HostMetricsDto | undefined,
  snapshotAtUnixMs: number,
): HostCpuSummary | null {
  if (!hostMetrics) return null;
  const cpu = hostMetrics.cpu;
  if (cpu.status !== null || cpu.value === null) return null;
  if (cpu.precisionIssue || cpu.integrityIssue) return null;
  if (!Number.isFinite(cpu.value) || cpu.value < 0 || cpu.value > 100) return null;
  const timestampState = getMetricTimestampState(snapshotAtUnixMs, cpu.sampledAtUnixMs);
  if (timestampState.kind !== "same-millisecond" && timestampState.kind !== "past") return null;
  return { value: cpu.value, timestampState };
}

function parseExactBigInt(value: string | null): bigint | null {
  if (value === null || !/^(0|[1-9]\d*)$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function hostMemorySummary(hostMetrics: HostMetricsDto | undefined): HostMemorySummary | null {
  if (!hostMetrics) return null;
  const memory = hostMetrics.memory;
  if (memory.status !== null) return null;
  if (
    memory.sampledAtUnixMs === null
    || !Number.isSafeInteger(memory.sampledAtUnixMs)
    || memory.sampledAtUnixMs < 0
  ) {
    return null;
  }
  const totalBytes = parseExactBigInt(memory.totalBytes);
  const availableBytes = parseExactBigInt(memory.availableBytes);
  const usedBytes = parseExactBigInt(memory.usedBytes);
  if (totalBytes === null || availableBytes === null || usedBytes === null) return null;
  if (totalBytes <= 0n || availableBytes > totalBytes || usedBytes !== totalBytes - availableBytes) {
    return null;
  }
  const tenths = Number((usedBytes * 1000n + totalBytes / 2n) / totalBytes);
  return {
    totalBytes,
    availableBytes,
    usedBytes,
    usedPercent: tenths / 10,
    sampledAtUnixMs: memory.sampledAtUnixMs,
  };
}

export function formatHostBytes(bytes: bigint): string {
  const gib = 1024n * 1024n * 1024n;
  const mib = 1024n * 1024n;
  if (bytes >= gib) {
    const tenths = Number((bytes * 10n + gib / 2n) / gib);
    return `${(tenths / 10).toFixed(1)} GiB`;
  }
  const tenths = Number((bytes * 10n + mib / 2n) / mib);
  return `${(tenths / 10).toFixed(1)} MiB`;
}
