import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  Apidly,
  ApiError,
  AuthenticationError,
  ConflictError,
  ConnectionError,
  InsufficientBalanceError,
  NotFoundError,
  OPERATIONS,
  PermissionError,
  RateLimitError,
  ServerError,
  ValidationError,
  verifyWebhook,
} from "../src/index.js";
import snapshot from "./openapi.snapshot.json" with { type: "json" };

const spec = /** @type {{ paths: Record<string, Record<string, unknown>> }} */ (
  /** @type {unknown} */ (snapshot)
);

/**
 * @param {(call: { method: string, url: URL, body: any, headers: Record<string, string> }) => { status?: number, body?: unknown, headers?: Record<string, string> } | Error} handler
 */
function stub(handler) {
  const calls = /** @type {any[]} */ ([]);
  const fn = vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
    const call = {
      method: init.method,
      url: new URL(String(url)),
      body: init.body ? JSON.parse(init.body) : undefined,
      headers: init.headers,
    };
    calls.push(call);
    const r = handler(call);
    if (r instanceof Error) {
      throw r;
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: r.headers,
    });
  });
  return {
    fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)),
    calls,
  };
}
const client = (/** @type {any} */ handler, /** @type {any} */ o = {}) => {
  const s = stub(handler);
  return {
    c: new Apidly({
      apiKey: "apc_live_x",
      baseUrl: "https://t.test/api/v1/",
      fetch: s.fetch,
      sleep: async () => undefined,
      ...o,
    }),
    calls: s.calls,
  };
};

