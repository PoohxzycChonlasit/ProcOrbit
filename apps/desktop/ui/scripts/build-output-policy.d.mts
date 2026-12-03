export const isolatedOutputVariable: string;
export const replaceOutputVariable: string;
export const nextBuildApprovalVariable: string;

export function planBuildOutput(options?: {
  mode?: "build" | "isolated" | "tauri";
  projectRoot?: string;
  environment?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
}):
  | { kind: "isolated" | "replace-out"; directory: string }
  | { kind: "tauri" };

export function resolveNextBuildOutput(options?: {
  phase?: string;
  productionBuildPhase?: string;
  developmentServerPhase?: string;
  command?: string;
  projectRoot?: string;
  environment?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
}):
  | { kind: "isolated"; distDir: string }
  | { kind: "replace-out" }
  | { kind: "typegen" }
  | { kind: "non-build" };

export function nextExportConfigForMode(
  mode: "isolated" | "replace-out" | "typegen" | "non-build",
): {} | { output: "export" };
