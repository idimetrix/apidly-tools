# apidly

Python client for the Apidly Cloud API: servers, templates, SSH keys, secrets, billing, webhooks and server groups. Pure Python 3.9+, standard library only (`urllib`), typed (`py.typed`).

Not on PyPI yet; install it from apidly.com (checksums and the version list are in the [SDK docs](https://apidly.com/docs/sdks)). pip needs the real file name, so the version is in the address:

```bash
curl -fsSLO https://apidly.com/downloads/SHA256SUMS
curl -fsSLO https://apidly.com/downloads/apidly-0.1.36-py3-none-any.whl
grep -F apidly-0.1.36-py3-none-any.whl SHA256SUMS | sha256sum -c -    # macOS: shasum -a 256 -c -
pip install https://apidly.com/downloads/apidly-0.1.36-py3-none-any.whl
```

## Quick start

```python
import os
from apidly import Client

client = Client(api_key=os.environ["APIDLY_API_KEY"])

plans = client.plans.list(limit=20)["plans"]
templates = client.templates.list()["templates"]

result = client.servers.create(
    plan_id=plans[0]["id"],
    template_id=templates[0]["id"],
    label="training",
    disk_gb=80,
    ssh_key_ids=["ssh_abc123"],
)
# result["server"] is None while the request waits for approval; look at result["deployment"]["status"].
```

Create an API key in the console under **API keys**. The key's scope (`read`, `servers`, `full`) decides which calls work; see the [API reference](https://apidly.com/docs/api-reference).

## Resources

| Resource | Methods |
| --- | --- |
| `client.me()`, `client.openapi()` | The organization, key and wallet; the OpenAPI document. |
| `team` | `list_members`, `iter_members`, `list_roles`, `list_invitations`, `iter_invitations`, `invite`, `revoke_invitation`, `update_member`, `remove_member` |
| `plans`, `gpus`, `regions` | `list`, `iter`; `plans.history` |
| `templates` | `list`, `iter`, `get`, `create`, `update`, `delete`, `share`, `unshare` |
| `ssh_keys` | `list`, `iter`, `create`, `delete` |
| `servers` | `list`, `iter`, `create`, `get`, `rename`, `delete`, `start`, `stop`, `restart`, `recreate` (`recycle` is its deprecated alias), `logs`, `exec`, `list_events`, `iter_events`, `list_ssh_keys`, `attach_ssh_key`, `detach_ssh_key`, `metrics`, `get_automation`, `set_automation`, `clear_automation`, `quote_reservation`, `reserve` |
| `secrets` | `list`, `set`, `delete` (values are write-only) |
| `registries` | `list`, `create`, `update`, `delete` (the token is write-only) |
| `deployments` | `list`, `iter`, `get`, `cancel` |
| `billing` | `balance`, `list_ledger`, `iter_ledger`, `list_invoices`, `iter_invoices`, `usage`, `iter_usage`, `list_statements`, `iter_statements`, `statement`, `statement_csv`, `statement_pdf`, `receipt_pdf`, `topup`, `get_details`, `set_details` |
| `budget`, `notifications` | `get`, `set` |
| `activity` | `list`, `iter` |
| `api_keys` | `list`, `create`, `revoke` |
| `webhooks` | `list`, `create`, `delete`, `list_deliveries` |
| `groups` | `list`, `create`, `get`, `update`, `delete`, `pause`, `resume` |
| `reservations`, `volumes`, `transfers` | `list`, `iter` (volumes also `offers`, `create`, `get`, `delete`; transfers also `start`, `get`, `cancel`, `restore`, `list_schedules`, `create_schedule`, `delete_schedule`) |
| `cloud_connections` | `list`, `create`, `delete` |
| `referrals` | `get` |
| `endpoints` | `list`, `create`, `get`, `update`, `delete`, `pause`, `resume`, `metrics`, `proxy_get`, `proxy`, `openai`, `openai_get`, `list_jobs`, `create_job`, `get_job`, `wait_job`, `cancel_job`, `retry_job`, `purge_jobs`, `health`, `list_requests` |

Methods return the API's own JSON (as `dict`, with `TypedDict` shapes in `apidly.types`). Every list takes `limit` and `cursor` and returns `nextCursor`; the `iter` twin walks every page:

```python
for server in client.servers.iter(include_destroyed=True):
    print(server["id"], server["status"])
```

For an endpoint the typed methods do not cover yet: `client.request("GET", "/something", query={...})`.

## Safe retries

`servers.create` and `billing.topup` send an `Idempotency-Key` (a random one unless you pass `idempotency_key=`), so the client can retry a failed attempt without running it twice. GET requests and idempotent calls are retried up to `max_retries` (default 2) on 429, 502, 503, 504 and network errors, honoring `retry-after`. A bare POST such as `servers.start` is never retried. The wait between attempts is at most 30 seconds: a `retry-after` longer than that is not waited out but raised to you (`RateLimitError` with `retry_after`), so you decide when to try again. `timeout` (seconds, default 60) applies to each attempt; `client.request(..., timeout=)` changes it for one call. An answer cut off mid-way counts as a network error. `iter` stops with an `ApidlyError` if the API ever hands back a cursor it already gave.

## Errors

Every error extends `ApidlyError`. HTTP failures are `ApiError` with `status`, `code` (stable; branch on it), `message`, `request_id`, `retry_after`, `fields` (one `{"path", "message"}` per invalid field on validation errors, else `None`) and `docs_url`:

| Class | When |
| --- | --- |
| `ValidationError` | 400, and 422 `idempotency_key_reused` |
| `AuthenticationError` | 401 |
| `InsufficientBalanceError` | 402 |
| `PermissionDeniedError` | 403 |
| `NotFoundError` | 404 |
| `ConflictError` | 409 |
| `RateLimitError` | 429 |
| `ServerError` | 5xx, including `no_capacity` |
| `ApidlyConnectionError` | no HTTP answer (network, timeout) |

```python
from apidly import InsufficientBalanceError

try:
    client.servers.create(plan_id, template_id, "x", 50)
except InsufficientBalanceError:
    ...  # add credit with client.billing.topup(...)
```

## Webhooks

```python
from apidly import verify_webhook

# Flask: request.get_data() is the raw body.
if not verify_webhook(request.get_data(), request.headers.get("Apidly-Signature", ""), SECRET, 300):
    return "", 400
```

`verify_webhook(raw_body, header, secret, tolerance_sec=300)` returns a bool. Pass the raw body (bytes or str) before parsing it. It accepts either signature while a secret is being rotated and rejects timestamps further than `tolerance_sec` from now.

## Options

`Client(api_key=None, base_url=None, *, transport=None, max_retries=2, timeout=60.0)`. `api_key` defaults to `APIDLY_API_KEY`. `base_url` defaults to `APIDLY_API_URL`, then `DEFAULT_BASE_URL` in `apidly/_version.py`. `transport` is any function `(method, url, headers, body, timeout) -> (status, headers, body_bytes)`; the tests use a stub.

`repr(client)` shows the address and whether a key is set, never the key, and no error message contains it. One client can be shared between threads: it keeps no state between requests, and the default transport opens a connection per request. `with Client() as client:` closes a custom transport that has a `close()` method; the default one needs no closing.
