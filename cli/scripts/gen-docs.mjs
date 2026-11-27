#!/usr/bin/env node
// @ts-nocheck -- build script over untyped JSON maps; its behaviour is covered by cli.docs.test.js and `--check`.
// Regenerates the CLI reference from the command registry, in English and in every translated locale.
//   node packages/cli/scripts/gen-docs.mjs                 rewrite apps/web/content/<locale>/docs/cli.md (all 25) and the
//                                                          README block
//   node packages/cli/scripts/gen-docs.mjs --check         exit 1 when any of them is out of date, or when a locale's
//                                                          translations (scripts/docs-i18n/<locale>.json) lack an entry,
//                                                          were made from older English, carry entries nothing uses, or
//                                                          change a code span, link or placeholder of the English
//                                                          or keep a copy of the English text that
//                                                          docs-i18n-same-as-english.json does not allow (with a reason)
//   node packages/cli/scripts/gen-docs.mjs --todo de       print the entries de lacks or must re-translate, as JSON
//   node packages/cli/scripts/gen-docs.mjs --report-missing [--json]
//                                                          per locale: entries with no translation, entries whose text is
//                                                          still the English (allowed ones listed apart), and allow-list
//                                                          entries that match nothing; never fails
// Command names, usage lines, flags, code blocks and API operations always come from the registry and are never
// translated; the translations hold only prose (see the Translate typedef in render-docs.js).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commands } from "../src/commands.js";
import {
  english,
  FEATURE_GATES,
  fill,
  renderDocs,
  renderIndex,
} from "./render-docs.js";
import { renderReadme } from "./render-readme.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const contentRoot = path.resolve(here, "../../../apps/web/content");
const docs = path.join(contentRoot, "en/docs/cli.md");
const readme = path.resolve(here, "../README.md");
const i18nRoot = path.join(here, "docs-i18n");
const sameAsEnglishFile = path.join(here, "docs-i18n-same-as-english.json");

/**
 * Entries whose translation may be the English text itself (a protocol name, a bare placeholder, a word the language
 * shares), each with a reason. Any other copy of the English is a translation gap: the page would show English silently.
 * @type {{ key: string, locales: string[], reason: string }[]}
 */
const SAME_AS_ENGLISH = JSON.parse(
  readFileSync(sameAsEnglishFile, "utf8")
).allow;
for (const a of SAME_AS_ENGLISH) {
  if (!(a.key && Array.isArray(a.locales) && a.reason?.trim())) {
    throw new Error(
      `${path.basename(sameAsEnglishFile)}: every entry needs a key, locales and a reason`
    );
  }
}
/** The allow-list entry that lets this locale keep the English text of this key, if any. */
const allowedSame = (locale, key) =>
  SAME_AS_ENGLISH.find(
    (a) =>
      a.key === key && (a.locales.includes("*") || a.locales.includes(locale))
  );

// Commands of admin-switchable features carry the site's `<!--feature:NAME-->` line markers, so the published page lists
// them only while the platform has the feature on (see applyFeatureLines in apps/web/src/lib/content/load.ts). Which
// command and which operation belongs to which switch comes from one map, apps/web/src/lib/content/feature-gates.json,
// shared with scripts/gen-api-reference.mjs. The rules below only look at the page's structure (headings, command
// names, option names, operation lists), never at its prose, so they mark every translation the same way.
const CMD = FEATURE_GATES.cli.commands;
const OPS = FEATURE_GATES.operations;
const LINES = FEATURE_GATES.cli.lines.map((r) => ({
  command: r.command ?? null,
  re: new RegExp(r.pattern),
  feature: r.feature,
}));
/** `servers reserve` -> `reserve`: the command a shortcut word runs. */
const ROUTES = new Map(commands.map((c) => [c.name, c.routes ?? {}]));

const MARKER = /\s*<!--feature:[A-Za-z]+-->\s*$/;
const COMMAND_HEADING = /^#### `apidly ([\w-]+)`$/;

/** The one switch every item belongs to, or undefined when any item has none or they differ. */
function sole(features) {
  const set = new Set(features);
  if (features.length === 0 || set.size !== 1 || set.has(undefined)) {
    return;
  }
  return features[0];
}

