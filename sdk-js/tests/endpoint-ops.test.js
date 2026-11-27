import { describe, expect, it, vi } from "vitest";
import { Apidly } from "../src/index.js";

/** A fetch stub that records each call and answers `body`. */
function make(/** @type {unknown} */ body = {}) {
  const calls = /** @type {any[]} */ ([]);
  const fetch = vi.fn(
    async (/** @type {any} */ url, /** @type {any} */ init) => {
      calls.push({
        method: init.method,
        url: new URL(String(url)),
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(body), { status: 200 });
    }
  );
  const c = new Apidly({
    apiKey: "apc_live_x",
    baseUrl: "https://t.test/api/v1/",
    fetch: /** @type {typeof globalThis.fetch} */ (
      /** @type {unknown} */ (fetch)
    ),
  });
  return { c, calls };
}

describe("endpoint metrics, logs, presets and releases", () => {
  it("asks for a metrics window", async () => {
    const { c, calls } = make({ points: [], summary: {} });
    await c.endpoints.metrics("epn_1", { window: "1h" });
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.pathname).toBe("/api/v1/endpoints/epn_1/metrics");
    expect(calls[0].url.searchParams.get("window")).toBe("1h");
  });

  it("reads one worker's log and a job's worker log", async () => {
    const { c, calls } = make({ workers: [], skipped: 0 });
    await c.endpoints.logs("epn_1", { tail: 20, worker: "ins_9" });
    expect(calls[0].url.searchParams.get("worker")).toBe("ins_9");
    await c.endpoints.jobLogs("epn_1", "job_7", { tail: 50 });
    expect(calls[1].url.pathname).toBe(
      "/api/v1/endpoints/epn_1/jobs/job_7/logs"
    );
    expect(calls[1].url.searchParams.get("tail")).toBe("50");
  });

  it("lists and applies presets", async () => {
    const { c, calls } = make({ presets: [] });
    await c.endpoints.presets("epn_1");
    await c.endpoints.applyPreset("epn_1", "burst");
    expect(calls[0].url.pathname).toBe("/api/v1/endpoints/epn_1/presets");
    expect(calls[1].method).toBe("POST");
    expect(calls[1].body).toEqual({ preset: "burst" });
  });

  it("lists releases and restores one by number", async () => {
    const { c, calls } = make({ releases: [], hasMore: false });
    await c.endpoints.releases("epn_1", { limit: 5 });
    expect(calls[0].url.searchParams.get("limit")).toBe("5");
    await c.endpoints.restoreRelease("epn_1", 3);
    expect(calls[1].method).toBe("POST");
    expect(calls[1].url.pathname).toBe(
      "/api/v1/endpoints/epn_1/releases/3/restore"
    );
  });
});
