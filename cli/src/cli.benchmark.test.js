import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BENCH_SCRIPT } from "./bench-script.js";
import { main } from "./cli.js";
import { parseBenchOutput, remoteCommand } from "./commands-benchmark.js";

/*
 * `apidly servers benchmark ID` (runs our open benchmark script over the customer's SSH and records the result) and
 * `apidly servers benchmarks ID`.
 */

/** @param {Record<string, any>} routes */
function stub(routes) {
  const calls =
    /** @type {{ method: string, path: string, body: any }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace("/api/v1", "");
    calls.push({
      method,
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const r = routes[`${method} ${path}`];
    if (!r) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: path } }),
        { status: 404 }
      );
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
    });
  });
  return {
    fn: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)),
    calls,
  };
}

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-bench-"));
});

/** @param {string[]} argv @param {any} [deps] */
async function run(argv, deps = {}) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const server = {
  id: "ins_1",
  status: "running",
  label: "a",
  connection: { ssh: { host: "203.0.113.5", port: 40_022, user: "root" } },
};
const scriptDoc = {
  suite: "gpu-bench",
  version: "1",
  startedAt: "2026-11-24T10:00:00Z",
  finishedAt: "2026-11-24T10:03:00Z",
  wallSeconds: 180,
  environment: {
    gpuName: "NVIDIA GeForce RTX 3090",
    gpuCountVisible: 1,
    vramMb: 24_576,
    driver: "550",
    cuda: "12.4",
    torch: "2.5.1",
    smiClocksPowerLimit: "x",
  },
  results: [
    {
      benchmark: "matmul-fp16",
      benchmarkVersion: "1",
      metric: "tflops",
      unit: "TFLOPS",
      value: 70.1,
      sampleCount: 30,
      conditions: {},
      min: 1,
      max: 2,
    },
  ],
  errors: ["vram-copy: skipped, time budget used"],
  internal: {},
};
const run1 = {
  id: "sbr_1",
  serverId: "ins_1",
  suite: "gpu-bench",
  version: "1",
  source: "self_reported",
  gpuName: "NVIDIA GeForce RTX 3090",
  environment: {},
  measuredAt: "2026-11-24T10:00:00.000Z",
  recordedAt: "2026-11-24T10:03:01.000Z",
  wallSeconds: 180,
  results: [
    {
      id: "fp16",
      benchmark: "matmul-fp16",
      metric: "tflops",
      unit: "TFLOPS",
      value: 70.1,
      sampleCount: 30,
      reference: { median: 71, runs: 3 },
      percentOfReference: 99,
    },
  ],
  errors: ["vram-copy: skipped, time budget used"],
};

describe("servers benchmark", () => {
  it("carries the ops script unchanged", async () => {
    const file = await readFile(
      new URL("../../../scripts/ops/gpu-bench/bench.py", import.meta.url),
      "utf8"
    );
    expect(BENCH_SCRIPT).toBe(file);
    expect(BENCH_SCRIPT.toLowerCase()).not.toContain("apidly");
  });

  it("builds one remote line that decodes, runs with --skip-internal and cleans up", () => {
    const cmd = remoteCommand(240);
    expect(cmd).toContain("base64 -d");
    expect(cmd).toContain("--budget 240 --skip-internal");
    expect(cmd).toContain('rm -f "$f"');
    expect(cmd).not.toContain("\n");
    const b64 = /echo (\S+) \|/.exec(cmd)?.[1] ?? "";
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe(BENCH_SCRIPT);
  });

  it("finds the JSON document after other output", () => {
    expect(
      parseBenchOutput(`banner\n${JSON.stringify(scriptDoc)}\n`)?.suite
    ).toBe("gpu-bench");
    expect(parseBenchOutput("no json here\n{broken")).toBeNull();
  });

  it("runs over ssh, records only the fields the API reads and prints the comparison", async () => {
    const s = stub({
      "GET /servers/ins_1": { body: { server } },
      "POST /servers/ins_1/benchmarks": { status: 201, body: { run: run1 } },
    });
    const captureProcess = vi.fn(async () => ({
      code: 0,
      stdout: `${JSON.stringify(scriptDoc)}\n`,
      stderr: "progress",
    }));
    const r = await run(["servers", "benchmark", "ins_1", "-i", "~/.ssh/k"], {
      fetch: s.fn,
      captureProcess,
    });
    expect(r.code, r.err).toBe(0);
    const [cmd, args] = /** @type {[string, string[]] | undefined} */ (
      /** @type {unknown} */ (captureProcess.mock.calls[0])
    ) ?? ["", []];
    expect(cmd).toBe("ssh");
    expect(args.slice(0, 5)).toEqual([
      "-p",
      "40022",
      "-i",
      "~/.ssh/k",
      "root@203.0.113.5",
    ]);
    const post = s.calls.find((c) => c.method === "POST");
    expect(post?.body.results).toEqual([
      {
        benchmark: "matmul-fp16",
        metric: "tflops",
        unit: "TFLOPS",
        value: 70.1,
        sampleCount: 30,
      },
    ]);
    expect(post?.body.environment.smiClocksPowerLimit).toBeUndefined();
    expect(post?.body.internal).toBeUndefined();
    // Every documented field of the script's output reaches the API (docs/CLIENT_PARITY.md "benchmark result fields").
    expect(post?.body).toMatchObject({
      suite: "gpu-bench",
      version: "1",
      startedAt: "2026-11-24T10:00:00Z",
      finishedAt: "2026-11-24T10:03:00Z",
      wallSeconds: 180,
      environment: {
        gpuName: "NVIDIA GeForce RTX 3090",
        gpuCountVisible: 1,
        vramMb: 24_576,
        driver: "550",
        cuda: "12.4",
        torch: "2.5.1",
      },
    });
    expect(r.out).toContain("99%");
    expect(r.out).toContain("Not measured: vram-copy");
  });

  it("never turns an SSH address from the API into an ssh option (security review 0.1.34 F3)", async () => {
    for (const ssh of [
      { host: "-oProxyCommand=touch /tmp/x", port: 22, user: "root" },
      { host: "203.0.113.5", port: 22, user: "-oProxyCommand=touch /tmp/x" },
      { host: "203.0.113.5 -oX", port: 22, user: "root" },
      { host: "203.0.113.5", port: "22 -oX", user: "root" },
      { host: "203.0.113.5", port: 0, user: "root" },
    ]) {
      const s = stub({
        "GET /servers/ins_1": {
          body: { server: { ...server, connection: { ssh } } },
        },
      });
      const captureProcess = vi.fn(async () => ({
        code: 0,
        stdout: "",
        stderr: "",
      }));
      const r = await run(["servers", "benchmark", "ins_1"], {
        fetch: s.fn,
        captureProcess,
      });
      expect(r.code, JSON.stringify(ssh)).not.toBe(0);
      expect(captureProcess).not.toHaveBeenCalled();
      expect(r.err).toContain("SSH address looks wrong");
    }
  });

  it("--no-save records nothing; --print prints the ssh command", async () => {
    const s = stub({ "GET /servers/ins_1": { body: { server } } });
    const captureProcess = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify(scriptDoc),
      stderr: "",
    }));
    const r = await run(["servers", "benchmark", "ins_1", "--no-save"], {
      fetch: s.fn,
      captureProcess,
    });
    expect(r.code, r.err).toBe(0);
    expect(s.calls.some((c) => c.method === "POST")).toBe(false);
    const p = await run(["servers", "benchmark", "ins_1", "--print"], {
      fetch: s.fn,
      captureProcess,
    });
    expect(p.out.startsWith("ssh -p 40022")).toBe(true);
  });

  it("fails clearly without a result, a running server or a sane budget", async () => {
    const s = stub({ "GET /servers/ins_1": { body: { server } } });
    const r = await run(["servers", "benchmark", "ins_1"], {
      fetch: s.fn,
      captureProcess: async () => ({
        code: 1,
        stdout: "",
        stderr: "ModuleNotFoundError: No module named 'torch'",
      }),
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("PyTorch");
    const stopped = stub({
      "GET /servers/ins_1": {
        body: { server: { ...server, status: "stopped", connection: null } },
      },
    });
    const r2 = await run(["servers", "benchmark", "ins_1"], {
      fetch: stopped.fn,
    });
    expect(r2.err).toContain("only while it is running");
    const r3 = await run(["servers", "benchmark", "ins_1", "--budget", "5"], {
      fetch: s.fn,
    });
    expect(r3.code).toBe(2);
  });

  it("lists recorded runs", async () => {
    const s = stub({
      "GET /servers/ins_1/benchmarks": { body: { runs: [run1], max: 20 } },
    });
    const r = await run(["servers", "benchmarks", "ins_1"], { fetch: s.fn });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("sbr_1");
    expect(r.out).toContain("Matrix multiply FP16");
    const j = await run(["servers", "benchmarks", "ins_1", "--json"], {
      fetch: s.fn,
    });
    expect(JSON.parse(j.out).runs[0].id).toBe("sbr_1");
  });
});

