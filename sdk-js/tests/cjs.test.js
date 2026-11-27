// The CommonJS build (scripts/build-cjs.mjs): the rewrite itself, that it is complete and deterministic, and that on Node
// `require("@apidly/sdk")` and `import "@apidly/sdk"` share one copy of the error classes.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildCjs,
  pkgDir,
  scanModule,
  toCommonJs,
  toCtsDeclarations,
} from "../scripts/build-cjs.mjs";
import * as esm from "../src/index.js";

/**
 * Evaluates CommonJS text with a fake `require`, returns its `exports`.
 * @param {string} code @param {Record<string, any>} [modules] @returns {Record<string, any>}
 */
function evalCjs(code, modules = {}) {
  /** @type {Record<string, any>} */
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require: (/** @type {string} */ spec) => {
      if (!(spec in modules)) {
        throw new Error(`unexpected require(${spec})`);
      }
      return modules[spec];
    },
  });
  return exports;
}

describe("scanModule / toCommonJs", () => {
  it("rewrites named imports and every supported export form", () => {
    const src = [
      'import { a, b as c } from "./dep.js";',
      "export const X = a + c;",
      "export function f() { return { export: 1, import: 2 }; }",
      "export async function g() { return 1; }",
      "export function* h() { yield 1; }",
      "export class K extends Error {}",
      "const local = 5;",
      "export { local as renamed };",
      'export { y } from "./other.js";',
      "export {};",
    ].join("\n");
    const out = toCommonJs(src);
    expect(out.exports).toEqual(["X", "f", "g", "h", "K", "renamed", "y"]);
    expect(out.deps).toEqual(["./dep.js", "./other.js"]);
    const ex = evalCjs(out.code, {
      "./dep.cjs": { a: 1, b: 2 },
      "./other.cjs": { y: "why" },
    });
    expect(ex.X).toBe(3);
    expect(ex.f()).toEqual({ export: 1, import: 2 });
    expect(ex.renamed).toBe(5);
    expect(ex.y).toBe("why");
    expect(typeof ex.K).toBe("function");
    expect(out.code.startsWith('"use strict";\n')).toBe(true);
  });

  it("ignores keywords inside strings, templates, comments and regular expressions", () => {
    const src = [
      "// export const NOT1 = 1;",
      "/* import { x } from 'y';\nexport const NOT2 = 2; */",
      'const s = "export const NOT3 = 3;";',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source under test holds a template literal on purpose
      "const t = `line\nexport const NOT4 = ${`nested ${'}'}`}\nimport { z } from 'q';`;",
      "const r = /export const [/]NOT5/g;",
      "const d = 4 / 2 / 1;",
      "const o = { import: 1, export: () => 2 };",
      "export const REAL = [s, t, r.source, d, o.import];",
    ].join("\n");
    expect(scanModule(src).map((s) => s.keyword)).toEqual(["export"]);
    const ex = evalCjs(toCommonJs(src).code);
    expect(Object.keys(ex)).toEqual(["REAL"]);
    expect(ex.REAL[3]).toBe(2);
  });

  it("refuses what it cannot rewrite faithfully", () => {
    for (const bad of [
      "export default 1;",
      "export let x = 1;",
      "export var x = 1;",
      "export const a = 1, b = 2;",
      "export const { a } = obj;",
      'import x from "./x.js";',
      'import * as x from "./x.js";',
      'import "./x.js";',
      'import { a } from "node:fs";',
      'import { a } from "./x.mjs";',
      'const m = import("./x.js");',
      "const u = import.meta.url;",
      "const a = 1; export { a as default };",
    ]) {
      expect(() => toCommonJs(bad), bad).toThrow(/build-cjs/);
    }
  });

  it("expands `export *` from the names of the target module", () => {
    const out = toCommonJs('export * from "./t.js";', (spec) =>
      spec === "./t.js" ? ["A", "B"] : []
    );
    expect(out.exports).toEqual(["A", "B"]);
  });

  it("points declaration specifiers at the .d.cts siblings", () => {
    expect(
      toCtsDeclarations(
        'export { A } from "./client.js";\nlet x: import("./types.js").T;\nimport("pkg/a.js");'
      )
    ).toBe(
      'export { A } from "./client.cjs";\nlet x: import("./types.cjs").T;\nimport("pkg/a.js");'
    );
  });
});

describe("dist/cjs", () => {
  /** @type {Record<string, string[]>} */
  let names;
  const load = createRequire(import.meta.url);
  beforeAll(() => {
    names = buildCjs({ types: false });
  });

  it("exports exactly what the ES module exports, module by module", async () => {
    for (const [file, list] of Object.entries(names)) {
      const mod = await import(
        /* @vite-ignore */ pathToFileURL(path.join(pkgDir, "src", file)).href
      );
      expect([...list].sort(), file).toEqual(Object.keys(mod).sort());
      const cjs = load(
        path.join(pkgDir, "dist/cjs", file.replace(".js", ".cjs"))
      );
      expect(Object.keys(cjs).sort(), file).toEqual(Object.keys(mod).sort());
    }
    expect(names["index.js"].sort()).toEqual(Object.keys(esm).sort());
  });

  it("is byte-for-byte the same on a second build", () => {
    const read = () =>
      Object.keys(names).map((f) =>
        readFileSync(
          path.join(pkgDir, "dist/cjs", f.replace(".js", ".cjs")),
          "utf8"
        )
      );
    const first = read();
    buildCjs({ types: false });
    expect(read()).toEqual(first);
  });

  it("resolves through the exports map on Node, with one copy of the classes for require and import", () => {
    const dir = path.join(pkgDir, "dist/test-shims");
    mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, "identity-probe.mjs");
    // Self-reference: a file inside the package resolves "@apidly/sdk" through its own exports map.
    writeFileSync(
      probe,
      [
        'import { createRequire } from "node:module";',
        'import * as viaImport from "@apidly/sdk";',
        'const viaRequire = createRequire(import.meta.url)("@apidly/sdk");',
        "const e = new viaRequire.NotFoundError({ status: 404, code: 'not_found', message: 'x' });",
        "console.log(JSON.stringify({",
        "  same: viaImport.ApiError === viaRequire.ApiError && viaImport.Apidly === viaRequire.Apidly,",
        "  instanceOf: e instanceof viaImport.ApiError && e instanceof viaImport.ApidlyError,",
        "  resolved: createRequire(import.meta.url).resolve('@apidly/sdk'),",
        "  keys: Object.keys(viaImport).length,",
        "}));",
        "",
      ].join("\n")
    );
    const out = JSON.parse(
      execFileSync(process.execPath, [probe], { encoding: "utf8" })
    );
    expect(out.same).toBe(true);
    expect(out.instanceOf).toBe(true);
    expect(out.resolved).toBe(path.join(pkgDir, "dist/cjs/index.cjs"));
    expect(out.keys).toBe(Object.keys(esm).length);
  });
});
