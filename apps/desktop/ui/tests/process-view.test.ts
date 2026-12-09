import assert from "node:assert/strict";
import test from "node:test";

import {
  getProcessSnapshot,
  getProcessResourceAggregate,
  parseProcessSnapshot,
  parseProcessResourceAggregate,
  refreshProcessSnapshot,
} from "../lib/tauri/process-snapshot.ts";
import {
  benchmarkRowCountFromSearch,
  buildBenchmarkSnapshot,
} from "../lib/tauri/browser-preview-fixture.ts";
import {
  getMetricTimestampState,
  formatCpuPercent,
  formatExactMemoryBytes,
  formatMemoryBytes,
  formatMonotonicWindowDuration,
  metricTimestampText,
  metricValueText,
  PRIVATE_COMMIT_LABEL,
  PRIVATE_WORKING_SET_LABEL,
  RSS_MEMORY_LABEL,
  cpuAggregateBucketKey,
} from "../lib/metric-presentation.ts";
import {
  observationText,
  processIdentityKey,
  resourceAggregateRequestKey,
  selectResourceAggregateState,
} from "../lib/process-presentation.ts";
import {
  filterProcesses,
  buildProcessHierarchy,
  groupProcessesByName,
  hasUnavailableReading,
  maximumReadableMetric,
  resolveSelectedProcess,
  pruneCollapsedProcessKeys,
  groupProcessesByApplicationIdentity,
  snapshotMetricCoverageText,
  summarizeSnapshotCoverage,
  sortProcesses,
  flattenProcessHierarchy,
  indexProcessHierarchyNodes,
} from "../features/process-explorer/process-view.ts";
import {
  initialSnapshotLifecycleState,
  reduceSnapshotLifecycle,
} from "../features/process-explorer/snapshot-lifecycle.ts";
import type {
  MetricDto,
  ProcessDto,
  ProcessSnapshotDto,
} from "../lib/tauri/process-snapshot.ts";

const metric = <T,>(value: T | null, sampledAtUnixMs: number | null = 15_000, status: string | null = null): MetricDto<T> => ({
  value,
  sampledAtUnixMs,
  status,
});

const process = (overrides: Partial<ProcessDto> = {}): ProcessDto => ({
  pid: 4_200,
  startedAtFiletimeTicks: "133485408000000001",
  startedAtUnixMs: 1_704_067_200_000,
  identityVerified: true,
  observedInSnapshot: true,
  relationship: { kind: "noEvidence" },
  applicationAttribution: { kind: "unknown", reason: "missingEvidence" },
  workloadRoleAttribution: { kind: "unknown", reason: "missingEvidence" },
  workspaceAssociation: overrides.observedInSnapshot === false
    ? { kind: "stale", reason: "rowNotObserved" }
    : { kind: "unavailable", reason: "evidenceNotCollected" },
  name: "Fixture Editor",
  cpu: metric(17.5),
  memoryRss: metric(58_720_256),
  memoryPrivateCommit: metric(34_603_008),
  memoryPrivateWorkingSet: metric<number>(null, null, "Unavailable"),
  ...overrides,
});

const exactParent = (pid: number, startedAtFiletimeTicks: string) => ({
  pid,
  startedAtFiletimeTicks,
});

const resourceAggregatePayload = {
  cpu: {
    memberCount: 2,
    measuredMemberCount: 2,
    unknownCounts: [],
    buckets: [
      {
        clockDomainId: "1",
        windowStartNs: "10000000000",
        windowEndNs: "20000000000",
        logicalProcessorCount: 2,
        measuredProcessCount: 1,
        groupMemberCount: 2,
        sumPercent: 5,
        overflowed: false,
        oldestWallSampledAtUnixMs: 10_000,
        newestWallSampledAtUnixMs: 20_000,
      },
      {
        clockDomainId: "1",
        windowStartNs: "15000000000",
        windowEndNs: "20000000000",
        logicalProcessorCount: 2,
        measuredProcessCount: 1,
        groupMemberCount: 2,
        sumPercent: 17.5,
        overflowed: false,
        oldestWallSampledAtUnixMs: 15_000,
        newestWallSampledAtUnixMs: 20_000,
      },
    ],
    scanComplete: true,
    membershipComplete: false,
    coverageComplete: false,
    unresolvedRelationshipCount: 2,
  },
  privateCommit: {
    memberCount: 2,
    observedMemberCount: 2,
    measuredMemberCount: 2,
    unknownCounts: [],
    knownSubtotalBytes: "102760448",
    overflowed: false,
    oldestSampledAtUnixMs: 20_000,
    newestSampledAtUnixMs: 20_000,
    scanComplete: true,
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
    scanComplete: true,
    membershipComplete: false,
    coverageComplete: false,
  },
};

test("relationship hierarchy nests only exact observed lifetime links", () => {
  const editor = process({
    pid: 4_200,
    relationship: { kind: "noParent" },
  });
  const worker = process({
    pid: 4_300,
    startedAtFiletimeTicks: "133485408000000002",
    name: "Fixture Worker",
    relationship: { kind: "resolved", parent: exactParent(4_200, "133485408000000001") },
  });
  const candidate = process({
    pid: 4_400,
    startedAtFiletimeTicks: "133485408000000003",
    name: "Fixture Candidate",
    relationship: { kind: "candidate", parent: exactParent(4_200, "133485408000000001") },
  });
  const stale = process({
    pid: 4_500,
    startedAtFiletimeTicks: "133485408000000004",
    observedInSnapshot: false,
    relationship: { kind: "notObserved", reason: "ChildNotObserved" },
  });
  const rows = [candidate, stale, worker, editor];
  const tree = buildProcessHierarchy(rows, rows, 1, { field: "pid", direction: "asc" });

  assert.deepEqual(tree.map((node) => node.process.pid), [4_200, 4_400, 4_500]);
  assert.equal(tree[0]?.children[0]?.process.pid, 4_300);
  assert.equal(tree[0]?.children[0]?.depth, 1);
  assert.equal(tree[1]?.children.length, 0, "PID-only candidates must remain detached");
  assert.equal(tree[2]?.children.length, 0, "retained rows must remain detached");
});

test("hierarchy filtering preserves exact ancestors as context and stable sibling sorting", () => {
  const parent = process({ pid: 4_200, relationship: { kind: "noParent" } });
  const matchingChild = process({
    pid: 4_300,
    startedAtFiletimeTicks: "133485408000000002",
    name: "Needle worker",
    relationship: { kind: "resolved", parent: exactParent(4_200, "133485408000000001") },
  });
  const sibling = process({
    pid: 4_250,
    startedAtFiletimeTicks: "133485408000000003",
    relationship: { kind: "resolved", parent: exactParent(4_200, "133485408000000001") },
  });
  const rows = [matchingChild, parent, sibling];
  const matches = filterProcesses(rows, "needle");
  const tree = buildProcessHierarchy(rows, matches, 1, { field: "pid", direction: "asc" });

  assert.equal(tree.length, 1);
  assert.equal(tree[0]?.process.pid, 4_200);
  assert.equal(tree[0]?.contextOnly, true);
  assert.deepEqual(tree[0]?.children.map((node) => [node.process.pid, node.contextOnly]), [[4_300, false]]);

  const allRowsTree = buildProcessHierarchy(rows, rows, 1, { field: "pid", direction: "asc" });
  assert.deepEqual(allRowsTree[0]?.children.map((node) => node.process.pid), [4_250, 4_300]);
});

test("iterative hierarchy flattening preserves preorder and collapsed subtree semantics", () => {
  const parent = process({ pid: 6_100, relationship: { kind: "noParent" } });
  const firstChild = process({
    pid: 6_200,
    startedAtFiletimeTicks: "133485408000000002",
    relationship: { kind: "resolved", parent: exactParent(6_100, "133485408000000001") },
  });
  const grandchild = process({
    pid: 6_210,
    startedAtFiletimeTicks: "133485408000000003",
    relationship: { kind: "resolved", parent: exactParent(6_200, "133485408000000002") },
  });
  const secondChild = process({
    pid: 6_300,
    startedAtFiletimeTicks: "133485408000000004",
    relationship: { kind: "resolved", parent: exactParent(6_100, "133485408000000001") },
  });
  const tree = buildProcessHierarchy(
    [parent, secondChild, grandchild, firstChild],
    [parent, secondChild, grandchild, firstChild],
    1,
    { field: "pid", direction: "asc" },
  );

  assert.deepEqual(
    flattenProcessHierarchy(tree, new Set()).map((node) => node.process.pid),
    [6_100, 6_200, 6_210, 6_300],
  );
  const firstChildKey = tree[0]?.children[0]?.key;
  assert.ok(firstChildKey);
  assert.deepEqual(
    flattenProcessHierarchy(tree, new Set([firstChildKey])).map((node) => node.process.pid),
    [6_100, 6_200, 6_300],
  );
});