describe("OpenAPI coverage", () => {
  it("has a client method for every path and method of the spec", () => {
    const have = new Set(
      Object.values(OPERATIONS).map((o) => `${o.method} ${o.path}`)
    );
    const missing = [];
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const method of Object.keys(ops)) {
        if (!have.has(`${method} ${path}`)) {
          missing.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    expect(
      missing,
      "add these to src/operations.js and the client, then refresh the snapshot"
    ).toEqual([]);
  });

  it("has no table entry for an operation that is not in the spec", () => {
    for (const [name, o] of Object.entries(OPERATIONS)) {
      expect(Object.keys(spec.paths[o.path] ?? {}), name).toContain(o.method);
    }
  });

  it("exposes a callable for every table entry", () => {
    const c = new Apidly({ apiKey: "k", fetch: stub(() => ({})).fetch });
    for (const name of Object.keys(OPERATIONS)) {
      const fn = name.split(".").reduce((/** @type {any} */ o, k) => o?.[k], c);
      expect(typeof fn, name).toBe("function");
    }
  });

  it("covers both actions of the servers and groups action paths", () => {
    const actions = Object.entries(OPERATIONS)
      .filter(([, o]) => o.action)
      .map(([n]) => n)
      .sort();
    expect(actions).toEqual([
      "endpoints.pause",
      "endpoints.resume",
      "groups.pause",
      "groups.resume",
      "servers.restart",
      "servers.start",
      "servers.stop",
    ]);
  });
});

describe("operations added for the CLI", () => {
  it("passes plan filters server-side", async () => {
    const { c, calls } = client(() => ({ body: { plans: [] } }));
    await c.plans.list({ gpu: "h100", maxPriceUsd: "2.5", sort: "price" });
    expect(calls[0].url.search).toBe("?gpu=h100&maxPriceUsd=2.5&sort=price");
  });
  it("passes a one-line plan query and the GPU count bounds", async () => {
    const { c, calls } = client(() => ({ body: { plans: [] } }));
    await c.plans.list({ query: "vram>=24 gpus>=2", maxGpus: 4 });
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      query: "vram>=24 gpus>=2",
      maxGpus: "4",
    });
  });
  it("sends backup schedule timing and restores a backup run", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.transfers.createSchedule({
      connectionId: "c",
      instanceId: "i",
      instancePath: "/a",
      cloudPath: "b",
      frequency: "weekly",
      weekday: 1,
      hourUtc: 2,
      endsAt: "2030-01-01T00:00:00.000Z",
    });
    await c.transfers.restore("tr_1");
    await c.transfers.restore("tr_1", { instanceId: "i2" });
    expect(calls[0].body).toEqual({
      connectionId: "c",
      instanceId: "i",
      instancePath: "/a",
      cloudPath: "b",
      frequency: "weekly",
      weekday: 1,
      hourUtc: 2,
      endsAt: "2030-01-01T00:00:00.000Z",
    });
    expect(`${calls[1].method} ${calls[1].url.pathname}`).toBe(
      "POST /api/v1/transfers/tr_1/restore"
    );
    expect(calls[1].body).toEqual({});
    expect(calls[2].body).toEqual({ instanceId: "i2" });
  });
  it("addresses server keys, metrics, invitations, members, schedules and registries", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.attachSshKey("s1", "k1");
    await c.servers.detachSshKey("s1", "k 1");
    await c.servers.metrics("s1", { range: "6h" });
    await c.team.invite({ email: "a@b.co", role: "admin" });
    await c.team.revokeInvitation("i1");
    await c.team.updateMember("u1", "member");
    await c.team.removeMember("u1");
    await c.transfers.createSchedule({
      connectionId: "c",
      instanceId: "i",
      instancePath: "/a",
      cloudPath: "b",
    });
    await c.transfers.deleteSchedule("sc1");
    await c.registries.update("r1", { token: "t" });
    expect(
      calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)
    ).toEqual([
      "POST /api/v1/servers/s1/ssh-keys",
      "DELETE /api/v1/servers/s1/ssh-keys/k%201",
      "GET /api/v1/servers/s1/metrics?range=6h",
      "POST /api/v1/team/invitations",
      "DELETE /api/v1/team/invitations/i1",
      "PATCH /api/v1/team/members/u1",
      "DELETE /api/v1/team/members/u1",
      "POST /api/v1/transfers/schedules",
      "DELETE /api/v1/transfers/schedules/sc1",
      "PATCH /api/v1/registries/r1",
    ]);
    expect(calls[0].body).toEqual({ keyId: "k1" });
    expect(calls[3].headers["idempotency-key"]).toBeTruthy();
  });
  it("reads and records benchmarks of a server", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.benchmarks("s 1");
    const body = {
      suite: /** @type {const} */ ("gpu-bench"),
      version: "1",
      startedAt: "2026-11-24T10:00:00Z",
      results: [],
      errors: ["cuda not available"],
    };
    await c.servers.recordBenchmark("s1", body);
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "GET /api/v1/servers/s%201/benchmarks",
      "POST /api/v1/servers/s1/benchmarks",
    ]);
    expect(calls[1].body).toEqual(body);
  });
  it("returns the CSV statement as text", async () => {
    const s = vi.fn(
      async () => new Response("a,b\r\n1,2\r\n", { status: 200 })
    );
    const c = new Apidly({ apiKey: "k", fetch: /** @type {any} */ (s) });
    expect(await c.billing.statementCsv("2026-10")).toBe("a,b\r\n1,2\r\n");
    const [url] = /** @type {any} */ (s.mock.calls[0]);
    expect(String(url)).toContain("/statements/2026-10?format=csv");
  });
  it("returns the PDF statement and receipt as bytes", async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const s = vi.fn(
      async () =>
        new Response(pdf, {
          status: 200,
          headers: { "content-type": "application/pdf" },
        })
    );
    const c = new Apidly({ apiKey: "k", fetch: /** @type {any} */ (s) });
    const st = await c.billing.statementPdf("2026-10", { lang: "de" });
    expect(st).toBeInstanceOf(Uint8Array);
    expect([...st]).toEqual([...pdf]);
    const rc = await c.billing.receiptPdf("led_01234567890123456789");
    expect([...rc]).toEqual([...pdf]);
    const urls = s.mock.calls.map((x) => String(/** @type {any} */ (x)[0]));
    expect(urls[0]).toContain("/statements/2026-10?format=pdf&lang=de");
    expect(urls[1]).toContain("/ledger/led_01234567890123456789/receipt");
    expect(/** @type {any} */ (s.mock.calls[0])[1].headers.accept).toBe(
      "application/pdf"
    );
  });
});

