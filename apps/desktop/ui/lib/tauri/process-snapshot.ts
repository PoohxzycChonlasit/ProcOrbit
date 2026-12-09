import { canonicalFiletimeTicks, verifiedFiletimeTicks } from "../process-identity.ts";

export interface MetricDto<T> {
  readonly value: T | null;
  readonly sampledAtUnixMs: number | null;
  readonly status: string | null;
  readonly precisionIssue?: string;
  readonly integrityIssue?: string;
}

export interface ProcessIdentityReferenceDto {
  readonly pid: number;
  /** Exact Windows FILETIME creation ticks, kept as a decimal string. */
  readonly startedAtFiletimeTicks: string | null;
}

export type ParentResolutionReason =
  | "SelfReference"
  | "ParentNotFound"
  | "ParentIdentityUnavailable"
  | "ChildIdentityUnverified"
  | "ParentIdentityUnverified"
  | "ParentStartedAfterChild"
  | "ParentStartOrderAmbiguous"
  | "ParentIdentityMismatch"
  | "CycleRejected";

export type ProcessRelationshipDto =
  | { readonly kind: "resolved"; readonly parent: ProcessIdentityReferenceDto }
  | { readonly kind: "candidate"; readonly parent: ProcessIdentityReferenceDto }
  | { readonly kind: "noParent" }
  | { readonly kind: "noEvidence" }
  | {
      readonly kind: "notObserved";
      readonly reason: "ChildNotObserved" | "ParentNotObserved";
      readonly parentPid?: number;
    }
  | {
      readonly kind: "unresolved";
      readonly reason: ParentResolutionReason;
      readonly parentPid?: number;
      readonly parent?: ProcessIdentityReferenceDto;
      readonly expectedParent?: ProcessIdentityReferenceDto;
      readonly observedParent?: ProcessIdentityReferenceDto;
    };

export interface ApplicationIdentityDto {
  readonly id: string;
  readonly displayName: string;
}

export type ApplicationEvidenceSourceDto = "syntheticFixture" | "windowsAumid";

export type ApplicationAttributionDto =
  | {
      readonly kind: "attributed";
      readonly identity: ApplicationIdentityDto;
      readonly evidenceSource: ApplicationEvidenceSourceDto;
    }
  | {
      readonly kind: "tentative";
      readonly identity: ApplicationIdentityDto;
      readonly evidenceSource: "syntheticFixture";
    }
  | { readonly kind: "conflicting"; readonly candidates: readonly ApplicationIdentityDto[] }
  | {
      readonly kind: "unknown";
      readonly reason:
        | "missingEvidence"
        | "staleEvidence"
        | "identityUnverified"
        | "conflictingEvidenceSource";
    }
  | { readonly kind: "stale"; readonly reason: "rowNotObserved" };

export type WorkloadRoleDto = "editor" | "buildTool" | "codingAgent" | "worker";

export type WorkloadRoleAttributionDto =
  | {
      readonly kind: "attributed";
      readonly role: WorkloadRoleDto;
      readonly evidenceSource: "syntheticFixture";
    }
  | { readonly kind: "conflicting"; readonly candidates: readonly WorkloadRoleDto[] }
  | {
      readonly kind: "unknown";
      readonly reason: "missingEvidence" | "staleEvidence" | "identityUnverified";
    }
  | { readonly kind: "stale"; readonly reason: "rowNotObserved" };

export type WorkspaceAssociationDto =
  | { readonly kind: "unavailable"; readonly reason: "evidenceNotCollected" }
  | { readonly kind: "stale"; readonly reason: "rowNotObserved" };

export interface ProcessDto {
  readonly pid: number;
  readonly startedAtFiletimeTicks: string | null;
  readonly startedAtUnixMs: number | null;
  readonly identityVerified: boolean;
  readonly observedInSnapshot: boolean;
  readonly relationship: ProcessRelationshipDto;
  readonly applicationAttribution: ApplicationAttributionDto;
  readonly workloadRoleAttribution: WorkloadRoleAttributionDto;
  readonly workspaceAssociation: WorkspaceAssociationDto;
  readonly name: string | null;
  readonly cpu: MetricDto<number>;
  readonly memoryRss: MetricDto<number>;
  readonly memoryPrivateCommit: MetricDto<number>;
  readonly memoryPrivateWorkingSet: MetricDto<number>;
}

