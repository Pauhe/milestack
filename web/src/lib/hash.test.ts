import { describe, expect, it } from "vitest";

import { canonicalJsonStringify, hashJson } from "@/lib/hash";

describe("canonical JSON hashing (SR-15)", () => {
  it("produces identical hashes for payloads with reordered keys", () => {
    const a = { title: "Deal", amount: "1000000", seller: "0xabc" };
    const b = { seller: "0xabc", amount: "1000000", title: "Deal" };

    expect(hashJson(a)).toBe(hashJson(b));
    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
  });

  it("sorts keys recursively in nested objects", () => {
    const a = { outer: { zeta: 1, alpha: { b: 2, a: 1 } }, first: true };
    const b = { first: true, outer: { alpha: { a: 1, b: 2 }, zeta: 1 } };

    expect(canonicalJsonStringify(a)).toBe('{"first":true,"outer":{"alpha":{"a":1,"b":2},"zeta":1}}');
    expect(hashJson(a)).toBe(hashJson(b));
  });

  it("preserves array order (different order means different hash)", () => {
    const a = { milestones: ["design", "build", "ship"] };
    const b = { milestones: ["build", "design", "ship"] };

    expect(canonicalJsonStringify(a)).toBe('{"milestones":["design","build","ship"]}');
    expect(hashJson(a)).not.toBe(hashJson(b));
  });

  it("canonicalizes objects inside arrays without reordering the array", () => {
    const a = { items: [{ b: 1, a: 2 }, { d: 3, c: 4 }] };
    const b = { items: [{ a: 2, b: 1 }, { c: 4, d: 3 }] };

    expect(canonicalJsonStringify(a)).toBe('{"items":[{"a":2,"b":1},{"c":4,"d":3}]}');
    expect(hashJson(a)).toBe(hashJson(b));
  });

  it("returns a 32-byte hex hash", () => {
    expect(hashJson({ any: "payload" })).toMatch(/^0x[a-f0-9]{64}$/);
  });
});
