import type {
  CpuSampleBucketDto,
  ProcessResourceAggregateDto,
  ProcessResourceAggregateRequestDto,
  ProcessSnapshotDto,
} from "./process-snapshot.ts";

export type BenchmarkProcessCount = 1_000 | 5_000;

export function benchmarkRowCountFromSearch(search: string | null | undefined): BenchmarkProcessCount | null {
  const values = new URLSearchParams(search ?? "").getAll("benchmarkRows");
  if (values.length !== 1) return null;
  if (values[0] === "1000") return 1_000;
  if (values[0] === "5000") return 5_000;
  return null;
}

/** Deterministic synthetic-only rows for explicit local browser profiling. */
export function buildBenchmarkSnapshot(count: BenchmarkProcessCount): ProcessSnapshotDto {
  if (count !== 1_000 && count !== 5_000) {
    throw new Error("The synthetic browser benchmark supports only 1000 or 5000 rows.");
  }

  const creationTicksBase = 133485408000000001n;
  const sampledAtUnixMs = 20_000;
  const processes: ProcessSnapshotDto["processes"][number][] = [];
  for (let index = 0; index < count; index += 1) {
    const parentIndex = index === 0 ? null : Math.floor((index - 1) / 4);
    processes.push({
      pid: 10_000 + index,
      startedAtFiletimeTicks: (creationTicksBase + BigInt(index)).toString(),
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: parentIndex === null
        ? { kind: "noParent" }
        : {
            kind: "resolved",
            parent: {
              pid: 10_000 + parentIndex,
              startedAtFiletimeTicks: (creationTicksBase + BigInt(parentIndex)).toString(),
            },
          },
      applicationAttribution: missingAttribution,
      workloadRoleAttribution: missingAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: `Synthetic Benchmark Process ${index}`,
      cpu: { value: index % 100, sampledAtUnixMs, status: null },
      memoryRss: { value: (index % 64) * 1_048_576, sampledAtUnixMs, status: null },
      memoryPrivateCommit: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
    });
  }

  return { sequence: 2, sampledAtUnixMs, complete: true, processes };
}

interface SingleMemberFixture {
  readonly cpu: {
    readonly value: number;
    readonly windowStartNs: string;
    readonly windowEndNs: string;
    readonly sampledAtUnixMs: number;
  } | null;
  readonly cpuStatus?: string;
  readonly privateCommitBytes: string | null;
  readonly privateCommitStatus?: string;
  readonly privateCommitSampledAtUnixMs: number | null;
  readonly privateWorkingSetStatus: string;
  readonly scanComplete: boolean;
}

function singleMemberAggregate(sample: SingleMemberFixture): ProcessResourceAggregateDto {
  const measuredCpu = sample.cpu !== null;
  const measuredCommit = sample.privateCommitBytes !== null;
  const unknownCpu = measuredCpu ? [] : [{ status: sample.cpuStatus ?? "Not sampled", count: 1 }];
  const unknownCommit = measuredCommit
    ? []
    : [{ status: sample.privateCommitStatus ?? "Not sampled", count: 1 }];
  return {
    cpu: {
      memberCount: 1,
      measuredMemberCount: measuredCpu ? 1 : 0,
      unknownCounts: unknownCpu,
      buckets: sample.cpu === null ? [] : [{
        clockDomainId: "1",
        windowStartNs: sample.cpu.windowStartNs,
        windowEndNs: sample.cpu.windowEndNs,
        logicalProcessorCount: 2,
        measuredProcessCount: 1,
        groupMemberCount: 1,
        sumPercent: sample.cpu.value,
        overflowed: false,
        oldestWallSampledAtUnixMs: sample.cpu.sampledAtUnixMs,
        newestWallSampledAtUnixMs: sample.cpu.sampledAtUnixMs,
      }],
      scanComplete: sample.scanComplete,
      membershipComplete: false,
      coverageComplete: false,
      unresolvedRelationshipCount: 2,
    },
    privateCommit: {
      memberCount: 1,
      observedMemberCount: 1,
      measuredMemberCount: measuredCommit ? 1 : 0,
      unknownCounts: unknownCommit,
      knownSubtotalBytes: sample.privateCommitBytes,
      overflowed: false,
      oldestSampledAtUnixMs: sample.privateCommitSampledAtUnixMs,
      newestSampledAtUnixMs: sample.privateCommitSampledAtUnixMs,
      scanComplete: sample.scanComplete,
      membershipComplete: false,
      coverageComplete: false,
    },
    privateWorkingSet: {
      memberCount: 1,
      observedMemberCount: 1,
      measuredMemberCount: 0,
      unknownCounts: [{ status: sample.privateWorkingSetStatus, count: 1 }],
      knownSubtotalBytes: null,
      overflowed: false,
      oldestSampledAtUnixMs: null,
      newestSampledAtUnixMs: null,
      scanComplete: sample.scanComplete,
      membershipComplete: false,
      coverageComplete: false,
    },
  };
}