describe("requests", () => {
  it("authenticates, normalises the base URL and fills path parameters", async () => {
    const { c, calls } = client(() => ({ body: { server: { id: "ins 1" } } }));
    await c.servers.get("ins 1");
    expect(calls[0].url.href).toBe("https://t.test/api/v1/servers/ins%201");
    expect(calls[0].headers.authorization).toBe("Bearer apc_live_x");
    expect(calls[0].headers["user-agent"]).toMatch(/^apidly-js\//);
  });

  it("sends action paths, bodies and query strings", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.stop("a");
    await c.groups.pause("g");
    await c.servers.rename("a", "new");
    await c.servers.list({ includeDestroyed: true, limit: 5 });
    await c.billing.listLedger({ type: "usage" });
    await c.servers.logs("a", { tail: 10 });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "POST /api/v1/servers/a/stop",
      "POST /api/v1/groups/g/pause",
      "PATCH /api/v1/servers/a",
      "GET /api/v1/servers",
      "GET /api/v1/ledger",
      "GET /api/v1/servers/a/logs",
    ]);
    expect(calls[2].body).toEqual({ label: "new" });
    expect(calls[3].url.search).toBe("?limit=5&includeDestroyed=1");
    expect(calls[4].url.searchParams.get("type")).toBe("usage");
  });

  it("adds a random idempotency key to create and topup unless given", async () => {
    const { c, calls } = client(() => ({ status: 201, body: {} }));
    await c.servers.create({
      planId: "p",
      templateId: "t",
      label: "l",
      diskGb: 50,
    });
    await c.billing.topup(
      { amountCents: 1000, acceptTerms: true },
      { idempotencyKey: "mine" }
    );
    expect(calls[0].headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1].headers["idempotency-key"]).toBe("mine");
    expect(calls[1].body).toEqual({ amountCents: 1000, acceptTerms: true });
  });

  it("estimates a server with a dry run and no idempotency key", async () => {
    const { c, calls } = client(() => ({
      body: {
        dryRun: true,
        quote: { totalHourlyUsd: "0.980000", blockers: [] },
      },
    }));
    const out = await c.servers.estimate({
      planId: "p",
      templateId: "t",
      label: "l",
      diskGb: 100,
    });
    expect(out.quote.totalHourlyUsd).toBe("0.980000");
    expect(`${calls[0].method} ${calls[0].url.pathname}`).toBe(
      "POST /api/v1/servers"
    );
    expect(calls[0].url.searchParams.get("dryRun")).toBe("1");
    expect(calls[0].body.diskGb).toBe(100);
    expect(calls[0].headers["idempotency-key"]).toBeUndefined();
  });

  it("calls storage, keys, settings and endpoint proxy routes", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    // `offers` is the deprecated name of `options`: both call GET /volumes/options.
    await c.volumes.options(100);
    await c.volumes.offers(100);
    await c.volumes.delete("vol_1", "data");
    await c.transfers.cancel("tr_1");
    await c.apiKeys.create({ name: "ci", allowedCidrs: ["203.0.113.0/24"] });
    await c.budget.set({ hardStop: false });
    await c.activity.list({ category: "keys", limit: 5 });
    await c.servers.recreate("a");
    await c.servers.recycle("a");
    await c.servers.setAutomation("a", { maxRuntimeHours: null });
    await c.plans.history("p1");
    await c.endpoints.proxy(
      "ep_1",
      "/v1/chat/completions",
      { x: 1 },
      { sessionId: "chat-42" }
    );
    expect(calls.at(-1)?.headers["x-session-id"]).toBe("chat-42");
    expect(calls[0]?.headers["x-session-id"]).toBeUndefined();
    expect(
      calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)
    ).toEqual([
      "GET /api/v1/volumes/options?sizeGb=100",
      "GET /api/v1/volumes/options?sizeGb=100",
      "DELETE /api/v1/volumes/vol_1?confirm=data",
      "DELETE /api/v1/transfers/tr_1",
      "POST /api/v1/api-keys",
      "PUT /api/v1/budget",
      "GET /api/v1/activity?category=keys&limit=5",
      "POST /api/v1/servers/a/recreate",
      "POST /api/v1/servers/a/recycle",
      "PUT /api/v1/servers/a/automation",
      "GET /api/v1/plans/p1/history",
      "POST /api/v1/endpoints/ep_1/proxy/v1/chat/completions",
    ]);
    expect(calls[4].body).toEqual({
      name: "ci",
      allowedCidrs: ["203.0.113.0/24"],
    });
  });

  it("reads the logs of every worker of an endpoint", async () => {
    const { c, calls } = client(() => ({ body: { workers: [], skipped: 0 } }));
    await c.endpoints.logs("ep_1", { tail: 50 });
    expect(
      `${calls[0].method} ${calls[0].url.pathname}${calls[0].url.search}`
    ).toBe("GET /api/v1/endpoints/ep_1/logs?tail=50");
  });

  it("controls the rolling update and the worker groups of an endpoint, and binds a key to an endpoint", async () => {
    const { c, calls } = client(() => ({ body: { endpoint: {}, groups: [] } }));
    await c.endpoints.rollout("ep_1", "rollback");
    await c.endpoints.groups("ep_1");
    await c.endpoints.setGroups("ep_1", [
      { name: "a", planIds: ["p1", "p2"], maxWorkers: 2 },
    ]);
    await c.apiKeys.create({ name: "svc", endpointId: "ep_1" });
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "POST /api/v1/endpoints/ep_1/rollout",
      "GET /api/v1/endpoints/ep_1/groups",
      "PUT /api/v1/endpoints/ep_1/groups",
      "POST /api/v1/api-keys",
    ]);
    expect(calls[0].body).toEqual({ action: "rollback" });
    expect(calls[2].body).toEqual({
      groups: [{ name: "a", planIds: ["p1", "p2"], maxWorkers: 2 }],
    });
    expect(calls[3].body).toEqual({ name: "svc", endpointId: "ep_1" });
  });

  it("runs exec and manages secrets", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.exec("a", "nvidia-smi");
    await c.secrets.set("HF_TOKEN", "v");
    await c.secrets.delete("HF_TOKEN");
    expect(
      calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)
    ).toEqual([
      "POST /api/v1/servers/a/exec",
      "PUT /api/v1/secrets",
      "DELETE /api/v1/secrets?name=HF_TOKEN",
    ]);
    expect(calls[0].body).toEqual({ command: "nvidia-smi" });
    expect(calls[1].body).toEqual({ name: "HF_TOKEN", value: "v" });
  });

  it("asks for the save-image script of a server", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.saveImage("a", {
      registryId: "reg_1",
      repository: "team/model",
      tag: "v1",
    });
    expect(`${calls[0].method} ${calls[0].url.pathname}`).toBe(
      "POST /api/v1/servers/a/image-save"
    );
    expect(calls[0].body).toEqual({
      registryId: "reg_1",
      repository: "team/model",
      tag: "v1",
    });
  });

  it("creates an endpoint from a model with the model cache and a dry run", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.endpoints.createFromModel("Qwen/Qwen2.5-7B-Instruct", {
      name: "chat",
      modelCache: { enabled: true, sizeGb: 40 },
      dryRun: true,
    });
    expect(`${calls[0].method} ${calls[0].url.pathname}`).toBe(
      "POST /api/v1/endpoints"
    );
    expect(calls[0].url.searchParams.get("dryRun")).toBe("1");
    expect(calls[0].body).toEqual({
      model: "Qwen/Qwen2.5-7B-Instruct",
      name: "chat",
      modelCache: { enabled: true, sizeGb: 40 },
    });
  });

  it("asks for a private port link, on a custom domain when given", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    const ac = new AbortController();
    await c.servers.portLink("a", 8080, "app.example.com");
    await c.servers.portLink("a", 8080);
    await c.servers.portLink("a", 8080, { signal: ac.signal });
    expect(`${calls[0].method} ${calls[0].url.pathname}`).toBe(
      "POST /api/v1/servers/a/gateway/8080/link"
    );
    expect(calls[0].body).toEqual({ domain: "app.example.com" });
    expect(calls[1].body).toEqual({});
    expect(calls[2].body).toEqual({});
  });

  it("asks for a server's browser terminal and can request one at create time", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.terminal("a");
    await c.servers.create({
      planId: "p",
      templateId: "t",
      label: "l",
      diskGb: 50,
      webTerminal: true,
    });
    expect(`${calls[0].method} ${calls[0].url.pathname}`).toBe(
      "POST /api/v1/servers/a/terminal"
    );
    expect(calls[1].body.webTerminal).toBe(true);
  });

  it("works without a key for the public spec", async () => {
    const { c, calls } = client(() => ({ body: { openapi: "3.1.0" } }), {
      apiKey: "",
    });
    expect((await c.openapi()).openapi).toBe("3.1.0");
    expect(calls[0].headers.authorization).toBeUndefined();
  });
});

