import { spawnSync } from "node:child_process";
import { lstatSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const isolatedOutputVariable = "PROCORBIT_NEXT_ISOLATED_DIST_DIR";
export const replaceOutputVariable = "PROCORBIT_ALLOW_OUT_REGENERATION";
export const nextBuildApprovalVariable = "PROCORBIT_NEXT_BUILD_APPROVED";

const isolatedOutputPattern = /^\.next-procorbit-[a-z0-9-]+$/;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function pathEntryExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function freshIsolatedDirectory(root, requested, exists) {
  if (!isolatedOutputPattern.test(requested)) {
    throw new Error(`${isolatedOutputVariable} must match .next-procorbit-*`);
  }
  const directory = resolve(root, requested);
  if (relative(root, directory).replaceAll("\\", "/") !== requested) {
    throw new Error("Isolated output must remain a direct project-local sibling directory.");
  }
  if (exists(directory)) {
    throw new Error(`Isolated output already exists: ${requested}`);
  }
  return directory;
}

export function planBuildOutput({
  mode = "build",
  projectRoot: root,
  environment = process.env,
  exists = pathEntryExists,
}) {
  const requested = environment[isolatedOutputVariable];
  const allowOutRegeneration = environment[replaceOutputVariable] === "1";

  if (mode === "tauri") {
    if (requested !== undefined) {
      throw new Error("Tauri builds cannot use an isolated export; Tauri embeds ui/out.");
    }
    return { kind: "tauri" };
  }

  if (mode !== "build" && mode !== "isolated") {
    throw new Error(`Unknown build mode: ${mode}`);
  }

  if (requested !== undefined) {
    if (allowOutRegeneration) {
      throw new Error("Isolated output and ui/out regeneration cannot be combined.");
    }
    const directory = freshIsolatedDirectory(root, requested, exists);
    return { kind: "isolated", directory };
  }

  if (mode === "isolated") {
    throw new Error(`${isolatedOutputVariable} is required for an isolated build.`);
  }
  if (!allowOutRegeneration) {
    throw new Error(
      `Set ${isolatedOutputVariable} to a fresh isolated destination, or explicitly authorize ui/out regeneration with ${replaceOutputVariable}=1.`,
    );
  }

  const directory = resolve(root, "out");
  if (relative(root, directory).replaceAll("\\", "/") !== "out") {
    throw new Error("The production export path is not the expected project-local ui/out directory.");
  }
  return { kind: "replace-out", directory };
}

export function resolveNextBuildOutput({
  phase,
  productionBuildPhase = "phase-production-build",
  developmentServerPhase = "phase-development-server",
  command = process.argv[2],
  projectRoot: root = projectRoot,
  environment = process.env,
  exists = pathEntryExists,
} = {}) {
  if (phase === developmentServerPhase) return { kind: "non-build" };
  if (phase !== productionBuildPhase) {
    throw new Error(`Unrecognized Next.js config phase; refusing export output: ${String(phase)}`);
  }
  if (command === "typegen") return { kind: "typegen" };

  const approved = environment[nextBuildApprovalVariable];
  const requested = environment[isolatedOutputVariable];
  const allowOutRegeneration = environment[replaceOutputVariable] === "1";

  if (approved === "isolated"
    && requested !== undefined
    && !allowOutRegeneration) {
    freshIsolatedDirectory(root, requested, exists);
    return { kind: "isolated", distDir: requested };
  }

  if (approved === "replace-out" && requested === undefined && allowOutRegeneration) {
    return { kind: "replace-out" };
  }

  throw new Error(
    `Next.js build must run through the checked build wrapper; ${nextBuildApprovalVariable} is missing or inconsistent.`,
  );
}

export function nextExportConfigForMode(mode) {
  return mode === "typegen" ? {} : { output: "export" };
}

function prepareBuild(mode) {
  const plan = planBuildOutput({ mode, projectRoot, environment: process.env });
  if (plan.kind === "tauri") {
    process.stdout.write("Tauri build mode verified; its frontend source remains ui/out.\n");
    return plan;
  }
  if (plan.kind === "isolated") {
    process.stdout.write(`Using fresh isolated Next.js output: ${plan.directory}\n`);
    return plan;
  }

  if (plan.directory !== resolve(projectRoot, "out")) {
    throw new Error("Refusing to clear an unexpected output directory.");
  }
  try {
    const current = lstatSync(plan.directory);
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new Error("ui/out must be a regular directory before authorized replacement.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  rmSync(plan.directory, { recursive: true, force: true });
  process.stdout.write(`Cleared ui/out under explicit ${replaceOutputVariable}=1 authorization.\n`);
  return plan;
}

function runBuild(mode) {
  const plan = prepareBuild(mode);
  if (plan.kind === "tauri") throw new Error("Tauri preflight cannot invoke Next.js build.");

  const result = spawnSync(
    process.execPath,
    [join(projectRoot, "node_modules", "next", "dist", "bin", "next"), "build"],
    {
      cwd: projectRoot,
      env: { ...process.env, [nextBuildApprovalVariable]: plan.kind },
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function runBuildPolicyCli() {
  const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
  if (invokedPath !== fileURLToPath(import.meta.url)) return;

  const arguments_ = process.argv.slice(2);
  const run = arguments_.includes("--run");
  const writeCandidateManifest = arguments_.includes("--write-candidate-manifest");
  if (run && writeCandidateManifest) throw new Error("Candidate manifest generation cannot be combined with --run.");
  const modeArguments = arguments_.filter((argument) => argument !== "--run" && argument !== "--write-candidate-manifest");
  if (modeArguments.length > 1) throw new Error(`Unknown build guard arguments: ${modeArguments.join(" ")}`);
  const argument = modeArguments[0];
  const mode = argument === undefined
    ? "build"
    : argument === "--isolated"
      ? "isolated"
      : argument === "--tauri"
        ? "tauri"
        : argument === "--tauri-isolated"
          ? "tauri-isolated"
        : undefined;
  if (mode === undefined) throw new Error(`Unknown build guard argument: ${argument}`);
  if (writeCandidateManifest && mode !== "tauri-isolated") {
    throw new Error("Candidate manifest generation is available only for the isolated Tauri candidate workflow.");
  }
  if (mode === "tauri-isolated") {
    const { inspectTauriBuildPlan, runTauriIsolatedBuild, writeCandidateManifestFile } = await import("./tauri-isolated-build.mjs");
    const workspaceRoot = resolve(projectRoot, "../../..");
    if (writeCandidateManifest) {
      const candidate = writeCandidateManifestFile(workspaceRoot, process.env);
      process.stdout.write(`Candidate manifest: ${candidate.path}\n`);
      process.stdout.write(`Candidate manifest SHA-256: ${candidate.sha256}\n`);
      process.stdout.write(`Base revision: ${candidate.manifest.baseRevision}\n`);
      process.stdout.write(`Changed paths: ${candidate.manifest.changes.length}\n`);
      process.stdout.write(`Resulting source fingerprint: ${candidate.manifest.resultingSourceFingerprint.sha256}\n`);
      process.stdout.write("Manifest generated only; an independent review of this exact digest is required before building.\n");
    } else if (run) {
      await runTauriIsolatedBuild({ workspaceRoot, environment: process.env });
    } else {
      const plan = inspectTauriBuildPlan({ workspaceRoot, environment: process.env });
      process.stdout.write(`Using existing isolated frontend export: ${plan.frontendExport}\n`);
      process.stdout.write(`Next Build ID: ${plan.expectedBuildId}\n`);
      process.stdout.write(`Frontend manifest SHA-256: ${plan.frontendManifest.sha256}\n`);
      process.stdout.write(`Candidate manifest SHA-256: ${plan.candidate.sha256}\n`);
      process.stdout.write(`Candidate base revision: ${plan.candidate.manifest.baseRevision}\n`);
      process.stdout.write(`Source candidate fingerprint SHA-256: ${plan.sourceManifest.sha256}\n`);
      process.stdout.write(`Fresh Tauri build destination: ${plan.buildRoot}\n`);
      process.stdout.write("No output directories were created or replaced.\n");
    }
  } else if (run) {
    if (mode === "tauri") throw new Error("Tauri preflight cannot run with --run.");
    runBuild(mode);
  } else {
    prepareBuild(mode);
  }
}

void runBuildPolicyCli().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