test("malformed or mismatched relationship references never create hierarchy edges", () => {
  const parent = process({ pid: 4_200, relationship: { kind: "noParent" } });
  const wrongLifetime = process({
    pid: 4_300,
    startedAtFiletimeTicks: "133485408000000002",
    relationship: { kind: "resolved", parent: exactParent(4_200, "133485408000000009") },
  });
  const childWithUnverifiedIdentity = process({
    pid: 4_400,
    identityVerified: false,
    startedAtFiletimeTicks: null,
    relationship: { kind: "resolved", parent: exactParent(4_200, "133485408000000001") },
  });
  const tree = buildProcessHierarchy(
    [parent, wrongLifetime, childWithUnverifiedIdentity],
    [parent, wrongLifetime, childWithUnverifiedIdentity],
    1,
    { field: "pid", direction: "asc" },
  );

  assert.ok(tree.every((node) => node.children.length === 0));
});

test("cyclic exact relationship payloads remain detached instead of recursing", () => {
  const first = process({
    pid: 6_200,
    startedAtFiletimeTicks: "100",
    relationship: { kind: "resolved", parent: exactParent(6_201, "200") },
  });
  const second = process({
    pid: 6_201,
    startedAtFiletimeTicks: "200",
    relationship: { kind: "resolved", parent: exactParent(6_200, "100") },
  });

  const tree = buildProcessHierarchy([first, second], [first, second], 1, { field: "pid", direction: "asc" });

  assert.deepEqual(tree.map((node) => node.process.pid), [6_200, 6_201]);
  assert.ok(tree.every((node) => node.children.length === 0));
});

test("a deep verified relationship chain expands without losing rows", () => {
  const baseTicks = 133_485_408_000_000_001n;
  const processes = Array.from({ length: 20_000 }, (_, index) => {
    const pid = 10_000 + index;
    const ticks = (baseTicks + BigInt(index) * 10_000n).toString();
    const parent = index === 0
      ? null
      : exactParent(
        pid - 1,
        (baseTicks + BigInt(index - 1) * 10_000n).toString(),
      );
    return process({
      pid,
      startedAtFiletimeTicks: ticks,
      name: `Chain Process ${index}`,
      relationship: parent ? { kind: "resolved", parent } : { kind: "noParent" },
    });
  });

  const tree = buildProcessHierarchy(processes, processes, 1, { field: "pid", direction: "asc" });
  const rows = flattenProcessHierarchy(tree, new Set());
  const indexedNodes = indexProcessHierarchyNodes(tree);

  assert.equal(tree.length, 1);
  assert.equal(rows.length, processes.length);
  assert.equal(rows.at(-1)?.depth, processes.length - 1);
  assert.equal(indexedNodes.size, processes.length);
  assert.equal(indexedNodes.get(rows.at(-1)?.key ?? "")?.key, rows.at(-1)?.key);
});

const snapshot = (processes: ProcessDto[], sequence = 2): ProcessSnapshotDto => ({
  sequence,
  sampledAtUnixMs: 15_000,
  complete: false,
  processes,
});