function cpuBucket(
  windowStartNs: string,
  windowEndNs: string,
  sumPercent: number,
  groupMemberCount: number,
  sampledAtUnixMs: number,
): CpuSampleBucketDto {
  return {
    clockDomainId: "1",
    windowStartNs,
    windowEndNs,
    logicalProcessorCount: 2,
    measuredProcessCount: 1,
    groupMemberCount,
    sumPercent,
    overflowed: false,
    oldestWallSampledAtUnixMs: sampledAtUnixMs,
    newestWallSampledAtUnixMs: sampledAtUnixMs,
  };
}

function twoMemberEditorAggregate(
  buckets: readonly CpuSampleBucketDto[],
  commitSubtotalBytes: string,
  sampledAtUnixMs: number,
  scanComplete: boolean,
): ProcessResourceAggregateDto {
  return {
    cpu: {
      memberCount: 2,
      measuredMemberCount: 2,
      unknownCounts: [],
      buckets,
      scanComplete,
      membershipComplete: false,
      coverageComplete: false,
      unresolvedRelationshipCount: 2,
    },
    privateCommit: {
      memberCount: 2,
      observedMemberCount: 2,
      measuredMemberCount: 2,
      unknownCounts: [],
      knownSubtotalBytes: commitSubtotalBytes,
      overflowed: false,
      oldestSampledAtUnixMs: sampledAtUnixMs,
      newestSampledAtUnixMs: sampledAtUnixMs,
      scanComplete,
      membershipComplete: false,
      coverageComplete: false,
    },
    privateWorkingSet: {
      memberCount: 2,
      observedMemberCount: 2,
      measuredMemberCount: 0,
      unknownCounts: [{ status: "Unavailable", count: 2 }],
      knownSubtotalBytes: null,
      overflowed: false,
      oldestSampledAtUnixMs: null,
      newestSampledAtUnixMs: null,
      scanComplete,
      membershipComplete: false,
      coverageComplete: false,
    },
  };
}

const fixtureIdeAttribution = {
  kind: "attributed",
  identity: { id: "fixture.ide", displayName: "Fixture IDE" },
  evidenceSource: "syntheticFixture",
} as const;
const fixtureBuildAttribution = {
  kind: "tentative",
  identity: { id: "fixture.build", displayName: "Fixture Build Tool" },
  evidenceSource: "syntheticFixture",
} as const;
const missingAttribution = { kind: "unknown", reason: "missingEvidence" } as const;
const staleAttribution = { kind: "stale", reason: "rowNotObserved" } as const;
const editorRoleAttribution = {
  kind: "attributed",
  role: "editor",
  evidenceSource: "syntheticFixture",
} as const;
const workerRoleAttribution = {
  kind: "attributed",
  role: "worker",
  evidenceSource: "syntheticFixture",
} as const;
const buildToolRoleAttribution = {
  kind: "attributed",
  role: "buildTool",
  evidenceSource: "syntheticFixture",
} as const;
const codingAgentRoleAttribution = {
  kind: "attributed",
  role: "codingAgent",
  evidenceSource: "syntheticFixture",
} as const;
const staleRoleAttribution = { kind: "stale", reason: "rowNotObserved" } as const;
const unavailableWorkspaceAssociation = { kind: "unavailable", reason: "evidenceNotCollected" } as const;
const staleWorkspaceAssociation = { kind: "stale", reason: "rowNotObserved" } as const;

