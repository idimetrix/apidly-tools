import { afterEach, describe, expect, it, vi } from "vitest";
import { Apidly, ConflictError, RateLimitError } from "../src/index.js";

/**
 * A fetch stub that records each call and answers from a list (the last answer repeats).
 * @param {Array<{ status?: number, body?: unknown, headers?: Record<string, string> }>} answers
 */
function make(answers = [{ body: {} }], /** @type {any} */ o = {}) {
  const calls = /** @type {any[]} */ ([]);
  const sleeps = /** @type {number[]} */ ([]);
  const list = [...answers];
  const fetch = vi.fn(
    async (/** @type {any} */ url, /** @type {any} */ init) => {
      calls.push({
        method: init.method,
        url: new URL(String(url)),
        body: init.body ? JSON.parse(init.body) : undefined,
        headers: init.headers,
      });
      const r = list.length > 1 ? list.shift() : list[0];
      return new Response(JSON.stringify(r?.body ?? {}), {
        status: r?.status ?? 200,
        headers: r?.headers,
      });
    }
  );
  const c = new Apidly({
    apiKey: "apc_live_x",
    baseUrl: "https://t.test/api/v1/",
    fetch: /** @type {typeof globalThis.fetch} */ (
      /** @type {unknown} */ (fetch)
    ),
    sleep: async (/** @type {number} */ ms) => {
      sleeps.push(ms);
    },
    ...o,
  });
  return { c, calls, sleeps };
}

const job = (/** @type {string} */ status) => ({
  body: { job: { id: "job_1", status } },
});
const waits = (/** @type {any[]} */ calls) =>
  calls.map((x) => x.url.searchParams.get("waitSeconds"));

afterEach(() => {
  vi.useRealTimers();
});

describe("getJob and waitJob", () => {
  it("reads without a query unless waitSeconds is set", async () => {
    const { c, calls } = make();
    await c.endpoints.getJob("ep_1", "job_1");
    await c.endpoints.getJob("ep_1", "job_1", { waitSeconds: 30 });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "GET /api/v1/endpoints/ep_1/jobs/job_1",
      "GET /api/v1/endpoints/ep_1/jobs/job_1",
    ]);
    expect(calls[0].url.search).toBe("");
    expect(waits(calls)).toEqual([null, "30"]);
  });

  it("resolves as soon as the job has ended", async () => {
    for (const end of ["succeeded", "failed", "cancelled", "expired"]) {
      const { c, calls } = make([job("queued"), job("running"), job(end)]);
      const res = await c.endpoints.waitJob("ep_1", "job_1");
      expect(res.job.status).toBe(end);
      expect(waits(calls)).toEqual(["60", "60", "60"]);
    }
  });

  it("gives up at timeoutSeconds and resolves with the job as it is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const { c, calls } = make([job("running")]);
    // Each look moves the clock on by 60 s, as a real held read would.
    const fetch = /** @type {any} */ (c.fetch);
    c.fetch = async (/** @type {any} */ u, /** @type {any} */ i) => {
      const r = await fetch(u, i);
      vi.setSystemTime(Date.now() + 60_000);
      return r;
    };
    const res = await c.endpoints.waitJob("ep_1", "job_1", {
      timeoutSeconds: 90,
    });
    expect(res.job.status).toBe("running");
    expect(waits(calls)).toEqual(["60", "30"]);
  });

  it("looks once when the timeout is spent", async () => {
    const { c, calls } = make([job("queued")]);
    const res = await c.endpoints.waitJob("ep_1", "job_1", {
      timeoutSeconds: 0,
    });
    expect(res.job.status).toBe("queued");
    expect(waits(calls)).toEqual(["1"]);
  });

  it("backs off on busy answers during the wait, then carries on", async () => {
    const { c, calls, sleeps } = make([
      {
        status: 429,
        body: { error: { code: "rate_limited", message: "slow" } },
        headers: { "retry-after": "3" },
      },
      {
        status: 503,
        body: { error: { code: "unavailable", message: "busy" } },
      },
      job("succeeded"),
    ]);
    const res = await c.endpoints.waitJob("ep_1", "job_1");
    expect(res.job.status).toBe("succeeded");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([3000, 1000]);
  });

  it("raises a rate limit that outlasts the retries", async () => {
    const { c, calls } = make([
      {
        status: 429,
        body: { error: { code: "rate_limited", message: "slow" } },
        headers: { "retry-after": "1" },
      },
    ]);
    await expect(c.endpoints.waitJob("ep_1", "job_1")).rejects.toBeInstanceOf(
      RateLimitError
    );
    expect(calls).toHaveLength(3);
  });
});

