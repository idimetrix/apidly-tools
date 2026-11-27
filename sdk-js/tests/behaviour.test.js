// Transport behaviour against a real local HTTP server: retries, retry-after, idempotency keys, timeouts, cut answers,
// pagination, errors and secrets. Nothing leaves 127.0.0.1.
import { createServer } from "node:http";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { retryAfterSeconds } from "../src/errors.js";
import {
  Apidly,
  ApidlyError,
  ConnectionError,
  NotFoundError,
  RateLimitError,
  ServerError,
} from "../src/index.js";

/** @typedef {{ method: string, url: string, headers: import("node:http").IncomingHttpHeaders, body: string }} Seen */
/** @typedef {(req: Seen, res: import("node:http").ServerResponse) => void} Handler */

/** @type {Handler[]} */
let answers = [];
/** @type {Seen[]} */
let seen = [];
/** @type {import("node:http").Server} */
let server;
let base = "";

/** Answers in order; the last one repeats. @param {...Handler} hs */
function answer(...hs) {
  answers = hs;
  seen = [];
}
/** @param {number} status @param {unknown} body @param {Record<string, string>} [headers] @returns {Handler} */
const json =
  (status, body, headers = {}) =>
  (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const r = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      seen.push(r);
      const h = answers.length > 1 ? answers.shift() : answers[0];
      h?.(r, res);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
  base = `http://127.0.0.1:${addr.port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(() => r(undefined)));
});

/** @param {Partial<import("../src/types.js").ClientOptions>} [o] */
function client(o = {}) {
  const sleep = vi.fn(async (/** @type {number} */ _ms) => undefined);
  return {
    apidly: new Apidly({
      apiKey: "ak_live_SECRET123",
      baseUrl: base,
      sleep,
      ...o,
    }),
    sleep,
  };
}

describe("retries", () => {
  it("retries a GET on 503 and 429, waiting as long as retry-after says", async () => {
    answer(
      json(503, { error: { code: "no_capacity", message: "busy" } }),
      json(
        429,
        { error: { code: "rate_limited", message: "slow" } },
        { "retry-after": "2" }
      ),
      json(200, { plans: [], nextCursor: null })
    );
    const { apidly, sleep } = client();
    expect(await apidly.plans.list()).toEqual({ plans: [], nextCursor: null });
    expect(seen).toHaveLength(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 2000]);
  });

  it("reuses one Idempotency-Key on every attempt of a create", async () => {
    answer(
      json(502, {}),
      json(504, {}),
      json(200, { deployment: { id: "dep_1" }, server: null })
    );
    const { apidly } = client();
    await apidly.servers.create({
      planId: "p",
      templateId: "t",
      label: "l",
      diskGb: 20,
    });
    const keys = seen.map((s) => s.headers["idempotency-key"]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("does not retry a bare POST action", async () => {
    answer(json(503, { error: { code: "no_capacity", message: "busy" } }));
    const { apidly } = client();
    await expect(apidly.servers.start("srv_1")).rejects.toBeInstanceOf(
      ServerError
    );
    expect(seen).toHaveLength(1);
  });

  it("returns a retry-after longer than 30 s to the caller instead of retrying early", async () => {
    answer(
      json(
        429,
        { error: { code: "rate_limited", message: "slow" } },
        { "retry-after": "60" }
      )
    );
    const { apidly, sleep } = client();
    const err = await apidly.plans.list().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfter).toBe(60);
    expect(seen).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reads retry-after as an HTTP date", () => {
    const now = Date.parse("2026-11-23T10:00:00Z");
    expect(retryAfterSeconds("Mon, 23 Nov 2026 10:00:05 GMT", now)).toBe(5);
    expect(retryAfterSeconds("Mon, 23 Nov 2026 09:00:00 GMT", now)).toBeNull();
    expect(retryAfterSeconds("3", now)).toBe(3);
    expect(retryAfterSeconds("0", now)).toBeNull();
    expect(retryAfterSeconds("soon", now)).toBeNull();
    expect(retryAfterSeconds(null, now)).toBeNull();
  });
});

describe("timeouts and cut answers", () => {
  it("times out each attempt, retries a GET, then throws ConnectionError", async () => {
    answer(() => undefined); // never answers
    const { apidly, sleep } = client({ timeoutMs: 50, maxRetries: 1 });
    const err = await apidly.gpus.list().catch((e) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(seen).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("treats an answer cut in the middle of the body as a connection error and retries", async () => {
    answer(
      (_req, res) => {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": "100",
        });
        res.write('{"gpus": [');
        setTimeout(() => res.socket?.destroy(), 5);
      },
      json(200, { gpus: [], nextCursor: null })
    );
    const { apidly } = client();
    expect(await apidly.gpus.list()).toEqual({ gpus: [], nextCursor: null });
    expect(seen).toHaveLength(2);
  });

  it("a caller's abort signal stops the call without retrying", async () => {
    const ctl = new AbortController();
    // Aborted once the server holds the request (never answered), not after a wall-clock delay: under load a 20 ms
    // timer could fire before the request was sent, and the "exactly one request" check then saw none.
    answer(() => ctl.abort());
    const { apidly } = client();
    await expect(
      apidly.gpus.list({}, { signal: ctl.signal })
    ).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it("works on a runtime without AbortSignal.any, AbortSignal.timeout or crypto.randomUUID", async () => {
    const S = /** @type {any} */ (AbortSignal);
    const any = S.any;
    const timeout = S.timeout;
    S.any = undefined;
    S.timeout = undefined;
    vi.stubGlobal("crypto", undefined);
    try {
      answer(
        () => undefined,
        json(200, { deployment: { id: "dep_1" }, server: null })
      );
      const { apidly } = client({ timeoutMs: 50 });
      await apidly.servers.create({
        planId: "p",
        templateId: "t",
        label: "l",
        diskGb: 20,
      });
      expect(seen).toHaveLength(2);
      const key = String(seen[0]?.headers["idempotency-key"]);
      expect(key).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(seen[1]?.headers["idempotency-key"]).toBe(key);
    } finally {
      S.any = any;
      S.timeout = timeout;
      vi.unstubAllGlobals();
    }
  });

  it("calls fetch unbound, as a browser's or a worker's fetch requires", async () => {
    answer(json(200, { gpus: [], nextCursor: null }));
    /** @type {unknown[]} */
    const thisValues = [];
    const strictFetch = /** @type {typeof fetch} */ (
      /** @this {unknown} */
      function (/** @type {any} */ url, /** @type {any} */ init) {
        thisValues.push(this);
        return fetch(url, init);
      }
    );
    const { apidly } = client({ fetch: strictFetch });
    await apidly.gpus.list();
    expect(thisValues).toEqual([undefined]);
  });
});

describe("pagination", () => {
  it("iter walks every page and stops on a repeated cursor", async () => {
    answer(
      json(200, { gpus: [{ gpuModel: "A" }], nextCursor: "c1" }),
      json(200, { gpus: [{ gpuModel: "B" }], nextCursor: null })
    );
    const { apidly } = client();
    const out = [];
    for await (const g of apidly.gpus.iter({ limit: 1 })) {
      out.push(g.gpuModel);
    }
    expect(out).toEqual(["A", "B"]);
    expect(new URL(seen[1]?.url ?? "", base).searchParams.get("cursor")).toBe(
      "c1"
    );

    answer(json(200, { gpus: [{ gpuModel: "A" }], nextCursor: "same" }));
    const loop = async () => {
      for await (const _ of apidly.gpus.iter()) {
        // drain
      }
    };
    await expect(loop()).rejects.toBeInstanceOf(ApidlyError);
    expect(seen).toHaveLength(2);
  });
});

describe("errors and secrets", () => {
  it("errors carry status, code and request id, and never the key", async () => {
    answer(
      json(
        404,
        { error: { code: "not_found", message: "No such server." } },
        { "x-request-id": "req_9" }
      )
    );
    const { apidly } = client();
    const err = await apidly.servers.get("srv_x").catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect([err.status, err.code, err.requestId]).toEqual([
      404,
      "not_found",
      "req_9",
    ]);
    expect(seen[0]?.headers.authorization).toBe("Bearer ak_live_SECRET123");
    for (const text of [
      String(err),
      err.stack,
      inspect(err),
      JSON.stringify(err),
    ]) {
      expect(text).not.toContain("SECRET123");
    }
  });

  it("a logged or serialised client does not show the key, which stays readable", () => {
    const { apidly } = client();
    expect(apidly.apiKey).toBe("ak_live_SECRET123");
    expect(inspect(apidly, { depth: 1 })).not.toContain("SECRET123");
    expect(JSON.stringify(apidly)).not.toContain("SECRET123");
    expect(Object.keys(apidly)).not.toContain("apiKey");
  });

  it("a connection error names the address, not the key", async () => {
    const { apidly } = client({ baseUrl: "http://127.0.0.1:9", maxRetries: 0 });
    const err = await apidly.me().catch((e) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.message).toContain("127.0.0.1:9");
    expect(inspect(err)).not.toContain("SECRET123");
  });
});