async function withBrowserContext<T>(
  nodeEnv: string | undefined,
  previewEnabled: boolean,
  windowValue: unknown,
  action: () => Promise<T>,
): Promise<T> {
  const env = globalThis.process.env;
  const previousNodeEnv = env.NODE_ENV;
  const previousPreviewFlag = env.NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  const setEnv = (name: string, value: string | undefined) => {
    if (value === undefined) Reflect.deleteProperty(env, name);
    else Object.defineProperty(env, name, { configurable: true, enumerable: true, value, writable: true });
  };
  setEnv("NODE_ENV", nodeEnv);
  setEnv("NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW", previewEnabled ? "1" : undefined);
  Object.defineProperty(globalThis, "window", { configurable: true, value: windowValue });

  try {
    return await action();
  } finally {
    setEnv("NODE_ENV", previousNodeEnv);
    setEnv("NEXT_PUBLIC_PROCORBIT_BROWSER_PREVIEW", previousPreviewFlag);
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("process lifetime keys preserve exact FILETIME ticks within the same display millisecond", () => {
  const first = process({ startedAtFiletimeTicks: "133485408000000001" });
  const second = process({ startedAtFiletimeTicks: "133485408000000002" });

  assert.equal(first.startedAtUnixMs, second.startedAtUnixMs);
  assert.notEqual(processIdentityKey(first, 1), processIdentityKey(second, 1));
  assert.match(processIdentityKey(first, 1), /133485408000000001$/);
});

test("unverified identity is scoped to one snapshot even when PID and ticks are present", () => {
  const unverified = process({ identityVerified: false });

  assert.notEqual(processIdentityKey(unverified, 1), processIdentityKey(unverified, 2));
});

test("unverified selection does not cross unrelated replacements with a repeated Rust sequence", () => {
  const original = process({ identityVerified: false, startedAtFiletimeTicks: null });
  const replacement = process({
    identityVerified: false,
    startedAtFiletimeTicks: null,
    name: "Unrelated replacement",
  });
  const selectedKey = processIdentityKey(original, 1);

  assert.equal(resolveSelectedProcess(snapshot([original], 1), selectedKey, 1), original);
  assert.equal(resolveSelectedProcess(snapshot([replacement], 1), selectedKey, 2), null);
});

test("collapsed process keys retain only lifetimes present in the accepted snapshot", () => {
  const priorLifetime = process({ pid: 8_001, startedAtFiletimeTicks: "100" });
  const currentLifetime = process({ pid: 8_001, startedAtFiletimeTicks: "200" });
  const vanishedProcess = process({ pid: 8_002, startedAtFiletimeTicks: "300" });
  const priorUnverified = process({
    pid: 8_003,
    startedAtFiletimeTicks: null,
    identityVerified: false,
  });
  const currentUnverified = process({
    pid: 8_003,
    startedAtFiletimeTicks: null,
    identityVerified: false,
  });
  const currentProcesses = [currentLifetime, currentUnverified];
  const currentKeys = currentProcesses.map((row) => processIdentityKey(row, 2));
  const priorKeys = [
    processIdentityKey(priorLifetime, 1),
    processIdentityKey(vanishedProcess, 1),
    processIdentityKey(priorUnverified, 1),
  ];

  const retained = pruneCollapsedProcessKeys(
    new Set([...priorKeys, ...currentKeys]),
    currentProcesses,
    2,
  );

  assert.deepEqual([...retained].sort(), [...currentKeys].sort());
  assert.ok(retained.size <= currentProcesses.length);
});

test("IPC decoding rejects invalid or unsafe snapshot sequences", () => {
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1"]) {
    assert.throws(() => parseProcessSnapshot({
      sequence,
      sampledAtUnixMs: 15_000,
      complete: true,
      processes: [],
    }), /sequence/i);
  }
});

test("snapshot lifecycle keeps prior accepted data on reload failure and rejects stale responses", () => {
  const previous = snapshot([process({
    workloadRoleAttribution: {
      kind: "attributed",
      role: "editor",
      evidenceSource: "syntheticFixture",
    },
  })], 1);
  const newer = snapshot([process({ pid: 4_300, name: "New fixture" })], 2);
  let state = reduceSnapshotLifecycle(initialSnapshotLifecycleState, { type: "started", requestId: 1 });
  state = reduceSnapshotLifecycle(state, { type: "succeeded", requestId: 1, snapshot: previous });
  state = reduceSnapshotLifecycle(state, { type: "started", requestId: 2 });
  const failedRefresh = reduceSnapshotLifecycle(state, { type: "failed", requestId: 2 });

  assert.equal(failedRefresh.snapshot, previous);
  assert.deepEqual(
    failedRefresh.snapshot?.processes[0]?.workloadRoleAttribution,
    {
      kind: "attributed",
      role: "editor",
      evidenceSource: "syntheticFixture",
    },
  );
  assert.equal(failedRefresh.status, "ready");
  assert.equal(failedRefresh.error, "refresh");
  assert.equal(reduceSnapshotLifecycle(failedRefresh, {
    type: "succeeded",
    requestId: 1,
    snapshot: newer,
  }), failedRefresh);
  assert.equal(reduceSnapshotLifecycle(failedRefresh, { type: "failed", requestId: 1 }), failedRefresh);
});

test("snapshot lifecycle accepts only the latest in-flight result", () => {
  const stale = snapshot([process({ pid: 4_301, name: "Stale result" })], 1);
  const latest = snapshot([process({ pid: 4_302, name: "Latest result" })], 2);
  let state = reduceSnapshotLifecycle(initialSnapshotLifecycleState, { type: "started", requestId: 1 });
  state = reduceSnapshotLifecycle(state, { type: "started", requestId: 2 });
  state = reduceSnapshotLifecycle(state, { type: "succeeded", requestId: 2, snapshot: latest });

  assert.equal(reduceSnapshotLifecycle(state, { type: "succeeded", requestId: 1, snapshot: stale }), state);
  assert.equal(state.snapshot, latest);
});

test("selection resolves only when the exact verified lifetime remains present", () => {
  const original = process();
  const selectedKey = processIdentityKey(original, 1);
  const replacement = process({ startedAtFiletimeTicks: "133485408000000002" });

  assert.equal(resolveSelectedProcess(snapshot([original], 1), selectedKey, 1), original);
  assert.equal(resolveSelectedProcess(snapshot([original], 2), selectedKey, 3), original);
  assert.equal(resolveSelectedProcess(snapshot([replacement], 2), selectedKey, 2), null);
});

test("search matches process names and PIDs without mutating the source list", () => {
  const editor = process();
  const worker = process({ pid: 4_300, name: "Fixture Worker" });
  const rows = [editor, worker];

  assert.deepEqual(filterProcesses(rows, "worker"), [worker]);
  assert.deepEqual(filterProcesses(rows, "4300"), [worker]);
  assert.deepEqual(rows, [editor, worker]);
});

test("numeric sorting keeps unknown values last in either direction and measured zero remains numeric", () => {
  const high = process({ pid: 4_200, cpu: metric(17.5) });
  const zero = process({ pid: 4_300, cpu: metric(0) });
  const unknown = process({ pid: 4_400, cpu: metric<number>(null, 15_000, "Access denied") });
  const rows = [unknown, high, zero];

  assert.deepEqual(sortProcesses(rows, { field: "cpu", direction: "asc" }), [zero, high, unknown]);
  assert.deepEqual(sortProcesses(rows, { field: "cpu", direction: "desc" }), [high, zero, unknown]);
});

test("equal sort values use stable PID and exact-identity tie breaks", () => {
  const laterPid = process({ pid: 4_300, cpu: metric(0) });
  const earlierPid = process({ pid: 4_200, cpu: metric(0) });

  assert.deepEqual(sortProcesses([laterPid, earlierPid], { field: "cpu", direction: "asc" }), [earlierPid, laterPid]);
});

test("metric timestamps distinguish missing, invalid, future, matching and aged observations", () => {
  assert.deepEqual(getMetricTimestampState(15_000, null), { kind: "missing" });
  assert.deepEqual(getMetricTimestampState(15_000, -1), { kind: "invalid" });
  assert.deepEqual(getMetricTimestampState(Number.MAX_SAFE_INTEGER + 1, 1), { kind: "invalid" });
  assert.deepEqual(getMetricTimestampState(15_000, 15_001), { kind: "future" });
  assert.deepEqual(getMetricTimestampState(15_000, 15_000), { kind: "same-millisecond" });
  assert.deepEqual(getMetricTimestampState(15_000, 10_000), { kind: "past", ageMs: 5_000 });
  assert.equal(metricTimestampText({ kind: "past", ageMs: 5_000 }), "Sampled 5s before snapshot");
  assert.equal(metricTimestampText({ kind: "future" }), "Future timestamp · age unknown");
});

test("measured zero and unavailable metrics have distinct text and independent statuses", () => {
  const zero = metric(0, 10_000);
  const denied = metric<number>(null, 15_001, "Access denied");

  assert.equal(metricValueText(zero, (value) => `${value.toFixed(1)} MiB`), "0.0 MiB");
  assert.equal(metricValueText(denied, (value) => `${value.toFixed(1)} MiB`), "Unknown");
  assert.equal(denied.status, "Access denied");
  assert.deepEqual(getMetricTimestampState(15_000, denied.sampledAtUnixMs), { kind: "future" });
});

test("CPU and RSS memory formatters share exact labels and preserve measured zero", () => {
  assert.equal(formatCpuPercent(0), "0.0%");
  assert.equal(formatCpuPercent(1.25), "1.3%");
  assert.equal(formatCpuPercent(0.01), "<0.1%");
  assert.equal(formatCpuPercent(0.05), "0.1%");
  assert.equal(formatMemoryBytes(0), "0.0 MiB");
  assert.equal(formatMemoryBytes(1_048_576), "1.0 MiB");
  assert.equal(formatMemoryBytes(1), "<0.1 MiB");
  assert.equal(formatMemoryBytes(52_429), "0.1 MiB");
  assert.equal(RSS_MEMORY_LABEL, "Working Set / RSS");
  assert.equal(PRIVATE_COMMIT_LABEL, "Private Commit");
  assert.equal(PRIVATE_WORKING_SET_LABEL, "Private Working Set");
  assert.equal(new Set([RSS_MEMORY_LABEL, PRIVATE_COMMIT_LABEL, PRIVATE_WORKING_SET_LABEL]).size, 3);
});

test("row observation is distinct from metric status", () => {
  assert.equal(observationText(true), "Observed in snapshot");
  assert.equal(observationText(false), "Retained · stale");
});

test("resource aggregate decoding preserves exact windows, subtotal bytes, and incompatible buckets", () => {
  const decoded = parseProcessResourceAggregate(resourceAggregatePayload);

  assert.equal(decoded.cpu.buckets.length, 2, "different monotonic windows remain separate");
  assert.equal(decoded.cpu.buckets[0]?.windowStartNs, "10000000000");
  assert.equal(decoded.cpu.buckets[1]?.windowStartNs, "15000000000");
  assert.equal(decoded.cpu.buckets[0]?.sumPercent, 5);
  assert.equal(decoded.cpu.buckets[1]?.sumPercent, 17.5);
  assert.equal(decoded.cpu.buckets[0]?.groupMemberCount, 2);
  assert.equal(decoded.cpu.buckets[0]?.measuredProcessCount, 1);
  assert.equal(decoded.privateCommit.knownSubtotalBytes, "102760448");
  assert.equal(decoded.privateWorkingSet.knownSubtotalBytes, null);
  assert.deepEqual(decoded.privateWorkingSet.unknownCounts, [{ status: "Unavailable", count: 2 }]);
  assert.equal(decoded.privateCommit.coverageComplete, false);
});

test("resource aggregate view state is bound to the selected lifetime and snapshot", () => {
  const selected = process();
  const selectedKey = resourceAggregateRequestKey(selected, 7);
  type TestState = { readonly kind: "ready" | "loading" | "unavailable" };
  const readyState: TestState = { kind: "ready" };
  const loadingState: TestState = { kind: "loading" };
  const retainedState: TestState = { kind: "unavailable" };

  assert.equal(selectResourceAggregateState(selectedKey, selectedKey, readyState, loadingState), readyState);
  assert.notEqual(resourceAggregateRequestKey(process({ pid: selected.pid + 1 }), 7), selectedKey);
  assert.equal(
    selectResourceAggregateState(
      selectedKey,
      resourceAggregateRequestKey(selected, 8),
      readyState,
      loadingState,
    ),
    loadingState,
  );
  const retainedKey = resourceAggregateRequestKey(process({ observedInSnapshot: false }), 7);
  assert.notEqual(retainedKey, selectedKey);
  assert.equal(
    selectResourceAggregateState(selectedKey, retainedKey, readyState, retainedState),
    retainedState,
  );
  assert.equal(resourceAggregateRequestKey(null, 7), null);
});

test("CPU aggregate bucket keys include the logical processor normalization basis", () => {
  const bucket = resourceAggregatePayload.cpu.buckets[0]!;
  assert.equal(cpuAggregateBucketKey(bucket), cpuAggregateBucketKey({ ...bucket }));
  assert.notEqual(
    cpuAggregateBucketKey(bucket),
    cpuAggregateBucketKey({ ...bucket, logicalProcessorCount: bucket.logicalProcessorCount + 1 }),
  );
});

test("resource aggregate decoding keeps measured zero distinct from unavailable memory", () => {
  const measuredZero = {
    ...resourceAggregatePayload,
    privateCommit: {
      ...resourceAggregatePayload.privateCommit,
      memberCount: 1,
      observedMemberCount: 1,
      measuredMemberCount: 1,
      knownSubtotalBytes: "0",
      oldestSampledAtUnixMs: 20_000,
      newestSampledAtUnixMs: 20_000,
      membershipComplete: true,
      coverageComplete: true,
    },
  };
  const unavailable = {
    ...resourceAggregatePayload,
    privateCommit: {
      ...resourceAggregatePayload.privateCommit,
      memberCount: 1,
      observedMemberCount: 1,
      measuredMemberCount: 0,
      unknownCounts: [{ status: "Access denied", count: 1 }],
      knownSubtotalBytes: null,
      oldestSampledAtUnixMs: null,
      newestSampledAtUnixMs: null,
      membershipComplete: true,
      coverageComplete: false,
    },
  };

  assert.equal(parseProcessResourceAggregate(measuredZero).privateCommit.knownSubtotalBytes, "0");
  assert.equal(parseProcessResourceAggregate(unavailable).privateCommit.knownSubtotalBytes, null);
});

test("aggregate memory and monotonic window labels preserve exact decimal inputs", () => {
  assert.equal(formatExactMemoryBytes("0"), "0 B");
  assert.equal(formatExactMemoryBytes("9007199254740993"), "8.0 PiB");
  assert.equal(formatExactMemoryBytes(null), null);
  assert.equal(formatExactMemoryBytes("1e6"), null);
  assert.equal(formatMonotonicWindowDuration("10000000000", "20000000000"), "10.0 s");
  assert.equal(formatMonotonicWindowDuration("1", "10000000"), "<0.1 s");
  assert.equal(formatMonotonicWindowDuration("20000000000", "10000000000"), null);
});

test("aggregate measurement timestamps retain future and invalid states", () => {
  const futurePayload = {
    ...resourceAggregatePayload,
    cpu: {
      ...resourceAggregatePayload.cpu,
      buckets: resourceAggregatePayload.cpu.buckets.map((bucket, index) => index === 0
        ? { ...bucket, newestWallSampledAtUnixMs: 20_001 }
        : bucket),
    },
  };
  const future = parseProcessResourceAggregate(futurePayload);
  assert.equal(
    getMetricTimestampState(20_000, future.cpu.buckets[0]?.newestWallSampledAtUnixMs ?? null).kind,
    "future",
  );

  const invalidPayload = {
    ...resourceAggregatePayload,
    cpu: {
      ...resourceAggregatePayload.cpu,
      buckets: resourceAggregatePayload.cpu.buckets.map((bucket, index) => index === 0
        ? { ...bucket, newestWallSampledAtUnixMs: "invalid" }
        : bucket),
    },
  };
  const invalid = parseProcessResourceAggregate(invalidPayload);
  assert.equal(
    getMetricTimestampState(20_000, invalid.cpu.buckets[0]?.newestWallSampledAtUnixMs ?? null).kind,
    "invalid",
  );
});

test("resource aggregate IPC is identity- and snapshot-scoped without numeric FILETIME conversion", async () => {
  const calls: Array<{ command: string; args: unknown }> = [];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI__: {
        core: {
          invoke: async (command: string, args?: unknown) => {
            calls.push({ command, args });
            return resourceAggregatePayload;
          },
        },
      },
    },
  });

  try {
    const result = await getProcessResourceAggregate(process(), 3);
    assert.equal(result.privateCommit.knownSubtotalBytes, "102760448");
    assert.deepEqual(calls, [{
      command: "get_process_resource_aggregate",
      args: {
        pid: 4_200,
        startedAtFiletimeTicks: "133485408000000001",
        snapshotSequence: 3,
      },
    }]);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }

  await assert.rejects(
    getProcessResourceAggregate(process({ observedInSnapshot: false }), 3),
    /observed/i,
  );
  await assert.rejects(
    getProcessResourceAggregate(process({ identityVerified: false, startedAtFiletimeTicks: null }), 3),
    /identity/i,
  );
});