export type HostMetricsProvenanceDto = "syntheticFixture" | "windowsSystemApi" | "unavailable";

export interface HostMemoryMetricDto {
  readonly totalBytes: string | null;
  readonly availableBytes: string | null;
  readonly usedBytes: string | null;
  readonly sampledAtUnixMs: number | null;
  readonly status: string | null;
}

export interface HostMetricsDto {
  readonly provenance: HostMetricsProvenanceDto;
  readonly processorGroupCount: number | null;
  readonly cpu: MetricDto<number>;
  readonly memory: HostMemoryMetricDto;
}

export interface ProcessSnapshotDto {
  readonly sequence: number;
  readonly sampledAtUnixMs: number;
  readonly complete: boolean;
  readonly processes: readonly ProcessDto[];
  readonly hostMetrics?: HostMetricsDto;
}

export interface MetricStatusCountDto {
  readonly status: string;
  readonly count: number;
}

export interface CpuSampleBucketDto {
  readonly clockDomainId: string;
  readonly windowStartNs: string;
  readonly windowEndNs: string;
  readonly logicalProcessorCount: number;
  readonly measuredProcessCount: number;
  readonly groupMemberCount: number;
  readonly sumPercent: number | null;
  readonly overflowed: boolean;
  readonly oldestWallSampledAtUnixMs: number | null;
  readonly newestWallSampledAtUnixMs: number | null;
}

export interface CpuAggregateDto {
  readonly memberCount: number;
  readonly measuredMemberCount: number;
  readonly unknownCounts: readonly MetricStatusCountDto[];
  readonly buckets: readonly CpuSampleBucketDto[];
  readonly scanComplete: boolean;
  readonly membershipComplete: boolean;
  readonly coverageComplete: boolean;
  readonly unresolvedRelationshipCount: number;
}

export interface PrivateMemoryAggregateDto {
  readonly memberCount: number;
  readonly observedMemberCount: number;
  readonly measuredMemberCount: number;
  readonly unknownCounts: readonly MetricStatusCountDto[];
  /** Exact decimal bytes; kept as text to avoid JavaScript numeric precision loss. */
  readonly knownSubtotalBytes: string | null;
  readonly overflowed: boolean;
  readonly oldestSampledAtUnixMs: number | null;
  readonly newestSampledAtUnixMs: number | null;
  readonly scanComplete: boolean;
  readonly membershipComplete: boolean;
  readonly coverageComplete: boolean;
}

export interface ProcessResourceAggregateDto {
  readonly cpu: CpuAggregateDto;
  readonly privateCommit: PrivateMemoryAggregateDto;
  readonly privateWorkingSet: PrivateMemoryAggregateDto;
}

export interface ProcessResourceAggregateRequestDto {
  readonly pid: number;
  readonly startedAtFiletimeTicks: string;
  readonly snapshotSequence: number;
}

interface TauriGlobal {
  readonly core?: {
    invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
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

function safeCount(value: unknown, message: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(message);
  return value as number;
}

const MAX_U64 = (1n << 64n) - 1n;

function exactU64String(value: unknown, message: string): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) throw new Error(message);
  const parsed = BigInt(value);
  if (parsed > MAX_U64) throw new Error(message);
  return value;
}

function parseMetricStatusCounts(value: unknown, message: string): readonly MetricStatusCountDto[] {
  if (!Array.isArray(value)) throw new Error(message);
  const counts = value.map((entry) => {
    if (!isRecord(entry) || typeof entry.status !== "string" || entry.status.length === 0) {
      throw new Error(message);
    }
    const count = safeCount(entry.count, message);
    if (count === 0) throw new Error(message);
    return { status: entry.status, count };
  });
  if (new Set(counts.map((entry) => entry.status)).size !== counts.length) throw new Error(message);
  return counts;
}