describe("pagination", () => {
  it("iterates every page with the cursor", async () => {
    const pages = [
      { servers: [{ id: "a" }, { id: "b" }], nextCursor: "c1" },
      { servers: [{ id: "c" }], nextCursor: null },
    ];
    const { c, calls } = client(() => ({ body: pages.shift() }));
    const ids = [];
    for await (const s of c.servers.iter({ limit: 2 })) {
      ids.push(s.id);
    }
    expect(ids).toEqual(["a", "b", "c"]);
    expect(calls[0].url.searchParams.get("limit")).toBe("2");
    expect(calls[1].url.searchParams.get("cursor")).toBe("c1");
  });

  it("iterates sub-collections", async () => {
    const { c, calls } = client(() => ({
      body: { events: [{ id: "e1" }], nextCursor: null },
    }));
    const out = [];
    for await (const e of c.servers.iterEvents("ins_1")) {
      out.push(e.id);
    }
    expect(out).toEqual(["e1"]);
    expect(calls[0].url.pathname).toBe("/api/v1/servers/ins_1/events");
  });
});

describe("errors", () => {
  const cases = /** @type {[number, string, any][]} */ ([
    [400, "invalid_body", ValidationError],
    [422, "idempotency_key_reused", ValidationError],
    [401, "unauthenticated", AuthenticationError],
    [402, "insufficient_balance", InsufficientBalanceError],
    [402, "owner_debt_elsewhere", InsufficientBalanceError],
    [403, "forbidden", PermissionError],
    [403, "key_limit_reached", PermissionError],
    [404, "not_found", NotFoundError],
    [409, "invalid_state", ConflictError],
    [429, "rate_limited", RateLimitError],
    [503, "no_capacity", ServerError],
  ]);
  for (const [status, code, Cls] of cases) {
    it(`maps ${status} ${code}`, async () => {
      const { c } = client(
        () => ({
          status,
          body: { error: { code, message: "msg" } },
          headers: { "x-request-id": "req_1", "retry-after": "7" },
        }),
        { maxRetries: 0 }
      );
      const err = await c.me().catch((/** @type {any} */ e) => e);
      expect(err).toBeInstanceOf(Cls);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
      expect(err.requestId).toBe("req_1");
      expect(err.retryAfter).toBe(7);
    });
  }

  it("falls back to the request id in the error body when the header is missing", async () => {
    const { c } = client(
      () => ({
        status: 404,
        body: {
          error: { code: "not_found", message: "x", requestId: "req_b" },
        },
      }),
      { maxRetries: 0 }
    );
    const err = await c.me().catch((/** @type {any} */ e) => e);
    expect(err.requestId).toBe("req_b");
    expect(err.fields).toBeNull();
  });

  it("exposes fields and docsUrl of a validation error", async () => {
    const fields = [{ path: "name", message: "name must not be empty." }];
    const { c } = client(
      () => ({
        status: 400,
        body: {
          error: {
            code: "invalid_body",
            message: "name must not be empty.",
            fields,
            requestId: "req_v",
            docsUrl: "https://x/docs/troubleshooting#api-error-codes",
          },
        },
      }),
      { maxRetries: 0 }
    );
    const err = await c.me().catch((/** @type {any} */ e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.fields).toEqual(fields);
    expect(err.docsUrl).toBe("https://x/docs/troubleshooting#api-error-codes");
  });

  it("exposes the in-stock alternatives of a plan_unavailable refusal", async () => {
    const alternatives = [
      {
        planId: "pln_b",
        name: "RTX 4090",
        hourlyPriceMicros: "990000",
        withinAgreed: false,
      },
    ];
    const { c } = client(
      () => ({
        status: 409,
        body: {
          error: {
            code: "plan_unavailable",
            message: "This configuration is out of stock right now.",
            requestId: "req_a",
            alternatives,
          },
        },
      }),
      { maxRetries: 0 }
    );
    const err = await c.me().catch((/** @type {any} */ e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.alternatives).toEqual(alternatives);
    const plain = await client(
      () => ({
        status: 409,
        body: { error: { code: "invalid_state", message: "x." } },
      }),
      { maxRetries: 0 }
    )
      .c.me()
      .catch((/** @type {any} */ e) => e);
    expect(plain.alternatives).toBeNull();
  });

  it("reports the deprecated contract_expired code as rental_ended", async () => {
    for (const code of ["contract_expired", "rental_ended"]) {
      const err = await client(
        () => ({
          status: 409,
          body: { error: { code, message: "The rental period ended." } },
        }),
        { maxRetries: 0 }
      )
        .c.me()
        .catch((/** @type {any} */ e) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.code).toBe("rental_ended");
    }
  });

  it("wraps network failures", async () => {
    const { c } = client(() => new TypeError("fetch failed"), {
      maxRetries: 0,
    });
    await expect(c.me()).rejects.toBeInstanceOf(ConnectionError);
  });
});

describe("retries", () => {
  it("retries a GET on 429 using retry-after, then succeeds", async () => {
    const answers = [
      {
        status: 429,
        body: { error: { code: "rate_limited", message: "x" } },
        headers: { "retry-after": "2" },
      },
      { body: { ok: 1 } },
    ];
    const sleep = vi.fn(async () => undefined);
    const { c, calls } = client(() => /** @type {any} */ (answers.shift()), {
      sleep,
    });
    expect(await c.me()).toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("retries create with the same idempotency key", async () => {
    const answers = [
      { status: 503, body: { error: { code: "no_capacity", message: "x" } } },
      { status: 201, body: { server: null, deployment: { id: "d" } } },
    ];
    const { c, calls } = client(() => /** @type {any} */ (answers.shift()));
    await c.servers.create({
      planId: "p",
      templateId: "t",
      label: "l",
      diskGb: 50,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].headers["idempotency-key"]).toBe(
      calls[1].headers["idempotency-key"]
    );
  });

  it("never retries a bare POST or after maxRetries", async () => {
    const down = () => ({
      status: 503,
      body: { error: { code: "x", message: "x" } },
    });
    const a = client(down);
    await expect(a.c.servers.start("a")).rejects.toBeInstanceOf(ServerError);
    expect(a.calls).toHaveLength(1);
    const b = client(down, { maxRetries: 1 });
    await expect(b.c.me()).rejects.toBeInstanceOf(ServerError);
    expect(b.calls).toHaveLength(2);
  });
});

describe("verifyWebhook", () => {
  const secret = "whsec_test";
  const body = '{"id":"evt_1","type":"server.running"}';
  const t = 1_800_000_000;
  const sig = (
    /** @type {string} */ s = secret,
    /** @type {number} */ ts = t
  ) => createHmac("sha256", s).update(`${ts}.${body}`).digest("hex");

  it("accepts a valid signature, string or bytes", () => {
    const h = `t=${t},v1=${sig()}`;
    expect(verifyWebhook(body, h, secret, 300, t + 10)).toBe(true);
    expect(
      verifyWebhook(new TextEncoder().encode(body), h, secret, 300, t)
    ).toBe(true);
  });
  it("accepts either signature while a secret rotates", () => {
    const h = `t=${t}, v1=${sig("old")}, v1=${sig()}`;
    expect(verifyWebhook(body, h, secret, 300, t)).toBe(true);
  });
  it("rejects a wrong secret, a changed body, stale or future timestamps and junk", () => {
    const h = `t=${t},v1=${sig()}`;
    expect(verifyWebhook(body, h, "other", 300, t)).toBe(false);
    expect(verifyWebhook(`${body} `, h, secret, 300, t)).toBe(false);
    expect(verifyWebhook(body, h, secret, 300, t + 301)).toBe(false);
    expect(verifyWebhook(body, h, secret, 300, t - 301)).toBe(false);
    expect(verifyWebhook(body, "", secret, 300, t)).toBe(false);
    expect(verifyWebhook(body, `t=x,v1=${sig()}`, secret, 300, t)).toBe(false);
    expect(verifyWebhook(body, `t=${t},v1=zz`, secret, 300, t)).toBe(false);
    expect(verifyWebhook(body, `v1=${sig()}`, secret, 300, t)).toBe(false);
    expect(verifyWebhook(body, h, "", 300, t)).toBe(false);
  });
});

describe("ledger and invoice filters", () => {
  it("passes the date range, kind and server", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.billing.listLedger({
      from: "2026-11-01",
      to: "2026-12-01",
      serverId: "ins_1",
    });
    await c.billing.listInvoices({ kind: "topup", from: "2026-11-01" });
    expect(calls[0].url.search).toBe(
      "?from=2026-11-01&to=2026-12-01&serverId=ins_1"
    );
    expect(calls[1].url.search).toBe("?kind=topup&from=2026-11-01");
  });
});

describe("server list filters", () => {
  it("joins a status array and passes pricing and q", async () => {
    const { c, calls } = client(() => ({ body: { servers: [] } }));
    await c.servers.list({
      status: ["running", "stopped"],
      pricing: "interruptible",
      q: "train",
    });
    expect(calls[0].url.search).toBe(
      "?pricing=interruptible&q=train&status=running%2Cstopped"
    );
  });
});

describe("server tags", () => {
  it("edits tags through PATCH and filters the list by tag", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.tag("ins_1", { add: ["a"], remove: ["b"] });
    await c.servers.tag("ins_1", { set: ["x", "y"] });
    await c.servers.list({ tag: ["team-a", "batch"] });
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].body).toEqual({ addTags: ["a"], removeTags: ["b"] });
    expect(calls[1].body).toEqual({ tags: ["x", "y"] });
    expect(calls[2].url.search).toBe("?tag=team-a%2Cbatch");
  });
});