test("IPC decoding preserves FILETIME as a decimal string", () => {
  const ticks = "133485408000000001";
  const decoded = parseProcessSnapshot({
    sequence: 2,
    sampledAtUnixMs: 15_000,
    complete: false,
    processes: [{
      pid: 4_200,
      startedAtFiletimeTicks: ticks,
      startedAtUnixMs: 1_704_067_200_000,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noParent" },
      applicationAttribution: { kind: "unknown", reason: "missingEvidence" },
      workloadRoleAttribution: { kind: "unknown", reason: "missingEvidence" },
      workspaceAssociation: { kind: "unavailable", reason: "evidenceNotCollected" },
      name: "Fixture Editor",
      cpu: { value: 17.5, sampledAtUnixMs: 15_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 10_000, status: null },
      memoryPrivateCommit: { value: 4_194_304, sampledAtUnixMs: 12_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: 14_000, status: "Access denied" },
    }],
  });

  assert.equal(decoded.processes[0]?.startedAtFiletimeTicks, ticks);
  assert.equal(typeof decoded.processes[0]?.startedAtFiletimeTicks, "string");
  assert.equal(decoded.processes[0]?.startedAtUnixMs, 1_704_067_200_000);
  assert.equal(decoded.processes[0]?.cpu.value, 17.5);
  assert.equal(decoded.processes[0]?.memoryRss.value, 0);
});

test("IPC relationship decoding preserves exact ticks and keeps tentative candidates typed", () => {
  const parentTicks = "133485408000000001";
  const child = process({
    pid: 4_300,
    startedAtFiletimeTicks: "133485408000000002",
    relationship: { kind: "resolved", parent: exactParent(4_200, parentTicks) },
  });
  const candidate = process({
    pid: 4_400,
    startedAtFiletimeTicks: "133485408000000003",
    relationship: { kind: "candidate", parent: exactParent(4_200, parentTicks) },
  });
  const decoded = parseProcessSnapshot({
    sequence: 2,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [child, candidate],
  });

  assert.deepEqual(decoded.processes[0]?.relationship, {
    kind: "resolved",
    parent: { pid: 4_200, startedAtFiletimeTicks: parentTicks },
  });
  assert.deepEqual(decoded.processes[1]?.relationship, {
    kind: "candidate",
    parent: { pid: 4_200, startedAtFiletimeTicks: parentTicks },
  });
  assert.equal(typeof decoded.processes[0]?.relationship.kind, "string");
  assert.notEqual(decoded.processes[0]?.relationship.kind, decoded.processes[1]?.relationship.kind);
});

test("IPC decoding rejects malformed exact parent identities and unknown relationship variants", () => {
  const base = process();
  for (const relationship of [
    { kind: "resolved", parent: { pid: 4_200, startedAtFiletimeTicks: 133485408000000001 } },
    { kind: "futureVariant" },
  ]) {
    assert.throws(() => parseProcessSnapshot({
      sequence: 1,
      sampledAtUnixMs: 15_000,
      complete: true,
      processes: [{ ...base, relationship }],
    }), /relationship/i);
  }
});

test("IPC decoding keeps RSS, private commit, and private working set values and timestamps distinct", () => {
  const decoded = parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [{
      ...process(),
      memoryRss: { value: 0, sampledAtUnixMs: 10_000, status: null },
      memoryPrivateCommit: { value: 4_194_304, sampledAtUnixMs: 12_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
    }],
  });

  const decodedProcess = decoded.processes[0];
  assert.equal(decodedProcess?.memoryRss.value, 0);
  assert.equal(decodedProcess?.memoryRss.sampledAtUnixMs, 10_000);
  assert.equal(decodedProcess?.memoryRss.status, null);
  assert.equal(decodedProcess?.memoryPrivateCommit.value, 4_194_304);
  assert.equal(decodedProcess?.memoryPrivateCommit.sampledAtUnixMs, 12_000);
  assert.equal(decodedProcess?.memoryPrivateCommit.status, null);
  assert.equal(decodedProcess?.memoryPrivateWorkingSet.value, null);
  assert.equal(decodedProcess?.memoryPrivateWorkingSet.sampledAtUnixMs, null);
  assert.equal(decodedProcess?.memoryPrivateWorkingSet.status, "Unavailable");
});

test("public snapshot functions select passive reads and explicit refresh IPC commands", async () => {
  const commands: string[] = [];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI__: {
        core: {
          invoke: async (command: string) => {
            commands.push(command);
            return { sequence: 1, sampledAtUnixMs: 10_000, complete: true, processes: [] };
          },
        },
      },
    },
  });

  try {
    await getProcessSnapshot();
    await refreshProcessSnapshot();
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }

  assert.deepEqual(commands, ["get_process_snapshot", "refresh_process_snapshot"]);
});

test("browser fixture requires development mode and explicit preview opt-in", async () => {
  await withBrowserContext("development", false, {}, async () => {
    await assert.rejects(getProcessSnapshot(), /Tauri IPC is unavailable/);
  });

  await withBrowserContext("production", true, {}, async () => {
    await assert.rejects(getProcessSnapshot(), /Tauri IPC is unavailable/);
    await assert.rejects(
      getProcessResourceAggregate(process(), 1),
      /Tauri IPC is unavailable/,
    );
  });

  await withBrowserContext("development", true, {}, async () => {
    const initial = await getProcessSnapshot();
    assert.equal(initial.sequence, 2);
    assert.equal(initial.sampledAtUnixMs, 15_000);
    assert.equal(initial.processes.find((row) => row.pid === 4_200)?.cpu.value, 17.5);
    assert.equal(initial.processes.find((row) => row.pid === 4_400)?.relationship.kind, "candidate");
    assert.deepEqual(initial.processes.find((row) => row.pid === 4_500)?.relationship, {
      kind: "unresolved",
      reason: "ParentNotFound",
      parentPid: 4_999,
    });
    assert.deepEqual(initial.processes.find((row) => row.pid === 4_300)?.relationship, {
      kind: "notObserved",
      reason: "ChildNotObserved",
    });

    const editor = initial.processes.find((row) => row.pid === 4_200);
    assert.ok(editor);
    const resources = await getProcessResourceAggregate(editor, initial.sequence);
    assert.equal(resources.cpu.memberCount, 1, "the stale child is excluded from the current subtree");
    assert.equal(resources.cpu.scanComplete, false);
    assert.equal(resources.privateCommit.knownSubtotalBytes, "91750400");
    assert.equal(resources.privateWorkingSet.knownSubtotalBytes, null);
    assert.deepEqual(resources.privateWorkingSet.unknownCounts, [{ status: "Unavailable", count: 1 }]);
    await assert.rejects(getProcessResourceAggregate(editor, initial.sequence - 1), /stale/i);
    await assert.rejects(
      getProcessResourceAggregate({ ...editor, startedAtFiletimeTicks: "133485408000000002" }, initial.sequence),
      /identity|lifetime/i,
    );
  });
});

test("browser benchmark selector allows only the fixed 1000 and 5000 row sizes", () => {
  assert.equal(benchmarkRowCountFromSearch("?benchmarkRows=1000"), 1_000);
  assert.equal(benchmarkRowCountFromSearch("?benchmarkRows=5000"), 5_000);
  assert.equal(benchmarkRowCountFromSearch("?benchmarkRows=4999"), null);
  assert.equal(benchmarkRowCountFromSearch("?benchmarkRows=all"), null);
  assert.equal(benchmarkRowCountFromSearch("?benchmarkRows=1000&benchmarkRows=5000"), null);
  assert.equal(benchmarkRowCountFromSearch(undefined), null);
});