function parseCoverageFields(value: Record<string, unknown>, message: string): {
  readonly scanComplete: boolean;
  readonly membershipComplete: boolean;
  readonly coverageComplete: boolean;
} {
  if (typeof value.scanComplete !== "boolean"
      || typeof value.membershipComplete !== "boolean"
      || typeof value.coverageComplete !== "boolean") {
    throw new Error(message);
  }
  return {
    scanComplete: value.scanComplete,
    membershipComplete: value.membershipComplete,
    coverageComplete: value.coverageComplete,
  };
}

function parseCpuBucket(value: unknown): CpuSampleBucketDto {
  const message = "Rust returned an invalid CPU aggregate bucket.";
  if (!isRecord(value)) throw new Error(message);
  const clockDomainId = exactU64String(value.clockDomainId, message);
  const windowStartNs = exactU64String(value.windowStartNs, message);
  const windowEndNs = exactU64String(value.windowEndNs, message);
  if (BigInt(windowEndNs) <= BigInt(windowStartNs)) throw new Error(message);
  const logicalProcessorCount = safeCount(value.logicalProcessorCount, message);
  if (logicalProcessorCount === 0) throw new Error(message);
  const measuredProcessCount = safeCount(value.measuredProcessCount, message);
  const groupMemberCount = safeCount(value.groupMemberCount, message);
  if (measuredProcessCount === 0 || groupMemberCount === 0 || measuredProcessCount > groupMemberCount) {
    throw new Error(message);
  }
  if (typeof value.overflowed !== "boolean") throw new Error(message);
  let sumPercent: number | null;
  if (value.sumPercent === null) sumPercent = null;
  else if (typeof value.sumPercent === "number" && Number.isFinite(value.sumPercent) && value.sumPercent >= 0) {
    sumPercent = value.sumPercent;
  } else throw new Error(message);
  if (value.overflowed ? sumPercent !== null : sumPercent === null) throw new Error(message);

  return {
    clockDomainId,
    windowStartNs,
    windowEndNs,
    logicalProcessorCount,
    measuredProcessCount,
    groupMemberCount,
    sumPercent,
    overflowed: value.overflowed,
    oldestWallSampledAtUnixMs: numberOrInvalid(value.oldestWallSampledAtUnixMs),
    newestWallSampledAtUnixMs: numberOrInvalid(value.newestWallSampledAtUnixMs),
  };
}

function parseCpuAggregate(value: unknown): CpuAggregateDto {
  const message = "Rust returned an invalid CPU aggregate.";
  if (!isRecord(value) || !Array.isArray(value.buckets)) throw new Error(message);
  const memberCount = safeCount(value.memberCount, message);
  if (memberCount === 0) throw new Error(message);
  const measuredMemberCount = safeCount(value.measuredMemberCount, message);
  if (measuredMemberCount > memberCount) throw new Error(message);
  const unknownCounts = parseMetricStatusCounts(value.unknownCounts, message);
  if (unknownCounts.reduce((sum, entry) => sum + entry.count, measuredMemberCount) !== memberCount) {
    throw new Error(message);
  }
  const buckets = value.buckets.map(parseCpuBucket);
  if (buckets.some((bucket) => bucket.groupMemberCount !== memberCount)
      || buckets.reduce((sum, bucket) => sum + bucket.measuredProcessCount, 0) !== measuredMemberCount) {
    throw new Error(message);
  }
  const coverage = parseCoverageFields(value, message);
  const coverageComplete = coverage.scanComplete
    && coverage.membershipComplete
    && measuredMemberCount === memberCount;
  if (coverage.coverageComplete !== coverageComplete) throw new Error(message);
  return {
    memberCount,
    measuredMemberCount,
    unknownCounts,
    buckets,
    ...coverage,
    unresolvedRelationshipCount: safeCount(value.unresolvedRelationshipCount, message),
  };
}