// Literal IPC response for the development-only browser preview (sequence 2).
const initialSnapshot = {
  sequence: 2,
  sampledAtUnixMs: 15_000,
  complete: false,
  hostMetrics: {
    provenance: "syntheticFixture",
    processorGroupCount: 1,
    cpu: { value: 30.0, sampledAtUnixMs: 15_000, status: null },
    memory: {
      totalBytes: "17179869184",
      availableBytes: "6871947674",
      usedBytes: "10307921510",
      sampledAtUnixMs: 15_000,
      status: null,
    },
  },
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
      applicationAttribution: fixtureIdeAttribution,
      workloadRoleAttribution: editorRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Editor",
      cpu: { value: 17.5, sampledAtUnixMs: 15_000, status: null },
      memoryRss: { value: null, sampledAtUnixMs: 15_001, status: "Access denied" },
      memoryPrivateCommit: { value: 91_750_400, sampledAtUnixMs: 15_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_300,
      startedAtFiletimeTicks: "133485408000000002",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: false,
      relationship: { kind: "notObserved", reason: "ChildNotObserved" },
      applicationAttribution: staleAttribution,
      workloadRoleAttribution: staleRoleAttribution,
      workspaceAssociation: staleWorkspaceAssociation,
      name: "Fixture Worker",
      cpu: { value: null, sampledAtUnixMs: 10_000, status: "Waiting for second CPU sample" },
      memoryRss: { value: 0, sampledAtUnixMs: 10_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 10_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_400,
      startedAtFiletimeTicks: "133485408000000003",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: {
        kind: "candidate",
        parent: { pid: 4_200, startedAtFiletimeTicks: "133485408000000001" },
      },
      applicationAttribution: fixtureBuildAttribution,
      workloadRoleAttribution: buildToolRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Build Tool",
      cpu: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryRss: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryPrivateCommit: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
    },
    {
      pid: 4_500,
      startedAtFiletimeTicks: "133485408000000004",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "unresolved", reason: "ParentNotFound", parentPid: 4_999 },
      applicationAttribution: missingAttribution,
      workloadRoleAttribution: codingAgentRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Coding Agent",
      cpu: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryRss: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryPrivateCommit: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Not sampled" },
    },
  ],
} satisfies ProcessSnapshotDto;

const completeSnapshot = {
  sequence: 3,
  sampledAtUnixMs: 20_000,
  complete: true,
  hostMetrics: {
    provenance: "syntheticFixture",
    processorGroupCount: 1,
    cpu: { value: 35.0, sampledAtUnixMs: 20_000, status: null },
    memory: {
      totalBytes: "17179869184",
      availableBytes: "6012954214",
      usedBytes: "11166914970",
      sampledAtUnixMs: 20_000,
      status: null,
    },
  },
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
      applicationAttribution: fixtureIdeAttribution,
      workloadRoleAttribution: editorRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Editor",
      cpu: { value: 17.5, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 62_914_560, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 100_663_296, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_300,
      startedAtFiletimeTicks: "133485408000000002",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: {
        kind: "resolved",
        parent: { pid: 4_200, startedAtFiletimeTicks: "133485408000000001" },
      },
      applicationAttribution: fixtureIdeAttribution,
      workloadRoleAttribution: workerRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Worker",
      cpu: { value: 5, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 1_048_576, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 2_097_152, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_400,
      startedAtFiletimeTicks: "133485408000000003",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: {
        kind: "candidate",
        parent: { pid: 4_200, startedAtFiletimeTicks: "133485408000000001" },
      },
      applicationAttribution: fixtureBuildAttribution,
      workloadRoleAttribution: buildToolRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Build Tool",
      cpu: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_500,
      startedAtFiletimeTicks: "133485408000000004",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "unresolved", reason: "ParentNotFound", parentPid: 4_999 },
      applicationAttribution: missingAttribution,
      workloadRoleAttribution: codingAgentRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Coding Agent",
      cpu: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
  ],
} satisfies ProcessSnapshotDto;

