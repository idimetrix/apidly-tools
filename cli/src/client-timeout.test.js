import { describe, expect, it } from "vitest";
import { createClient } from "./client.js";
import { describeError } from "./errors.js";

/** A fetch that never answers unless its signal fires. */
function hangingFetch(/** @type {{ n: number }} */ count) {
  return /** @type {typeof fetch} */ (
    /** @type {unknown} */ (
      (/** @type {any} */ _url, /** @type {any} */ init) => {
        count.n++;
        return new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () =>
            rej(init.signal.reason)
          );
        });
      }
    )
  );
}

describe("request timeout", () => {
  it("gives up on a server that never answers, says so and what to do", async () => {
    const count = { n: 0 };
    const c = createClient({
      apiUrl: "http://x.test",
      apiKey: "k",
      fetch: hangingFetch(count),
      sleep: async () => {},
      timeoutMs: 20,
    });
    const err = await c.me().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    // A read is retried like a dropped connection.
    expect(count.n).toBe(3);
    const text = describeError(err, { apiUrl: "http://x.test" });
    expect(text).toContain("http://x.test");
    expect(text).toMatch(/did not answer/i);
    expect(text).toMatch(/try again/i);
  });

  it("does not repeat a write that has no idempotency key", async () => {
    const count = { n: 0 };
    const c = createClient({
      apiUrl: "http://x.test",
      apiKey: "k",
      fetch: hangingFetch(count),
      sleep: async () => {},
      timeoutMs: 20,
    });
    await c.request("POST", "/servers", { body: {} }).catch(() => {});
    expect(count.n).toBe(1);
  });
});
