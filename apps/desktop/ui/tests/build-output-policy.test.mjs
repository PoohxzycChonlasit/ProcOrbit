import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  nextExportConfigForMode,
  planBuildOutput,
  resolveNextBuildOutput,
} from "../scripts/build-output-policy.mjs";
import {
  assertFrontendBuildIdMatches,
  assertExpectedFingerprint,
  assertManifestUnchanged,
  assertSafeManifestEntry,
  assertSafeTauriBuildEnvironment,
  assertNoCargoConfigFiles,
  collectFileManifest,
  effectiveTauriConfig,
  planTauriIsolatedBuild,
} from "../scripts/tauri-isolated-build.mjs";

const projectRoot = process.cwd();
const isolatedDirectory = ".next-procorbit-g01-run-001";
const existingExport = ".next-procorbit-g12-memo-20261203-01";
const isolatedBuild = "procorbit-isolated-build-g14-20261203-01";

function temporaryWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "procorbit-isolated-build-policy-"));
  const uiRoot = join(root, "apps", "desktop", "ui");
  mkdirSync(join(uiRoot, existingExport), { recursive: true });
  mkdirSync(join(root, "target"), { recursive: true });
  mkdirSync(join(root, "profile"), { recursive: true });
  writeFileSync(join(uiRoot, existingExport, "index.html"), "<html>synthetic fixture</html>");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, uiRoot, profile: join(root, "profile"), exportPath: join(uiRoot, existingExport) };
}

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

test("checked isolated Tauri plan consumes the existing export and a fresh project-local build root", (t) => {
  const { root, profile, exportPath } = temporaryWorkspace(t);
  const plan = planTauriIsolatedBuild({
    workspaceRoot: root,
    environment: {
      USERPROFILE: profile,
      PROCORBIT_NEXT_ISOLATED_DIST_DIR: existingExport,
      PROCORBIT_TAURI_BUILD_DIR: isolatedBuild,
    },
  });

  assert.equal(plan.kind, "tauri-isolated");
  assert.equal(plan.frontendExport, exportPath);
  assert.equal(plan.frontendDist, `ui/${existingExport}`);
  assert.equal(plan.buildRoot, resolve(root, "target", isolatedBuild));
  assert.equal(plan.sourceRoot, resolve(root, "target", isolatedBuild, "source"));
  assert.equal(plan.cargoTarget, resolve(root, "target", isolatedBuild, "cargo-target"));
  assert.equal(plan.usesOut, false);
});

test("checked isolated Tauri plan rejects missing, traversal, absolute, and output-regeneration requests", (t) => {
  const { root, uiRoot, profile } = temporaryWorkspace(t);
  const baseEnvironment = {
    USERPROFILE: profile,
    PROCORBIT_TAURI_BUILD_DIR: isolatedBuild,
  };

  for (const invalid of [undefined, "../out", "..\\out", resolve(uiRoot, "out")]) {
    const environment = { ...baseEnvironment };
    if (invalid !== undefined) environment.PROCORBIT_NEXT_ISOLATED_DIST_DIR = invalid;
    assert.throws(
      () => planTauriIsolatedBuild({ workspaceRoot: root, environment }),
      /isolated export|project-local|must match|must name|required/i,
    );
  }

  assert.throws(
    () => planTauriIsolatedBuild({
      workspaceRoot: root,
      environment: {
        USERPROFILE: profile,
        PROCORBIT_NEXT_ISOLATED_DIST_DIR: existingExport,
        PROCORBIT_TAURI_BUILD_DIR: isolatedBuild,
        PROCORBIT_ALLOW_OUT_REGENERATION: "1",
      },
    }),
    /out regeneration/i,
  );
});

test("checked isolated Tauri plan rejects protected or pre-existing build destinations and leaves ui/out untouched", (t) => {
  const { root, uiRoot, profile } = temporaryWorkspace(t);
  const out = join(uiRoot, "out");
  mkdirSync(out);
  writeFileSync(join(out, "owner-sentinel.txt"), "preserve");
  mkdirSync(join(root, "target", isolatedBuild));

  assert.throws(
    () => planTauriIsolatedBuild({
      workspaceRoot: root,
      environment: {
        USERPROFILE: profile,
        PROCORBIT_NEXT_ISOLATED_DIST_DIR: existingExport,
        PROCORBIT_TAURI_BUILD_DIR: isolatedBuild,
      },
    }),
    /already exists|fresh/i,
  );
  assert.equal(readFileSync(join(out, "owner-sentinel.txt"), "utf8"), "preserve");
});