function parsePrivateMemoryAggregate(value: unknown): PrivateMemoryAggregateDto {
  const message = "Rust returned an invalid private-memory aggregate.";
  if (!isRecord(value)) throw new Error(message);
  const memberCount = safeCount(value.memberCount, message);
  if (memberCount === 0) throw new Error(message);
  const observedMemberCount = safeCount(value.observedMemberCount, message);
  const measuredMemberCount = safeCount(value.measuredMemberCount, message);
  if (observedMemberCount !== memberCount || measuredMemberCount > observedMemberCount) {
    throw new Error(message);
  }
  const unknownCounts = parseMetricStatusCounts(value.unknownCounts, message);
  if (unknownCounts.reduce((sum, entry) => sum + entry.count, measuredMemberCount) !== observedMemberCount) {
    throw new Error(message);
  }
  const knownSubtotalBytes = value.knownSubtotalBytes === null
    ? null
    : exactU64String(value.knownSubtotalBytes, message);
  if (typeof value.overflowed !== "boolean") throw new Error(message);
  if (value.overflowed ? knownSubtotalBytes !== null : (measuredMemberCount === 0) !== (knownSubtotalBytes === null)) {
    throw new Error(message);
  }
  const coverage = parseCoverageFields(value, message);
  const coverageComplete = coverage.scanComplete
    && coverage.membershipComplete
    && measuredMemberCount === observedMemberCount;
  if (coverage.coverageComplete !== coverageComplete) throw new Error(message);
  return {
    memberCount,
    observedMemberCount,
    measuredMemberCount,
    unknownCounts,
    knownSubtotalBytes,
    overflowed: value.overflowed,
    oldestSampledAtUnixMs: numberOrInvalid(value.oldestSampledAtUnixMs),
    newestSampledAtUnixMs: numberOrInvalid(value.newestSampledAtUnixMs),
    ...coverage,
  };
}

export function parseProcessResourceAggregate(value: unknown): ProcessResourceAggregateDto {
  if (!isRecord(value)) throw new Error("Rust returned an invalid process resource aggregate.");
  return {
    cpu: parseCpuAggregate(value.cpu),
    privateCommit: parsePrivateMemoryAggregate(value.privateCommit),
    privateWorkingSet: parsePrivateMemoryAggregate(value.privateWorkingSet),
  };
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

const relationshipReasons = new Set<ParentResolutionReason>([
  "SelfReference",
  "ParentNotFound",
  "ParentIdentityUnavailable",
  "ChildIdentityUnverified",
  "ParentIdentityUnverified",
  "ParentStartedAfterChild",
  "ParentStartOrderAmbiguous",
  "ParentIdentityMismatch",
  "CycleRejected",
]);

function parseIdentityReference(value: unknown, exact: boolean): ProcessIdentityReferenceDto {
  if (!isRecord(value) || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) {
    throw new Error("Snapshot contains an invalid relationship identity.");
  }
  const ticks = value.startedAtFiletimeTicks === null
    ? null
    : canonicalFiletimeTicks(value.startedAtFiletimeTicks);
  if (value.startedAtFiletimeTicks !== null && ticks === null) {
    throw new Error("Snapshot contains invalid relationship creation-time ticks.");
  }
  if (exact && ticks === null) {
    throw new Error("Exact relationship identity has no verified creation time.");
  }
  return { pid: value.pid as number, startedAtFiletimeTicks: ticks };
}

function parseProcessRelationship(value: unknown): ProcessRelationshipDto {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("Snapshot contains an invalid parent relationship.");
  }
  if (value.kind === "resolved" || value.kind === "candidate") {
    return { kind: value.kind, parent: parseIdentityReference(value.parent, true) };
  }
  if (value.kind === "noParent" || value.kind === "noEvidence") return { kind: value.kind };
  if (value.kind === "notObserved") {
    if (value.reason !== "ChildNotObserved" && value.reason !== "ParentNotObserved") {
      throw new Error("Snapshot contains an invalid not-observed relationship reason.");
    }
    if (value.parentPid !== undefined &&
        (!Number.isSafeInteger(value.parentPid) || (value.parentPid as number) <= 0)) {
      throw new Error("Snapshot contains an invalid parent process ID.");
    }
    return {
      kind: "notObserved",
      reason: value.reason,
      ...(value.parentPid === undefined ? {} : { parentPid: value.parentPid as number }),
    };
  }
  if (value.kind === "unresolved" && relationshipReasons.has(value.reason as ParentResolutionReason)) {
    const optionalPid = value.parentPid === undefined
      ? {}
      : Number.isSafeInteger(value.parentPid) && (value.parentPid as number) > 0
        ? { parentPid: value.parentPid as number }
        : null;
    if (optionalPid === null) throw new Error("Snapshot contains an invalid parent process ID.");
    const optionalIdentity = (key: "parent" | "expectedParent" | "observedParent") =>
      value[key] === undefined ? {} : { [key]: parseIdentityReference(value[key], false) };
    return {
      kind: "unresolved",
      reason: value.reason as ParentResolutionReason,
      ...optionalPid,
      ...optionalIdentity("parent"),
      ...optionalIdentity("expectedParent"),
      ...optionalIdentity("observedParent"),
    };
  }
  throw new Error("Snapshot contains an unknown parent relationship kind.");
}

