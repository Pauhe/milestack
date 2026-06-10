import { keccak256, stringToHex } from "viem";

// SR-15: hashes must be computed over a canonical JSON form so producer (web)
// and verifier (backend) agree byte-for-byte. Object keys are sorted
// recursively; array order is semantic and preserved.
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonicalize((value as Record<string, unknown>)[k])])
    );
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function hashJson(value: unknown): `0x${string}` {
  return keccak256(stringToHex(canonicalJsonStringify(value)));
}
