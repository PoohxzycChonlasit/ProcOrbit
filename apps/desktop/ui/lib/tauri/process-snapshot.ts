import { verifiedFiletimeTicks } from "../process-identity.ts";

export interface MetricDto<T> {
  readonly value: T | null;
  readonly sampledAtUnixMs: number | null;
  readonly status: string | null;
  readonly precisionIssue?: string;
  readonly integrityIssue?: string;
}

export interface ProcessDto {
  readonly pid: number;
  readonly startedAtFiletimeTicks: string | null;
  readonly startedAtUnixMs: number | null;
  readonly identityVerified: boolean;
  readonly observedInSnapshot: boolean;
  readonly name: string | null;
  readonly cpu: MetricDto<number>;
  readonly memoryRss: MetricDto<number>;
  readonly memoryPrivateCommit: MetricDto<number>;
  readonly memoryPrivateWorkingSet: MetricDto<number>;
}

export interface ProcessSnapshotDto {
  readonly sequence: number;
  readonly sampledAtUnixMs: number;
  readonly complete: boolean;
  readonly processes: readonly ProcessDto[];
}

interface TauriGlobal {
  readonly core?: {
    invoke?: <T>(command: string) => Promise<T>;
  };
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrInvalid(value: unknown): number | null {
  if (value === null) return null;
  return typeof value === "number" ? value : Number.NaN;
}

function parseSnapshotSequence(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error("Rust returned an invalid snapshot sequence.");
  }
  return value as number;
}

function parseMetric(value: unknown, kind: "cpu" | "memory"): MetricDto<number> {
  if (!isRecord(value)) throw new Error("Snapshot contains an invalid metric record.");

  const rawValue = value.value;
  let parsedValue: number | null = null;
  let precisionIssue: string | undefined;

  if (rawValue !== null) {
    if (typeof rawValue !== "number") {
      precisionIssue = "Metric value is not a JSON number.";
    } else if (kind === "cpu" && (!Number.isFinite(rawValue) || rawValue < 0)) {
      precisionIssue = "CPU value is not finite and non-negative.";
    } else if (kind === "memory" && (!Number.isSafeInteger(rawValue) || rawValue < 0)) {
      precisionIssue = "Exact byte value exceeds JavaScript safe integer precision.";
    } else {
      parsedValue = rawValue;
    }
  }

  return {
    value: parsedValue,
    sampledAtUnixMs: numberOrInvalid(value.sampledAtUnixMs),
    status: typeof value.status === "string" ? value.status : null,
    ...(precisionIssue ? { precisionIssue } : {}),
  };
}

function parseProcess(value: unknown): ProcessDto {
  if (!isRecord(value)) throw new Error("Snapshot contains an invalid process record.");
  if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) {
    throw new Error("Snapshot contains an invalid process ID.");
  }

  const ticks = typeof value.startedAtFiletimeTicks === "string"
    ? value.startedAtFiletimeTicks
    : null;
  const identityVerified = verifiedFiletimeTicks(value.identityVerified, ticks) !== null;
  const parsedCpu = parseMetric(value.cpu, "cpu");
  const cpu = identityVerified || parsedCpu.value === null
    ? parsedCpu
    : {
        ...parsedCpu,
        value: null,
        integrityIssue: "CPU value withheld because process lifetime identity is unverified.",
      };

  return {
    pid: value.pid as number,
    startedAtFiletimeTicks: ticks,
    startedAtUnixMs: numberOrInvalid(value.startedAtUnixMs),
    identityVerified,
    observedInSnapshot: value.observedInSnapshot === true,
    name: typeof value.name === "string" ? value.name : null,
    cpu,
    memoryRss: parseMetric(value.memoryRss, "memory"),
    memoryPrivateCommit: parseMetric(value.memoryPrivateCommit, "memory"),
    memoryPrivateWorkingSet: parseMetric(value.memoryPrivateWorkingSet, "memory"),
  };
}

export function parseProcessSnapshot(value: unknown): ProcessSnapshotDto {
  if (!isRecord(value) || !Array.isArray(value.processes) || typeof value.complete !== "boolean") {
    throw new Error("Rust returned an invalid process snapshot.");
  }

  return {
    sequence: parseSnapshotSequence(value.sequence),
    sampledAtUnixMs: numberOrInvalid(value.sampledAtUnixMs) ?? Number.NaN,
    complete: value.complete,
    processes: value.processes.map(parseProcess),
  };
}

async function invokeProcessSnapshot(
  command: "get_process_snapshot" | "refresh_process_snapshot",
): Promise<ProcessSnapshotDto> {
  if (typeof window === "undefined") {
    throw new Error("The process snapshot is available only in the desktop fixture.");
  }

  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke === "function") {
    return parseProcessSnapshot(await invoke(command));
  }

  if (isSyntheticBrowserPreviewActive()) {
    const { invokeBrowserPreview } = await import("./browser-preview-fixture.ts");
    return parseProcessSnapshot(await invokeBrowserPreview(command));
  }

  throw new Error("Tauri IPC is unavailable. Open the controlled desktop fixture.");
}

export function isSyntheticBrowserPreviewActive(): boolean {
  const previewWasRequested = process.env.NODE_ENV === "development"
    && process.env.NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW === "1";

  return previewWasRequested
    && (typeof window === "undefined" || typeof window.__TAURI__?.core?.invoke !== "function");
}

export function getProcessSnapshot(): Promise<ProcessSnapshotDto> {
  return invokeProcessSnapshot("get_process_snapshot");
}

export function refreshProcessSnapshot(): Promise<ProcessSnapshotDto> {
  return invokeProcessSnapshot("refresh_process_snapshot");
}