describe("waitJob against a server that does not hold the read", () => {
  /**
   * A clock that only moves when the client sleeps (an old server answers at once, ignoring `waitSeconds`).
   * @param {any[]} answers
   */
  function clocked(answers) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const sleeps = /** @type {number[]} */ ([]);
    const { c, calls } = make(answers, {
      sleep: async (/** @type {number} */ ms) => {
        sleeps.push(ms);
        vi.setSystemTime(Date.now() + ms);
      },
    });
    return { c, calls, sleeps };
  }

  it("pauses at least 1 s between looks, doubling to at most 10 s", async () => {
    const { c, calls, sleeps } = clocked([
      ...Array.from({ length: 7 }, () => job("running")),
      job("succeeded"),
    ]);
    const res = await c.endpoints.waitJob("ep_1", "job_1");
    expect(res.job.status).toBe("succeeded");
    expect(calls).toHaveLength(8);
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
  });

  it("is bounded by timeoutSeconds: about one look per 10 s, not a tight loop", async () => {
    const { c, calls, sleeps } = clocked([job("queued")]);
    const res = await c.endpoints.waitJob("ep_1", "job_1", {
      timeoutSeconds: 180,
    });
    expect(res.job.status).toBe("queued");
    // 1+2+4+8 s, then 10 s pauses until 60 s or less are left (one last look).
    expect(calls.length).toBeLessThanOrEqual(16);
    expect(sleeps.every((ms) => ms >= 1000 && ms <= 10_000)).toBe(true);
    expect(Date.now()).toBeGreaterThanOrEqual(120_000);
  });

  it("no pause when the server held the read, and the pause starts again at 1 s after one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const sleeps = /** @type {number[]} */ ([]);
    const { c, calls } = make(
      [job("running"), job("running"), job("running"), job("succeeded")],
      {
        sleep: async (/** @type {number} */ ms) => {
          sleeps.push(ms);
          vi.setSystemTime(Date.now() + ms);
        },
      }
    );
    // Looks 1 and 3 answer at once; look 2 is held for the 60 s it asked for.
    const fetch = /** @type {any} */ (c.fetch);
    let n = 0;
    c.fetch = async (/** @type {any} */ u, /** @type {any} */ i) => {
      const r = await fetch(u, i);
      n++;
      if (n === 2) {
        vi.setSystemTime(Date.now() + 60_000);
      }
      return r;
    };
    const res = await c.endpoints.waitJob("ep_1", "job_1");
    expect(res.job.status).toBe("succeeded");
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([1000, 1000]);
  });
});

describe("createJob idempotency", () => {
  it("sends a random Idempotency-Key per submit unless one is given", async () => {
    const { c, calls } = make([
      { status: 201, body: { job: { id: "job_1" } } },
    ]);
    await c.endpoints.createJob("ep_1", { path: "/run", input: { x: 1 } });
    await c.endpoints.createJob("ep_1", { path: "/run", input: { x: 1 } });
    await c.endpoints.createJob(
      "ep_1",
      { path: "/run", input: {} },
      { idempotencyKey: "job-k-1" }
    );
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual(
      new Array(3).fill("POST /api/v1/endpoints/ep_1/jobs")
    );
    const keys = calls.map((x) => x.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe("job-k-1");
    expect(calls[0].body).toEqual({ path: "/run", input: { x: 1 } });
  });
});

describe("retryJob, purgeJobs and health", () => {
  it("retries with a random Idempotency-Key unless one is given", async () => {
    const { c, calls } = make([
      { status: 201, body: { job: { id: "job_2", retryOf: "job_1" } } },
    ]);
    const res = await c.endpoints.retryJob("ep_1", "job_1");
    await c.endpoints.retryJob("ep_1", "job_1", { priority: 5 });
    await c.endpoints.retryJob(
      "ep_1",
      "job_1",
      { queueTtlSeconds: 120, resultTtlSeconds: 600 },
      { idempotencyKey: "k-1" }
    );
    expect(res.job.retryOf).toBe("job_1");
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual(
      new Array(3).fill("POST /api/v1/endpoints/ep_1/jobs/job_1/retry")
    );
    expect(calls.map((x) => x.body)).toEqual([
      {},
      { priority: 5 },
      { queueTtlSeconds: 120, resultTtlSeconds: 600 },
    ]);
    const keys = calls.map((x) => x.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe("k-1");
  });

  it("reuses the key when a retry is itself retried", async () => {
    const { c, calls, sleeps } = make([
      {
        status: 503,
        body: { error: { code: "unavailable", message: "busy" } },
      },
      { status: 201, body: { job: {} } },
    ]);
    await c.endpoints.retryJob("ep_1", "job_1", {}, { idempotencyKey: "k-2" });
    expect(calls.map((x) => x.headers["idempotency-key"])).toEqual([
      "k-2",
      "k-2",
    ]);
    expect(sleeps).toEqual([500]);
  });

  it("job_request_gone is a conflict", async () => {
    const { c } = make([
      {
        status: 409,
        body: { error: { code: "job_request_gone", message: "gone" } },
      },
    ]);
    const err = await c.endpoints.retryJob("ep_1", "job_1").catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe("job_request_gone");
  });

  it("purges with the given body and does not retry", async () => {
    const { c, calls } = make([{ body: { count: 3, dryRun: true } }]);
    const res = await c.endpoints.purgeJobs("ep_1", { dryRun: true });
    await c.endpoints.purgeJobs("ep_1", { olderThanSeconds: 300 });
    await c.endpoints.purgeJobs("ep_1");
    expect(res).toEqual({ count: 3, dryRun: true });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual(
      new Array(3).fill("POST /api/v1/endpoints/ep_1/jobs/purge")
    );
    expect(calls.map((x) => x.body)).toEqual([
      { dryRun: true },
      { olderThanSeconds: 300 },
      {},
    ]);
    const busy = make([
      {
        status: 503,
        body: { error: { code: "unavailable", message: "busy" } },
      },
    ]);
    await expect(busy.c.endpoints.purgeJobs("ep_1")).rejects.toThrow();
    expect(busy.calls).toHaveLength(1);
  });

  it("health is a GET", async () => {
    const body = { health: { status: "ok", reasons: [] } };
    const { c, calls } = make([{ body }]);
    expect(await c.endpoints.health("ep_1")).toEqual(body);
    expect(`${calls[0].method} ${calls[0].url.pathname}`).toBe(
      "GET /api/v1/endpoints/ep_1/health"
    );
  });
});
