// Runtime smoke test on plain `node --test`, so it runs on the oldest Node in `engines` (vitest needs a newer one).
// Starts the real `apidly-mcp` bin over stdio with the running Node against a local stub API.
// Run: node --test node-test/smoke.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/apidly-mcp.js", import.meta.url));
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
);
const KEY = "apidly_smoke_key";
const seen = [];
let base = "";

const server = createServer((req, res) => {
  seen.push({ url: req.url, auth: req.headers.authorization });
  res.setHeader("content-type", "application/json");
  if (req.url.startsWith("/api/v1/balance")) {
    res.end(JSON.stringify({ balance: { balanceUsd: "12.50" } }));
  } else {
    res.statusCode = 404;
    res.setHeader("x-request-id", "req_smoke");
    res.end(
      JSON.stringify({
        error: { code: "not_found", message: "No such server." },
      })
    );
  }
});

before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

describe(`apidly-mcp on Node ${process.version}`, () => {
  it("prints its version", async () => {
    const child = spawn(process.execPath, [bin, "--version"], {
      env: { PATH: process.env.PATH },
    });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    const code = await new Promise((r) => child.on("close", r));
    assert.equal(code, 0);
    assert.equal(out.trim(), pkg.version);
  });

  it("answers initialize, tools/list and tools/call over stdio", async () => {
    const child = spawn(process.execPath, [bin, "--base-url", base], {
      env: { PATH: process.env.PATH, APIDLY_API_KEY: KEY },
      stdio: ["pipe", "pipe", "pipe"],
    });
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
      for (let i = 0; i < 400; i++) {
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
      const init = await reply(1);
      assert.ok(init.result.serverInfo.name);
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const tools = (await reply(2)).result.tools;
      const names = tools.map((t) => t.name);
      assert.ok(names.includes("get_balance"));
      assert.ok(
        !names.includes("destroy_server"),
        "write tools must be opt-in"
      );
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_balance", arguments: {} },
      });
      const call = await reply(3);
      assert.ok(!call.result.isError, JSON.stringify(call));
      assert.match(JSON.stringify(call.result.content), /12\.50/);
      assert.ok(
        seen.some(
          (s) =>
            s.url.startsWith("/api/v1/balance") && s.auth === `Bearer ${KEY}`
        )
      );
      assert.ok(
        !(out.includes(KEY) || err.includes(KEY)),
        "the API key must not be echoed"
      );
    } finally {
      child.kill();
    }
  });
});