test("browser benchmark snapshot preserves typed exact relationships and unknown attribution", () => {
  const decoded = parseProcessSnapshot(buildBenchmarkSnapshot(1_000));
  const first = decoded.processes[0];
  const second = decoded.processes[1];

  assert.equal(decoded.complete, true);
  assert.equal(decoded.processes.length, 1_000);
  assert.equal(first?.pid, 10_000);
  assert.deepEqual(first?.relationship, { kind: "noParent" });
  assert.equal(second?.pid, 10_001);
  assert.deepEqual(second?.relationship, {
    kind: "resolved",
    parent: { pid: 10_000, startedAtFiletimeTicks: first?.startedAtFiletimeTicks },
  });
  assert.equal(typeof second?.startedAtFiletimeTicks, "string");
  assert.deepEqual(first?.applicationAttribution, { kind: "unknown", reason: "missingEvidence" });
  assert.deepEqual(first?.workloadRoleAttribution, { kind: "unknown", reason: "missingEvidence" });
  assert.equal(first?.cpu.value, 0, "synthetic measured zero remains distinct from unknown");
  assert.equal(first?.cpu.sampledAtUnixMs, decoded.sampledAtUnixMs);
  assert.equal(first?.memoryPrivateCommit.value, null);
  assert.equal(first?.memoryPrivateCommit.status, "Not sampled");
});

test("browser benchmark IPC keeps one selected snapshot and leaves aggregates unavailable", async () => {
  await withBrowserContext("development", true, { location: { search: "?benchmarkRows=1000" } }, async () => {
    const initial = await getProcessSnapshot();
    const repeated = await getProcessSnapshot();
    const refreshed = await refreshProcessSnapshot();
    const first = initial.processes[0];

    assert.equal(initial.processes.length, 1_000);
    assert.deepEqual(repeated, initial);
    assert.deepEqual(refreshed, initial);
    assert.ok(first);
    await assert.rejects(
      getProcessResourceAggregate(first, initial.sequence),
      /unavailable in the synthetic benchmark preview/i,
    );
  });

  await withBrowserContext("development", true, {}, async () => {
    assert.equal((await getProcessSnapshot()).processes.length, 4);
  });
});

test("browser fixture follows the controlled Rust refresh, failure, and recovery sequence", async () => {
  await withBrowserContext("development", true, {}, async () => {
    const firstRead = await getProcessSnapshot();
    const repeatedRead = await getProcessSnapshot();
    assert.deepEqual(repeatedRead, firstRead);
    assert.equal(firstRead.sequence, 2);

    const complete = await refreshProcessSnapshot();
    assert.equal(complete.sequence, 3);
    assert.equal(complete.complete, true);
    assert.equal(complete.processes.find((row) => row.pid === 4_300)?.observedInSnapshot, true);
    assert.deepEqual(complete.processes.find((row) => row.pid === 4_300)?.relationship, {
      kind: "resolved",
      parent: { pid: 4_200, startedAtFiletimeTicks: "133485408000000001" },
    });
    const editor = complete.processes.find((row) => row.pid === 4_200);
    const worker = complete.processes.find((row) => row.pid === 4_300);
    const buildTool = complete.processes.find((row) => row.pid === 4_400);
    const codingAgent = complete.processes.find((row) => row.pid === 4_500);
    assert.equal(editor?.workloadRoleAttribution.kind, "attributed");
    assert.equal(editor?.workloadRoleAttribution.kind === "attributed"
      ? editor.workloadRoleAttribution.role : null, "editor");
    assert.equal(worker?.workloadRoleAttribution.kind === "attributed"
      ? worker.workloadRoleAttribution.role : null, "worker");
    assert.equal(editor?.applicationAttribution.kind === "attributed"
      ? editor.applicationAttribution.identity.id : null,
    worker?.applicationAttribution.kind === "attributed"
      ? worker.applicationAttribution.identity.id : null);
    assert.equal(buildTool?.workloadRoleAttribution.kind === "attributed"
      ? buildTool.workloadRoleAttribution.role : null, "buildTool");
    assert.equal(codingAgent?.workloadRoleAttribution.kind === "attributed"
      ? codingAgent.workloadRoleAttribution.role : null, "codingAgent");
    assert.deepEqual(codingAgent?.applicationAttribution, {
      kind: "unknown",
      reason: "missingEvidence",
    });

    const partial = await refreshProcessSnapshot();
    const retainedWorker = partial.processes.find((row) => row.pid === 4_300);
    assert.equal(partial.sequence, 4);
    assert.equal(partial.complete, false);
    assert.equal(retainedWorker?.observedInSnapshot, false);
    assert.deepEqual(retainedWorker?.relationship, { kind: "notObserved", reason: "ChildNotObserved" });
    assert.equal(partial.processes.find((row) => row.pid === 4_400)?.observedInSnapshot, false);
    assert.equal(retainedWorker?.cpu.sampledAtUnixMs, 20_000);

    await assert.rejects(refreshProcessSnapshot(), /scripted source failure/);
    assert.deepEqual(await getProcessSnapshot(), partial);

    const recovered = await refreshProcessSnapshot();
    assert.equal(recovered.sequence, 5);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.sampledAtUnixMs, 30_000);
    assert.equal(recovered.processes.find((row) => row.pid === 4_200)?.cpu.value, 20);

    await assert.rejects(refreshProcessSnapshot(), /controlled fixture exhausted/);
    assert.deepEqual(await getProcessSnapshot(), recovered);
  });
});

test("application attribution IPC preserves evidence states and rejects stale-state mismatches", () => {
  const states = [
    {
      kind: "attributed",
      identity: { id: "fixture.ide", displayName: "Fixture IDE" },
      evidenceSource: "syntheticFixture",
    },
    {
      kind: "tentative",
      identity: { id: "fixture.build", displayName: "Fixture Build Tool" },
      evidenceSource: "syntheticFixture",
    },
    {
      kind: "conflicting",
      candidates: [
        { id: "fixture.alpha", displayName: "Fixture Alpha" },
        { id: "fixture.beta", displayName: "Fixture Beta" },
      ],
    },
    { kind: "unknown", reason: "missingEvidence" },
  ] as const;

  for (const applicationAttribution of states) {
    const decoded = parseProcessSnapshot({
      sequence: 1,
      sampledAtUnixMs: 15_000,
      complete: true,
      processes: [process({ applicationAttribution })],
    });
    assert.deepEqual(decoded.processes[0]?.applicationAttribution, applicationAttribution);
  }

  const retained = parseProcessSnapshot({
    sequence: 2,
    sampledAtUnixMs: 20_000,
    complete: false,
    processes: [process({
      observedInSnapshot: false,
      applicationAttribution: { kind: "stale", reason: "rowNotObserved" },
      workloadRoleAttribution: { kind: "stale", reason: "rowNotObserved" },
      workspaceAssociation: { kind: "stale", reason: "rowNotObserved" },
    })],
  });
  assert.deepEqual(retained.processes[0]?.applicationAttribution, {
    kind: "stale",
    reason: "rowNotObserved",
  });

  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [process({
      applicationAttribution: ({
        kind: "attributed",
        identity: { id: "x", displayName: "X" },
        evidenceSource: "processName",
      }) as unknown as ProcessDto["applicationAttribution"],
    })],
  }), /unsupported application evidence source/i);
  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [process({
      applicationAttribution: { kind: "conflicting", candidates: [{ id: "x", displayName: "X" }] },
    })],
  }), /conflicting application evidence/i);
  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [process({ applicationAttribution: { kind: "stale", reason: "rowNotObserved" } })],
  }), /does not match row observation/i);
  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [process({
      applicationAttribution: { kind: "unknown", reason: "identityUnverified" },
    })],
  }), /verified process identity as unverified/i);
});

test("workload role IPC preserves synthetic evidence states and rejects invalid rows", () => {
  const states = [
    { kind: "attributed", role: "editor", evidenceSource: "syntheticFixture" },
    { kind: "attributed", role: "buildTool", evidenceSource: "syntheticFixture" },
    { kind: "attributed", role: "codingAgent", evidenceSource: "syntheticFixture" },
    { kind: "attributed", role: "worker", evidenceSource: "syntheticFixture" },
    { kind: "conflicting", candidates: ["codingAgent", "worker"] },
    { kind: "unknown", reason: "missingEvidence" },
    { kind: "unknown", reason: "staleEvidence" },
  ] as const;

  for (const workloadRoleAttribution of states) {
    const wireProcess = {
      ...process(),
      workloadRoleAttribution,
    } as unknown as ProcessDto;
    const decoded = parseProcessSnapshot({
      sequence: 1,
      sampledAtUnixMs: 15_000,
      complete: true,
      processes: [wireProcess],
    });
    assert.deepEqual(
      (decoded.processes[0] as unknown as Record<string, unknown>)?.workloadRoleAttribution,
      workloadRoleAttribution,
    );
  }

  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [Object.fromEntries(
      Object.entries(process()).filter(([key]) => key !== "workloadRoleAttribution"),
    )],
  }), /invalid workload role attribution/i);

  const unverified = process({
    identityVerified: false,
    startedAtFiletimeTicks: null,
    applicationAttribution: { kind: "unknown", reason: "identityUnverified" },
    workloadRoleAttribution: { kind: "unknown", reason: "identityUnverified" },
  });
  const unverifiedSnapshot = parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [unverified],
  });
  assert.deepEqual(unverifiedSnapshot.processes[0]?.workloadRoleAttribution, {
    kind: "unknown",
    reason: "identityUnverified",
  });

  const retained = parseProcessSnapshot({
    sequence: 2,
    sampledAtUnixMs: 20_000,
    complete: false,
    processes: [{
      ...process(),
      observedInSnapshot: false,
      applicationAttribution: { kind: "stale", reason: "rowNotObserved" },
      workloadRoleAttribution: { kind: "stale", reason: "rowNotObserved" },
      workspaceAssociation: { kind: "stale", reason: "rowNotObserved" },
    } as unknown as ProcessDto],
  });
  assert.deepEqual(
    (retained.processes[0] as unknown as Record<string, unknown>)?.workloadRoleAttribution,
    { kind: "stale", reason: "rowNotObserved" },
  );

  for (const invalid of [
    { kind: "attributed", role: "editor", evidenceSource: "processName" },
    { kind: "attributed", role: "unknownRole", evidenceSource: "syntheticFixture" },
    { kind: "conflicting", candidates: ["worker"] },
    { kind: "stale", reason: "rowNotObserved" },
  ]) {
    assert.throws(() => parseProcessSnapshot({
      sequence: 1,
      sampledAtUnixMs: 15_000,
      complete: true,
      processes: [{
        ...process(),
        workloadRoleAttribution: invalid,
      }],
    }), /workload role/i);
  }

  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [{
      ...process({ identityVerified: false, startedAtFiletimeTicks: null }),
      workloadRoleAttribution: {
        kind: "attributed",
        role: "worker",
        evidenceSource: "syntheticFixture",
      },
    }],
  }), /verified process lifetime/i);
});