function parseApplicationIdentity(value: unknown): ApplicationIdentityDto {
  if (!isRecord(value)
    || typeof value.id !== "string"
    || value.id.trim().length === 0
    || typeof value.displayName !== "string"
    || value.displayName.trim().length === 0) {
    throw new Error("Snapshot contains an invalid application identity.");
  }
  return { id: value.id, displayName: value.displayName };
}

function parseApplicationAttribution(value: unknown): ApplicationAttributionDto {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("Snapshot contains invalid application attribution.");
  }
  if (value.kind === "attributed") {
    if (value.evidenceSource !== "syntheticFixture" && value.evidenceSource !== "windowsAumid") {
      throw new Error("Snapshot contains an unsupported application evidence source.");
    }
    return {
      kind: "attributed",
      identity: parseApplicationIdentity(value.identity),
      evidenceSource: value.evidenceSource,
    };
  }
  if (value.kind === "tentative") {
    if (value.evidenceSource !== "syntheticFixture") {
      throw new Error("Snapshot contains an unsupported application evidence source.");
    }
    return {
      kind: "tentative",
      identity: parseApplicationIdentity(value.identity),
      evidenceSource: "syntheticFixture",
    };
  }
  if (value.kind === "conflicting" && Array.isArray(value.candidates)) {
    const candidates = value.candidates.map(parseApplicationIdentity);
    const uniqueIdentities = new Set(candidates.map(({ id, displayName }) => `${id.length}:${id}${displayName}`));
    if (candidates.length < 2 || uniqueIdentities.size !== candidates.length) {
      throw new Error("Snapshot contains invalid conflicting application evidence.");
    }
    return { kind: "conflicting", candidates };
  }
  if (value.kind === "unknown" && (value.reason === "missingEvidence"
    || value.reason === "staleEvidence"
    || value.reason === "identityUnverified"
    || value.reason === "conflictingEvidenceSource")) {
    return { kind: "unknown", reason: value.reason };
  }
  if (value.kind === "stale" && value.reason === "rowNotObserved") {
    return { kind: "stale", reason: "rowNotObserved" };
  }
  throw new Error("Snapshot contains an unknown application attribution state.");
}

const WORKLOAD_ROLES = ["editor", "buildTool", "codingAgent", "worker"] as const;

function parseWorkloadRole(value: unknown): WorkloadRoleDto {
  if (typeof value !== "string" || !WORKLOAD_ROLES.includes(value as WorkloadRoleDto)) {
    throw new Error("Snapshot contains an unsupported workload role.");
  }
  return value as WorkloadRoleDto;
}

