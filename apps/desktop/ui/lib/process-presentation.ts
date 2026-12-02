import type { ProcessDto } from "./tauri/process-snapshot";

const U64_MAX = "18446744073709551615";

function validFiletimeTicks(process: ProcessDto): string | null {
  const ticks = process.startedAtFiletimeTicks;
  if (!process.identityVerified || typeof ticks !== "string" || !/^[1-9]\d{0,19}$/.test(ticks)) {
    return null;
  }
  if (ticks.length > U64_MAX.length || (ticks.length === U64_MAX.length && ticks > U64_MAX)) {
    return null;
  }
  return ticks;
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
