#!/usr/bin/env node
// Builds the CommonJS copy of the SDK so `require("@apidly/sdk")` works on every Node the package supports (Node 18 and
// Node 20 before 20.19 cannot `require()` an ES module). No bundler and no dependency: the source is plain ESM with JSDoc
// types and only uses static, named imports and exports between its own files, so a small statement-level rewrite is
// enough. Anything outside that subset (default exports, namespace imports, `let` exports, dynamic `import()`,
// `import.meta`, a package import) stops the build instead of being guessed at.
//
//   node scripts/build-cjs.mjs          writes dist/cjs/*.cjs, dist/cjs/*.d.cts (from types/, run build:types first)
//                                       and dist/node/index.mjs
//
// Output (deterministic: same sources, same bytes):
//   dist/cjs/<module>.cjs     one CommonJS file per src module, `require("./x.cjs")` between them
//   dist/cjs/<module>.d.cts   the declarations from types/, specifiers moved to .cjs so TypeScript reads them as CommonJS
//   dist/node/index.mjs       what `import` loads on Node: re-exports the CommonJS build, so `import` and `require` in one
//                             process share ONE copy of the classes (`instanceof ApiError` holds across both). Runtimes
//                             other than Node (browsers, workers, Deno, bundlers for the web) still load src/ directly.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const pkgDir = path.resolve(here, "..");

const KEYWORDS_BEFORE_REGEX = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);
const ID_START = /[A-Za-z_$]/;
const ID_PART = /[\w$]/;

/**
 * Finds the top-level `import` / `export` statements of an ES module. Skips strings, template literals (with nested
 * `${}`), comments and regular expression literals, so a keyword inside any of them, or a property such as `export:`
 * inside an object, is never taken for a statement.
 * @param {string} code
 * @returns {{ keyword: "import" | "export", start: number, end: number, commas: number }[]} `end` is the index just
 *   after the statement's `;` (or -1 when none was found before the next top-level statement), `commas` the number of
 *   top-level commas inside it.
 */
