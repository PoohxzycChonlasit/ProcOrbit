import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import {
  nextExportConfigForMode,
  planBuildOutput,
  resolveNextBuildOutput,
} from "../scripts/build-output-policy.mjs";

const projectRoot = process.cwd();
const isolatedDirectory = ".next-procorbit-g01-run-001";

test("normal build refuses to recreate the default export without explicit authorization", () => {
  assert.throws(
    () => planBuildOutput({ projectRoot, environment: {}, exists: () => false }),
    /explicit.*regeneration/i,
  );
});

test("isolated build requires a fresh allowlisted sibling destination", () => {
  const plan = planBuildOutput({
    mode: "isolated",
    projectRoot,
    environment: { PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory },
    exists: () => false,
  });

  assert.deepEqual(plan, {
    kind: "isolated",
    directory: resolve(projectRoot, isolatedDirectory),
  });
});

test("isolated build rejects destinations that already exist", () => {
  assert.throws(
    () => planBuildOutput({
      mode: "isolated",
      projectRoot,
      environment: { PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory },
      exists: () => true,
    }),
    /already exists/i,
  );
});

test("isolated build rejects path traversal and ambiguous out authorization", () => {
  assert.throws(
    () => planBuildOutput({
      mode: "isolated",
      projectRoot,
      environment: { PROCORBIT_NEXT_ISOLATED_DIST_DIR: "../out" },
      exists: () => false,
    }),
    /must match/i,
  );
  assert.throws(
    () => planBuildOutput({ mode: "isolated", projectRoot, environment: {}, exists: () => false }),
    /is required/i,
  );
  assert.throws(
    () => planBuildOutput({
      projectRoot,
      environment: {
        PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory,
        PROCORBIT_ALLOW_OUT_REGENERATION: "1",
      },
      exists: () => false,
    }),
    /cannot be combined/i,
  );
});

test("Tauri build rejects an isolated export before Cargo can consume stale out", () => {
  assert.throws(
    () => planBuildOutput({
      mode: "tauri",
      projectRoot,
      environment: { PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory },
      exists: () => false,
    }),
    /cannot use an isolated export/i,
  );
});

test("Tauri preflight does not select or replace frontend output", () => {
  assert.deepEqual(
    planBuildOutput({ mode: "tauri", projectRoot, environment: {}, exists: () => false }),
    { kind: "tauri" },
  );
});

test("production out replacement is planned only with its explicit switch", () => {
  const plan = planBuildOutput({
    projectRoot,
    environment: { PROCORBIT_ALLOW_OUT_REGENERATION: "1" },
    exists: () => false,
  });

  assert.deepEqual(plan, { kind: "replace-out", directory: resolve(projectRoot, "out") });
});

test("production Next build without wrapper approval is rejected", () => {
  assert.throws(
    () => resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "build",
      environment: { PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory },
    }),
    /checked build wrapper/i,
  );
});

test("production build phase cannot bypass the wrapper through a custom launcher", () => {
  assert.throws(
    () => resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "custom-launcher",
      environment: {},
    }),
    /checked build wrapper/i,
  );
});

test("checked isolated Next build selects only its approved export destination", () => {
  assert.deepEqual(
    resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "build",
      environment: {
        PROCORBIT_NEXT_BUILD_APPROVED: "isolated",
        PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory,
      },
      exists: () => false,
    }),
    { kind: "isolated", distDir: isolatedDirectory },
  );
});

test("direct Next build rejects an existing isolated destination even with a supplied approval marker", () => {
  assert.throws(
    () => resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "build",
      projectRoot,
      environment: {
        PROCORBIT_NEXT_BUILD_APPROVED: "isolated",
        PROCORBIT_NEXT_ISOLATED_DIST_DIR: isolatedDirectory,
      },
      exists: (path) => path === resolve(projectRoot, isolatedDirectory),
    }),
    /already exists/i,
  );
});

test("checked production Next build requires the explicit out regeneration switch", () => {
  assert.deepEqual(
    resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "build",
      environment: {
        PROCORBIT_NEXT_BUILD_APPROVED: "replace-out",
        PROCORBIT_ALLOW_OUT_REGENERATION: "1",
      },
    }),
    { kind: "replace-out" },
  );
  assert.throws(
    () => resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "build",
      environment: { PROCORBIT_NEXT_BUILD_APPROVED: "replace-out" },
    }),
    /checked build wrapper/i,
  );
});

test("non-build Next commands do not select a production export destination", () => {
  assert.deepEqual(
    resolveNextBuildOutput({
      phase: "phase-production-build",
      command: "typegen",
      environment: {},
    }),
    { kind: "typegen" },
  );
  assert.deepEqual(
    resolveNextBuildOutput({
      phase: "phase-development-server",
      command: "dev",
      environment: {},
    }),
    { kind: "non-build" },
  );
  assert.deepEqual(nextExportConfigForMode("typegen"), {});
  assert.deepEqual(nextExportConfigForMode("isolated"), { output: "export" });
});