test("isolated Tauri rejects inherited config, target, compiler, and wrapper overrides", () => {
  for (const environment of [
    { TAURI_CONFIG: "{}" },
    { TAURI_ENV_TARGET_TRIPLE: "x86_64-pc-windows-gnu" },
    { CARGO_BUILD_TARGET: "x86_64-pc-windows-gnu" },
    { CARGO_TARGET_DIR: "C:\\owner\\target" },
    { CARGO_BUILD_BUILD_DIR: "C:\\owner\\build" },
    { CARGO_BUILD_RUSTC_WRAPPER: "custom-wrapper.exe" },
    { CARGO_HOME: "C:\\owner\\cargo-home" },
    { CARGO_ENCODED_RUSTFLAGS: "-Ctarget-cpu=native" },
    { RUSTFLAGS: "-C target-cpu=native" },
    { RUSTC: "custom-rustc.exe" },
    { RUSTDOC: "custom-rustdoc.exe" },
    { RUSTUP_TOOLCHAIN: "nightly" },
    { TAURI_ANDROID_PROJECT_PATH: "C:\\owner\\android" },
    { tauri_android_project_path: "C:\\owner\\android" },
    { RUSTC_WRAPPER: "custom-wrapper.exe" },
    { CARGO_PROFILE_DEV_LTO: "true" },
  ]) {
    assert.throws(() => assertSafeTauriBuildEnvironment(environment), /unexpected.*(override|environment)/i);
  }
  assert.throws(() => assertSafeTauriBuildEnvironment({ CARGO_HOME: "C:\\Users\\fixture\\.cargo" }), /unexpected/i);
});

test("isolated Tauri rejects a stale Next.js export build ID", () => {
  assert.doesNotThrow(() => assertFrontendBuildIdMatches(
    '<script src="/_next/static/procorbit-0123456789abcdef0123/example.js"></script>',
    "procorbit-0123456789abcdef0123",
  ));
  assert.throws(() => assertFrontendBuildIdMatches(
    '<script src="/_next/static/procorbit-0123456789abcdef0123/example.js"></script>',
    "procorbit-fedcba9876543210fedc",
  ), /stale|mismatch/i);
});

test("isolated Tauri rejects modified export contents after manifest capture", (t) => {
  const { exportPath } = temporaryWorkspace(t);
  const original = collectFileManifest(exportPath);
  assertManifestUnchanged(original, collectFileManifest(exportPath));

  writeFileSync(join(exportPath, "index.html"), "<html>modified after review</html>");
  assert.throws(
    () => assertManifestUnchanged(original, collectFileManifest(exportPath)),
    /manifest.*changed|content.*changed/i,
  );
});

test("isolated Tauri rejects linked, hard-linked, and non-regular export entries", () => {
  const linked = { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
  const hardLinked = { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, nlink: 2 };
  const socket = { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false, nlink: 1 };

  assert.throws(() => assertSafeManifestEntry(linked, "linked-entry"), /linked|reparse/i);
  assert.throws(() => assertSafeManifestEntry(hardLinked, "hard-linked-entry"), /hard-linked/i);
  assert.throws(() => assertSafeManifestEntry(socket, "special-entry"), /non-regular/i);
});

test("isolated Tauri effective configuration changes only the frontendDist leaf", () => {
  const base = {
    build: { frontendDist: "ui/out" },
    app: { security: { csp: "default-src 'self'" }, windows: [{ label: "main" }] },
    bundle: { active: false },
  };
  const effective = effectiveTauriConfig(base, `ui/${existingExport}`);

  assert.equal(effective.build.frontendDist, `ui/${existingExport}`);
  assert.equal(base.build.frontendDist, "ui/out");
  assert.deepEqual(effective.app, base.app);
  assert.deepEqual(effective.bundle, base.bundle);
  assert.throws(() => effectiveTauriConfig({ ...base, build: { frontendDist: "ui/other" } }, `ui/${existingExport}`), /drifted/i);
  assert.throws(() => effectiveTauriConfig(base, "../out"), /override/i);
});

test("isolated Tauri build requires exact reviewed source and frontend fingerprints", () => {
  const fingerprint = "a".repeat(64);
  assert.doesNotThrow(() => assertExpectedFingerprint(fingerprint, fingerprint, "source"));
  assert.throws(() => assertExpectedFingerprint(undefined, fingerprint, "source"), /required/i);
  assert.throws(() => assertExpectedFingerprint("b".repeat(64), fingerprint, "frontend"), /mismatch/i);
});

test("isolated Tauri rejects Cargo config files that could redirect build outputs", (t) => {
  const { root, profile } = temporaryWorkspace(t);
  const workspaceConfig = join(root, ".cargo", "config.toml");
  mkdirSync(join(root, ".cargo"), { recursive: true });
  writeFileSync(workspaceConfig, "[build]\nbuild-dir = 'outside'\n");

  assert.throws(
    () => assertNoCargoConfigFiles(resolve(root, "target", isolatedBuild, "source"), { USERPROFILE: profile }),
    /Cargo config/i,
  );

  const second = temporaryWorkspace(t);
  const targetConfig = join(second.root, "target", ".cargo", "config.toml");
  mkdirSync(join(second.root, "target", ".cargo"), { recursive: true });
  writeFileSync(targetConfig, "[build]\nbuild-dir = 'outside'\n");
  assert.throws(
    () => assertNoCargoConfigFiles(resolve(second.root, "target", isolatedBuild, "source"), { USERPROFILE: second.profile }),
    /Cargo config/i,
  );
});
