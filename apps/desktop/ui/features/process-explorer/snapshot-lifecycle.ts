import type { ProcessSnapshotDto } from "../../lib/tauri/process-snapshot";

export type SnapshotLoadStatus = "loading" | "refreshing" | "ready" | "error";
export type SnapshotLoadError = "initial" | "refresh" | null;

export interface SnapshotLifecycleState {
  readonly snapshot: ProcessSnapshotDto | null;
  readonly status: SnapshotLoadStatus;
  readonly error: SnapshotLoadError;
  readonly latestRequestId: number;
}

export type SnapshotLifecycleAction =
  | { readonly type: "started"; readonly requestId: number }
  | { readonly type: "succeeded"; readonly requestId: number; readonly snapshot: ProcessSnapshotDto }
  | { readonly type: "failed"; readonly requestId: number };

export const initialSnapshotLifecycleState: SnapshotLifecycleState = {
  snapshot: null,
  status: "loading",
  error: null,
  latestRequestId: 0,
};

export function reduceSnapshotLifecycle(
  state: SnapshotLifecycleState,
  action: SnapshotLifecycleAction,
): SnapshotLifecycleState {
  if (action.type === "started") {
    if (action.requestId <= state.latestRequestId) return state;
    return {
      ...state,
      status: state.snapshot ? "refreshing" : "loading",
      error: null,
      latestRequestId: action.requestId,
    };
  }

  if (action.requestId !== state.latestRequestId) return state;

  if (action.type === "succeeded") {
    return {
      ...state,
      snapshot: action.snapshot,
      status: "ready",
      error: null,
    };
  }

  return {
    ...state,
    status: state.snapshot ? "ready" : "error",
    error: state.snapshot ? "refresh" : "initial",
  };
}
