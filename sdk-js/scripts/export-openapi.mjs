#!/usr/bin/env node
// Writes the OpenAPI document of /api/v1 to the SDK test snapshots.
//   node packages/sdk-js/scripts/export-openapi.mjs          rewrite both snapshots
//   node packages/sdk-js/scripts/export-openapi.mjs --check  exit 1 when a snapshot is out of date
// It loads apps/web/src/lib/api/v1/openapi.ts through Vite (same aliases as the web tests); no server is started.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const web = path.join(repo, "apps/web");
const targets = [
  path.join(repo, "packages/sdk-js/tests/openapi.snapshot.json"),
  path.join(repo, "packages/sdk-python/tests/openapi.snapshot.json"),
];
const check = process.argv.includes("--check");

const requireFromWeb = createRequire(path.join(web, "package.json"));
// pnpm does not hoist vite; resolve it through vitest, which depends on it.
const vitestDir = path.dirname(requireFromWeb.resolve("vitest/package.json"));
const requireFromVitest = createRequire(path.join(vitestDir, "package.json"));
const vite = await import(
  pathToFileURL(requireFromVitest.resolve("vite")).href
);
const server = await vite.createServer({
  root: web,
  configFile: false,
  logLevel: "error",
  appType: "custom",
  oxc: { jsx: { runtime: "automatic" } },
  server: { middlewareMode: true, hmr: false, watch: null },
  resolve: {
    alias: {
      "@": path.join(web, "src"),
      "server-only": path.join(web, "test/server-only-stub.ts"),
    },
  },
});
let spec;
try {
  const mod = await server.ssrLoadModule("/src/lib/api/v1/openapi.ts");
  spec = mod.buildOpenApi("https://apidly.com");
} finally {
  await server.close();
}
// Format with the repo's Biome so `pnpm check` accepts the snapshots as written.
const raw = `${JSON.stringify(spec, null, 2)}\n`;
const biome = path.join(repo, "node_modules/.bin/biome");
const formatted = existsSync(biome)
  ? spawnSync(biome, ["format", "--stdin-file-path=openapi.snapshot.json"], {
      input: raw,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      cwd: repo,
    })
  : null;
const text = formatted?.status === 0 ? formatted.stdout : raw;
let stale = false;
for (const file of targets) {
  if (check) {
    if (!existsSync(file) || readFileSync(file, "utf8") !== text) {
      stale = true;
      console.error(`stale: ${path.relative(repo, file)}`);
    }
  } else {
    writeFileSync(file, text);
    console.log(`wrote ${path.relative(repo, file)}`);
  }
}
process.exit(stale ? 1 : 0);
