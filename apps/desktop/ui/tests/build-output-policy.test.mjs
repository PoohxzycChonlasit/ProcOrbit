import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  assertCaseInsensitiveUniquePaths,
  assertCandidateManifestUnchanged,
  assertNoCargoConfigFiles,
  collectFileManifest,
  collectSourceManifest,
  createCandidateManifest,
  effectiveTauriConfig,
  planTauriIsolatedBuild,
  assertPostBuildSnapshot,
  ensureRegularDirectoryChain,
  verifyCandidateManifest,
  writeCandidateManifestFile,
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

function temporaryGitWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "procorbit-reviewed-candidate-"));
  const write = (path, contents) => {
    const fullPath = join(root, path);
    mkdirSync(resolve(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, contents);
  };
  write(".gitignore", "target/\napps/desktop/gen/\napps/desktop/ui/out/\n");
  write("apps/desktop/src/main.rs", "fn main() { println!(\"base\"); }\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["add", "--", ".gitignore", "apps/desktop/src/main.rs"], { cwd: root, stdio: "ignore" });
  execFileSync("git", [
    "-c", "user.name=ProcOrbit fixture",
    "-c", "user.email=procorbit-fixture@example.invalid",
    "commit", "--quiet", "-m", "candidate test baseline",
  ], { cwd: root, stdio: "ignore" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, write };
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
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

test("reviewed candidate manifest admits an exact tracked modification and unstaged new source file", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  const modified = "fn main() { println!(\"candidate\"); }\n";
  const added = "pub fn process_source_isolated() {}\n";
  write("apps/desktop/src/main.rs", modified);
  write("apps/desktop/src/source.rs", added);

  const candidate = createCandidateManifest(root);
  const source = collectSourceManifest(root, candidate);

  assert.equal(candidate.baseRevision, execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim());
  assert.deepEqual(candidate.changes.map(({ path, type }) => ({ path, type })), [
    { path: "apps/desktop/src/main.rs", type: "modify" },
    { path: "apps/desktop/src/source.rs", type: "add" },
  ]);
  assert.deepEqual(candidate.changes.map(({ size, sha256 }) => ({ size, sha256 })), [
    { size: Buffer.byteLength(modified), sha256: sha256(modified) },
    { size: Buffer.byteLength(added), sha256: sha256(added) },
  ]);
  assert.ok(source.files.some((file) => file.path === "apps/desktop/src/source.rs"));
  assert.equal(candidate.resultingSourceFingerprint.sha256, source.sha256);
  assert.equal(candidate.resultingSourceFingerprint.fileCount, source.fileCount);
  assert.equal(candidate.resultingSourceFingerprint.bytes, source.bytes);
  assert.match(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }), /\?\? apps\/desktop\/src\/source\.rs/);
});

test("reviewed candidate manifest rejects tracked or untracked changes made after review", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  write("apps/desktop/src/main.rs", "fn main() { println!(\"reviewed\"); }\n");
  const trackedCandidate = createCandidateManifest(root);
  write("apps/desktop/src/main.rs", "fn main() { println!(\"changed after review\"); }\n");
  assert.throws(() => verifyCandidateManifest(root, trackedCandidate), /exactly match|fingerprint/i);

  const untrackedCandidate = createCandidateManifest(root);
  write("apps/desktop/src/unreviewed.rs", "pub fn unreviewed() {}\n");
  assert.throws(() => verifyCandidateManifest(root, untrackedCandidate), /exactly match/i);
});

test("reviewed candidate manifest rejects missing, unexpected, hash-mismatched, and size-mismatched entries", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  write("apps/desktop/src/main.rs", "fn main() { println!(\"reviewed\"); }\n");
  write("apps/desktop/src/source.rs", "pub fn source() {}\n");
  const candidate = createCandidateManifest(root);

  const missing = structuredClone(candidate);
  missing.changes.pop();
  assert.throws(() => verifyCandidateManifest(root, missing), /exactly match/i);

  const unexpected = structuredClone(candidate);
  unexpected.changes.push({ path: "apps/desktop/src/unexpected.rs", type: "add", size: 1, sha256: "a".repeat(64) });
  unexpected.changes.sort((left, right) => left.path.localeCompare(right.path));
  assert.throws(() => verifyCandidateManifest(root, unexpected), /exactly match/i);

  const badHash = structuredClone(candidate);
  badHash.changes[0].sha256 = "b".repeat(64);
  assert.throws(() => verifyCandidateManifest(root, badHash), /exactly match/i);

  const badSize = structuredClone(candidate);
  badSize.changes[0].size += 1;
  assert.throws(() => verifyCandidateManifest(root, badSize), /exactly match/i);
});