test("workspace association is explicitly unavailable or stale, never inferred", () => {
  const unavailable = { kind: "unavailable", reason: "evidenceNotCollected" } as const;
  const current = parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [{ ...process(), workspaceAssociation: unavailable }],
  });
  assert.deepEqual(current.processes[0]?.workspaceAssociation, unavailable);

  const stale = { kind: "stale", reason: "rowNotObserved" } as const;
  const retained = parseProcessSnapshot({
    sequence: 2,
    sampledAtUnixMs: 20_000,
    complete: false,
    processes: [{
      ...process(),
      observedInSnapshot: false,
      applicationAttribution: { kind: "stale", reason: "rowNotObserved" },
      workloadRoleAttribution: { kind: "stale", reason: "rowNotObserved" },
      workspaceAssociation: stale,
    }],
  });
  assert.deepEqual(retained.processes[0]?.workspaceAssociation, stale);

  assert.throws(() => parseProcessSnapshot({
    sequence: 3,
    sampledAtUnixMs: 25_000,
    complete: true,
    processes: [{ ...process(), workspaceAssociation: stale }],
  }), /workspace association does not match row observation state/i);

  assert.throws(() => parseProcessSnapshot({
    sequence: 4,
    sampledAtUnixMs: 30_000,
    complete: false,
    processes: [{
      ...process(),
      observedInSnapshot: false,
      applicationAttribution: { kind: "stale", reason: "rowNotObserved" },
      workloadRoleAttribution: { kind: "stale", reason: "rowNotObserved" },
      workspaceAssociation: unavailable,
    }],
  }), /workspace association does not match row observation state/i);

  const missing = { ...process() } as unknown as Record<string, unknown>;
  delete missing.workspaceAssociation;
  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [missing],
  }), /workspace association/i);

  assert.throws(() => parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [{ ...process(), workspaceAssociation: { kind: "attributed", label: "guess" } }],
  }), /workspace association/i);
});

test("IPC rejects application evidence without a verified process lifetime", () => {
  const attribution = {
    kind: "attributed",
    identity: { id: "fixture.ide", displayName: "Fixture IDE" },
    evidenceSource: "syntheticFixture",
  } as const;

  for (const startedAtFiletimeTicks of [null, "0", "not-a-filetime"]) {
    assert.throws(() => parseProcessSnapshot({
      sequence: 1,
      sampledAtUnixMs: 15_000,
      complete: true,
      processes: [process({
        startedAtFiletimeTicks,
        identityVerified: true,
        applicationAttribution: attribution,
      })],
    }), /verified process lifetime identity/i);
  }
});

test("real Tauri IPC takes precedence over the browser fixture", async () => {
  const commands: string[] = [];
  const tauriSnapshot = { sequence: 77, sampledAtUnixMs: 77_000, complete: true, processes: [] };

  await withBrowserContext("development", true, {
    __TAURI__: {
      core: {
        invoke: async (command: string) => {
          commands.push(command);
          return tauriSnapshot;
        },
      },
    },
  }, async () => {
    assert.equal((await getProcessSnapshot()).sequence, 77);
    assert.equal((await refreshProcessSnapshot()).sequence, 77);
  });

  assert.deepEqual(commands, ["get_process_snapshot", "refresh_process_snapshot"]);
});

test("FILETIME identity validation accepts only canonical in-range decimal strings", () => {
  const ticks = [
    "18446744073709551615",
    "18446744073709551616",
    "01",
    "0",
    "1e5",
    133485408000000001,
  ];
  const decoded = parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: ticks.map((startedAtFiletimeTicks, index) => ({
      pid: 4_200 + index,
      startedAtFiletimeTicks,
      startedAtUnixMs: null,
      identityVerified: true,
      observedInSnapshot: true,
      relationship: { kind: "noEvidence" },
      applicationAttribution: {
        kind: "unknown",
        reason: index === 0 ? "missingEvidence" : "identityUnverified",
      },
      workloadRoleAttribution: {
        kind: "unknown",
        reason: index === 0 ? "missingEvidence" : "identityUnverified",
      },
      workspaceAssociation: { kind: "unavailable", reason: "evidenceNotCollected" },
      name: "FILETIME boundary fixture",
      cpu: { value: 1, sampledAtUnixMs: 15_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 15_000, status: null },
      memoryPrivateCommit: { value: 0, sampledAtUnixMs: 15_000, status: null },
      memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: 15_000, status: "Access denied" },
    })),
  });

  assert.equal(decoded.processes[0]?.identityVerified, true);
  assert.equal(decoded.processes[0]?.startedAtFiletimeTicks, "18446744073709551615");
  for (const row of decoded.processes.slice(1)) {
    assert.equal(row.identityVerified, false);
    assert.equal(row.cpu.value, null);
  }
});

test("IPC decoding withholds memory integers outside JavaScript safe precision", () => {
  const decoded = parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 10_000,
    complete: true,
    processes: [{
      ...process(),
      memoryRss: { value: Number.MAX_SAFE_INTEGER + 1, sampledAtUnixMs: 10_000, status: null },
      memoryPrivateCommit: { value: Number.MAX_SAFE_INTEGER + 1, sampledAtUnixMs: 10_000, status: null },
    }],
  });

  assert.equal(decoded.processes[0]?.memoryRss.value, null);
  assert.match(decoded.processes[0]?.memoryRss.precisionIssue ?? "", /safe integer precision/);
  assert.equal(decoded.processes[0]?.memoryPrivateCommit.value, null);
  assert.match(decoded.processes[0]?.memoryPrivateCommit.precisionIssue ?? "", /safe integer precision/);
});

test("IPC decoding withholds CPU values when creation-time identity is missing or invalid", () => {
  const metricPayload = { value: 12.5, sampledAtUnixMs: 14_500, status: null };
  const decoded = parseProcessSnapshot({
    sequence: 3,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [
      {
        pid: 4_200,
        startedAtFiletimeTicks: null,
        startedAtUnixMs: null,
        identityVerified: false,
        observedInSnapshot: true,
        relationship: { kind: "noEvidence" },
        applicationAttribution: { kind: "unknown", reason: "identityUnverified" },
        workloadRoleAttribution: { kind: "unknown", reason: "identityUnverified" },
        workspaceAssociation: { kind: "unavailable", reason: "evidenceNotCollected" },
        name: "Missing identity fixture",
        cpu: metricPayload,
        memoryRss: { value: 1_024, sampledAtUnixMs: 14_500, status: null },
        memoryPrivateCommit: { value: 2_048, sampledAtUnixMs: 14_500, status: null },
        memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: 14_500, status: "Access denied" },
      },
      {
        pid: 4_300,
        startedAtFiletimeTicks: "not-a-filetime",
        startedAtUnixMs: 1_704_067_200_000,
        identityVerified: true,
        observedInSnapshot: true,
        relationship: { kind: "noEvidence" },
        applicationAttribution: { kind: "unknown", reason: "identityUnverified" },
        workloadRoleAttribution: { kind: "unknown", reason: "identityUnverified" },
        workspaceAssociation: { kind: "unavailable", reason: "evidenceNotCollected" },
        name: "Invalid identity fixture",
        cpu: metricPayload,
        memoryRss: { value: 2_048, sampledAtUnixMs: 14_500, status: null },
        memoryPrivateCommit: { value: 4_096, sampledAtUnixMs: 14_500, status: null },
        memoryPrivateWorkingSet: { value: null, sampledAtUnixMs: 14_500, status: "Access denied" },
      },
    ],
  });

  for (const row of decoded.processes) {
    assert.equal(row.identityVerified, false);
    assert.equal(row.cpu.value, null);
    assert.equal(row.cpu.sampledAtUnixMs, 14_500);
    assert.match(row.cpu.integrityIssue ?? "", /identity/i);
    assert.notEqual(row.memoryRss.value, null);
    assert.notEqual(row.memoryPrivateCommit.value, null);
    assert.equal(row.memoryPrivateWorkingSet.value, null);
  }
});

