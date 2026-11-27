// @ts-nocheck
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildTools, formatError } from "./tools.js";

const KEY = "apidly_test_key_do_not_leak_42";
const stub = new Proxy({}, { get: () => () => ({}) });
const all = buildTools(stub, { allowWrites: true });

/** Every property of a schema, nested objects and array items included, as [path, schema]. */
function* properties(schema, at) {
  for (const [k, p] of Object.entries(schema.properties ?? {})) {
    yield [`${at}.${k}`, p];
    if (p.type === "object") {
      yield* properties(p, `${at}.${k}`);
    }
    if (p.items?.type === "object") {
      yield* properties(p.items, `${at}.${k}[]`);
    }
  }
}

describe("tool definitions", () => {
  it("describe every tool and every input field", () => {
    for (const t of all) {
      expect(t.description.length, t.name).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.additionalProperties, t.name).toBe(false);
      for (const [path, p] of properties(t.inputSchema, t.name)) {
        expect(
          typeof p.description === "string" && p.description.length > 3,
          path
        ).toBe(true);
      }
    }
  });

  it("mark destructive tools and make them need confirm=true", async () => {
    const destructive = all.filter((t) => t.annotations.destructiveHint);
    expect(destructive.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "destroy_server",
        "stop_server",
        "stop_all_servers",
        "recreate_server",
      ])
    );
    for (const t of destructive) {
      expect(t.write, t.name).toBe(true);
      expect(t.inputSchema.properties.confirm?.type, t.name).toBe("boolean");
      expect(t.description, t.name).toContain("confirm=true");
      await expect(
        t.run({ serverId: "ins_1", serverName: "x" })
      ).rejects.toThrow(/confirm=true/);
    }
    for (const t of all.filter((x) => !x.write)) {
      expect(t.annotations.readOnlyHint, t.name).toBe(true);
    }
  });
});

describe("tool errors", () => {
  const apiError = (status, code, extra = {}) =>
    Object.assign(new Error("Said by the API."), {
      status,
      code,
      requestId: "req_1",
      ...extra,
    });

  it("carry the API's code on every status, the wait on 429, and no stack", () => {
    for (const status of [400, 401, 402, 403, 404, 409, 429, 500]) {
      const text = formatError(
        apiError(status, `code_${status}`, { retryAfter: 9 })
      );
      expect(text, String(status)).toContain(`HTTP ${status}, code_${status}`);
      expect(text).not.toMatch(/\n\s+at /);
    }
    expect(
      formatError(apiError(429, "rate_limited", { retryAfter: 9 }))
    ).toContain("Retry after 9 seconds");
    for (const [status, code, next] of [
      [402, "insufficient_balance", /add credit/i],
      [402, "owner_debt_elsewhere", /another organization/],
      [503, "no_capacity", /list_plans/],
      [403, "key_limit_reached", /raise the key's limit/],
      [403, "member_limit_reached", /raise the member's limit/],
      [409, "ownership_debt", /zero or above/],
      [403, "org_suspended", /contact support/],
    ]) {
      const text = formatError(apiError(status, code));
      expect(text, code).toContain(`HTTP ${status}, ${code}`);
      expect(text, code).toMatch(next);
    }
    // A key at its limit is not a read-only key.
    expect(formatError(apiError(403, "key_limit_reached"))).not.toContain(
      "read-only"
    );
    expect(formatError(apiError(403, "forbidden"))).toContain("read-only");
    const bug = new TypeError("x is undefined");
    expect(formatError(bug)).toBe("x is undefined");
  });
});

describe("README", () => {
  it("documents every optional filter of the list tools", () => {
    const readme = readFileSync(
      new URL("../README.md", import.meta.url),
      "utf8"
    );
    const section = readme.slice(readme.indexOf("## List filters"));
    expect(section.length).toBeGreaterThan(20);
    for (const t of all.filter((x) => x.name.startsWith("list_"))) {
      const required = new Set(t.inputSchema.required ?? []);
      const filters = Object.keys(t.inputSchema.properties).filter(
        (k) => k !== "limit" && !required.has(k)
      );
      if (filters.length === 0) {
        continue;
      }
      const row = section
        .split("\n")
        .find((l) => l.startsWith(`| \`${t.name}\` |`));
      expect(row, t.name).toBeDefined();
      for (const f of filters) {
        expect(row, `${t.name}.${f}`).toContain(`\`${f}\``);
      }
    }
  });
});

describe("apidly-mcp over stdio", () => {
  it("starts with a local stub API and answers initialize, tools/list and tools/call", async () => {
    const seen = [];
    const http = createHttpServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/api/v1/balance")) {
        res.end(JSON.stringify({ balance: { balanceUsd: "12.50" } }));
      } else {
        res.statusCode = 404;
        res.setHeader("x-request-id", "req_stub");
        res.end(
          JSON.stringify({
            error: { code: "not_found", message: "No such server." },
          })
        );
      }
    });
    await new Promise((r) => http.listen(0, "127.0.0.1", r));
    const { port } = http.address();
    const bin = fileURLToPath(new URL("../bin/apidly-mcp.js", import.meta.url));
    const child = spawn(
      process.execPath,
      [bin, "--base-url", `http://127.0.0.1:${port}`],
      {
        env: { PATH: process.env.PATH, APIDLY_API_KEY: KEY },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const reply = async (id) => {
      for (let i = 0; i < 200; i++) {
        const line = out.split("\n").find((l) => l && JSON.parse(l).id === id);
        if (line) {
          return JSON.parse(line);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`no reply to ${id}; stderr: ${err}`);
    };
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      });
      expect((await reply(1)).result.serverInfo.name).toBeTruthy();
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const names = (await reply(2)).result.tools.map((t) => t.name);
      expect(names).toContain("get_balance");
      expect(names).not.toContain("destroy_server");
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_balance", arguments: {} },
      });
      const ok = await reply(3);
      expect(ok.result.isError).toBeUndefined();
      expect(JSON.parse(ok.result.content[0].text).balance.balanceUsd).toBe(
        "12.50"
      );
      send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "get_server", arguments: { serverId: "ins_x" } },
      });
      const bad = await reply(4);
      expect(bad.result.isError).toBe(true);
      expect(bad.result.content[0].text).toContain(
        "HTTP 404, not_found, request req_stub"
      );
      child.stdin.end();
      const code = await new Promise((r) => child.on("close", r));
      expect(code).toBe(0);
      // stdout is only JSON-RPC lines; the key went to the API and nowhere else.
      for (const l of out.split("\n").filter(Boolean)) {
        expect(JSON.parse(l).jsonrpc).toBe("2.0");
      }
      expect(out + err).not.toContain(KEY);
      expect(seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true);
    } finally {
      child.kill();
      http.close();
    }
  }, 20_000);
});
