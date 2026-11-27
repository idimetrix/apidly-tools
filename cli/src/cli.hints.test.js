import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commands } from "./commands.js";

/*
 * Every `apidly COMMAND [SUB]` that the CLI, the SDK and MCP READMEs, the console's English messages or the English docs
 * tell a person to run names a command of the registry (or an alias), and a subcommand the command declares when it
 * declares any. A hint at a command that does not exist (or was renamed) fails here instead of in a customer's terminal.
 */

const root = new URL("../../../", import.meta.url);
const files = (/** @type {string} */ dir, /** @type {RegExp} */ keep) =>
  readdirSync(new URL(dir, root))
    .filter((f) => keep.test(f))
    .map((f) => `${dir}${f}`);
const sources = [
  ...files("packages/cli/src/", /^(?!.*\.test\.).*\.js$/),
  ...files("packages/mcp/src/", /^(?!.*\.test\.).*\.js$/),
  ...files("apps/web/messages/en/", /\.json$/),
  ...files("apps/web/content/en/docs/", /\.md$/),
  "packages/cli/README.md",
  "packages/sdk-js/README.md",
  "packages/sdk-python/README.md",
  "packages/mcp/README.md",
];

/** @type {Map<string, import("./helpers.js").Command>} */
const byName = new Map();
for (const c of commands) {
  for (const n of [c.name, ...(c.aliases ?? [])]) {
    byName.set(n, c);
  }
}

describe("command hints", () => {
  it("reads the sources", () => {
    expect(sources.length).toBeGreaterThan(40);
  });

  it("name only commands and subcommands that exist in the registry", () => {
    const wrong = [];
    let seen = 0;
    for (const f of sources) {
      const text = readFileSync(new URL(f, root), "utf8");
      for (const m of text.matchAll(
        /`apidly ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g
      )) {
        seen++;
        const cmd = byName.get(/** @type {string} */ (m[1]));
        if (!cmd) {
          wrong.push(`${f}: ${m[0]}`);
          continue;
        }
        const subs = new Set([
          ...(cmd.subcommands ?? []),
          ...Object.keys(cmd.routes ?? {}),
        ]);
        if (m[2] && subs.size > 0 && !subs.has(m[2])) {
          wrong.push(`${f}: ${m[0]} (no subcommand "${m[2]}")`);
        }
      }
    }
    expect(seen).toBeGreaterThan(100);
    expect(wrong).toEqual([]);
  });

  it("knows the commands the console and docs point new users at", () => {
    for (const n of ["init", "status", "up", "login", "recreate", "recycle"]) {
      expect(byName.has(n), n).toBe(true);
    }
  });
});

describe("noSshMessage", () => {
  it("says why there is no SSH address", async () => {
    const { noSshMessage } = await import("./helpers.js");
    expect(noSshMessage({ id: "ins_1", status: "stopped" }, "SSH")).toBe(
      "Server ins_1 is stopped; SSH works only while it is running."
    );
    const running = noSshMessage({ id: "ins_1", status: "running" }, "scp");
    expect(running).toContain("is running but has no SSH address yet");
    expect(running).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });
});
