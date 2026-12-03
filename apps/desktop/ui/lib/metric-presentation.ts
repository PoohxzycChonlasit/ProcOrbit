import type { CpuSampleBucketDto, MetricDto } from "./tauri/process-snapshot";

export const RSS_MEMORY_LABEL = "Working Set / RSS";
export const PRIVATE_COMMIT_LABEL = "Private Commit";
export const PRIVATE_WORKING_SET_LABEL = "Private Working Set";

const resourceValueFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

export function formatCpuPercent(value: number): string {
  if (value > 0 && value < 0.05) return "<0.1%";
  return `${resourceValueFormatter.format(value)}%`;
}

export function cpuAggregateBucketKey(
  bucket: Pick<CpuSampleBucketDto, "clockDomainId" | "windowStartNs" | "windowEndNs" | "logicalProcessorCount">,
): string {
  return JSON.stringify([
    bucket.clockDomainId,
    bucket.windowStartNs,
    bucket.windowEndNs,
    bucket.logicalProcessorCount,
  ]);
}

export function formatMemoryBytes(bytes: number): string {
  const mebibytes = bytes / (1024 * 1024);
  if (mebibytes > 0 && mebibytes < 0.05) return "<0.1 MiB";
  return `${resourceValueFormatter.format(mebibytes)} MiB`;
}

export function formatExactMemoryBytes(bytes: string | null): string | null {
  if (bytes === null || !/^(0|[1-9]\d*)$/.test(bytes)) return null;
  let value: bigint;
  try {
    value = BigInt(bytes);
  } catch {
    return null;
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  let unit = 0;
  let divisor = 1n;
  while (value >= divisor * 1024n && unit < units.length - 1) {
    divisor *= 1024n;
    unit += 1;
  }
  if (unit === 0) return `${value.toString()} B`;
  const tenths = (value * 10n + divisor / 2n) / divisor;
  return `${tenths / 10n}.${tenths % 10n} ${units[unit]}`;
}

export function formatMonotonicWindowDuration(startNs: string, endNs: string): string | null {
  if (!/^(0|[1-9]\d*)$/.test(startNs) || !/^(0|[1-9]\d*)$/.test(endNs)) return null;
  try {
    const duration = BigInt(endNs) - BigInt(startNs);
    if (duration <= 0n) return null;
    const tenths = (duration + 50_000_000n) / 100_000_000n;
    if (tenths === 0n) return "<0.1 s";
    return `${tenths / 10n}.${tenths % 10n} s`;
  } catch {
    return null;
  }
}

export type MetricTimestampState =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "future" }
  | { readonly kind: "same-millisecond" }
  | { readonly kind: "past"; readonly ageMs: number };

export function getMetricTimestampState(
  snapshotAtUnixMs: number,
  sampledAtUnixMs: number | null,
): MetricTimestampState {
  if (!Number.isSafeInteger(snapshotAtUnixMs) || snapshotAtUnixMs < 0) return { kind: "invalid" };
  if (sampledAtUnixMs === null) return { kind: "missing" };
  if (!Number.isSafeInteger(sampledAtUnixMs) || sampledAtUnixMs < 0) return { kind: "invalid" };
  if (sampledAtUnixMs > snapshotAtUnixMs) return { kind: "future" };
  if (sampledAtUnixMs === snapshotAtUnixMs) return { kind: "same-millisecond" };
  return { kind: "past", ageMs: snapshotAtUnixMs - sampledAtUnixMs };
}

export function metricTimestampText(state: MetricTimestampState): string {
  switch (state.kind) {
    case "missing": return "Timestamp unavailable";
    case "invalid": return "Age unavailable · invalid timestamp";
    case "future": return "Future timestamp · age unknown";
    case "same-millisecond": return "Timestamp matches snapshot millisecond";
    case "past": {
      const ageSeconds = Math.floor(state.ageMs / 1_000);
      return ageSeconds > 0 ? `Sampled ${ageSeconds}s before snapshot` : "Sampled less than 1s before snapshot";
    }
  }
}

export function metricValueText<T>(metric: MetricDto<T>, format: (value: T) => string): string {
  return metric.value === null ? "Unknown" : format(metric.value);
}

export function metricStatusText(metric: MetricDto<unknown>): string | null {
  return metric.integrityIssue ?? metric.precisionIssue ?? metric.status;
}
