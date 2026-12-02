import type { ProcessSnapshotDto } from "./process-snapshot.ts";

// Literal IPC response matching the initialized Rust fixture monitor (sequence 2).
const initialSnapshot = {
  sequence: 2,
  sampledAtUnixMs: 15_000,
  complete: false,
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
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
      name: "Fixture Candidate",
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
      name: "Fixture Orphan",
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
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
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
      name: "Fixture Candidate",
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
      name: "Fixture Orphan",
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
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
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
      name: "Fixture Candidate",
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
      name: "Fixture Orphan",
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
  processes: [
    {
      pid: 4_200,
      startedAtFiletimeTicks: "133485408000000001",
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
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
      name: "Fixture Candidate",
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
      name: "Fixture Orphan",
      cpu: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 30_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    },
  ],
} satisfies ProcessSnapshotDto;

const refreshOutcomes: readonly (ProcessSnapshotDto | Error)[] = [
  completeSnapshot,
  partialSnapshot,
  new Error("process source failed: scripted source failure"),
  recoveredSnapshot,
];

let currentSnapshot: ProcessSnapshotDto = initialSnapshot;
let nextRefreshOutcome = 0;

export async function invokeBrowserPreview(
  command: "get_process_snapshot" | "refresh_process_snapshot",
): Promise<ProcessSnapshotDto> {
  if (command === "get_process_snapshot") return currentSnapshot;

  const outcome = refreshOutcomes[nextRefreshOutcome];
  nextRefreshOutcome += 1;
  if (!outcome) throw new Error("process source failed: controlled fixture exhausted");
  if (outcome instanceof Error) throw outcome;

  currentSnapshot = outcome;
  return currentSnapshot;
}