function parseWorkloadRoleAttribution(value: unknown): WorkloadRoleAttributionDto {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("Snapshot contains invalid workload role attribution.");
  }
  if (value.kind === "attributed") {
    if (value.evidenceSource !== "syntheticFixture") {
      throw new Error("Snapshot contains an unsupported workload role evidence source.");
    }
    return {
      kind: "attributed",
      role: parseWorkloadRole(value.role),
      evidenceSource: "syntheticFixture",
    };
  }
  if (value.kind === "conflicting" && Array.isArray(value.candidates)) {
    const candidates = value.candidates.map(parseWorkloadRole);
    if (candidates.length < 2 || new Set(candidates).size !== candidates.length) {
      throw new Error("Snapshot contains invalid conflicting workload role evidence.");
    }
    return { kind: "conflicting", candidates };
  }
  if (value.kind === "unknown" && (value.reason === "missingEvidence"
    || value.reason === "staleEvidence" || value.reason === "identityUnverified")) {
    return { kind: "unknown", reason: value.reason };
  }
  if (value.kind === "stale" && value.reason === "rowNotObserved") {
    return { kind: "stale", reason: "rowNotObserved" };
  }
  throw new Error("Snapshot contains an unknown workload role attribution state.");
}

function parseWorkspaceAssociation(value: unknown): WorkspaceAssociationDto {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("Snapshot contains invalid workspace association.");
  }
  if (value.kind === "unavailable" && value.reason === "evidenceNotCollected") {
    return { kind: "unavailable", reason: "evidenceNotCollected" };
  }
  if (value.kind === "stale" && value.reason === "rowNotObserved") {
    return { kind: "stale", reason: "rowNotObserved" };
  }
  throw new Error("Snapshot contains an unsupported workspace association state.");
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
  const observedInSnapshot = value.observedInSnapshot === true;
  const applicationAttribution = parseApplicationAttribution(value.applicationAttribution);
  const workloadRoleAttribution = parseWorkloadRoleAttribution(value.workloadRoleAttribution);
  const workspaceAssociation = parseWorkspaceAssociation(value.workspaceAssociation);
  if (observedInSnapshot === (applicationAttribution.kind === "stale")) {
    throw new Error("Snapshot application attribution does not match row observation state.");
  }
  if (observedInSnapshot === (workloadRoleAttribution.kind === "stale")) {
    throw new Error("Snapshot workload role attribution does not match row observation state.");
  }
  if (observedInSnapshot === (workspaceAssociation.kind === "stale")) {
    throw new Error("Snapshot workspace association does not match row observation state.");
  }
  if (!identityVerified && observedInSnapshot
    && (applicationAttribution.kind !== "unknown"
      || applicationAttribution.reason !== "identityUnverified")) {
    throw new Error("Application attribution requires a verified process lifetime identity.");
  }
  if (identityVerified && applicationAttribution.kind === "unknown"
    && applicationAttribution.reason === "identityUnverified") {
    throw new Error("Application attribution marks a verified process identity as unverified.");
  }
  if (!identityVerified && observedInSnapshot
    && (workloadRoleAttribution.kind !== "unknown"
      || workloadRoleAttribution.reason !== "identityUnverified")) {
    throw new Error("Workload role attribution requires a verified process lifetime identity.");
  }
  if (identityVerified && workloadRoleAttribution.kind === "unknown"
    && workloadRoleAttribution.reason === "identityUnverified") {
    throw new Error("Workload role attribution marks a verified process identity as unverified.");
  }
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
    observedInSnapshot,
    relationship: parseProcessRelationship(value.relationship),
    applicationAttribution,
    workloadRoleAttribution,
    workspaceAssociation,
    name: typeof value.name === "string" ? value.name : null,
    cpu,
    memoryRss: parseMetric(value.memoryRss, "memory"),
    memoryPrivateCommit: parseMetric(value.memoryPrivateCommit, "memory"),
    memoryPrivateWorkingSet: parseMetric(value.memoryPrivateWorkingSet, "memory"),
  };
}

