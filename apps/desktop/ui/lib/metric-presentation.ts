import type { MetricDto } from "./tauri/process-snapshot";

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

export function formatMemoryBytes(bytes: number): string {
  const mebibytes = bytes / (1024 * 1024);
  if (mebibytes > 0 && mebibytes < 0.05) return "<0.1 MiB";
  return `${resourceValueFormatter.format(mebibytes)} MiB`;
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
