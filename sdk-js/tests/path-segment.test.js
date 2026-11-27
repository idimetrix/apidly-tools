import { describe, expect, it, vi } from "vitest";
import { pathSegment, subPath } from "../src/client.js";
import { Apidly, ApidlyError } from "../src/index.js";

// An id placed in the URL path must never move the path: `sshKeys.get("..")` used to request /api/v1/.
const make = () => {
  const fetch = vi.fn(
    async (/** @type {unknown} */ _url, /** @type {unknown} */ _init) =>
      new Response("{}", { status: 200 })
  );
  const c = new Apidly({
    apiKey: "apc_live_x",
    baseUrl: "https://t.test",
    fetch: /** @type {any} */ (fetch),
    sleep: async () => undefined,
  });
  return { c, fetch };
};

describe("path segments", () => {
  it.each([".", "..", "", "a/b", "a\\b", "%2e%2e", "%2E", "a%2Fb", "%5C"])(
    "refuses the id %j before any request",
    async (bad) => {
      const { c, fetch } = make();
      await expect(c.sshKeys.get(bad)).rejects.toThrow(ApidlyError);
      await expect(c.servers.get(bad)).rejects.toThrow(
        /cannot be empty, "\." or "\.\.", or contain a slash/
      );
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("still encodes an ordinary id", async () => {
    const { c, fetch } = make();
    await c.sshKeys.get("ssh 1?x");
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://t.test/api/v1/ssh-keys/ssh%201%3Fx"
    );
    expect(pathSegment("...")).toBe("...");
    expect(pathSegment("a.b")).toBe("a.b");
    expect(pathSegment("%zz")).toBe("%25zz");
  });

  it("refuses a dot part in a proxied sub-path, keeps the rest", async () => {
    expect(subPath("v1/chat/completions")).toBe("v1/chat/completions");
    expect(subPath("/v1//x/")).toBe("/v1//x/");
    for (const bad of [
      "..",
      "v1/../admin",
      "./x",
      "v1/%2e%2e/x",
      "a%2F..%2Fb",
    ]) {
      expect(() => subPath(bad)).toThrow(ApidlyError);
    }
    const { c, fetch } = make();
    await expect(
      c.endpoints.proxy("ep_1", "../../servers", {})
    ).rejects.toThrow(ApidlyError);
    await expect(c.endpoints.proxy("..", "v1/models", {})).rejects.toThrow(
      ApidlyError
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