test("observation and reading filters distinguish observed, retained, zero, and unavailable rows", () => {
  const fullyMeasured = {
    cpu: metric(0),
    memoryRss: metric(0),
    memoryPrivateCommit: metric(0),
    memoryPrivateWorkingSet: metric(0),
  };
  const observedZero = process({ ...fullyMeasured, pid: 4_200, name: "Zero", observedInSnapshot: true });
  const retained = process({ ...fullyMeasured, pid: 4_300, name: "Retained", observedInSnapshot: false });
  const future = process({
    ...fullyMeasured,
    pid: 4_400,
    name: "Future",
    memoryRss: metric(10, 15_001),
  });
  const denied = process({
    ...fullyMeasured,
    pid: 4_500,
    name: "Denied",
    memoryPrivateCommit: metric<number>(null, 15_000, "Access denied"),
  });
  const rows = [observedZero, retained, future, denied];

  assert.equal(hasUnavailableReading(observedZero, 15_000), false);
  assert.equal(hasUnavailableReading(future, 15_000), true);
  assert.equal(hasUnavailableReading(denied, 15_000), true);
  assert.deepEqual(filterProcesses(rows, "", "observed", "all", 15_000), [observedZero, future, denied]);
  assert.deepEqual(filterProcesses(rows, "", "retained", "all", 15_000), [retained]);
  assert.deepEqual(filterProcesses(rows, "", "all", "unavailable", 15_000), [future, denied]);
});

test("snapshot coverage counts timestamp-valid observed values including zero and excludes retained or invalid rows", () => {
  const measuredZero = process({
    pid: 4_200,
    cpu: metric(0),
    memoryRss: metric(0),
    memoryPrivateCommit: metric(0),
    memoryPrivateWorkingSet: metric(0),
  });
  const agedMeasurement = process({
    pid: 4_300,
    startedAtFiletimeTicks: "133485408000000002",
    cpu: metric(8, 15_000),
    memoryRss: metric(8, 15_000),
    memoryPrivateCommit: metric(8, 15_000),
    memoryPrivateWorkingSet: metric(8, 15_000),
  });
  const futureTimestamp = process({
    pid: 4_400,
    startedAtFiletimeTicks: "133485408000000003",
    cpu: metric(5, 20_001),
    memoryRss: metric(5, 20_001),
    memoryPrivateCommit: metric(5, 20_001),
    memoryPrivateWorkingSet: metric(5, 20_001),
  });
  const invalidTimestamp = process({
    pid: 4_500,
    startedAtFiletimeTicks: "133485408000000004",
    cpu: metric(3, Number.NaN),
    memoryRss: metric(3, Number.NaN),
    memoryPrivateCommit: metric(3, Number.NaN),
    memoryPrivateWorkingSet: metric(3, Number.NaN),
  });
  const missingTimestamp = process({
    pid: 4_600,
    startedAtFiletimeTicks: "133485408000000005",
    cpu: metric(2, null),
    memoryRss: metric(2, null),
    memoryPrivateCommit: metric(2, null),
    memoryPrivateWorkingSet: metric(2, null),
  });
  const nonFiniteValue = process({
    pid: 4_650,
    startedAtFiletimeTicks: "1334854080000000051",
    cpu: metric(Number.NaN),
    memoryRss: metric(Number.POSITIVE_INFINITY),
    memoryPrivateCommit: metric(Number.NEGATIVE_INFINITY),
    memoryPrivateWorkingSet: metric(Number.NaN),
  });
  const unknown = process({
    pid: 4_700,
    startedAtFiletimeTicks: "133485408000000006",
    cpu: metric<number>(null, 20_000, "Access denied"),
    memoryRss: metric<number>(null, 20_000, "Access denied"),
    memoryPrivateCommit: metric<number>(null, 20_000, "Access denied"),
    memoryPrivateWorkingSet: metric<number>(null, 20_000, "Unavailable"),
  });
  const retained = process({
    pid: 4_800,
    startedAtFiletimeTicks: "133485408000000007",
    observedInSnapshot: false,
  });
  const snapshot: ProcessSnapshotDto = {
    sequence: 3,
    sampledAtUnixMs: 20_000,
    complete: false,
    processes: [measuredZero, agedMeasurement, futureTimestamp, invalidTimestamp, missingTimestamp, nonFiniteValue, unknown, retained],
  };

  assert.deepEqual(summarizeSnapshotCoverage(snapshot), {
    totalRows: 8,
    observedRows: 7,
    retainedRows: 1,
    scanComplete: false,
    cpu: { validSampleCount: 2 },
    memoryRss: { validSampleCount: 2 },
    memoryPrivateCommit: { validSampleCount: 2 },
    memoryPrivateWorkingSet: { validSampleCount: 2 },
  });
});

test("snapshot coverage reports no observed denominator when only retained rows remain", () => {
  const snapshot: ProcessSnapshotDto = {
    sequence: 4,
    sampledAtUnixMs: 20_000,
    complete: false,
    processes: [process({ observedInSnapshot: false })],
  };

  assert.deepEqual(summarizeSnapshotCoverage(snapshot), {
    totalRows: 1,
    observedRows: 0,
    retainedRows: 1,
    scanComplete: false,
    cpu: { validSampleCount: 0 },
    memoryRss: { validSampleCount: 0 },
    memoryPrivateCommit: { validSampleCount: 0 },
    memoryPrivateWorkingSet: { validSampleCount: 0 },
  });
});

test("snapshot coverage text marks an empty denominator unavailable and labels row counts", () => {
  assert.equal(snapshotMetricCoverageText(0, 0), "Unavailable");
  assert.equal(snapshotMetricCoverageText(2, 3), "2 of 3 rows");
});

test("name grouping preserves individual process rows and keeps unnamed rows separate", () => {
  const first = process({ pid: 4_200, name: "Same Name" });
  const second = process({ pid: 4_300, name: "same name", startedAtFiletimeTicks: "133485408000000002" });
  const unnamedOne = process({ pid: 4_400, name: null });
  const unnamedTwo = process({ pid: 4_500, name: "   " });
  const groups = groupProcessesByName([first, second, unnamedOne, unnamedTwo]);

  assert.deepEqual(groups.map((group) => group.label), ["Same Name", "Unknown process name", "Unknown process name"]);
  assert.deepEqual(groups[0]?.processes, [first, second]);
  assert.deepEqual(groups.slice(1).map((group) => group.processes.length), [1, 1]);
});

test("application grouping uses explicit Rust attribution and keeps uncertain rows separate", () => {
  const editor = process({
    pid: 6_200,
    name: "Same Display Name",
    applicationAttribution: {
      kind: "attributed",
      identity: { id: "fixture.ide", displayName: "Fixture IDE" },
      evidenceSource: "syntheticFixture",
    },
  });
  const worker = process({
    pid: 6_210,
    startedAtFiletimeTicks: "133485408000000002",
    name: "Fixture Worker",
    applicationAttribution: {
      kind: "attributed",
      identity: { id: "fixture.ide", displayName: "Fixture IDE" },
      evidenceSource: "syntheticFixture",
    },
  });
  const sameNameDifferentApp = process({
    pid: 6_300,
    startedAtFiletimeTicks: "133485408000000003",
    name: "Same Display Name",
    applicationAttribution: {
      kind: "attributed",
      identity: { id: "fixture.editor.other", displayName: "Other Editor" },
      evidenceSource: "syntheticFixture",
    },
  });
  const tentative = process({
    pid: 6_400,
    startedAtFiletimeTicks: "133485408000000004",
    applicationAttribution: {
      kind: "tentative",
      identity: { id: "fixture.agent", displayName: "Fixture Agent" },
      evidenceSource: "syntheticFixture",
    },
  });
  const conflicting = process({
    pid: 6_500,
    startedAtFiletimeTicks: "133485408000000005",
    applicationAttribution: {
      kind: "conflicting",
      candidates: [
        { id: "fixture.alpha", displayName: "Fixture Alpha" },
        { id: "fixture.beta", displayName: "Fixture Beta" },
      ],
    },
  });
  const unknown = process({ pid: 6_600, startedAtFiletimeTicks: "133485408000000006" });
  const stale = process({
    pid: 6_700,
    startedAtFiletimeTicks: "133485408000000007",
    observedInSnapshot: false,
    applicationAttribution: { kind: "stale", reason: "rowNotObserved" },
  });
  const unverifiedAttribution = process({
    pid: 6_800,
    startedAtFiletimeTicks: null,
    identityVerified: false,
    applicationAttribution: {
      kind: "attributed",
      identity: { id: "fixture.unverified", displayName: "Unverified Fixture" },
      evidenceSource: "syntheticFixture",
    },
  });

  const grouping = groupProcessesByApplicationIdentity([
    editor, worker, sameNameDifferentApp, tentative, conflicting, unknown, stale, unverifiedAttribution,
  ]);

  assert.deepEqual(
    grouping.groups.map((group) => [group.identity.id, group.processes.map((row) => row.pid)]),
    [["fixture.ide", [6_200, 6_210]], ["fixture.editor.other", [6_300]]],
  );
  assert.deepEqual(grouping.ungrouped, [tentative, conflicting, unknown, stale, unverifiedAttribution]);
});

