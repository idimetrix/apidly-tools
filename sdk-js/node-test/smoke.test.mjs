// Runtime smoke test on plain `node --test`, so it runs on the oldest Node in `engines` (vitest needs a newer one).
// Both builds the package ships are exercised: the ESM source and the CommonJS build in dist/cjs.
// Run: node --test node-test/smoke.test.mjs   (needs dist/cjs, made by `node scripts/build-cjs.mjs`)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { after, before, describe, it } from "node:test";

const require = createRequire(import.meta.url);
const esm = await import("../src/index.js");
const cjs = require("../dist/cjs/index.cjs");

const KEY = "apidly_smoke_key";
const seen = [];
let base = "";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => {
    body += d;
  });
  req.on("end", () => {
    seen.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      body,
    });
    res.setHeader("content-type", "application/json");
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/api/v1/me") {
      res.end(
        JSON.stringify({
          org: { id: "org_1" },
          key: { id: "key_1" },
          balance: { balanceUsd: "12.50" },
        })
      );
    } else if (path === "/api/v1/servers" && req.method === "GET") {
      res.end(
        JSON.stringify({
          servers: [{ id: "srv_1", name: "a" }],
          nextCursor: null,
        })
      );
    } else if (path === "/api/v1/servers/srv_missing") {
      res.statusCode = 404;
      res.setHeader("x-request-id", "req_smoke");
      res.end(
        JSON.stringify({
          error: { code: "not_found", message: "No such server." },
        })
      );
    } else {
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          error: {
            code: "not_found",
            message: `unexpected ${req.method} ${path}`,
          },
        })
      );
    }
  });
});

before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

for (const [label, sdk] of [
  ["ESM (src)", esm],
  ["CommonJS (dist/cjs)", cjs],
]) {
  describe(`@apidly/sdk ${label} on Node ${process.version}`, () => {
    it("exports the client, errors and helpers", () => {
      for (const name of [
        "Apidly",
        "createClient",
        "NotFoundError",
        "ApiError",
        "verifyWebhook",
        "OPERATIONS",
        "SDK_VERSION",
      ]) {
        assert.ok(name in sdk, `missing export ${name}`);
      }
    });

    it("calls me(), lists servers and maps a 404 to NotFoundError", async () => {
      const c = new sdk.Apidly({ apiKey: KEY, baseUrl: base });
      const me = await c.me();
      assert.equal(me.balance.balanceUsd, "12.50");
      const page = await c.servers.list();
      assert.equal(JSON.stringify(page).includes("srv_1"), true);
      await assert.rejects(
        c.servers.get("srv_missing"),
        (e) => e instanceof sdk.NotFoundError
      );
      const last = seen.filter((s) => s.url.startsWith("/api/v1/"));
      assert.ok(last.length >= 3);
      assert.ok(last.every((s) => s.auth === `Bearer ${KEY}`));
    });

    it("refuses a path-traversal id before any request", async () => {
      const before = seen.length;
      const c = new sdk.Apidly({ apiKey: KEY, baseUrl: base });
      await assert.rejects(() => c.servers.get(".."));
      assert.equal(seen.length, before);
    });

    it("verifies a webhook signature", async () => {
      const { createHmac } = await import("node:crypto");
      const secret = "whsec_smoke";
      const payload = JSON.stringify({ id: "evt_1", type: "server.ready" });
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", secret)
        .update(`${t}.${payload}`)
        .digest("hex");
      const header = `t=${t},v1=${sig}`;
      const ok = await sdk.verifyWebhook(payload, header, secret);
      assert.equal(ok, true);
      assert.equal(
        await sdk.verifyWebhook(`${payload} `, header, secret),
        false
      );
    });
  });
}
