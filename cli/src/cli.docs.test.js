import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderDocs, renderIndex } from "../scripts/render-docs.js";
import { renderReadme } from "../scripts/render-readme.js";
import { commandHelp } from "./cli.js";
import { commands } from "./commands.js";
import { CLI_VERSION } from "./constants.js";

const read = (/** @type {string} */ rel) =>
  readFileSync(new URL(rel, import.meta.url), "utf8");

describe("generated documentation", () => {
  it("keeps the docs page in step with the command table (run scripts/gen-docs.mjs)", () => {
    // gen-docs.mjs adds `<!--feature:NAME-->` markers to commands of switchable features; the rest is the table's own text.
    expect(
      read("../../../apps/web/content/en/docs/cli.md").replace(
        / ?<!--feature:\w+-->/g,
        ""
      )
    ).toBe(renderDocs(commands));
  });
  it("keeps every translated CLI page and its translations up to date (scripts/gen-docs.mjs --check)", () => {
    // Exits non-zero, with the locale and the entries, when a translated page is stale or a translation is missing,
    // made from older English, unused, or changes a code span, link or placeholder of the English.
    const script = fileURLToPath(
      new URL("../scripts/gen-docs.mjs", import.meta.url)
    );
    let out = "";
    let ok = true;
    try {
      execFileSync(process.execPath, [script, "--check"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      ok = false;
      out = `${/** @type {any} */ (e).stderr ?? ""}${/** @type {any} */ (e).stdout ?? ""}`;
    }
    expect(out).toBe("");
    expect(ok).toBe(true);
  }, 60_000);
  it("keeps the README command index in step with the command table", () => {
    const readme = read("../README.md");
    expect(readme).toBe(renderReadme(readme, renderIndex(commands)));
  });
  it("publishes the docs page with install commands that match what is hosted", () => {
    const page = read("../../../apps/web/content/en/docs/cli.md");
    expect(page).not.toMatch(/^draft: true$/m);
    expect(page).toContain(`npm install -g ./apidly-cli-${CLI_VERSION}.tgz`);
    expect(page).toContain("https://apidly.com/downloads/apidly-cli.tgz");
    expect(page).not.toContain("npm install -g @apidly/cli");
  });
  it("gives every command help with usage and its own options", () => {
    for (const c of commands) {
      const help = commandHelp(c);
      expect(help).toContain("Usage:");
      for (const k of Object.keys(c.options ?? {})) {
        expect(help).toContain(`--${k}`);
      }
    }
  });
});