export function scanModule(code) {
  /** @type {{ keyword: "import" | "export", start: number, end: number, commas: number }[]} */
  const found = [];
  /** @type {("(" | "[" | "{" | "${")[]} */
  const stack = [];
  /** @type {string | null} last significant token: a punctuator char, or "id:<word>", "num", "str", "re" */
  let last = null;
  /** @type {{ keyword: "import" | "export", start: number, end: number, commas: number } | null} */
  let open = null; // statement waiting for its `;`
  let i = 0;
  const n = code.length;
  /** @param {string} msg @returns {never} */
  const fail = (msg) => {
    const line = code.slice(0, i).split("\n").length;
    throw new Error(`build-cjs: ${msg} (line ${line})`);
  };

  /** @param {string} q */
  const skipString = (q) => {
    i++;
    while (i < n && code[i] !== q) {
      if (code[i] === "\\") {
        i++;
      } else if (code[i] === "\n") {
        fail("unterminated string");
      }
      i++;
    }
    if (i >= n) {
      fail("unterminated string");
    }
    i++;
  };
  // Scans template text from i (just after ` or the } closing a substitution) to the closing ` or the next `${`.
  const skipTemplate = () => {
    while (i < n) {
      const c = code[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        i++;
        return;
      }
      if (c === "$" && code[i + 1] === "{") {
        i += 2;
        stack.push("${");
        return;
      }
      i++;
    }
    fail("unterminated template literal");
  };
  const skipRegex = () => {
    i++;
    let inClass = false;
    while (i < n) {
      const c = code[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "\n") {
        fail("unterminated regular expression");
      }
      if (inClass) {
        if (c === "]") {
          inClass = false;
        }
      } else if (c === "[") {
        inClass = true;
      } else if (c === "/") {
        i++;
        while (i < n && ID_PART.test(code[i])) {
          i++;
        }
        return;
      }
      i++;
    }
    fail("unterminated regular expression");
  };
  const regexAllowed = () => {
    if (last === null) {
      return true;
    }
    if (last.startsWith("id:")) {
      return KEYWORDS_BEFORE_REGEX.has(last.slice(3));
    }
    return !(
      last === "num" ||
      last === "str" ||
      last === "re" ||
      last === ")" ||
      last === "]" ||
      last === "}"
    );
  };

  while (i < n) {
    const c = code[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "/" && code[i + 1] === "/") {
      while (i < n && code[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      const close = code.indexOf("*/", i + 2);
      if (close < 0) {
        fail("unterminated comment");
      }
      i = close + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      skipString(c);
      last = "str";
      continue;
    }
    if (c === "`") {
      i++;
      skipTemplate();
      last = "str";
      continue;
    }
    if (c === "/") {
      if (regexAllowed()) {
        skipRegex();
        last = "re";
      } else {
        i++;
        last = "/";
      }
      continue;
    }
    if (ID_START.test(c)) {
      const s = i;
      while (i < n && ID_PART.test(code[i])) {
        i++;
      }
      const word = code.slice(s, i);
      const prevDot = last === ".";
      if (
        (word === "import" || word === "export") &&
        !prevDot &&
        stack.length === 0
      ) {
        const rest = code.slice(i).match(/^\s*(.)/)?.[1];
        if (word === "import" && (rest === "(" || rest === ".")) {
          fail("dynamic import() and import.meta are not supported");
        }
        if (last === null || last === ";" || last === "}") {
          if (open) {
            fail(`${open.keyword} statement without a closing ';'`);
          }
          open = {
            keyword: /** @type {"import" | "export"} */ (word),
            start: s,
            end: -1,
            commas: 0,
          };
          found.push(open);
        }
      } else if (word === "import" && !prevDot) {
        const rest = code.slice(i).match(/^\s*(.)/)?.[1];
        if (rest === "(" || rest === ".") {
          fail("dynamic import() and import.meta are not supported");
        }
      }
      last = `id:${word}`;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(code[i + 1] ?? ""))) {
      while (i < n && /[\w.]/.test(code[i])) {
        i++;
      }
      last = "num";
      continue;
    }
    // punctuators
    if (c === "(" || c === "[" || c === "{") {
      stack.push(c);
    } else if (c === ")" || c === "]") {
      if (stack.pop() !== (c === ")" ? "(" : "[")) {
        fail(`unbalanced '${c}'`);
      }
    } else if (c === "}") {
      const top = stack.pop();
      if (top === "${") {
        i++;
        skipTemplate();
        last = "str";
        continue;
      }
      if (top !== "{") {
        fail("unbalanced '}'");
      }
    } else if (stack.length === 0 && open) {
      if (c === ";") {
        open.end = i + 1;
        open = null;
      } else if (c === ",") {
        open.commas++;
      }
    }
    // A declaration (`export function f() {}`, `export class A {}`) has no `;`: it ends at its closing brace.
    if (
      c === "}" &&
      stack.length === 0 &&
      open &&
      /^export\s+(async\s+)?(function|class)\b/.test(code.slice(open.start))
    ) {
      open.end = i + 1;
      open = null;
    }
    last = c;
    i++;
  }
  if (stack.length > 0) {
    fail("unbalanced brackets at end of file");
  }
  if (open) {
    fail(`${open.keyword} statement without a closing ';'`);
  }
  return found;
}

const NAME = "[A-Za-z_$][\\w$]*";
/** @param {string} list text between `{` and `}` @returns {{ name: string, as: string }[]} */
function parseSpecifiers(list, /** @type {string} */ what) {
  const items = list
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.map((item) => {
    const m = new RegExp(`^(${NAME})(?:\\s+as\\s+(${NAME}))?$`).exec(item);
    if (!m || m[1] === "default" || m[2] === "default") {
      throw new Error(`build-cjs: unsupported ${what} specifier '${item}'`);
    }
    return { name: m[1], as: m[2] ?? m[1] };
  });
}
/** "./x.js" → "./x.cjs"; anything else (a package, another extension) is refused: the SDK has no dependencies. */
function localSpecifier(/** @type {string} */ spec) {
  if (!/^\.\/[\w.-]+\.js$/.test(spec)) {
    throw new Error(
      `build-cjs: only './<file>.js' imports are supported, got '${spec}'`
    );
  }
  return spec.replace(/\.js$/, ".cjs");
}

/**
 * Rewrites one ES module as CommonJS.
 * @param {string} code
 * @param {(spec: string) => string[]} namesOf export names of a local module, for `export * from`
 * @returns {{ code: string, exports: string[], deps: string[] }}
 */
export function toCommonJs(code, namesOf = () => []) {
  const statements = scanModule(code);
  /** @type {[string, string][]} exported name → expression */
  const exported = [];
  const deps = [];
  let out = "";
  let pos = 0;
  /** @param {string} name @param {string} expr */
  const add = (name, expr) => {
    if (exported.some(([n]) => n === name)) {
      throw new Error(`build-cjs: '${name}' is exported twice`);
    }
    exported.push([name, expr]);
  };
  for (const st of statements) {
    out += code.slice(pos, st.start);
    const text = code.slice(st.start, st.end < 0 ? undefined : st.end);
    let m;
    if (st.keyword === "import") {
      m = /^import\s*\{([^}]*)\}\s*from\s*(["'])([^"']+)\2\s*;$/.exec(text);
      if (!m) {
        throw new Error(
          `build-cjs: only 'import { a, b as c } from "./x.js";' is supported, got: ${text.slice(0, 80)}`
        );
      }
      const spec = localSpecifier(m[3]);
      deps.push(m[3]);
      const names = parseSpecifiers(m[1], "import")
        .map(({ name, as }) => (name === as ? name : `${name}: ${as}`))
        .join(", ");
      out += `const { ${names} } = require(${JSON.stringify(spec)});`;
      pos = st.end;
      continue;
    }
    // export lists: nothing is emitted in place, the names go to the footer
    /** @type {[RegExp, (m: RegExpExecArray) => void][]} */
    const lists = [
      [/^export\s*\{\s*\}\s*;$/, () => undefined],
      [
        /^export\s*\{([^}]*)\}\s*from\s*(["'])([^"']+)\2\s*;$/,
        (r) => {
          const spec = localSpecifier(r[3]);
          deps.push(r[3]);
          for (const { name, as } of parseSpecifiers(r[1], "export")) {
            add(as, `require(${JSON.stringify(spec)}).${name}`);
          }
        },
      ],
      [
        /^export\s*\*\s*from\s*(["'])([^"']+)\1\s*;$/,
        (r) => {
          const spec = localSpecifier(r[2]);
          deps.push(r[2]);
          for (const name of namesOf(r[2])) {
            add(name, `require(${JSON.stringify(spec)}).${name}`);
          }
        },
      ],
      [
        /^export\s*\{([^}]*)\}\s*;$/,
        (r) => {
          for (const { name, as } of parseSpecifiers(r[1], "export")) {
            add(as, name);
          }
        },
      ],
    ];
    const list = lists.find(([re]) => re.test(text));
    if (list) {
      list[1](/** @type {RegExpExecArray} */ (list[0].exec(text)));
      pos = st.end;
      continue;
    }
    m = new RegExp(
      `^export\\s+((?:async\\s+)?function\\s*\\*?\\s*(${NAME})|class\\s+(${NAME})|const\\s+(${NAME})\\s*=)`
    ).exec(text);
    if (!m) {
      throw new Error(
        `build-cjs: unsupported export form (default, let/var, destructuring?): ${text.slice(0, 80)}`
      );
    }
    if (m[4] && st.commas > 0) {
      throw new Error(
        `build-cjs: 'export const ${m[4]}' declares several names; split it into one export per name`
      );
    }
    const name = m[2] ?? m[3] ?? m[4];
    add(name, name);
    // Drop the `export` keyword and keep the declaration where it is.
    out += text.slice(text.indexOf(m[1]));
    pos = st.end < 0 ? code.length : st.end;
  }
  out += code.slice(pos);
  const footer = exported.map(([n, e]) => `exports.${n} = ${e};`).join("\n");
  return {
    code: `"use strict";\n${out.replace(/\s*$/, "\n")}${footer ? `\n${footer}\n` : ""}`,
    exports: exported.map(([n]) => n),
    deps,
  };
}

/** Moves the declaration specifiers from ./x.js to ./x.cjs so a .d.cts file reaches its sibling .d.cts files. */
export function toCtsDeclarations(/** @type {string} */ dts) {
  return dts.replace(
    /(\bfrom\s*|\bimport\(\s*)(["'])(\.\/[\w.-]+)\.js\2/g,
    (
      /** @type {string} */ _,
      /** @type {string} */ lead,
      /** @type {string} */ q,
      /** @type {string} */ base
    ) => `${lead}${q}${base}.cjs${q}`
  );
}

/**
 * Builds dist/cjs and dist/node from src/ (and types/ for the declarations). Returns the export names per module.
 * @param {{ dir?: string, types?: boolean }} [opts] `types: false` skips the .d.cts files (when types/ is not built)
 */
export function buildCjs({ dir = pkgDir, types = true } = {}) {
  const srcDir = path.join(dir, "src");
  const modules = readdirSync(srcDir)
    .filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"))
    .sort();
  const sources = new Map(
    modules.map((f) => [f, readFileSync(path.join(srcDir, f), "utf8")])
  );
  /** @type {Map<string, { code: string, exports: string[], deps: string[] }>} */
  const done = new Map();
  const visiting = new Set();
  /** @param {string} file @returns {{ code: string, exports: string[], deps: string[] }} */
  const convert = (file) => {
    const ready = done.get(file);
    if (ready) {
      return ready;
    }
    if (visiting.has(file)) {
      // Requires are read once at load time, so a cycle would see half-built exports.
      throw new Error(`build-cjs: import cycle through ${file}`);
    }
    if (!sources.has(file)) {
      throw new Error(`build-cjs: src/${file} does not exist`);
    }
    visiting.add(file);
    const result = toCommonJs(
      sources.get(file) ?? "",
      (spec) => convert(spec.slice(2)).exports
    );
    for (const d of result.deps) {
      convert(d.slice(2));
    }
    visiting.delete(file);
    done.set(file, result);
    return result;
  };
  for (const f of modules) {
    convert(f);
  }

  const cjsDir = path.join(dir, "dist/cjs");
  const nodeDir = path.join(dir, "dist/node");
  if (types) {
    rmSync(cjsDir, { recursive: true, force: true });
  } else if (existsSync(cjsDir)) {
    // Without types/ (tests, `test:cjs`) keep the .d.cts files of an earlier full build; replace only the code.
    for (const f of readdirSync(cjsDir).filter((x) => x.endsWith(".cjs"))) {
      rmSync(path.join(cjsDir, f));
    }
  }
  rmSync(nodeDir, { recursive: true, force: true });
  mkdirSync(cjsDir, { recursive: true });
  mkdirSync(nodeDir, { recursive: true });
  for (const f of modules) {
    writeFileSync(
      path.join(cjsDir, f.replace(/\.js$/, ".cjs")),
      done.get(f)?.code ?? ""
    );
  }
  if (types) {
    const typesDir = path.join(dir, "types");
    for (const f of modules) {
      const dts = path.join(typesDir, f.replace(/\.js$/, ".d.ts"));
      if (!existsSync(dts)) {
        throw new Error(
          `build-cjs: ${path.relative(dir, dts)} is missing: run build:types first`
        );
      }
      writeFileSync(
        path.join(cjsDir, f.replace(/\.js$/, ".d.cts")),
        toCtsDeclarations(readFileSync(dts, "utf8"))
      );
    }
  }
  const names = done.get("index.js")?.exports ?? [];
  writeFileSync(
    path.join(nodeDir, "index.mjs"),
    [
      "// Node's `import` entry: the CommonJS build re-exported, so `import` and `require` share one copy of every class.",
      'import sdk from "../cjs/index.cjs";',
      "",
      ...names.map((n) => `export const ${n} = sdk.${n};`),
      "",
    ].join("\n")
  );
  return Object.fromEntries(
    modules.map((f) => [f, done.get(f)?.exports ?? []])
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const types = !process.argv.includes("--no-types");
  const names = buildCjs({ types });
  console.log(
    `build-cjs: ${Object.keys(names).length} modules, ${names["index.js"]?.length ?? 0} exports from index`
  );
}
