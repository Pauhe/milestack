import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchBackendJson } from "@/lib/backend";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("fetchBackendJson", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns parsed JSON on success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ ok: true }))
    );

    await expect(fetchBackendJson<{ ok: boolean }>("/health")).resolves.toEqual({ ok: true });
  });

  it("retries once when the first attempt fails at the network level", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchBackendJson<{ ok: boolean }>("/health")).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws the network error when both attempts fail", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchBackendJson("/health")).rejects.toThrow("fetch failed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry on HTTP errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchBackendJson("/health")).rejects.toThrow("status 500");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry on timeout", async () => {
    const timeoutError = new DOMException("The operation timed out.", "TimeoutError");
    const fetchMock = vi.fn().mockRejectedValue(timeoutError);
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchBackendJson("/health")).rejects.toThrow("timed out");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