function parseHostMemoryMetric(value: unknown): HostMemoryMetricDto {
  const message = "Snapshot contains invalid host memory metrics.";
  if (!isRecord(value)) throw new Error(message);
  const sampledAtUnixMs = numberOrInvalid(value.sampledAtUnixMs);
  if (value.status === null) {
    if (sampledAtUnixMs === null || !Number.isSafeInteger(sampledAtUnixMs) || sampledAtUnixMs < 0) {
      throw new Error(message);
    }
    const totalBytes = exactU64String(value.totalBytes, message);
    const availableBytes = exactU64String(value.availableBytes, message);
    const usedBytes = exactU64String(value.usedBytes, message);
    const total = BigInt(totalBytes);
    const available = BigInt(availableBytes);
    const used = BigInt(usedBytes);
    if (total === 0n || available > total || used !== total - available) {
      throw new Error(message);
    }
    return { totalBytes, availableBytes, usedBytes, sampledAtUnixMs, status: null };
  }
  if (typeof value.status !== "string" || value.status.length === 0) {
    throw new Error(message);
  }
  if (value.totalBytes !== null || value.availableBytes !== null || value.usedBytes !== null) {
    throw new Error(message);
  }
  return {
    totalBytes: null,
    availableBytes: null,
    usedBytes: null,
    sampledAtUnixMs,
    status: value.status,
  };
}

function parseHostMetrics(value: unknown): HostMetricsDto {
  const message = "Snapshot contains invalid host metrics.";
  if (!isRecord(value)) throw new Error(message);
  if (value.provenance !== "syntheticFixture"
    && value.provenance !== "windowsSystemApi"
    && value.provenance !== "unavailable") {
    throw new Error(message);
  }
  let processorGroupCount: number | null;
  if (value.processorGroupCount === null) {
    processorGroupCount = null;
  } else if (
    Number.isSafeInteger(value.processorGroupCount)
    && (value.processorGroupCount as number) >= 1
    && (value.processorGroupCount as number) <= 65_535
  ) {
    processorGroupCount = value.processorGroupCount as number;
  } else {
    throw new Error(message);
  }
  return {
    provenance: value.provenance,
    processorGroupCount,
    cpu: parseMetric(value.cpu, "cpu"),
    memory: parseHostMemoryMetric(value.memory),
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
    ...(value.hostMetrics === undefined ? {} : { hostMetrics: parseHostMetrics(value.hostMetrics) }),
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

  if (
    process.env.NODE_ENV === "development"
    && process.env.NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW === "1"
    && typeof window.__TAURI__?.core?.invoke !== "function"
  ) {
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

export async function getProcessResourceAggregate(
  selectedProcess: Pick<ProcessDto, "pid" | "startedAtFiletimeTicks" | "identityVerified" | "observedInSnapshot">,
  snapshotSequence: number,
): Promise<ProcessResourceAggregateDto> {
  if (!selectedProcess.observedInSnapshot) {
    throw new Error("A resource aggregate requires a process observed in the current snapshot.");
  }
  const startedAtFiletimeTicks = verifiedFiletimeTicks(
    selectedProcess.identityVerified,
    selectedProcess.startedAtFiletimeTicks,
  );
  if (startedAtFiletimeTicks === null) {
    throw new Error("A resource aggregate requires verified process lifetime identity.");
  }
  if (!Number.isSafeInteger(snapshotSequence) || snapshotSequence < 1) {
    throw new Error("A resource aggregate requires a valid snapshot sequence.");
  }
  if (typeof window === "undefined") {
    throw new Error("A process resource aggregate is available only in the desktop fixture.");
  }

  const command = "get_process_resource_aggregate" as const;
  const args = { pid: selectedProcess.pid, startedAtFiletimeTicks, snapshotSequence };
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke === "function") {
    return parseProcessResourceAggregate(await invoke(command, args));
  }
  if (
    process.env.NODE_ENV === "development"
    && process.env.NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW === "1"
    && typeof window.__TAURI__?.core?.invoke !== "function"
  ) {
    const { invokeBrowserPreview } = await import("./browser-preview-fixture.ts");
    return parseProcessResourceAggregate(await invokeBrowserPreview(command, args));
  }
  throw new Error("Tauri IPC is unavailable. Open the controlled desktop fixture.");
}