test("reviewed candidate manifest rejects a base revision mismatch, unsafe paths, and unsupported deletions", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  write("apps/desktop/src/main.rs", "fn main() { println!(\"reviewed\"); }\n");
  const candidate = createCandidateManifest(root);

  const wrongBase = structuredClone(candidate);
  wrongBase.baseRevision = "0".repeat(40);
  assert.throws(() => verifyCandidateManifest(root, wrongBase), /base revision mismatch/i);

  const unsafe = structuredClone(candidate);
  unsafe.changes = [{ path: "../outside.rs", type: "add", size: 1, sha256: "a".repeat(64) }];
  assert.throws(() => verifyCandidateManifest(root, unsafe), /unsafe repository-relative/i);

  execFileSync("git", ["rm", "--quiet", "-f", "--", "apps/desktop/src/main.rs"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["reset", "--quiet", "HEAD", "--", "apps/desktop/src/main.rs"], { cwd: root, stdio: "ignore" });
  assert.throws(() => createCandidateManifest(root), /unsupported source change type D/i);
});

test("reviewed candidate excludes and preserves owner and generated files", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  const ownerText = "owner instructions remain untouched\n";
  const generatedText = "owner generated fixture data\n";
  write("apps/desktop/src/source.rs", "pub fn source() {}\n");
  write("apps/desktop/ui/AGENTS.md", ownerText);
  write("apps/desktop/gen/owner-sentinel.txt", generatedText);
  write("apps/desktop/ui/out/owner-sentinel.txt", "preserve output\n");

  const candidate = createCandidateManifest(root);
  const source = collectSourceManifest(root, candidate);
  assert.deepEqual(candidate.changes.map(({ path }) => path), ["apps/desktop/src/source.rs"]);
  assert.equal(source.files.some((file) => file.path.includes("AGENTS.md")), false);
  assert.equal(source.files.some((file) => file.path.startsWith("apps/desktop/gen/")), false);
  assert.equal(readFileSync(join(root, "apps/desktop/ui/AGENTS.md"), "utf8"), ownerText);
  assert.equal(readFileSync(join(root, "apps/desktop/gen/owner-sentinel.txt"), "utf8"), generatedText);
  assert.equal(readFileSync(join(root, "apps/desktop/ui/out/owner-sentinel.txt"), "utf8"), "preserve output\n");
});

test("reviewed candidate refuses linked files and case-insensitive source collisions", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  const linked = { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
  assert.throws(() => assertSafeManifestEntry(linked, "apps/desktop/src/linked.rs"), /linked|reparse/i);
  assert.throws(() => assertCaseInsensitiveUniquePaths([
    "apps/desktop/src/Process.rs",
    "apps/desktop/src/process.rs",
  ]), /case-insensitive/i);
  write("apps/desktop/src/main.rs", "fn main() {}\n");
  assert.doesNotThrow(() => createCandidateManifest(root));
});

test("reviewed candidate exclusions match protected owner and output paths case-insensitively", (t) => {
  const { root } = temporaryGitWorkspace(t);
  const baseRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const excluded = [
    "apps/desktop/ui/agents.md",
    "APPS/Desktop/UI/AGENTS.MD",
    "apps/desktop/gen",
    "APPS/DESKTOP/GEN/schemas/desktop.json",
    "apps/desktop/ui/out",
    "Apps/Desktop/UI/OUT/owner.html",
    "target",
    "TARGET/cache/old.bin",
  ];
  for (const path of excluded) {
    assert.throws(() => verifyCandidateManifest(root, {
      schemaVersion: 1,
      baseRevision,
      changes: [{ path, type: "add", size: 0, sha256: sha256("") }],
      resultingSourceFingerprint: { algorithm: "", sha256: "", fileCount: 0, bytes: 0 },
    }), /unsafe or protected path/i, path);
  }
});