describe("server automatic move", () => {
  it("switches the opt-in through PATCH", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.autoExtend("ins_1", true);
    await c.servers.autoExtend("ins_1", false);
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].url.pathname).toBe("/api/v1/servers/ins_1");
    expect(calls[0].body).toEqual({ autoExtend: true });
    expect(calls[1].body).toEqual({ autoExtend: false });
  });
  it("switches keep-on-start-error through PATCH", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.keepOnStartError("ins_1", true);
    await c.servers.keepOnStartError("ins_1", false);
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].url.pathname).toBe("/api/v1/servers/ins_1");
    expect(calls[0].body).toEqual({ keepOnStartError: true });
    expect(calls[1].body).toEqual({ keepOnStartError: false });
  });
  it("posts one bulk action for many servers", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.bulkAction({
      action: "stop",
      serverIds: ["ins_1", "ins_2"],
      force: true,
    });
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url.pathname).toBe("/api/v1/servers/bulk");
    expect(calls[0].body).toEqual({
      action: "stop",
      serverIds: ["ins_1", "ins_2"],
      force: true,
    });
  });
});

describe("api key rotate and edit, volume rename", () => {
  it("sends each call to its path with its body", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.apiKeys.rotate("key_1", { graceMinutes: 60 });
    await c.apiKeys.rotate("key_2");
    await c.apiKeys.update("key_1", { name: "ci", scope: "read" });
    await c.volumes.rename("vol_1", "datasets");
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "POST /api/v1/api-keys/key_1/rotate",
      "POST /api/v1/api-keys/key_2/rotate",
      "PATCH /api/v1/api-keys/key_1",
      "PATCH /api/v1/volumes/vol_1",
    ]);
    expect(calls[0].body).toEqual({ graceMinutes: 60 });
    expect(calls[1].body).toEqual({});
    expect(calls[2].body).toEqual({ name: "ci", scope: "read" });
    expect(calls[3].body).toEqual({ name: "datasets" });
  });
});

