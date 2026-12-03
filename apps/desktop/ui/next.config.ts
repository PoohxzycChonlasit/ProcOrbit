import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import {
  nextExportConfigForMode,
  resolveNextBuildOutput,
} from "./scripts/build-output-policy.mjs";

const buildInputs = [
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

async function filesUnder(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? filesUnder(child) : [child];
  }));
  return files.flat();
}

async function generateBuildId(): Promise<string> {
  const root = process.cwd();
  const paths = (await Promise.all(buildInputs.map(async (input) => {
    try {
      return await filesUnder(join(root, input));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOTDIR") {
        return [join(root, input)];
      }
      throw error;
    }
  }))).flat().sort();
  const hash = createHash("sha256");

  for (const path of paths) {
    hash.update(relative(root, path).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(await readFile(path));
    hash.update("\0");
  }

  return `procorbit-${hash.digest("hex").slice(0, 20)}`;
}

const nextConfig = (phase: string): NextConfig => {
  const buildOutput = resolveNextBuildOutput({
    phase,
    productionBuildPhase: PHASE_PRODUCTION_BUILD,
    developmentServerPhase: PHASE_DEVELOPMENT_SERVER,
  });

  return {
    ...(buildOutput.kind === "isolated" ? { distDir: buildOutput.distDir } : {}),
    ...nextExportConfigForMode(buildOutput.kind),
    poweredByHeader: false,
    reactStrictMode: true,
    generateBuildId,
  };
};

export default nextConfig;
