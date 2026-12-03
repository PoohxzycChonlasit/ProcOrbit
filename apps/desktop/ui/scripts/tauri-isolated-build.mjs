import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";

const isolatedExportVariable = "PROCORBIT_NEXT_ISOLATED_DIST_DIR";
const buildDirectoryVariable = "PROCORBIT_TAURI_BUILD_DIR";
const allowOutVariable = "PROCORBIT_ALLOW_OUT_REGENERATION";
const expectedSourceHeadVariable = "PROCORBIT_EXPECTED_SOURCE_HEAD";
const expectedSourceFingerprintVariable = "PROCORBIT_EXPECTED_SOURCE_FINGERPRINT";
const expectedFrontendManifestVariable = "PROCORBIT_EXPECTED_FRONTEND_MANIFEST_SHA256";
const isolatedExportPattern = /^\.next-procorbit-[a-z0-9-]+$/;
const buildDirectoryPattern = /^procorbit-isolated-build-[a-z0-9-]+$/;
const runnerPath = "apps/desktop/ui/scripts/tauri-isolated-build.mjs";
const authorizedCandidateChanges = new Set([
  "apps/desktop/ui/scripts/build-output-policy.mjs",
  "apps/desktop/ui/scripts/tauri-isolated-build.mjs",
  "apps/desktop/ui/tests/build-output-policy.test.mjs",
]);
const authorizedUntrackedPaths = new Set([
  runnerPath,
  "apps/desktop/ui/AGENTS.md",
]);
const nextBuildInputs = [
  "app",
  "components",
  "features",
  "lib",
  "next.config.ts",
  "package-lock.json",
  "package.json",
  "postcss.config.mjs",
  "tsconfig.json",
];

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function isDirectory(path) {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function assertProjectRelative(root, path) {
  const rel = relative(root, path);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Build input or output must remain inside the authorized workspace.");
  }
  return rel;
}

function assertRegularDirectoryChain(root, relativePath) {
  const rootPath = resolve(root);
  const rootStat = lstatSync(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("The build workspace root must be a regular directory.");
  }
  let current = rootPath;
  for (const part of relativePath.split(/[\\/]/).filter(Boolean)) {
    if (part === "." || part === "..") throw new Error("Unsafe project directory path.");
    current = join(current, part);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Build path contains a linked or non-directory component: ${current}`);
    }
  }
}

function assertRegularParents(root, relativePath) {
  const parts = relativePath.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Source path contains a linked or non-directory component: ${relativePath}`);
    }
  }
}

export function planTauriIsolatedBuild({
  workspaceRoot,
  environment = process.env,
  exists = pathExists,
  directoryExists = isDirectory,
} = {}) {
  if (!workspaceRoot) throw new Error("A workspace root is required for the isolated Tauri build.");
  assertSafeTauriBuildEnvironment(environment);

  const isolatedName = environment[isolatedExportVariable];
  if (!isolatedName || !isolatedExportPattern.test(isolatedName)) {
    throw new Error(`${isolatedExportVariable} must name an existing .next-procorbit-* export.`);
  }
  if (environment[allowOutVariable] === "1") {
    throw new Error("Isolated Tauri builds cannot authorize ui/out regeneration.");
  }

  const buildName = environment[buildDirectoryVariable];
  if (!buildName || !buildDirectoryPattern.test(buildName)) {
    throw new Error(`${buildDirectoryVariable} must name a fresh procorbit-isolated-build-* directory.`);
  }

  const root = resolve(workspaceRoot);
  const uiRoot = resolve(root, "apps", "desktop", "ui");
  const targetRoot = resolve(root, "target");
  const frontendExport = resolve(uiRoot, isolatedName);
  const buildRoot = resolve(targetRoot, buildName);
  const sourceRoot = resolve(buildRoot, "source");

  assertNoCargoConfigFiles(sourceRoot, environment);
  assertRegularDirectoryChain(root, "apps/desktop/ui");
  assertRegularDirectoryChain(root, "target");
  assertProjectRelative(root, frontendExport);
  assertProjectRelative(root, targetRoot);
  assertProjectRelative(root, buildRoot);
  if (!directoryExists(uiRoot)) throw new Error("The checked UI project directory is unavailable or unsafe.");
  if (!directoryExists(targetRoot)) throw new Error("The existing project target directory is unavailable or unsafe.");
  if (!exists(frontendExport) || !directoryExists(frontendExport)) {
    throw new Error("The selected isolated frontend export is missing or is not a regular directory.");
  }
  if (exists(buildRoot)) throw new Error(`Isolated Tauri build destination already exists: ${buildName}`);

  const outPath = resolve(uiRoot, "out");
  const frontendDist = `ui/${isolatedName}`;
  if (resolve(root, "apps", "desktop", frontendDist) !== frontendExport || frontendExport === outPath) {
    throw new Error("The isolated Tauri plan must not select or regenerate ui/out.");
  }

  return {
    kind: "tauri-isolated",
    workspaceRoot: root,
    uiRoot,
    frontendExport,
    frontendExportName: isolatedName,
    frontendDist,
    buildRoot,
    buildRootName: buildName,
    sourceRoot,
    cargoTarget: resolve(buildRoot, "cargo-target"),
    usesOut: false,
  };
}

