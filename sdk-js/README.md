# @apidly/sdk

JavaScript client for the Apidly Cloud API: servers, templates, SSH keys, secrets, billing, webhooks and server groups. ES module with a CommonJS build, `fetch`-based, typed, no dependencies. Needs Node 18 or newer, or any runtime with `fetch` (browsers, workers, Deno, Bun). Both `import { Apidly } from "@apidly/sdk"` and `const { Apidly } = require("@apidly/sdk")` work on every supported Node version, with types for both. On Node the two load the same copy of the code, so `err instanceof ApiError` holds whichever way your code and its libraries loaded the package.

Not on the npm registry yet; install it from apidly.com (checksums and the version list are in the [SDK docs](https://apidly.com/docs/sdks); what changed in each release is in the [changelog](https://apidly.com/changelog)). The package keeps its name, so imports stay `@apidly/sdk`.

```bash
curl -fsSLO https://apidly.com/downloads/SHA256SUMS
curl -fsSLO https://apidly.com/downloads/apidly-sdk-0.1.36.tgz
grep -F apidly-sdk-0.1.36.tgz SHA256SUMS | sha256sum -c -    # macOS: shasum -a 256 -c -
npm install --allow-remote=root https://apidly.com/downloads/apidly-sdk-0.1.36.tgz
```

## Quick start

```js
import { Apidly } from "@apidly/sdk";

const apidly = new Apidly({ apiKey: process.env.APIDLY_API_KEY });

const { plans } = await apidly.plans.list({ limit: 20 });
const { templates } = await apidly.templates.list();

const { server, deployment } = await apidly.servers.create({
  planId: plans[0].id,
  templateId: templates[0].id,
  label: "training",
  diskGb: 80,
  sshKeyIds: ["ssh_abc123"],
});
// `server` is null while the request waits for approval; look at `deployment.status`.
```

Create an API key in the console under **API keys**. The key's scope (`read`, `servers`, `full`) decides which calls work; see the [API reference](https://apidly.com/docs/api-reference).

## Resources

| Resource | Methods |
| --- | --- |
| `apidly.me()`, `apidly.openapi()` | The organization, key and wallet; the OpenAPI document. |
| `team` | `listMembers`, `iterMembers`, `listRoles`, `listInvitations`, `iterInvitations`, `invite`, `revokeInvitation`, `updateMember`, `removeMember` |
| `plans`, `gpus`, `regions` | `list`, `iter`; `plans.history` |
| `templates` | `list`, `iter`, `get`, `create`, `update`, `delete`, `share`, `unshare` |
| `sshKeys` | `list`, `iter`, `create`, `delete` |
| `servers` | `list`, `iter`, `create`, `get`, `rename`, `delete`, `start`, `stop`, `restart`, `recreate` (`recycle` is its deprecated alias), `logs`, `exec`, `listEvents`, `iterEvents`, `listSshKeys`, `attachSshKey`, `detachSshKey`, `metrics`, `getAutomation`, `setAutomation`, `clearAutomation`, `quoteReservation`, `reserve` |
| `secrets` | `list`, `set`, `delete` (values are write-only) |
| `registries` | `list`, `create`, `update`, `delete` (the token is write-only) |
| `deployments` | `list`, `iter`, `get`, `cancel` |
| `billing` | `balance`, `listLedger`, `iterLedger`, `listInvoices`, `iterInvoices`, `usage`, `iterUsage`, `listStatements`, `iterStatements`, `statement`, `statementCsv`, `statementPdf`, `receiptPdf`, `topup`, `getDetails`, `setDetails` |
| `budget`, `notifications` | `get`, `set` |
| `activity` | `list`, `iter` |
| `apiKeys` | `list`, `create`, `revoke` |
| `webhooks` | `list`, `create`, `delete`, `listDeliveries` |
| `groups` | `list`, `create`, `get`, `update`, `delete`, `pause`, `resume` |
| `reservations`, `volumes`, `transfers` | `list`, `iter` (volumes also `offers`, `create`, `get`, `delete`; transfers also `start`, `get`, `cancel`, `listSchedules`, `createSchedule`, `deleteSchedule`) |
| `cloudConnections` | `list`, `create`, `delete` |
| `referrals` | `get` |
| `endpoints` | `list`, `create`, `get`, `update`, `delete`, `pause`, `resume`, `metrics`, `proxyGet`, `proxy`, `openai`, `openaiGet`, `listJobs`, `createJob`, `getJob`, `waitJob`, `cancelJob`, `retryJob`, `purgeJobs`, `health`, `listRequests` |

Methods return the API's own JSON. Every list takes `{ limit, cursor }` and returns `nextCursor`; the `iter*` twin walks every page:

```js
for await (const server of apidly.servers.iter({ includeDestroyed: true })) {
  console.log(server.id, server.status);
}
```

For an endpoint the typed methods do not cover yet: `apidly.request("GET", "/something", { query: { ... } })`.

## Safe retries

`servers.create` and `billing.topup` send an `Idempotency-Key` (a random one unless you pass `{ idempotencyKey }`), so the SDK can retry a failed attempt without running it twice. GET requests and idempotent calls are retried up to `maxRetries` (default 2) on 429, 502, 503, 504 and network errors, honoring `retry-after`. A bare POST such as `servers.start` is never retried. The wait between attempts is at most 30 seconds: a `retry-after` longer than that is not waited out but thrown to you (`RateLimitError` with `retryAfter`), so you decide when to try again. Every attempt has its own timeout (`timeoutMs`, default 60 000; pass `{ timeoutMs }` or `{ signal }` as the last argument of any method to change it for one call). An answer cut off mid-way counts as a network error. `iter*` stops with an `ApidlyError` if the API ever hands back a cursor it already gave.

## Errors

Every error extends `ApidlyError`. HTTP failures are `ApiError` with `status`, `code` (stable; branch on it), `message`, `requestId`, `retryAfter`, `fields` (one `{ path, message }` per invalid field on validation errors, else `null`) and `docsUrl`:

| Class | When |
| --- | --- |
| `ValidationError` | 400, and 422 `idempotency_key_reused` |
| `AuthenticationError` | 401 |
| `InsufficientBalanceError` | 402 |
| `PermissionError` | 403 |
| `NotFoundError` | 404 |
| `ConflictError` | 409 |
| `RateLimitError` | 429 |
| `ServerError` | 5xx, including `no_capacity` |
| `ConnectionError` | no HTTP answer (network, timeout) |

```js
import { InsufficientBalanceError } from "@apidly/sdk";

try {
  await apidly.servers.create({ /* ... */ });
} catch (e) {
  if (e instanceof InsufficientBalanceError) {
    // add credit with apidly.billing.topup(...)
  } else {
    throw e;
  }
}
```

## Webhooks

```js
import express from "express";
import { verifyWebhook } from "@apidly/sdk";

app.post("/apidly", express.raw({ type: "application/json" }), (req, res) => {
  const ok = verifyWebhook(req.body, req.get("Apidly-Signature") ?? "", process.env.APIDLY_WEBHOOK_SECRET, 300);
  if (!ok) {
    return res.sendStatus(400);
  }
  const event = JSON.parse(req.body.toString("utf8"));
  res.sendStatus(200);
});
```

`verifyWebhook(rawBody, header, secret, toleranceSec = 300)` returns a boolean. Pass the raw body (string or bytes) before parsing it. It accepts either signature while a secret is being rotated and rejects timestamps further than `toleranceSec` from now.

## Options

`new Apidly({ apiKey, baseUrl, fetch, maxRetries, timeoutMs })`. The key is readable as `apidly.apiKey` but left out of `console.log`, `util.inspect` and `JSON.stringify` of the client, and no error message contains it. A client holds no connection or state between calls, so one instance can be shared and needs no closing. `apiKey` defaults to `APIDLY_API_KEY`. `baseUrl` defaults to `APIDLY_API_URL`, then the constant `DEFAULT_BASE_URL` in `src/constants.js`.