describe("ssh key rename and the interruptible maximum price", () => {
  it("sends the new name and the new price to the right paths", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.sshKeys.rename("ssh_1", "Work laptop");
    await c.servers.getMaxPrice("ins_1");
    await c.servers.raiseMaxPrice("ins_1", "1500000");
    await c.sshKeys.get("ssh_1");
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "PATCH /api/v1/ssh-keys/ssh_1",
      "GET /api/v1/servers/ins_1/max-price",
      "POST /api/v1/servers/ins_1/max-price",
      "GET /api/v1/ssh-keys/ssh_1",
    ]);
    expect(calls[3].body).toBeUndefined();
    expect(calls[0].body).toEqual({ name: "Work laptop" });
    expect(calls[2].body).toEqual({ maxHourlyPriceMicros: "1500000" });
  });
});

describe("hard reboot, server usage, template history and webhook changes", () => {
  it("sends each call to its own path with the right body", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.hardReboot("ins_1");
    await c.servers.usage("ins_1", { from: "2026-11-01" });
    await c.templates.duplicate("tpl_1");
    await c.templates.listRevisions("tpl_1");
    await c.templates.restoreRevision("tpl_1", 3);
    await c.webhooks.update("wh_1", { active: false });
    await c.webhooks.rotateSecret("wh_1");
    await c.webhooks.test("wh_1");
    await c.webhooks.redeliver("dlv_1");
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "POST /api/v1/servers/ins_1/hard-reboot",
      "GET /api/v1/servers/ins_1/usage",
      "POST /api/v1/templates/tpl_1/duplicate",
      "GET /api/v1/templates/tpl_1/revisions",
      "POST /api/v1/templates/tpl_1/revisions/3/restore",
      "PATCH /api/v1/webhooks/wh_1",
      "POST /api/v1/webhooks/wh_1/rotate-secret",
      "POST /api/v1/webhooks/wh_1/test",
      "POST /api/v1/webhooks/deliveries/dlv_1/redeliver",
    ]);
    expect(calls[1].url.search).toBe("?from=2026-11-01");
    expect(calls[5].body).toEqual({ active: false });
  });
});

