import { describe, expect, it, vi } from "vitest";
import { buildTools, pathIdProblem, ToolRefusal } from "./tools.js";

// An id goes into a URL path; `get_ssh_key` with ".." used to request /api/v1/. Refused before the SDK is called.
const BAD = [".", "..", "", "a/b", "a\\b", "%2e%2e", "%2E", "a%2Fb", "%5C"];

describe("path ids in tools", () => {
  it.each(BAD)("refuses the id %j without calling the API", async (bad) => {
    const get = vi.fn(async () => ({ key: {} }));
    const tool = buildTools(/** @type {any} */ ({ sshKeys: { get } })).find(
      (t) => t.name === "get_ssh_key"
    );
    const err = /** @type {any} */ (
      await tool?.run({ keyId: bad }).catch((e) => e)
    );
    expect(err).toBeInstanceOf(ToolRefusal);
    expect(err.message).toMatch(
      /keyId: .* cannot be empty, "\." or "\.\.", or contain a slash/
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("passes an ordinary id through", async () => {
    const get = vi.fn(async () => ({ key: { id: "ssh_1" } }));
    const tool = buildTools(/** @type {any} */ ({ sshKeys: { get } })).find(
      (t) => t.name === "get_ssh_key"
    );
    await tool?.run({ keyId: "ssh_1" });
    expect(get).toHaveBeenCalledWith("ssh_1");
    expect(pathIdProblem("a.b")).toBeNull();
    expect(pathIdProblem("...")).toBeNull();
  });

  it("checks every id argument of every tool", async () => {
    let checked = 0;
    for (const t of buildTools(/** @type {any} */ ({}), {
      allowWrites: true,
    })) {
      for (const [k, p] of Object.entries(t.inputSchema.properties ?? {})) {
        if (/(^id|Id)$/.test(k) && p.type === "string") {
          const err = /** @type {any} */ (
            await t.run({ [k]: ".." }).catch((e) => e)
          );
          expect(`${t.name}.${k}: ${err?.message}`).toContain(`${k}: ".."`);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});
