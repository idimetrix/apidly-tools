import { equalBytes, fromHex, hmacSha256, toBytes } from "./hmac.js";

/**
 * Check the `Apidly-Signature` header of a webhook delivery.
 *
 * The signature is HMAC-SHA256 (hex) of `<t>.<raw body>` keyed by the signing secret. Pass the RAW body exactly as
 * received, before any JSON parsing. While a rotated secret is still valid the header carries two `v1` values;
 * either one may match.
 *
 * @param {string | Uint8Array} rawBody
 * @param {string} header value of the `Apidly-Signature` header, `t=<unix seconds>,v1=<hex>`
 * @param {string} secret the endpoint's signing secret
 * @param {number} [toleranceSec] reject deliveries older (or newer) than this many seconds; default 300
 * @param {number} [nowSec] current Unix time in seconds (for tests)
 * @returns {boolean}
 */
export function verifyWebhook(
  rawBody,
  header,
  secret,
  toleranceSec = 300,
  nowSec = Date.now() / 1000
) {
  if (typeof header !== "string" || !secret) {
    return false;
  }
  const parts = header.split(",").map((p) => p.trim());
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  if (!(t && /^\d+$/.test(t))) {
    return false;
  }
  if (Math.abs(nowSec - Number(t)) > toleranceSec) {
    return false;
  }
  const prefix = toBytes(`${t}.`);
  const body = toBytes(rawBody);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  const expected = hmacSha256(secret, signed);
  return parts
    .filter((p) => p.startsWith("v1="))
    .some((p) => {
      const got = fromHex(p.slice(3));
      return got !== null && equalBytes(got, expected);
    });
}