describe("reservation cancel, roles, inbox, support and logs download", () => {
  it("sends each call to its own path with the right body", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.reservations.quoteCancel("rsv_1");
    await c.reservations.cancel("rsv_1", {
      expectedRefundMicros: "5000000",
      quotedAt: "2026-11-21T10:00:00.000Z",
    });
    await c.team.createRole({ name: "Ops", permissions: ["servers.view"] });
    await c.team.updateRole("rol_1", { name: "Ops", permissions: [] });
    await c.team.deleteRole("rol_1");
    await c.team.resendInvitation("inv_1");
    await c.notifications.inbox({ limit: 5 });
    await c.notifications.markRead();
    await c.support.listTickets({ status: "open" });
    await c.support.createTicket({
      subject: "Help",
      message: "it will not start",
    });
    await c.support.getTicket("tkt_1");
    await c.support.reply("tkt_1", "thanks");
    await c.support.close("tkt_1");
    await c.servers.downloadLogs("ins_1");
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "GET /api/v1/reservations/rsv_1/cancel",
      "POST /api/v1/reservations/rsv_1/cancel",
      "POST /api/v1/team/roles",
      "PATCH /api/v1/team/roles/rol_1",
      "DELETE /api/v1/team/roles/rol_1",
      "POST /api/v1/team/invitations/inv_1/resend",
      "GET /api/v1/notifications",
      "POST /api/v1/notifications/read",
      "GET /api/v1/support/tickets",
      "POST /api/v1/support/tickets",
      "GET /api/v1/support/tickets/tkt_1",
      "POST /api/v1/support/tickets/tkt_1/messages",
      "POST /api/v1/support/tickets/tkt_1/close",
      "GET /api/v1/servers/ins_1/logs/download",
    ]);
    expect(calls[1].body.expectedRefundMicros).toBe("5000000");
    expect(
      calls[1].headers["idempotency-key"] ?? calls[1].headers["Idempotency-Key"]
    ).toBeTruthy();
    expect(calls[6].url.search).toBe("?limit=5");
    expect(calls[8].url.search).toBe("?status=open");
    expect(calls[11].body).toEqual({ message: "thanks" });
  });
});

