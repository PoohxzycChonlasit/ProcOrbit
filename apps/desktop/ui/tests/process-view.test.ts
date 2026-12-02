import assert from "node:assert/strict";
import test from "node:test";

import { parseProcessSnapshot } from "../lib/tauri/process-snapshot.ts";
import {
  getMetricTimestampState,
  metricTimestampText,
  metricValueText,
} from "../lib/metric-presentation.ts";
import {
  observationText,
  processIdentityKey,
} from "../lib/process-presentation.ts";
import {
  filterProcesses,
  resolveSelectedProcess,
  sortProcesses,
} from "../features/process-explorer/process-view.ts";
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
  name: "Fixture Editor",
  cpu: metric(17.5),
  memoryRss: metric(58_720_256),
  ...overrides,
});

const snapshot = (processes: ProcessDto[], sequence = 2): ProcessSnapshotDto => ({
  sequence,
  sampledAtUnixMs: 15_000,
  complete: false,
  processes,
});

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

test("selection resolves only when the exact verified lifetime remains present", () => {
  const original = process();
  const selectedKey = processIdentityKey(original, 1);
  const replacement = process({ startedAtFiletimeTicks: "133485408000000002" });

  assert.equal(resolveSelectedProcess(snapshot([original], 1), selectedKey), original);
  assert.equal(resolveSelectedProcess(snapshot([replacement], 2), selectedKey), null);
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

test("row observation is distinct from metric status", () => {
  assert.equal(observationText(true), "Observed in snapshot");
  assert.equal(observationText(false), "Retained · stale");
});

test("IPC decoding preserves FILETIME as a decimal string and keeps timestamp and unit fields", () => {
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
      name: "Fixture Editor",
      cpu: { value: 17.5, sampledAtUnixMs: 15_000, status: null },
      memoryRss: { value: 0, sampledAtUnixMs: 10_000, status: null },
    }],
  });

  assert.equal(decoded.processes[0]?.startedAtFiletimeTicks, ticks);
  assert.equal(typeof decoded.processes[0]?.startedAtFiletimeTicks, "string");
  assert.equal(decoded.processes[0]?.startedAtUnixMs, 1_704_067_200_000);
  assert.equal(decoded.processes[0]?.cpu.value, 17.5);
  assert.equal(decoded.processes[0]?.memoryRss.value, 0);
  assert.equal(decoded.processes[0]?.memoryRss.sampledAtUnixMs, 10_000);
});

test("IPC decoding withholds memory integers outside JavaScript safe precision", () => {
  const decoded = parseProcessSnapshot({
    sequence: 1,
    sampledAtUnixMs: 10_000,
    complete: true,
    processes: [{
      ...process(),
      memoryRss: { value: Number.MAX_SAFE_INTEGER + 1, sampledAtUnixMs: 10_000, status: null },
    }],
  });

  assert.equal(decoded.processes[0]?.memoryRss.value, null);
  assert.match(decoded.processes[0]?.memoryRss.precisionIssue ?? "", /safe integer precision/);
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
        name: "Missing identity fixture",
        cpu: metricPayload,
        memoryRss: { value: 1_024, sampledAtUnixMs: 14_500, status: null },
      },
      {
        pid: 4_300,
        startedAtFiletimeTicks: "not-a-filetime",
        startedAtUnixMs: 1_704_067_200_000,
        identityVerified: true,
        observedInSnapshot: true,
        name: "Invalid identity fixture",
        cpu: metricPayload,
        memoryRss: { value: 2_048, sampledAtUnixMs: 14_500, status: null },
      },
    ],
  });

  for (const row of decoded.processes) {
    assert.equal(row.identityVerified, false);
    assert.equal(row.cpu.value, null);
    assert.equal(row.cpu.sampledAtUnixMs, 14_500);
    assert.match(row.cpu.integrityIssue ?? "", /identity/i);
    assert.notEqual(row.memoryRss.value, null);
  }
});