test("relative resource scales exclude missing, invalid, and future-dated readings", () => {
  const zero = process({ cpu: metric(0) });
  const future = process({ pid: 4_300, cpu: metric(99, 15_001) });
  const missing = process({ pid: 4_400, cpu: metric(500, null) });

  assert.equal(maximumReadableMetric([zero, future, missing], "cpu", 15_000), 0);
  assert.equal(maximumReadableMetric([zero, future], "memory", 15_000), 58_720_256);
});

test("unavailable-reading filter excludes unsupported private working set fields", () => {
  const fixtureRow = process({
    cpu: metric(17.5),
    memoryRss: metric(58_720_256),
    memoryPrivateCommit: metric(34_603_008),
    memoryPrivateWorkingSet: metric<number>(null, null, "Unavailable"),
  });

  assert.equal(hasUnavailableReading(fixtureRow, 15_000), false);
  assert.deepEqual(filterProcesses([fixtureRow], "", "all", "unavailable", 15_000), []);
});

test("application attribution IPC validates windowsAumid provenance and conflicting provenance conservatively", () => {
  const baseRow = {
    pid: 7_100,
    startedAtFiletimeTicks: "133485408000000001",
    startedAtUnixMs: 1_704_067_200_000,
    identityVerified: true,
    observedInSnapshot: true,
    relationship: { kind: "noEvidence" },
    workloadRoleAttribution: { kind: "unknown", reason: "missingEvidence" },
    workspaceAssociation: { kind: "unavailable", reason: "evidenceNotCollected" },
    name: "editor.exe",
    cpu: metric(2.5),
    memoryRss: metric(10_000_000),
    memoryPrivateCommit: metric(5_000_000),
    memoryPrivateWorkingSet: metric(null, null, "Unavailable"),
  };

  const aumidSnapshot = parseProcessSnapshot({
    sequence: 10,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [
      {
        ...baseRow,
        applicationAttribution: {
          kind: "attributed",
          identity: {
            id: "windows:aumid:Contoso.Editor!App",
            displayName: "Windows application (Contoso.Editor!App)",
          },
          evidenceSource: "windowsAumid",
        },
      },
      {
        ...baseRow,
        pid: 7_101,
        startedAtFiletimeTicks: "133485408000000002",
        applicationAttribution: {
          kind: "unknown",
          reason: "conflictingEvidenceSource",
        },
      },
    ],
  });

  assert.deepEqual(aumidSnapshot.processes[0]?.applicationAttribution, {
    kind: "attributed",
    identity: {
      id: "windows:aumid:Contoso.Editor!App",
      displayName: "Windows application (Contoso.Editor!App)",
    },
    evidenceSource: "windowsAumid",
  });
  assert.deepEqual(aumidSnapshot.processes[1]?.applicationAttribution, {
    kind: "unknown",
    reason: "conflictingEvidenceSource",
  });

  assert.throws(() => parseProcessSnapshot({
    sequence: 11,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [
      {
        ...baseRow,
        applicationAttribution: {
          kind: "tentative",
          identity: {
            id: "windows:aumid:Contoso.Editor!App",
            displayName: "Windows application (Contoso.Editor!App)",
          },
          evidenceSource: "windowsAumid",
        },
      },
    ],
  }), /unsupported application evidence source/);

  assert.throws(() => parseProcessSnapshot({
    sequence: 12,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [
      {
        ...baseRow,
        applicationAttribution: {
          kind: "attributed",
          identity: {
            id: "fixture.unknown",
            displayName: "Unknown Source",
          },
          evidenceSource: "inferredFromName",
        },
      },
    ],
  }), /unsupported application evidence source/);
});

test("globals.css keeps one prefers-reduced-motion rule and exposes metric coverage in Details at <=900px", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const reducedMotionBlocks = css.match(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/g) ?? [];
  assert.equal(reducedMotionBlocks.length, 1);
  assert.match(css, /@media\s*\(\s*max-width\s*:\s*900px\s*\)\s*\{[\s\S]*\.telemetry-metrics\s*\{\s*display:\s*none;\s*\}[\s\S]*\.telemetry-metrics-disclosure\s*\{\s*display:\s*flex;\s*\}/);

  const explorer = readFileSync(new URL("../features/process-explorer/process-explorer.tsx", import.meta.url), "utf8");
  assert.match(explorer, /className="info-disclosure-body"[\s\S]*className="telemetry-metrics-disclosure"/);
});

test("hostMetrics IPC validates measured CPU/memory invariants and rejects inconsistent payloads", () => {
  const valid = parseProcessSnapshot({
    sequence: 20,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [],
    hostMetrics: {
      provenance: "windowsSystemApi",
      processorGroupCount: 1,
      cpu: { value: 25.0, sampledAtUnixMs: 15_000, status: null },
      memory: {
        totalBytes: "17179869184",
        availableBytes: "6442450944",
        usedBytes: "10737418240",
        sampledAtUnixMs: 15_000,
        status: null,
      },
    },
  });
  assert.equal(valid.hostMetrics?.provenance, "windowsSystemApi");
  assert.equal(valid.hostMetrics?.cpu.value, 25.0);
  assert.equal(valid.hostMetrics?.memory.usedBytes, "10737418240");

  // Reject inconsistent usedBytes != totalBytes - availableBytes
  assert.throws(() => parseProcessSnapshot({
    sequence: 21,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [],
    hostMetrics: {
      provenance: "windowsSystemApi",
      processorGroupCount: 1,
      cpu: { value: null, sampledAtUnixMs: 15_000, status: "WaitingForSecondSample" },
      memory: {
        totalBytes: "1000",
        availableBytes: "400",
        usedBytes: "500",
        sampledAtUnixMs: 15_000,
        status: null,
      },
    },
  }), /invalid host memory metrics/);

  // Reject processorGroupCount = 0
  assert.throws(() => parseProcessSnapshot({
    sequence: 22,
    sampledAtUnixMs: 15_000,
    complete: true,
    processes: [],
    hostMetrics: {
      provenance: "windowsSystemApi",
      processorGroupCount: 0,
      cpu: { value: null, sampledAtUnixMs: null, status: "Unavailable" },
      memory: {
        totalBytes: null,
        availableBytes: null,
        usedBytes: null,
        sampledAtUnixMs: null,
        status: "Unavailable",
      },
    },
  }), /invalid host metrics/);
});

test("overview rankTopConsumers and hostMemorySummary enforce eligibility and BigInt safety", async () => {
  const { rankTopConsumers, hostMemorySummary } = await import("../features/overview/overview-view.ts");
  const observedHigh = process({ pid: 100, cpu: metric(22.5, 15_000), memoryRss: metric(80_000_000, 15_000) });
  const observedZero = process({ pid: 101, cpu: metric(0, 15_000), memoryRss: metric(0, 15_000) });
  const retainedStale = process({ pid: 102, observedInSnapshot: false, cpu: metric(99.0, 15_000) });
  const futureDated = process({ pid: 103, cpu: metric(88.0, 15_001) });
  const unavailable = process({ pid: 104, cpu: metric<number>(null, null, "AccessDenied") });

  const ranked = rankTopConsumers(
    [retainedStale, observedZero, futureDated, unavailable, observedHigh],
    "cpu",
    15_000,
    5,
  );
  assert.deepEqual(
    ranked.map((entry) => [entry.process.pid, entry.value]),
    [[100, 22.5], [101, 0]],
  );
  assert.deepEqual(rankTopConsumers([observedHigh], "cpu", 15_000, 0), []);

  const summary = hostMemorySummary({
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
  });
  assert.equal(summary?.usedPercent, 60.0);
  assert.equal(hostMemorySummary(undefined), null);
});

test("hostCpuSummary rejects out-of-range values without clamping and rankTopConsumersSummary reports total eligible", async () => {
  const { hostCpuSummary, rankTopConsumersSummary } = await import("../features/overview/overview-view.ts");
  const baseHost = {
    provenance: "syntheticFixture" as const,
    processorGroupCount: 1,
    memory: {
      totalBytes: null,
      availableBytes: null,
      usedBytes: null,
      sampledAtUnixMs: null,
      status: "Unavailable",
    },
  };

  assert.equal(hostCpuSummary({ ...baseHost, cpu: metric(-0.1, 15_000) }, 15_000), null);
  assert.equal(hostCpuSummary({ ...baseHost, cpu: metric(100.1, 15_000) }, 15_000), null);
  assert.equal(hostCpuSummary({ ...baseHost, cpu: metric(0, 15_000) }, 15_000)?.value, 0);
  assert.equal(hostCpuSummary({ ...baseHost, cpu: metric(100, 15_000) }, 15_000)?.value, 100);
  assert.equal(hostCpuSummary({ ...baseHost, cpu: metric(25, 15_001) }, 15_000), null);

  const rows = [1, 2, 3, 4, 5, 6].map((i) => process({ pid: 200 + i, cpu: metric(i * 5, 15_000) }));
  const ranked = rankTopConsumersSummary(rows, "cpu", 15_000, 3);
  assert.equal(ranked.eligibleCount, 6);
  assert.equal(ranked.items.length, 3);
});
