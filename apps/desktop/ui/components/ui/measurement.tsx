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
  readonly metric: MetricDto<number>;
  readonly snapshotAtUnixMs: number;
  readonly formatValue: (value: number) => string;
  readonly compact?: boolean;
}

export function Measurement({
  label,
  metric,
  snapshotAtUnixMs,
  formatValue,
  compact = false,
}: MeasurementProps) {
  const status = metricStatusText(metric);

  return (
    <div className={cn("measurement", compact && "measurement-compact")}>
      <span className="measurement-label">{label}</span>
      <div className="measurement-reading">
        <span className="measurement-value">{metricValueText(metric, formatValue)}</span>
        {status && <span className="measurement-status">{status}</span>}
        <span className="measurement-age">
          {metricTimestampText(getMetricTimestampState(snapshotAtUnixMs, metric.sampledAtUnixMs))}
        </span>
      </div>
    </div>
  );
}