describe("servers bulk --tag", () => {
  const matched = [
    { id: "ins_1", label: "a", status: "running" },
    { id: "ins_2", label: "b", status: "running" },
  ];
  /** @param {any[]} seen */
  const bulkStub = (seen) =>
    /** @type {typeof fetch} */ (
      /** @type {unknown} */ (
        vi.fn(async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          seen.push(body);
          return new Response(
            JSON.stringify(
              body.dryRun
                ? {
                    action: body.action,
                    dryRun: true,
                    matched,
                    results: [],
                    changed: 0,
                    failed: 0,
                  }
                : {
                    action: body.action,
                    matched,
                    results: matched.map((m) => ({
                      id: m.id,
                      ok: true,
                      status: "destroyed",
                    })),
                    changed: 2,
                    failed: 0,
                  }
            ),
            { status: 200 }
          );
        })
      )
    );

  it("--preview lists the selection and changes nothing", async () => {
    /** @type {any[]} */ const seen = [];
    const r = await run(
      ["servers", "bulk", "stop", "--tag", "Farm,eu", "--preview"],
      { fetch: bulkStub(seen) }
    );
    expect(r.code, r.err).toBe(0);
    expect(seen).toEqual([
      { action: "stop", tags: ["farm", "eu"], dryRun: true },
    ]);
    expect(r.out).toContain("ins_2");
  });

  it("a destroy by tag sends the previewed count, and asks for it in a terminal", async () => {
    /** @type {any[]} */ const seen = [];
    const r = await run(
      ["servers", "bulk", "destroy", "--tag", "farm", "--yes"],
      { fetch: bulkStub(seen) }
    );
    expect(r.code, r.err).toBe(0);
    expect(seen[1]).toEqual({
      action: "destroy",
      tags: ["farm"],
      expectCount: 2,
    });
    /** @type {any[]} */ const seen2 = [];
    const no = await run(["servers", "bulk", "destroy", "--tag", "farm"], {
      fetch: bulkStub(seen2),
      interactive: true,
      ask: async () => "3",
    });
    expect(no.code).not.toBe(0);
    expect(seen2.length).toBe(1);
    const off = await run(["servers", "bulk", "stop", "--tag", "farm"], {
      fetch: bulkStub([]),
    });
    expect(off.err).toContain("--yes");
  });
});