const partialSnapshot = {
  sequence: 4,
  sampledAtUnixMs: 25_000,
  complete: false,
  hostMetrics: {
    provenance: "syntheticFixture",
    processorGroupCount: 1,
    cpu: { value: 0.0, sampledAtUnixMs: 25_000, status: null },
    memory: {
      totalBytes: "17179869184",
      availableBytes: "6442450944",
      usedBytes: "10737418240",
      sampledAtUnixMs: 25_000,
      status: null,
    },
  },
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
      applicationAttribution: fixtureIdeAttribution,
      workloadRoleAttribution: editorRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Editor",
      cpu: { value: 17.5, sampledAtUnixMs: 25_000, status: null },
      memoryRss: { value: 65_011_712, sampledAtUnixMs: 25_000, status: null },
      memoryPrivateCommit: { value: 110_100_480, sampledAtUnixMs: 25_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_300,
      startedAtFiletimeTicks: "133485408000000002",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: false,
      relationship: { kind: "notObserved", reason: "ChildNotObserved" },
      applicationAttribution: staleAttribution,
      workloadRoleAttribution: staleRoleAttribution,
      workspaceAssociation: staleWorkspaceAssociation,
      name: "Fixture Worker",
      cpu: { value: 5, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 1_048_576, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 2_097_152, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_400,
      startedAtFiletimeTicks: "133485408000000003",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: false,
      relationship: { kind: "notObserved", reason: "ChildNotObserved" },
      applicationAttribution: staleAttribution,
      workloadRoleAttribution: staleRoleAttribution,
      workspaceAssociation: staleWorkspaceAssociation,
      name: "Fixture Build Tool",
      cpu: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_500,
      startedAtFiletimeTicks: "133485408000000004",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: false,
      relationship: { kind: "notObserved", reason: "ChildNotObserved" },
      applicationAttribution: staleAttribution,
      workloadRoleAttribution: staleRoleAttribution,
      workspaceAssociation: staleWorkspaceAssociation,
      name: "Fixture Coding Agent",
      cpu: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 20_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
  ],
} satisfies ProcessSnapshotDto;

const recoveredSnapshot = {
  sequence: 5,
  sampledAtUnixMs: 30_000,
  complete: true,
  hostMetrics: {
    provenance: "syntheticFixture",
    processorGroupCount: 1,
    cpu: { value: 20.0, sampledAtUnixMs: 30_000, status: null },
    memory: {
      totalBytes: "17179869184",
      availableBytes: "7301444403",
      usedBytes: "9878424781",
      sampledAtUnixMs: 30_000,
      status: null,
    },
  },
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
      applicationAttribution: fixtureIdeAttribution,
      workloadRoleAttribution: editorRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Editor",
      cpu: { value: 20, sampledAtUnixMs: 30_000, status: null },
      memoryRss: { value: 67_108_864, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateCommit: { value: 120_586_240, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_300,
      startedAtFiletimeTicks: "133485408000000002",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: {
        kind: "resolved",
        parent: { pid: 4_200, startedAtFiletimeTicks: "133485408000000001" },
      },
      applicationAttribution: fixtureIdeAttribution,
      workloadRoleAttribution: workerRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Worker",
      cpu: { value: 10, sampledAtUnixMs: 30_000, status: null },
      memoryRss: { value: 2_097_152, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateCommit: { value: 4_194_304, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_400,
      startedAtFiletimeTicks: "133485408000000003",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: {
        kind: "candidate",
        parent: { pid: 4_200, startedAtFiletimeTicks: "133485408000000001" },
      },
      applicationAttribution: fixtureBuildAttribution,
      workloadRoleAttribution: buildToolRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Build Tool",
      cpu: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
    {
      pid: 4_500,
      startedAtFiletimeTicks: "133485408000000004",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "unresolved", reason: "ParentNotFound", parentPid: 4_999 },
      applicationAttribution: missingAttribution,
      workloadRoleAttribution: codingAgentRoleAttribution,
      workspaceAssociation: unavailableWorkspaceAssociation,
      name: "Fixture Coding Agent",
      cpu: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
  ],
} satisfies ProcessSnapshotDto;

const resourceAggregatesBySnapshot: Readonly<Record<number, Readonly<Record<number, ProcessResourceAggregateDto>>>> = {
  2: {
    4_200: singleMemberAggregate({
      cpu: { value: 17.5, windowStartNs: "10000000000", windowEndNs: "15000000000", sampledAtUnixMs: 15_000 },
      privateCommitBytes: "91750400",
      privateCommitSampledAtUnixMs: 15_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: false,
    }),
    4_400: singleMemberAggregate({
      cpu: null,
      cpuStatus: "Not sampled",
      privateCommitBytes: null,
      privateCommitStatus: "Not sampled",
      privateCommitSampledAtUnixMs: null,
      privateWorkingSetStatus: "Not sampled",
      scanComplete: false,
    }),
    4_500: singleMemberAggregate({
      cpu: null,
      cpuStatus: "Not sampled",
      privateCommitBytes: null,
      privateCommitStatus: "Not sampled",
      privateCommitSampledAtUnixMs: null,
      privateWorkingSetStatus: "Not sampled",
      scanComplete: false,
    }),
  },
  3: {
    4_200: twoMemberEditorAggregate([
      cpuBucket("10000000000", "20000000000", 5, 2, 20_000),
      cpuBucket("15000000000", "20000000000", 17.5, 2, 20_000),
    ], "102760448", 20_000, true),
    4_300: singleMemberAggregate({
      cpu: { value: 5, windowStartNs: "10000000000", windowEndNs: "20000000000", sampledAtUnixMs: 20_000 },
      privateCommitBytes: "2097152",
      privateCommitSampledAtUnixMs: 20_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: true,
    }),
    4_400: singleMemberAggregate({
      cpu: { value: 0, windowStartNs: "10000000000", windowEndNs: "20000000000", sampledAtUnixMs: 20_000 },
      privateCommitBytes: "0",
      privateCommitSampledAtUnixMs: 20_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: true,
    }),
    4_500: singleMemberAggregate({
      cpu: { value: 0, windowStartNs: "10000000000", windowEndNs: "20000000000", sampledAtUnixMs: 20_000 },
      privateCommitBytes: "4194304",
      privateCommitSampledAtUnixMs: 20_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: true,
    }),
  },
  4: {
    4_200: singleMemberAggregate({
      cpu: { value: 17.5, windowStartNs: "20000000000", windowEndNs: "25000000000", sampledAtUnixMs: 25_000 },
      privateCommitBytes: "110100480",
      privateCommitSampledAtUnixMs: 25_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: false,
    }),
  },
  5: {
    4_200: twoMemberEditorAggregate([
      cpuBucket("20000000000", "30000000000", 10, 2, 30_000),
      cpuBucket("25000000000", "30000000000", 20, 2, 30_000),
    ], "124780544", 30_000, true),
    4_300: singleMemberAggregate({
      cpu: { value: 10, windowStartNs: "20000000000", windowEndNs: "30000000000", sampledAtUnixMs: 30_000 },
      privateCommitBytes: "4194304",
      privateCommitSampledAtUnixMs: 30_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: true,
    }),
    4_400: singleMemberAggregate({
      cpu: { value: 0, windowStartNs: "20000000000", windowEndNs: "30000000000", sampledAtUnixMs: 30_000 },
      privateCommitBytes: "0",
      privateCommitSampledAtUnixMs: 30_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: true,
    }),
    4_500: singleMemberAggregate({
      cpu: { value: 0, windowStartNs: "20000000000", windowEndNs: "30000000000", sampledAtUnixMs: 30_000 },
      privateCommitBytes: "6291456",
      privateCommitSampledAtUnixMs: 30_000,
      privateWorkingSetStatus: "Unavailable",
      scanComplete: true,
    }),
  },
};

const refreshOutcomes: readonly (ProcessSnapshotDto | Error)[] = [
  completeSnapshot,
  partialSnapshot,
  new Error("process source failed: scripted source failure"),
  recoveredSnapshot,
];

let currentSnapshot: ProcessSnapshotDto = initialSnapshot;
let nextRefreshOutcome = 0;
let cachedBenchmarkSnapshot: { readonly count: BenchmarkProcessCount; readonly snapshot: ProcessSnapshotDto } | null = null;

function benchmarkSnapshotForCurrentPage(): ProcessSnapshotDto | null {
  const search = typeof window === "undefined" ? undefined : window.location?.search;
  const count = benchmarkRowCountFromSearch(search);
  if (count === null) {
    cachedBenchmarkSnapshot = null;
    return null;
  }
  if (cachedBenchmarkSnapshot?.count !== count) {
    cachedBenchmarkSnapshot = { count, snapshot: buildBenchmarkSnapshot(count) };
  }
  return cachedBenchmarkSnapshot.snapshot;
}

export async function invokeBrowserPreview(
  command: "get_process_snapshot" | "refresh_process_snapshot" | "get_process_resource_aggregate",
  args?: ProcessResourceAggregateRequestDto,
): Promise<ProcessSnapshotDto | ProcessResourceAggregateDto> {
  const benchmarkSnapshot = benchmarkSnapshotForCurrentPage();
  if (command === "get_process_snapshot") return benchmarkSnapshot ?? currentSnapshot;

  if (command === "get_process_resource_aggregate") {
    if (benchmarkSnapshot !== null) {
      throw new Error("Resource aggregates are unavailable in the synthetic benchmark preview.");
    }
    if (!args) throw new Error("resource aggregate request is missing its process identity");
    if (args.snapshotSequence !== currentSnapshot.sequence) {
      throw new Error("resource aggregate request refers to a stale snapshot sequence");
    }
    const process = currentSnapshot.processes.find((candidate) => candidate.pid === args.pid);
    if (!process
        || !process.observedInSnapshot
        || !process.identityVerified
        || process.startedAtFiletimeTicks !== args.startedAtFiletimeTicks) {
      throw new Error("resource aggregate request does not match a current process lifetime");
    }
    const aggregate = resourceAggregatesBySnapshot[currentSnapshot.sequence]?.[args.pid];
    if (!aggregate) throw new Error("resource aggregate is unavailable in this preview fixture");
    return aggregate;
  }

  if (benchmarkSnapshot !== null) return benchmarkSnapshot;
  const outcome = refreshOutcomes[nextRefreshOutcome];
  nextRefreshOutcome += 1;
  if (!outcome) throw new Error("process source failed: controlled fixture exhausted");
  if (outcome instanceof Error) throw outcome;

  currentSnapshot = outcome;
  return currentSnapshot;
}