/** The switch of a whole line, from its structure alone. */
function lineFeature(line, command, fence) {
  const row = /^\| `apidly ([\w-]+)` \|/.exec(line);
  if (!fence && row) {
    return CMD[row[1]];
  }
  const rule = LINES.find(
    (r) => (r.command === null || r.command === command) && r.re.test(line)
  );
  if (rule) {
    return rule.feature;
  }
  if (!fence && line.startsWith("API: `")) {
    return sole([...line.matchAll(/`([A-Z]+ [^`]+)`/g)].map((m) => OPS[m[1]]));
  }
  const routes = ROUTES.get(command) ?? {};
  // A shortcut line of its own: "`apidly servers reserve` runs `apidly reserve`; ..." (any language; the main
  // "Shortcuts: ..." line has a colon before its first command and is never marked whole).
  const first = line.indexOf("`apidly ");
  if (
    !fence &&
    first !== -1 &&
    !line.slice(0, first).includes(":") &&
    line.includes(`\`apidly ${command} `)
  ) {
    return sole([...line.matchAll(/`apidly ([\w-]+)`/g)].map((m) => CMD[m[1]]));
  }
  // A usage line of shortcuts: "apidly servers reserve|extend|quote ...".
  const usage = fence && /^apidly ([\w-]+) ([\w|-]+) \.\.\./.exec(line);
  if (usage && usage[1] === command) {
    return sole(usage[2].split("|").map((w) => CMD[routes[w]]));
  }
}

/** Removes every marker, so a page can be marked again from scratch. */
export const stripFeatures = (markdown) =>
  markdown
    .split("\n")
    .map((l) => l.replace(MARKER, ""))
    .join("\n");

/** Adds the markers to a CLI page (English or a translation). Idempotent. */
export function gateFeatures(markdown) {
  const lines = stripFeatures(markdown).split("\n");
  // Pass 1: the command of each line, and the switch of each `###` group whose commands all share one.
  const commandAt = [];
  const groupAt = [];
  const groups = [];
  let fence = false;
  let command = null;
  let group = null;
  for (const line of lines) {
    if (line.startsWith("```")) {
      fence = !fence;
    }
    const h = fence ? null : /^(#{2,6}) /.exec(line);
    if (h) {
      const level = h[1].length;
      if (level <= 3) {
        command = null;
        group = level === 3 ? { commands: [] } : null;
        if (group) {
          groups.push(group);
        }
      }
      const c = COMMAND_HEADING.exec(line);
      if (level === 4) {
        command = c ? c[1] : null;
        if (c && group) {
          group.commands.push(c[1]);
        }
      }
    }
    commandAt.push(command);
    groupAt.push(group);
  }
  for (const g of groups) {
    g.feature = sole(g.commands.map((c) => CMD[c]));
  }
  // Pass 2: a line with its own rule takes that switch (the narrower one: `endpoints create --model` inside the
  // serverless commands); otherwise the switch of its group, else of its command.
  fence = false;
  const out = lines.map((line, i) => {
    if (line.startsWith("```")) {
      fence = !fence;
    }
    const feature =
      lineFeature(line, commandAt[i], fence && !line.startsWith("```")) ??
      groupAt[i]?.feature ??
      CMD[commandAt[i]];
    return feature ? `${line} <!--feature:${feature}-->` : line;
  });
  return out.join("\n");
}

/** Every prose entry of the page and its English source, in page order. */
function sources() {
  /** @type {Map<string, string>} */
  const map = new Map();
  renderDocs(commands, (key, en, vars) => {
    map.set(key, en);
    return english(key, en, vars);
  });
  return map;
}

/**
 * Code spans, link targets and `{placeholders}` of a text, sorted: a translation must keep exactly these. A link's
 * `#anchor` is not compared: it names a heading of the target page in the reader's language, so a translation uses the
 * translated heading's id (`node scripts/qa/docs-links.mjs` checks every anchor against the page it lands on).
 */
const fixedParts = (text) =>
  [
    ...[...text.matchAll(/`[^`]+`/g)].map((m) => m[0]),
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].map(
      (m) => `(${m[1].replace(/#.*$/, "")})`
    ),
    ...[...text.matchAll(/\{\w+\}/g)].map((m) => m[0]),
  ].sort();

/**
 * One translated page and what is wrong with its translations. Nothing falls back to English silently: a missing
 * entry is reported (and the page is not written).
 * @param {string} locale
 */
export function renderLocale(locale) {
  const file = path.join(i18nRoot, `${locale}.json`);
  /** @type {Record<string, { en: string, text: string }>} */
  const entries = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : {};
  const problems = {
    missing: [],
    english: [],
    outdated: [],
    changed: [],
    unused: [],
  };
  /** Keys that keep the English text with an allow-list reason. */
  const allowedEnglish = [];
  const seen = new Set();
  const page = renderDocs(commands, (key, en, vars) => {
    const entry = entries[key];
    if (!seen.has(key)) {
      seen.add(key);
      if (typeof entry?.text !== "string" || entry.text.trim() === "") {
        problems.missing.push(key);
      } else {
        if (entry.text === en) {
          (allowedSame(locale, key) ? allowedEnglish : problems.english).push(
            key
          );
        }
        if (entry.en !== en) {
          problems.outdated.push(key);
        }
        if (fixedParts(entry.text).join("\n") !== fixedParts(en).join("\n")) {
          problems.changed.push(key);
        }
      }
    }
    return fill(entry?.text || en, vars);
  });
  problems.unused = Object.keys(entries).filter((k) => !seen.has(k));
  if (!existsSync(file)) {
    problems.missing = [`(no file ${path.relative(process.cwd(), file)})`];
  }
  return { page, problems, allowedEnglish };
}

/** The locales with a docs folder besides English. */
function locales() {
  return readdirSync(contentRoot)
    .filter((l) => l !== "en" && existsSync(path.join(contentRoot, l, "docs")))
    .sort();
}

const LABELS = {
  missing: "no translation",
  english: `text is the English (translate it, or allow it with a reason in ${path.basename(sameAsEnglishFile)})`,
  outdated: "English changed since it was translated",
  changed: "code, link or placeholder differs from the English",
  unused: "not used on the page any more",
};

/**
 * Allow-list entries that no longer match anything: the key is gone, or a named locale now has its own text.
 * @param {Map<string, string[]>} allowedByLocale
 */
function staleAllows(allowedByLocale) {
  const keys = sources();
  return SAME_AS_ENGLISH.flatMap((a) => {
    if (!keys.has(a.key)) {
      return [`${a.key}: not on the page any more`];
    }
    return a.locales
      .filter((l) => l !== "*")
      .filter((l) => !(allowedByLocale.get(l) ?? []).includes(a.key))
      .map((l) => `${a.key} (${l}): ${l} has its own text now`);
  });
}

function reportMissing(json) {
  const report = {};
  const allowedByLocale = new Map();
  for (const locale of locales()) {
    const { problems, allowedEnglish } = renderLocale(locale);
    allowedByLocale.set(locale, allowedEnglish);
    report[locale] = {
      missing: problems.missing,
      english: problems.english,
      allowedEnglish: allowedEnglish.map(
        (k) => `${k}: ${allowedSame(locale, k)?.reason}`
      ),
    };
  }
  const stale = staleAllows(allowedByLocale);
  if (json) {
    console.log(
      JSON.stringify({ locales: report, staleAllows: stale }, null, 2)
    );
    return;
  }
  let gaps = 0;
  for (const [locale, r] of Object.entries(report)) {
    gaps += r.missing.length + r.english.length;
    const line = [
      `${locale}: ${r.missing.length} missing, ${r.english.length} English copies, ${r.allowedEnglish.length} allowed`,
      ...r.missing.map((k) => `  missing  ${k}`),
      ...r.english.map((k) => `  english  ${k}`),
    ];
    console.log(line.join("\n"));
  }
  for (const s of stale) {
    console.log(`stale allow-list entry: ${s}`);
  }
  console.log(
    gaps
      ? `${gaps} gap(s): run --todo LOCALE for the English source of each`
      : "no gaps: every entry is translated or allowed with a reason"
  );
}

function todo(locale) {
  const src = sources();
  const { problems } = renderLocale(locale);
  const out = {};
  for (const k of [
    ...problems.missing,
    ...problems.english,
    ...problems.outdated,
    ...problems.changed,
  ]) {
    out[k] = src.get(k);
  }
  console.log(JSON.stringify(out, null, 2));
}

function main() {
  const check = process.argv.includes("--check");
  if (process.argv.includes("--report-missing")) {
    reportMissing(process.argv.includes("--json"));
    return;
  }
  const t = process.argv.indexOf("--todo");
  if (t !== -1) {
    todo(process.argv[t + 1]);
    return;
  }
  let failed = false;
  const next = [
    [docs, gateFeatures(renderDocs(commands))],
    [readme, renderReadme(readFileSync(readme, "utf8"), renderIndex(commands))],
  ];
  const allowedByLocale = new Map();
  for (const locale of locales()) {
    const { page, problems, allowedEnglish } = renderLocale(locale);
    allowedByLocale.set(locale, allowedEnglish);
    for (const [kind, keys] of Object.entries(problems)) {
      if (keys.length) {
        failed = true;
        console.error(
          `${locale}: ${LABELS[kind]} (${keys.length}): ${keys.join(", ")}`
        );
      }
    }
    if (problems.missing.length === 0) {
      next.push([
        path.join(contentRoot, locale, "docs/cli.md"),
        gateFeatures(page),
      ]);
    }
  }
  for (const s of staleAllows(allowedByLocale)) {
    failed = true;
    console.error(`stale entry in ${path.basename(sameAsEnglishFile)}: ${s}`);
  }
  for (const [file, text] of next) {
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current === text) {
      continue;
    }
    if (check) {
      console.error(`stale: ${file}`);
      failed = true;
    } else {
      writeFileSync(file, text);
      console.log(`wrote ${file}`);
    }
  }
  if (failed) {
    console.error(
      "Translations live in packages/cli/scripts/docs-i18n/<locale>.json as { key: { en, text } }; `--todo LOCALE` lists what to (re)translate."
    );
  }
  process.exit(failed ? 1 : 0);
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main();
}
