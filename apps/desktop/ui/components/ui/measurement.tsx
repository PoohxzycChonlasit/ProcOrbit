import * as React from "react";

import {
  getMetricTimestampState,
  metricStatusText,
  metricTimestampText,
  metricValueText,
} from "../../lib/metric-presentation";
import type { MetricDto } from "../../lib/tauri/process-snapshot";
import { cn } from "../../lib/cn";

export interface MeasurementProps {
  readonly label: string;
  readonly resource: "cpu" | "memory";
  readonly metric: MetricDto<number>;
  readonly snapshotAtUnixMs: number;
  readonly formatValue: (value: number) => string;
  readonly compact?: boolean;
  readonly relativeMaximum?: number | null;
}

export function Measurement({
  label,
  resource,
  metric,
  snapshotAtUnixMs,
  formatValue,
  compact = false,
  relativeMaximum = null,
}: MeasurementProps) {
  const status = metricStatusText(metric);
  const timestampState = getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs);
  const timestampCanBeCompared = timestampState.kind === "same-millisecond" || timestampState.kind === "past";
  const relativeWidth = metric.value !== null
    && timestampCanBeCompared
    && relativeMaximum !== null
    && Number.isFinite(relativeMaximum)
    && relativeMaximum > 0
    ? Math.max(0, Math.min(100, metric.value / relativeMaximum * 100))
    : null;

  return (
    <div className={cn("measurement", compact && "measurement-compact")} data-resource={resource}>
      <span className="measurement-label">{label}</span>
      <div className="measurement-reading">
        <span className="measurement-value">{metricValueText(metric, formatValue)}</span>
        {compact && relativeWidth !== null && (
          <span className="measurement-scale" aria-hidden="true">
            <span style={{ width: `${relativeWidth}%` }} />
          </span>
        )}
        {status && <span className="measurement-status">{status}</span>}
        <span className="measurement-age">
          {metricTimestampText(getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs))}
        </span>
      </div>
    </div>
  );
}