export function assertSafeTauriBuildEnvironment(environment = {}) {
  const inheritedTauriSettings = Object.keys(environment).filter((name) => name.toUpperCase().startsWith("TAURI_"));
  const inheritedCargoSettings = Object.keys(environment).filter((name) => name.toUpperCase().startsWith("CARGO_"));
  const explicitlyForbidden = [
    "RUSTC",
    "RUSTDOC",
    "RUSTC_BOOTSTRAP",
    "RUSTC_WRAPPER",
    "RUSTC_WORKSPACE_WRAPPER",
    "RUSTFLAGS",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
  ];
  const rustOverrides = Object.keys(environment).filter((name) => explicitlyForbidden.includes(name.toUpperCase()));
  const configured = inheritedTauriSettings[0] ?? inheritedCargoSettings[0] ?? rustOverrides[0];
  if (configured) throw new Error(`Unexpected Tauri/Cargo build environment override: ${configured}`);
}

export function assertNoCargoConfigFiles(workspaceRoot, environment = {}) {
  const configDirectories = new Set();
  let current = resolve(workspaceRoot);
  while (true) {
    configDirectories.add(join(current, ".cargo"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const userProfile = environment.USERPROFILE ?? environment.HOME ?? process.env.USERPROFILE ?? process.env.HOME;
  const cargoHome = environment.CARGO_HOME ?? (userProfile ? join(userProfile, ".cargo") : undefined);
  if (cargoHome) configDirectories.add(resolve(cargoHome));

  const configFiles = new Set();
  for (const directory of configDirectories) {
    for (const name of ["config.toml", "config"]) {
      const path = join(directory, name);
      if (!pathExists(path)) continue;
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Cargo config path is not a regular file: ${path}`);
      }
      configFiles.add(path);
    }
  }
  if (configFiles.size) {
    throw new Error(`Unexpected Cargo config files could redirect build inputs or outputs: ${[...configFiles].join(", ")}`);
  }
  return [];
}

export function assertExpectedFingerprint(expected, actual, label) {
  if (!/^[0-9a-f]{64}$/i.test(expected ?? "")) {
    throw new Error(`A reviewed expected ${label} fingerprint is required before building.`);
  }
  if (!/^[0-9a-f]{64}$/i.test(actual ?? "") || expected.toLowerCase() !== actual.toLowerCase()) {
    throw new Error(`Reviewed ${label} fingerprint mismatch; refusing to build.`);
  }
  return true;
}

export function effectiveTauriConfig(baseConfig, frontendDist) {
  if (!baseConfig || typeof baseConfig !== "object" || Array.isArray(baseConfig)) {
    throw new Error("Base Tauri configuration must be a JSON object.");
  }
  if (baseConfig.build?.frontendDist !== "ui/out") {
    throw new Error("Base Tauri configuration drifted from its protected ui/out setting.");
  }
  if (!isolatedExportPattern.test(frontendDist.replace(/^ui\//, "")) || !frontendDist.startsWith("ui/")) {
    throw new Error("Tauri configuration override must point to the approved isolated UI export.");
  }
  const effective = structuredClone(baseConfig);
  effective.build.frontendDist = frontendDist;
  return effective;
}

export function assertFrontendBuildIdMatches(html, expectedBuildId) {
  const ids = [...new Set(html.match(/procorbit-[0-9a-f]{20}/g) ?? [])];
  if (ids.length !== 1 || ids[0] !== expectedBuildId) {
    throw new Error(`Frontend export Build ID is stale or mismatched (expected ${expectedBuildId}; found ${ids.join(", ") || "none"}).`);
  }
}

function sortedManifestText(files) {
  return [...files]
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
    .map(({ path, sha256 }) => `${path}\n${sha256.toLowerCase()}\n`)
    .join("");
}

export function assertSafeManifestEntry(stat, relativePath) {
  if (stat.isSymbolicLink()) throw new Error(`Refusing linked or reparse-point build input: ${relativePath}`);
  if (typeof stat.nlink === "number" && stat.nlink > 1) {
    throw new Error(`Refusing hard-linked build input: ${relativePath}`);
  }
  if (!stat.isDirectory() && !stat.isFile()) {
    throw new Error(`Refusing non-regular build input: ${relativePath}`);
  }
}

export function collectFileManifest(rootPath) {
  const root = resolve(rootPath);
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`Manifest root must be a regular directory: ${root}`);
  }

  const files = [];
  let bytes = 0;
  const walk = (directory, prefix = "") => {
    const names = readdirSync(directory).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    for (const name of names) {
      const fullPath = join(directory, name);
      const relativePath = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(fullPath);
      assertSafeManifestEntry(stat, relativePath);
      if (stat.isDirectory()) {
        walk(fullPath, relativePath);
        continue;
      }
      const data = readFileSync(fullPath);
      const sha256 = createHash("sha256").update(data).digest("hex");
      files.push({ path: relativePath.replaceAll("\\", "/"), size: data.length, sha256 });
      bytes += data.length;
    }
  };
  walk(root);
  const sha256 = createHash("sha256").update(sortedManifestText(files), "utf8").digest("hex");
  return { fileCount: files.length, bytes, sha256, files };
}

export function assertManifestUnchanged(expected, actual) {
  if (!expected || expected.sha256 !== actual?.sha256 || expected.fileCount !== actual?.fileCount || expected.bytes !== actual?.bytes) {
    throw new Error("Artifact manifest changed after validation; refusing to build.");
  }
  const expectedText = sortedManifestText(expected.files ?? []);
  const actualText = sortedManifestText(actual.files ?? []);
  if (expectedText !== actualText) throw new Error("Artifact manifest contents changed after validation; refusing to build.");
}

function filesUnder(path) {
  const entries = readdirSync(path, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = join(path, entry.name);
    const stat = lstatSync(child);
    if (stat.isSymbolicLink()) throw new Error(`Next build input contains a link: ${child}`);
    if (entry.isDirectory()) files.push(...filesUnder(child));
    else if (entry.isFile()) files.push(child);
    else throw new Error(`Next build input contains a non-regular entry: ${child}`);
  }
  return files;
}

export function computeNextBuildIdSync(uiRoot) {
  const root = resolve(uiRoot);
  const paths = nextBuildInputs
    .flatMap((input) => {
      const fullPath = join(root, input);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error(`Next build input is linked: ${input}`);
      return stat.isDirectory() ? filesUnder(fullPath) : [fullPath];
    })
    .sort();
  const hash = createHash("sha256");
  for (const path of paths) {
    hash.update(relative(root, path).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(readFileSync(path));
    hash.update("\0");
  }
  return `procorbit-${hash.digest("hex").slice(0, 20)}`;
}

function runGit(workspaceRoot, arguments_) {
  const result = spawnSync("git", arguments_, { cwd: workspaceRoot, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${arguments_.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function normalizeRepoPath(path) {
  if (!path || isAbsolute(path) || path.split(/[\\/]/).some((part) => part === ".." || part === "")) {
    throw new Error(`Unsafe repository-relative source path: ${path}`);
  }
  return path.replaceAll("\\", "/");
}

function sourcePathAllowedAsUntracked(path) {
  return authorizedUntrackedPaths.has(path)
    || path.startsWith("apps/desktop/gen/");
}

export function collectSourceManifest(workspaceRoot) {
  const top = runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]).trim();
  if (realpathSync(top) !== realpathSync(workspaceRoot)) {
    throw new Error("The checked build must run from the selected Git workspace root.");
  }

  const changed = runGit(workspaceRoot, ["diff", "--name-only", "HEAD", "--"])
    .split(/\r?\n/).filter(Boolean).map(normalizeRepoPath);
  const unauthorizedChanges = changed.filter((path) => !authorizedCandidateChanges.has(path));
  if (unauthorizedChanges.length) {
    throw new Error(`Unexpected source changes are present: ${unauthorizedChanges.join(", ")}`);
  }

  const untracked = runGit(workspaceRoot, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0").filter(Boolean).map(normalizeRepoPath);
  const unauthorizedUntracked = untracked.filter((path) => !sourcePathAllowedAsUntracked(path));
  if (unauthorizedUntracked.length) {
    throw new Error(`Unexpected untracked files are present: ${unauthorizedUntracked.join(", ")}`);
  }

  const tracked = runGit(workspaceRoot, ["ls-files", "-z"]).split("\0").filter(Boolean).map(normalizeRepoPath);
  const paths = [...new Set([...tracked, runnerPath])].sort();
  const seenFolded = new Set();
  const files = [];
  for (const path of paths) {
    const folded = path.toLowerCase();
    if (seenFolded.has(folded)) throw new Error(`Case-insensitive source path collision: ${path}`);
    seenFolded.add(folded);
    const fullPath = resolve(workspaceRoot, path);
    assertProjectRelative(workspaceRoot, fullPath);
    assertRegularParents(workspaceRoot, path);
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || (typeof stat.nlink === "number" && stat.nlink > 1)) {
      throw new Error(`Source snapshot refuses a non-regular or linked file: ${path}`);
    }
    const data = readFileSync(fullPath);
    files.push({ path, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  }
  const manifestSha256 = createHash("sha256").update(sortedManifestText(files), "utf8").digest("hex");
  return { fileCount: files.length, bytes: files.reduce((total, file) => total + file.size, 0), sha256: manifestSha256, files };
}

function copySourceManifest(workspaceRoot, sourceRoot, manifest) {
  for (const file of manifest.files) {
    const source = resolve(workspaceRoot, file.path);
    const destination = resolve(sourceRoot, file.path);
    assertProjectRelative(workspaceRoot, source);
    assertProjectRelative(sourceRoot, destination);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }
  assertManifestUnchanged(manifest, collectSourceManifestFromSnapshot(sourceRoot, manifest.files.map((file) => file.path)));
}

function collectSourceManifestFromSnapshot(sourceRoot, paths) {
  const files = [];
  for (const path of paths) {
    const fullPath = resolve(sourceRoot, path);
    assertProjectRelative(sourceRoot, fullPath);
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || (typeof stat.nlink === "number" && stat.nlink > 1)) {
      throw new Error(`Copied source snapshot contains an unsafe file: ${path}`);
    }
    const data = readFileSync(fullPath);
    files.push({ path, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  }
  return {
    fileCount: files.length,
    bytes: files.reduce((total, file) => total + file.size, 0),
    sha256: createHash("sha256").update(sortedManifestText(files), "utf8").digest("hex"),
    files,
  };
}

function copyDirectory(source, destination) {
  mkdirSync(destination, { recursive: false });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    const stat = lstatSync(sourcePath);
    if (stat.isSymbolicLink()) throw new Error(`Refusing linked export entry: ${sourcePath}`);
    if (stat.isDirectory()) {
      copyDirectory(sourcePath, destinationPath);
    } else if (stat.isFile() && !(typeof stat.nlink === "number" && stat.nlink > 1)) {
      copyFileSync(sourcePath, destinationPath);
    } else {
      throw new Error(`Refusing non-regular frontend export entry: ${sourcePath}`);
    }
  }
}

function snapshotProtectedPath(root, relativePath) {
  const path = resolve(root, relativePath);
  if (!pathExists(path)) return { exists: false };
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Protected path is linked or unsafe: ${relativePath}`);
  if (stat.isDirectory()) return { exists: true, kind: "directory", manifest: collectFileManifest(path) };
  if (stat.isFile()) {
    const data = readFileSync(path);
    return { exists: true, kind: "file", size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  }
  throw new Error(`Protected path is not a regular file or directory: ${relativePath}`);
}

function assertProtectedPathUnchanged(root, relativePath, expected) {
  const actual = snapshotProtectedPath(root, relativePath);
  if (!expected.exists && !actual.exists) return;
  if (expected.exists !== actual.exists || expected.kind !== actual.kind) {
    throw new Error(`Protected path changed during build: ${relativePath}`);
  }
  if (expected.kind === "file" && (expected.size !== actual.size || expected.sha256 !== actual.sha256)) {
    throw new Error(`Protected file changed during build: ${relativePath}`);
  }
  if (expected.kind === "directory") assertManifestUnchanged(expected.manifest, actual.manifest);
}

function summarizeProtectedSnapshot(snapshot) {
  if (!snapshot.exists) return { exists: false };
  if (snapshot.kind === "file") return { exists: true, kind: "file", size: snapshot.size, sha256: snapshot.sha256 };
  return {
    exists: true,
    kind: "directory",
    fileCount: snapshot.manifest.fileCount,
    bytes: snapshot.manifest.bytes,
    sha256: snapshot.manifest.sha256,
  };
}

function immediateEntries(path) {
  return readdirSync(path, { withFileTypes: true })
    .map((entry) => {
      const fullPath = join(path, entry.name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error(`Target root contains a linked entry: ${entry.name}`);
      return {
        name: entry.name,
        kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ...(stat.isFile() ? { sha256: createHash("sha256").update(readFileSync(fullPath)).digest("hex") } : {}),
      };
    })
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

function assertTargetSiblingsPreserved(targetRoot, before, buildRootName) {
  const after = immediateEntries(targetRoot);
  const expectedNames = [...before.map((entry) => entry.name), buildRootName].sort();
  const actualNames = after.map((entry) => entry.name);
  if (expectedNames.join("\0") !== actualNames.join("\0")) {
    throw new Error("Existing target entries changed or an unexpected sibling was created.");
  }
  for (const prior of before) {
    const current = after.find((entry) => entry.name === prior.name);
    if (!current
      || current.kind !== prior.kind
      || current.size !== prior.size
      || current.mtimeMs !== prior.mtimeMs
      || current.sha256 !== prior.sha256) {
      throw new Error(`Existing target artifact changed during build: ${prior.name}`);
    }
  }
}

function commandOutput(command, args, cwd, environment) {
  const result = spawnSync(command, args, { cwd, env: environment, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function writeJson(path, data) {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

function cargoArguments(plan) {
  return [
    "build",
    "--offline",
    "--locked",
    "--manifest-path",
    "Cargo.toml",
    "--package",
    "procorbit-desktop-fixture",
    "--target-dir",
    relative(plan.sourceRoot, plan.cargoTarget).replaceAll("\\", "/"),
    "--message-format=json-render-diagnostics",
  ];
}

function cargoBuild(plan, environment) {
  const arguments_ = cargoArguments(plan);
  const childEnvironment = {
    ...environment,
    CARGO_NET_OFFLINE: "true",
    CARGO_TARGET_DIR: plan.cargoTarget,
    TAURI_CONFIG: JSON.stringify({ build: { frontendDist: plan.frontendDist } }),
  };
  delete childEnvironment.PROCORBIT_EXPECTED_SOURCE_HEAD;

  return new Promise((resolveBuild, rejectBuild) => {
    const executableCandidates = [];
    let buffered = "";
    let spawnError;
    const child = spawn("cargo", arguments_, {
      cwd: plan.sourceRoot,
      env: childEnvironment,
      windowsHide: true,
      stdio: ["ignore", "pipe", "inherit"],
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          if (message.reason === "compiler-message" && message.message?.rendered) {
            process.stderr.write(message.message.rendered);
          }
          if (message.reason === "compiler-artifact"
            && message.target?.name === "procorbit-desktop-fixture"
            && message.target.kind?.includes("bin")
            && message.executable) {
            executableCandidates.push(message.executable);
          }
        } catch {
          process.stdout.write(`${line}\n`);
        }
      }
    });
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (code, signal) => {
      if (buffered.trim()) {
        try {
          const message = JSON.parse(buffered.trim());
          if (message.reason === "compiler-artifact"
            && message.target?.name === "procorbit-desktop-fixture"
            && message.target.kind?.includes("bin")
            && message.executable) {
            executableCandidates.push(message.executable);
          }
        } catch {
          process.stdout.write(`${buffered}\n`);
        }
      }
      if (spawnError) return rejectBuild(spawnError);
      if (code !== 0) return resolveBuild({ exitCode: code ?? 1, signal, executableCandidates });
      if (executableCandidates.length !== 1) {
        return rejectBuild(new Error(`Cargo reported ${executableCandidates.length} fixture executables; expected exactly one.`));
      }
      resolveBuild({ exitCode: 0, signal, executablePath: executableCandidates[0], executableCandidates });
    });
  });
}

export async function runTauriIsolatedBuild({ workspaceRoot, environment = process.env } = {}) {
  const plan = planTauriIsolatedBuild({ workspaceRoot, environment });
  const requiredHead = environment[expectedSourceHeadVariable];
  if (!/^[0-9a-f]{40}$/i.test(requiredHead ?? "")) {
    throw new Error(`${expectedSourceHeadVariable} must bind the build to the reviewed 40-character Git revision.`);
  }
  const head = runGit(plan.workspaceRoot, ["rev-parse", "HEAD"]).trim();
  const tree = runGit(plan.workspaceRoot, ["rev-parse", "HEAD^{tree}"]).trim();
  if (head.toLowerCase() !== requiredHead.toLowerCase()) {
    throw new Error(`Workspace revision mismatch: expected ${requiredHead}, found ${head}.`);
  }

  const sourceManifest = collectSourceManifest(plan.workspaceRoot);
  const frontendManifest = collectFileManifest(plan.frontendExport);
  assertExpectedFingerprint(environment[expectedSourceFingerprintVariable], sourceManifest.sha256, "source");
  assertExpectedFingerprint(environment[expectedFrontendManifestVariable], frontendManifest.sha256, "frontend export");
  const expectedBuildId = computeNextBuildIdSync(plan.uiRoot);
  const indexHtmlPath = join(plan.frontendExport, "index.html");
  const indexHtml = readFileSync(indexHtmlPath, "utf8");
  assertFrontendBuildIdMatches(indexHtml, expectedBuildId);

  const configPath = resolve(plan.workspaceRoot, "apps", "desktop", "tauri.conf.json");
  const configBytes = readFileSync(configPath);
  const baseConfig = JSON.parse(configBytes.toString("utf8"));
  const mergedConfig = effectiveTauriConfig(baseConfig, plan.frontendDist);
  const overlay = { build: { frontendDist: plan.frontendDist } };
  const mergedFrontendDir = resolve(dirname(configPath), mergedConfig.build.frontendDist);
  if (mergedFrontendDir !== resolve(plan.workspaceRoot, "apps", "desktop", "ui", plan.frontendExportName)) {
    throw new Error("Effective Tauri frontendDist does not resolve to the validated isolated export.");
  }

  const protectedPaths = [
    "apps/desktop/gen",
    "apps/desktop/ui/AGENTS.md",
    "apps/desktop/ui/out",
    "target/debug/procorbit-desktop-fixture.exe",
  ];
  const protectedSnapshot = new Map(protectedPaths.map((path) => [path, snapshotProtectedPath(plan.workspaceRoot, path)]));
  const targetBefore = immediateEntries(resolve(plan.workspaceRoot, "target"));
  const cargoVersion = commandOutput("cargo", ["--version"], plan.workspaceRoot, environment);
  const rustcVersion = commandOutput("rustc", ["-Vv"], plan.workspaceRoot, environment);
  const started = performance.now();

  mkdirSync(plan.buildRoot, { recursive: false });
  mkdirSync(plan.sourceRoot, { recursive: false });
  mkdirSync(plan.cargoTarget, { recursive: false });
  writeJson(join(plan.buildRoot, "source-manifest.json"), sourceManifest);
  writeJson(join(plan.buildRoot, "frontend-export-manifest.json"), frontendManifest);
  writeJson(join(plan.buildRoot, "effective-tauri-config.json"), mergedConfig);

  copySourceManifest(plan.workspaceRoot, plan.sourceRoot, sourceManifest);
  assertManifestUnchanged(frontendManifest, collectFileManifest(plan.frontendExport));
  const stagedFrontend = resolve(plan.sourceRoot, "apps", "desktop", "ui", plan.frontendExportName);
  const stagedFrontendParent = dirname(stagedFrontend);
  if (!isDirectory(stagedFrontendParent) || pathExists(stagedFrontend)) {
    throw new Error("The isolated source snapshot already contains or cannot safely host the frontend export.");
  }
  copyDirectory(plan.frontendExport, stagedFrontend);
  assertManifestUnchanged(frontendManifest, collectFileManifest(stagedFrontend));
  assertFrontendBuildIdMatches(readFileSync(join(stagedFrontend, "index.html"), "utf8"), expectedBuildId);

  const stagedConfigPath = resolve(plan.sourceRoot, "apps", "desktop", "tauri.conf.json");
  if (createHash("sha256").update(readFileSync(stagedConfigPath)).digest("hex")
    !== createHash("sha256").update(configBytes).digest("hex")) {
    throw new Error("The copied Tauri base configuration differs from the reviewed source.");
  }

  const result = await cargoBuild(plan, environment);
  const elapsedMs = Math.round(performance.now() - started);
  if (result.exitCode !== 0) {
    writeJson(join(plan.buildRoot, "build-failure.json"), {
      sourceHead: head,
      sourceTree: tree,
      sourceFingerprintSha256: sourceManifest.sha256,
      frontendManifestSha256: frontendManifest.sha256,
      exitCode: result.exitCode,
      signal: result.signal ?? null,
      elapsedMs,
    });
    throw new Error(`Offline locked Cargo build failed with exit code ${result.exitCode}.`);
  }

  assertManifestUnchanged(sourceManifest, collectSourceManifestFromSnapshot(plan.sourceRoot, sourceManifest.files.map((file) => file.path)));
  assertManifestUnchanged(frontendManifest, collectFileManifest(stagedFrontend));

  const executablePath = realpathSync(result.executablePath);
  const targetRoot = realpathSync(plan.cargoTarget);
  const executableRelative = relative(targetRoot, executablePath);
  if (!executableRelative || executableRelative === ".." || executableRelative.startsWith(`..${sep}`) || isAbsolute(executableRelative)) {
    throw new Error("Cargo reported an executable outside the fresh isolated target directory.");
  }
  if (!executablePath.toLowerCase().endsWith(".exe")) throw new Error("Cargo did not produce a Windows fixture executable.");

  const executableBytes = readFileSync(executablePath);
  const generatedSchemas = snapshotProtectedPath(plan.sourceRoot, "apps/desktop/gen/schemas");
  if (!generatedSchemas.exists || generatedSchemas.kind !== "directory") {
    throw new Error("Tauri build did not produce its expected isolated ACL/schema output.");
  }

  assertManifestUnchanged(sourceManifest, collectSourceManifest(plan.workspaceRoot));
  assertManifestUnchanged(frontendManifest, collectFileManifest(plan.frontendExport));
  for (const [path, expected] of protectedSnapshot) assertProtectedPathUnchanged(plan.workspaceRoot, path, expected);
  assertTargetSiblingsPreserved(resolve(plan.workspaceRoot, "target"), targetBefore, plan.buildRootName);

  const sourceManifestPath = join(plan.buildRoot, "source-manifest.json");
  const frontendManifestPath = join(plan.buildRoot, "frontend-export-manifest.json");
  const configReceiptPath = join(plan.buildRoot, "effective-tauri-config.json");
  const receipt = {
    schemaVersion: 1,
    generatedAtUtc: new Date().toISOString(),
    source: {
      head,
      tree,
      fingerprint: {
        algorithm: "sha256(sorted normalized repo-relative path + LF + lowercase raw-file SHA-256 + LF)",
        sha256: sourceManifest.sha256,
        fileCount: sourceManifest.fileCount,
        bytes: sourceManifest.bytes,
        manifestPath: relative(plan.workspaceRoot, sourceManifestPath).replaceAll("\\", "/"),
      },
    },
    frontend: {
      relativePath: relative(plan.workspaceRoot, plan.frontendExport).replaceAll("\\", "/"),
      buildId: expectedBuildId,
      manifestSha256: frontendManifest.sha256,
      fileCount: frontendManifest.fileCount,
      bytes: frontendManifest.bytes,
      manifestPath: relative(plan.workspaceRoot, frontendManifestPath).replaceAll("\\", "/"),
    },
    tauriConfiguration: {
      basePath: "apps/desktop/tauri.conf.json",
      baseSha256: createHash("sha256").update(configBytes).digest("hex"),
      override: overlay,
      effectiveSha256: createHash("sha256").update(readFileSync(configReceiptPath)).digest("hex"),
      effectivePath: relative(plan.workspaceRoot, configReceiptPath).replaceAll("\\", "/"),
    },
    cargo: {
      workingDirectory: relative(plan.workspaceRoot, plan.sourceRoot).replaceAll("\\", "/"),
      command: ["cargo", ...cargoArguments(plan)],
      cargoVersion,
      rustcVersion,
      offline: true,
      locked: true,
      elapsedMs,
      generatedSchemaManifestSha256: generatedSchemas.manifest.sha256,
      generatedSchemaFileCount: generatedSchemas.manifest.fileCount,
    },
    executable: {
      path: relative(plan.workspaceRoot, executablePath).replaceAll("\\", "/"),
      sha256: createHash("sha256").update(executableBytes).digest("hex"),
      bytes: executableBytes.length,
    },
    preservation: {
      protectedPathSnapshots: Object.fromEntries([...protectedSnapshot].map(([path, snapshot]) => [path, summarizeProtectedSnapshot(snapshot)])),
      targetRootEntriesChecked: targetBefore,
      targetRootCheckScope: "pre-existing root entry names, types, sizes, timestamps, and direct-file SHA-256 values; the prior fixture executable is hashed separately when present",
      stagedGeneratedSchemaPath: relative(plan.workspaceRoot, resolve(plan.sourceRoot, "apps/desktop/gen/schemas")).replaceAll("\\", "/"),
      uiOutRegenerated: false,
    },
  };
  writeJson(join(plan.buildRoot, "build-receipt.json"), receipt);
  process.stdout.write(`Isolated Tauri fixture build verified: ${receipt.executable.path}\n`);
  process.stdout.write(`Executable SHA-256: ${receipt.executable.sha256}\n`);
  process.stdout.write(`Build receipt: ${relative(plan.workspaceRoot, join(plan.buildRoot, "build-receipt.json")).replaceAll("\\", "/")}\n`);
  return receipt;
}

export function inspectTauriBuildPlan(options) {
  const plan = planTauriIsolatedBuild(options);
  const expectedBuildId = computeNextBuildIdSync(plan.uiRoot);
  const frontendManifest = collectFileManifest(plan.frontendExport);
  const sourceManifest = collectSourceManifest(plan.workspaceRoot);
  assertFrontendBuildIdMatches(readFileSync(join(plan.frontendExport, "index.html"), "utf8"), expectedBuildId);
  return { ...plan, expectedBuildId, frontendManifest, sourceManifest };
}
