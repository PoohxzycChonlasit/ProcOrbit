const FILETIME_U64_MAX = "18446744073709551615";

export function canonicalFiletimeTicks(value: unknown): string | null {
  if (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value)) return null;
  if (value.length > FILETIME_U64_MAX.length ||
      (value.length === FILETIME_U64_MAX.length && value > FILETIME_U64_MAX)) {
    return null;
  }
  return value;
}

export function verifiedFiletimeTicks(identityVerified: unknown, value: unknown): string | null {
  return identityVerified === true ? canonicalFiletimeTicks(value) : null;
}