test("candidate manifest writer is isolated under target and refuses overwrites", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  mkdirSync(join(root, "target"));
  write("apps/desktop/src/source.rs", "pub fn source() {}\n");
  const environment = {
    PROCORBIT_CANDIDATE_MANIFEST_PATH: "target/procorbit-candidate-manifests/test-candidate.json",
  };
  const written = writeCandidateManifestFile(root, environment);
  const bytes = readFileSync(join(root, written.path));
  assert.equal(written.sha256, sha256(bytes));
  assert.equal(JSON.parse(bytes.toString("utf8")).baseRevision, written.manifest.baseRevision);
  assert.throws(() => writeCandidateManifestFile(root, environment), /already exists/i);
});

test("candidate manifest writer refuses a target junction before creating anything outside the workspace", (t) => {
  const { root } = temporaryGitWorkspace(t);
  const external = mkdtempSync(join(tmpdir(), "procorbit-external-target-"));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  symlinkSync(external, join(root, "target"), "junction");

  assert.throws(() => writeCandidateManifestFile(root, {
    PROCORBIT_CANDIDATE_MANIFEST_PATH: "target/procorbit-candidate-manifests/junction-test.json",
  }), /linked or non-directory/i);
  assert.equal(existsSync(join(external, "procorbit-candidate-manifests")), false);

  const snapshotRoot = join(root, "snapshot-root");
  mkdirSync(snapshotRoot);
  symlinkSync(external, join(snapshotRoot, "linked"), "junction");
  assert.throws(() => ensureRegularDirectoryChain(snapshotRoot, "linked/created"), /linked or non-directory/i);
  assert.equal(existsSync(join(external, "created")), false);
});

test("build preflight rejects candidate manifest bytes changed after the reviewed digest was pinned", (t) => {
  const { root, write } = temporaryGitWorkspace(t);
  mkdirSync(join(root, "target"));
  write("apps/desktop/src/source.rs", "pub fn source() {}\n");
  const environment = {
    PROCORBIT_CANDIDATE_MANIFEST_PATH: "target/procorbit-candidate-manifests/pinned-candidate.json",
  };
  const written = writeCandidateManifestFile(root, environment);
  const reviewed = {
    ...written,
    sourceManifest: collectSourceManifest(root, written.manifest),
  };
  writeFileSync(join(root, written.path), `${readFileSync(join(root, written.path), "utf8")}\n`);

  assert.throws(() => assertCandidateManifestUnchanged(root, environment, reviewed), /changed after independent review/i);
});

test("isolated source snapshot detects mutation and unexpected files while allowing observed Tauri outputs", (t) => {
  const { root } = temporaryGitWorkspace(t);
  const snapshot = join(root, "snapshot");
  writeFileSync(join(root, "sentinel"), "unused");
  mkdirSync(join(snapshot, "apps", "desktop", "ui", existingExport), { recursive: true });
  mkdirSync(join(snapshot, "apps", "desktop", "src"), { recursive: true });
  const sourceText = "reviewed source\n";
  const frontendText = "reviewed frontend\n";
  writeFileSync(join(snapshot, "apps", "desktop", "src", "main.rs"), sourceText);
  writeFileSync(join(snapshot, "apps", "desktop", "ui", existingExport, "index.html"), frontendText);
  const expected = collectFileManifest(snapshot);

  mkdirSync(join(snapshot, "apps", "desktop", "gen", "schemas"), { recursive: true });
  mkdirSync(join(snapshot, "apps", "desktop", "permissions", "autogenerated"), { recursive: true });
  writeFileSync(join(snapshot, "apps", "desktop", "gen", "schemas", "desktop-schema.json"), "{}\n");
  writeFileSync(join(snapshot, "apps", "desktop", "permissions", "autogenerated", "fixture.toml"), "\n");
  assert.doesNotThrow(() => assertPostBuildSnapshot(snapshot, expected.files));

  writeFileSync(join(snapshot, "apps", "desktop", "src", "main.rs"), "mutated source\n");
  assert.throws(() => assertPostBuildSnapshot(snapshot, expected.files), /modified/i);
  writeFileSync(join(snapshot, "apps", "desktop", "src", "main.rs"), sourceText);
  writeFileSync(join(snapshot, "unexpected.txt"), "not generated\n");
  assert.throws(() => assertPostBuildSnapshot(snapshot, expected.files), /unexpected/i);
});