describe("portable HMAC-SHA256 (no node:crypto in the package)", () => {
  it("matches node:crypto on empty, block-edge, long-key and random inputs", async () => {
    const { hmacSha256, sha256 } = await import("../src/hmac.js");
    const { createHash, randomBytes } = await import("node:crypto");
    const hex = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString("hex");
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_001]) {
      const m = randomBytes(n);
      expect(hex(sha256(m))).toBe(createHash("sha256").update(m).digest("hex"));
      for (const kl of [0, 16, 64, 65, 200]) {
        const k = randomBytes(kl);
        expect(hex(hmacSha256(k, m))).toBe(
          createHmac("sha256", k).update(m).digest("hex")
        );
      }
    }
    expect(
      hex(hmacSha256("key", "The quick brown fox jumps over the lazy dog"))
    ).toBe("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });
  it("the published sources import no Node built-in module", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../src/", import.meta.url);
    for (const f of readdirSync(dir).filter(
      (n) => n.endsWith(".js") && !n.endsWith(".test.js")
    )) {
      expect(readFileSync(new URL(f, dir), "utf8")).not.toMatch(
        /from\s+["']node:|require\(["']node:|\bBuffer\./
      );
    }
  });
});

describe("template filters, one server's usage and auto top-up off", () => {
  it("sends the filters as query values and the off switch as the body", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.templates.list({
      q: "llama",
      category: "llm",
      source: "builtin",
      vramGb: 24,
    });
    await c.billing.usage({ groupBy: "day", serverId: "ins_1" });
    await c.billing.disableAutoTopup();
    expect(calls.map((x) => `${x.method} ${x.url.pathname}`)).toEqual([
      "GET /api/v1/templates",
      "GET /api/v1/usage",
      "PATCH /api/v1/billing/auto-topup",
    ]);
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      q: "llama",
      category: "llm",
      source: "builtin",
      vramGb: "24",
    });
    expect(calls[1].url.searchParams.get("serverId")).toBe("ins_1");
    expect(calls[2].body).toEqual({ enabled: false });
  });
});

describe("capability gaps 2026-11-24 (second pass)", () => {
  it("passes log windows and cursors, checks registry logins and manages variable sets", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.servers.logs("s1", { since: "15m", after: "c1.1.abc" });
    await c.registries.check("r1");
    await c.variableSets.list();
    await c.variableSets.create({ name: "prod", variables: { A: "1" } });
    await c.variableSets.get("prod");
    await c.variableSets.update("prod", { variables: { A: null } });
    await c.variableSets.delete("prod");
    expect(
      calls.map((x) => `${x.method} ${x.url.pathname}${x.url.search}`)
    ).toEqual([
      "GET /api/v1/servers/s1/logs?since=15m&after=c1.1.abc",
      "POST /api/v1/registries/r1/check",
      "GET /api/v1/variable-sets",
      "POST /api/v1/variable-sets",
      "GET /api/v1/variable-sets/prod",
      "PATCH /api/v1/variable-sets/prod",
      "DELETE /api/v1/variable-sets/prod",
    ]);
    expect(calls[5].body).toEqual({ variables: { A: null } });
  });
});
