// Runs the whole test suite against the CommonJS build (dist/cjs, made by `node scripts/build-cjs.mjs`): every
// `../src/<module>.js` import in the tests is redirected to a shim that loads dist/cjs/<module>.cjs through Node's own
// `require`, so what is tested is exactly what `require("@apidly/sdk")` runs.
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));
const cjsDir = path.join(here, "dist/cjs");
const shimDir = path.join(here, "dist/test-shims");
const load = createRequire(import.meta.url);

mkdirSync(shimDir, { recursive: true });
for (const file of readdirSync(cjsDir).filter((f) => f.endsWith(".cjs"))) {
  const names = Object.keys(load(path.join(cjsDir, file)));
  writeFileSync(
    path.join(shimDir, file.replace(/\.cjs$/, ".mjs")),
    [
      'import { createRequire } from "node:module";',
      `const m = createRequire(import.meta.url)(${JSON.stringify(path.join(cjsDir, file))});`,
      ...names.map((n) => `export const ${n} = m.${n};`),
      "",
    ].join("\n")
  );
}

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^\.\.\/src\/([\w-]+)\.js$/,
        replacement: path.join(shimDir, "$1.mjs"),
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.js"],
    exclude: ["tests/cjs.test.js"],
  },
});
