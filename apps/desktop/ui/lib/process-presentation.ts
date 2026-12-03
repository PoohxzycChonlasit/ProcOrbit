import type { ProcessDto } from "./tauri/process-snapshot";
import { verifiedFiletimeTicks } from "./process-identity.ts";

function validFiletimeTicks(process: ProcessDto): string | null {
  return verifiedFiletimeTicks(process.identityVerified, process.startedAtFiletimeTicks);
}

function compareDecimalStrings(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function hasVerifiedLifetimeIdentity(process: ProcessDto): boolean {
  return validFiletimeTicks(process) !== null;
}

export function processIdentityKey(process: ProcessDto, snapshotToken: number): string {
  const ticks = validFiletimeTicks(process);
  return ticks === null
    ? `pid:${process.pid}:unverified-snapshot:${snapshotToken}`
    : `pid:${process.pid}:filetime:${ticks}`;
}

export function resourceAggregateRequestKey(
  process: ProcessDto | null,
  snapshotSequence: number,
): string | null {
  if (process === null) return null;
  return JSON.stringify([
    processIdentityKey(process, snapshotSequence),
    snapshotSequence,
    process.observedInSnapshot,
  ]);
}

export function selectResourceAggregateState<State>(
  cachedKey: string | null,
  requestedKey: string | null,
  cachedState: State,
  fallbackState: State,
): State {
  return cachedKey === requestedKey ? cachedState : fallbackState;
}

export function compareProcessIdentity(left: ProcessDto, right: ProcessDto): number {
  const leftTicks = validFiletimeTicks(left);
  const rightTicks = validFiletimeTicks(right);
  if (leftTicks !== null && rightTicks !== null) return compareDecimalStrings(leftTicks, rightTicks);
  if (leftTicks !== null) return -1;
  if (rightTicks !== null) return 1;
  return 0;
}

export function observationText(observedInSnapshot: boolean): string {
  return observedInSnapshot ? "Observed in snapshot" : "Retained · stale";
}
