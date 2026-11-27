"""Run from packages/sdk-python:  python3 -m unittest

Refresh the OpenAPI snapshot after the API changes:  node ../sdk-js/scripts/export-openapi.mjs
"""

import hashlib
import hmac
import json
import os
import unittest
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

import apidly
from apidly import (
    ApiError,
    ApidlyConnectionError,
    AuthenticationError,
    Client,
    ConflictError,
    InsufficientBalanceError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    ServerError,
    ValidationError,
    verify_webhook,
)
from apidly.operations import OPERATIONS

SNAPSHOT = os.path.join(os.path.dirname(__file__), "openapi.snapshot.json")


class Stub:
    """A transport that records calls and answers from a list (the last answer repeats) or a function."""

    def __init__(self, *answers: Any) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.answers = list(answers)

    def __call__(
        self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float
    ) -> Tuple[int, Dict[str, str], bytes]:
        parts = urlsplit(url)
        self.calls.append(
            {
                "method": method,
                "path": parts.path,
                "query": {k: v[0] for k, v in parse_qs(parts.query).items()},
                "headers": headers,
                "body": json.loads(body) if body else None,
            }
        )
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        status, payload, *rest = answer
        return status, (rest[0] if rest else {}), json.dumps(payload).encode()


def make(*answers: Any, **kw: Any) -> Tuple[Client, Stub]:
    stub = Stub(*(answers or [(200, {})]))
    kw.setdefault("sleep", lambda s: None)
    return Client(api_key="apc_live_x", base_url="https://t.test/api/v1/", transport=stub, **kw), stub


class OpenApiCoverage(unittest.TestCase):
    def setUp(self) -> None:
        with open(SNAPSHOT) as f:
            self.spec = json.load(f)

    def test_every_path_and_method_has_a_client_method(self) -> None:
        have = {(m, p) for m, p, _ in OPERATIONS.values()}
        missing = [
            f"{method.upper()} {path}"
            for path, ops in self.spec["paths"].items()
            for method in ops
            if (method, path) not in have
        ]
        self.assertEqual(missing, [], "add them to apidly/operations.py and the client, then refresh the snapshot")

    def test_no_entry_for_an_operation_missing_from_the_spec(self) -> None:
        for name, (method, path, _) in OPERATIONS.items():
            self.assertIn(method, self.spec["paths"].get(path, {}), name)

    def test_every_entry_is_a_callable_on_the_client(self) -> None:
        client, _ = make()
        for name in OPERATIONS:
            target: Any = client
            for part in name.split("."):
                target = getattr(target, part)
            self.assertTrue(callable(target), name)


class Requests(unittest.TestCase):
    def test_auth_url_and_path_parameters(self) -> None:
        client, stub = make((200, {"server": {"id": "a b"}}))
        client.servers.get("a b")
        call = stub.calls[0]
        self.assertEqual(call["path"], "/api/v1/servers/a%20b")
        self.assertEqual(call["headers"]["authorization"], "Bearer apc_live_x")
        self.assertTrue(call["headers"]["user-agent"].startswith("apidly-python/"))

    def test_actions_bodies_and_queries(self) -> None:
        client, stub = make()
        client.servers.stop("a")
        client.groups.pause("g")
        client.servers.rename("a", "new")
        client.servers.list(limit=5, include_destroyed=True)
        client.billing.list_ledger(type="usage")
        client.billing.usage(from_="2026-11-01", group_by="day")
        client.servers.logs("a", tail=10)
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("POST", "/api/v1/servers/a/stop"),
                ("POST", "/api/v1/groups/g/pause"),
                ("PATCH", "/api/v1/servers/a"),
                ("GET", "/api/v1/servers"),
                ("GET", "/api/v1/ledger"),
                ("GET", "/api/v1/usage"),
                ("GET", "/api/v1/servers/a/logs"),
            ],
        )
        self.assertEqual(stub.calls[2]["body"], {"label": "new"})
        self.assertEqual(stub.calls[3]["query"], {"limit": "5", "includeDestroyed": "1"})
        self.assertEqual(stub.calls[4]["query"], {"type": "usage"})
        self.assertEqual(stub.calls[5]["query"], {"from": "2026-11-01", "groupBy": "day"})

    def test_storage_keys_settings_and_proxy_routes(self) -> None:
        client, stub = make()
        client.volumes.options(100)
        client.volumes.delete("vol_1", "data")
        client.transfers.cancel("tr_1")
        client.api_keys.create("ci", allowed_cidrs=["203.0.113.0/24"])
        client.budget.set({"hardStop": False})
        client.activity.list(category="keys", limit=5)
        client.servers.recreate("a")
        with self.assertWarns(DeprecationWarning):
            client.servers.recycle("a")
        client.plans.history("p1")
        client.endpoints.proxy("ep_1", "/v1/chat/completions", {"x": 1}, session_id="chat-42")
        self.assertEqual(stub.calls[-1]["headers"]["x-session-id"], "chat-42")
        self.assertNotIn("x-session-id", stub.calls[0]["headers"])
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("GET", "/api/v1/volumes/options"),
                ("DELETE", "/api/v1/volumes/vol_1"),
                ("DELETE", "/api/v1/transfers/tr_1"),
                ("POST", "/api/v1/api-keys"),
                ("PUT", "/api/v1/budget"),
                ("GET", "/api/v1/activity"),
                ("POST", "/api/v1/servers/a/recreate"),
                ("POST", "/api/v1/servers/a/recycle"),
                ("GET", "/api/v1/plans/p1/history"),
                ("POST", "/api/v1/endpoints/ep_1/proxy/v1/chat/completions"),
            ],
        )
        self.assertEqual(stub.calls[0]["query"], {"sizeGb": "100"})
        self.assertEqual(stub.calls[1]["query"], {"confirm": "data"})
        self.assertEqual(stub.calls[3]["body"], {"name": "ci", "allowedCidrs": ["203.0.113.0/24"]})


    def test_deprecated_volume_offers_alias(self) -> None:
        client, stub = make()
        with self.assertWarns(DeprecationWarning):
            client.volumes.offers(100, "pln_1")
        self.assertEqual(stub.calls[0]["path"], "/api/v1/volumes/options")
        self.assertEqual(stub.calls[0]["query"], {"sizeGb": "100", "planId": "pln_1"})
        client.plans.list(min_perf_score=120)
        self.assertEqual(stub.calls[1]["query"].get("minPerfIndex"), "120")
        self.assertNotIn("minPerfScore", stub.calls[1]["query"])
    def test_create_server_maps_names_and_adds_an_idempotency_key(self) -> None:
        client, stub = make((201, {"deployment": {}, "server": None}))
        client.servers.create("pln", "tpl", "train", 50, ssh_key_ids=["k"], pricing="interruptible")
        call = stub.calls[0]
        self.assertEqual(
            call["body"],
            {"planId": "pln", "templateId": "tpl", "label": "train", "diskGb": 50, "sshKeyIds": ["k"], "env": {}, "pricing": "interruptible"},
        )
        self.assertEqual(len(call["headers"]["idempotency-key"]), 36)
        client.servers.create("pln", "tpl", "x", 50, idempotency_key="mine")
        self.assertEqual(stub.calls[1]["headers"]["idempotency-key"], "mine")

    def test_estimate_server_is_a_dry_run_without_an_idempotency_key(self) -> None:
        client, stub = make((200, {"dryRun": True, "quote": {"totalHourlyUsd": "0.980000", "blockers": []}}))
        out = client.servers.estimate("pln", "tpl", "x", 100, pricing="interruptible")
        self.assertEqual(out["quote"]["totalHourlyUsd"], "0.980000")
        call = stub.calls[0]
        self.assertEqual((call["method"], call["path"]), ("POST", "/api/v1/servers"))
        self.assertEqual(call["query"], {"dryRun": "1"})
        self.assertEqual(call["body"]["pricing"], "interruptible")
        self.assertNotIn("idempotency-key", call["headers"])
        client.servers.create("pln", "tpl", "x", 100, dry_run=True)
        self.assertEqual(stub.calls[1]["query"], {"dryRun": "1"})

    def test_topup_needs_accept_terms(self) -> None:
        client, stub = make((201, {"topup": {"checkoutUrl": "https://pay"}}))
        with self.assertRaises(apidly.ApidlyError):
            client.billing.topup(1000, accept_terms=False)
        self.assertEqual(stub.calls, [])
        client.billing.topup(1000, accept_terms=True, idempotency_key="k")
        self.assertEqual(stub.calls[0]["body"], {"amountCents": 1000, "acceptTerms": True})
        self.assertEqual(stub.calls[0]["headers"]["idempotency-key"], "k")

    def test_webhook_and_ssh_key_bodies(self) -> None:
        client, stub = make()
        client.webhooks.create("https://h.io", ["server.running"], description="d")
        client.ssh_keys.create("laptop", "ssh-ed25519 AAAA")
        client.webhooks.list_deliveries("whk_1", limit=5)
        self.assertEqual(stub.calls[0]["body"], {"url": "https://h.io", "events": ["server.running"], "description": "d"})
        self.assertEqual(stub.calls[1]["body"], {"name": "laptop", "publicKey": "ssh-ed25519 AAAA"})
        self.assertEqual(stub.calls[2]["query"], {"limit": "5"})
        client.webhooks.create("https://hooks.slack.com/services/T/B/x", ["server.running"], format="slack")
        client.webhooks.update("whk_1", format="discord", url="https://discord.com/api/webhooks/1/x")
        self.assertEqual(stub.calls[3]["body"]["format"], "slack")
        self.assertEqual(stub.calls[4]["body"], {"url": "https://discord.com/api/webhooks/1/x", "format": "discord"})

    def test_endpoint_worker_logs(self) -> None:
        client, stub = make()
        client.endpoints.logs("ep_1", tail=50)
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("GET", "/api/v1/endpoints/ep_1/logs"))
        self.assertEqual(stub.calls[0]["query"], {"tail": "50"})

    def test_endpoint_rollout_groups_and_bound_key(self) -> None:
        client, stub = make()
        client.endpoints.rollout("ep_1", "cancel")
        client.endpoints.groups("ep_1")
        client.endpoints.set_groups("ep_1", [{"name": "a", "planIds": ["p1", "p2"], "maxWorkers": 2}])
        client.api_keys.create("svc", endpoint_id="ep_1")
        self.assertEqual(
            [(c["method"], c["path"]) for c in stub.calls],
            [
                ("POST", "/api/v1/endpoints/ep_1/rollout"),
                ("GET", "/api/v1/endpoints/ep_1/groups"),
                ("PUT", "/api/v1/endpoints/ep_1/groups"),
                ("POST", "/api/v1/api-keys"),
            ],
        )
        self.assertEqual(stub.calls[0]["body"], {"action": "cancel"})
        self.assertEqual(stub.calls[2]["body"], {"groups": [{"name": "a", "planIds": ["p1", "p2"], "maxWorkers": 2}]})
        self.assertEqual(stub.calls[3]["body"], {"name": "svc", "endpointId": "ep_1"})

    def test_browser_terminal(self) -> None:
        client, stub = make()
        client.servers.terminal("a")
        client.servers.create("p", "t", "l", 50, web_terminal=True)
        client.servers.create("p", "t", "l", 50)
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("POST", "/api/v1/servers/a/terminal"))
        self.assertIs(stub.calls[1]["body"]["webTerminal"], True)
        self.assertNotIn("webTerminal", stub.calls[2]["body"])

    def test_template_filters_server_usage_and_auto_topup_off(self) -> None:
        client, stub = make()
        client.templates.list(q="llama", category="llm", source="own", vram_gb=24)
        client.billing.usage(group_by="day", server_id="ins_1")
        client.billing.disable_auto_topup()
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("GET", "/api/v1/templates"),
                ("GET", "/api/v1/usage"),
                ("PATCH", "/api/v1/billing/auto-topup"),
            ],
        )
        self.assertEqual(
            stub.calls[0]["query"], {"q": "llama", "category": "llm", "source": "own", "vramGb": "24"}
        )
        self.assertEqual(stub.calls[1]["query"], {"groupBy": "day", "serverId": "ins_1"})
        self.assertEqual(stub.calls[2]["body"], {"enabled": False})

    def test_save_image(self) -> None:
        client, stub = make()
        client.servers.save_image("a", "reg_1", "team/model", tag="v1", include_workspace=True)
        client.servers.save_image("a", "reg_1", "team/model")
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("POST", "/api/v1/servers/a/image-save"))
        self.assertEqual(
            stub.calls[0]["body"],
            {"registryId": "reg_1", "repository": "team/model", "tag": "v1", "includeWorkspace": True},
        )
        self.assertEqual(stub.calls[1]["body"], {"registryId": "reg_1", "repository": "team/model"})
        client.servers.save_image("a", "reg_1", "team/model", idempotency_key="k-img")
        self.assertEqual(stub.calls[2]["headers"].get("idempotency-key"), "k-img")
        self.assertNotIn("idempotency-key", stub.calls[1]["headers"])

    def test_create_from_model_sends_the_model_cache(self) -> None:
        client, stub = make()
        client.endpoints.create_from_model(
            "Qwen/Qwen2.5-7B-Instruct", name="chat", model_cache={"enabled": True, "sizeGb": 40}, dry_run=True
        )
        client.endpoints.create_from_model("Qwen/Qwen2.5-7B-Instruct", model_cache={"enabled": False})
        client.endpoints.create_from_model("Qwen/Qwen2.5-7B-Instruct")
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("POST", "/api/v1/endpoints"))
        self.assertEqual(stub.calls[0]["query"], {"dryRun": "1"})
        self.assertEqual(
            stub.calls[0]["body"],
            {"model": "Qwen/Qwen2.5-7B-Instruct", "name": "chat", "modelCache": {"enabled": True, "sizeGb": 40}},
        )
        self.assertEqual(stub.calls[1]["body"]["modelCache"], {"enabled": False})
        self.assertEqual(stub.calls[2]["body"], {"model": "Qwen/Qwen2.5-7B-Instruct"})

    def test_reserve_accept_expiry_port_link_domain_and_import_key(self) -> None:
        client, stub = make()
        client.servers.reserve("a", 3, True, accept_expiry=True)
        client.servers.reserve("a", 1, True)
        client.servers.port_link("a", 8080, domain="app.example.com")
        client.servers.port_link("a", 8080)
        client.volumes.import_data("v1", {"source": {"type": "url", "url": "https://x.test/f"}}, idempotency_key="k-imp")
        self.assertEqual(stub.calls[0]["body"], {"months": 3, "acceptTerms": True, "acceptExpiry": True})
        self.assertNotIn("acceptExpiry", stub.calls[1]["body"])
        self.assertEqual(stub.calls[2]["path"], "/api/v1/servers/a/gateway/8080/link")
        self.assertEqual(stub.calls[2]["body"], {"domain": "app.example.com"})
        self.assertEqual(stub.calls[3]["body"], {})
        self.assertEqual(stub.calls[4]["path"], "/api/v1/volumes/v1/import")
        self.assertEqual(stub.calls[4]["headers"].get("idempotency-key"), "k-imp")

    def test_exec_and_secrets(self) -> None:
        client, stub = make()
        client.servers.exec("a", "nvidia-smi")
        client.secrets.set("HF_TOKEN", "v")
        client.secrets.delete("HF_TOKEN")
        got = [(c["method"], c["path"], c["query"]) for c in stub.calls]
        self.assertEqual(
            got,
            [("POST", "/api/v1/servers/a/exec", {}), ("PUT", "/api/v1/secrets", {}), ("DELETE", "/api/v1/secrets", {"name": "HF_TOKEN"})],
        )
        self.assertEqual(stub.calls[0]["body"], {"command": "nvidia-smi"})
        self.assertEqual(stub.calls[1]["body"], {"name": "HF_TOKEN", "value": "v"})

    def test_no_key_for_the_public_spec(self) -> None:
        stub = Stub((200, {"openapi": "3.1.0"}))
        client = Client(api_key="", base_url="https://t.test", transport=stub)
        self.assertEqual(client.openapi()["openapi"], "3.1.0")
        self.assertNotIn("authorization", stub.calls[0]["headers"])

    def test_base_url_normalised_and_default(self) -> None:
        self.assertEqual(Client(api_key="k", base_url="https://x.test/api/v1/").base_url, "https://x.test")
        os.environ.pop("APIDLY_API_URL", None)
        self.assertEqual(Client(api_key="k").base_url, apidly.DEFAULT_BASE_URL)


class CliOperations(unittest.TestCase):
    def test_plan_filters_are_query_parameters(self) -> None:
        client, stub = make((200, {"plans": []}))
        client.plans.list(gpu="h100", max_price_usd="2.5", sort="price", min_vram_gb=24)
        self.assertEqual(
            stub.calls[0]["query"],
            {"gpu": "h100", "maxPriceUsd": "2.5", "sort": "price", "minVramGb": "24"},
        )

    def test_plan_query_line_and_bounds(self) -> None:
        client, stub = make((200, {"plans": []}))
        client.plans.list(query="vram>=24 price<1.5", min_gpus=2, max_gpus=4, min_disk_gb=100, max_vram_gb=80)
        self.assertEqual(
            stub.calls[0]["query"],
            {"query": "vram>=24 price<1.5", "minGpus": "2", "maxGpus": "4", "minDiskGb": "100", "maxVramGb": "80"},
        )

    def test_paths_and_bodies(self) -> None:
        client, stub = make((200, {}))
        client.servers.attach_ssh_key("s1", "k1")
        client.servers.detach_ssh_key("s1", "k 1")
        client.servers.metrics("s1", range="6h")
        client.team.invite("a@b.co", role="admin")
        client.team.revoke_invitation("i1")
        client.team.update_member("u1", "member")
        client.team.remove_member("u1")
        client.transfers.create_schedule("c", "i", "/a", "b")
        client.transfers.delete_schedule("sc1")
        client.registries.update("r1", token="t")
        got = [(c["method"], c["path"], c["query"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("POST", "/api/v1/servers/s1/ssh-keys", {}),
                ("DELETE", "/api/v1/servers/s1/ssh-keys/k%201", {}),
                ("GET", "/api/v1/servers/s1/metrics", {"range": "6h"}),
                ("POST", "/api/v1/team/invitations", {}),
                ("DELETE", "/api/v1/team/invitations/i1", {}),
                ("PATCH", "/api/v1/team/members/u1", {}),
                ("DELETE", "/api/v1/team/members/u1", {}),
                ("POST", "/api/v1/transfers/schedules", {}),
                ("DELETE", "/api/v1/transfers/schedules/sc1", {}),
                ("PATCH", "/api/v1/registries/r1", {}),
            ],
        )
        self.assertEqual(stub.calls[0]["body"], {"keyId": "k1"})
        self.assertIn("idempotency-key", stub.calls[3]["headers"])
        self.assertEqual(stub.calls[9]["body"], {"token": "t"})

    def test_log_windows_registry_check_and_variable_sets(self) -> None:
        client, stub = make((200, {}))
        client.servers.logs("s1", since="15m", after="c1.1.abc")
        client.registries.check("r1")
        client.variable_sets.list()
        client.variable_sets.create("prod", {"A": "1"})
        client.variable_sets.get("prod")
        client.variable_sets.update("prod", variables={"A": None})
        client.variable_sets.delete("prod")
        client.servers.create("p", "t", "l", 50, variable_set_ids=["prod"], dry_run=True)
        got = [(c["method"], c["path"], c["query"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("GET", "/api/v1/servers/s1/logs", {"since": "15m", "after": "c1.1.abc"}),
                ("POST", "/api/v1/registries/r1/check", {}),
                ("GET", "/api/v1/variable-sets", {}),
                ("POST", "/api/v1/variable-sets", {}),
                ("GET", "/api/v1/variable-sets/prod", {}),
                ("PATCH", "/api/v1/variable-sets/prod", {}),
                ("DELETE", "/api/v1/variable-sets/prod", {}),
                ("POST", "/api/v1/servers", {"dryRun": "1"}),
            ],
        )
        self.assertEqual(stub.calls[5]["body"], {"variables": {"A": None}})
        self.assertEqual(stub.calls[7]["body"]["variableSetIds"], ["prod"])

    def test_statement_csv_is_text(self) -> None:
        seen: List[str] = []

        def transport(method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float) -> Tuple[int, Dict[str, str], bytes]:
            seen.append(url + "|" + headers["accept"])
            return 200, {}, b"\xef\xbb\xbfa,b\r\n1,2\r\n"

        client = Client("k", "https://t.test", transport=transport)
        self.assertEqual(client.billing.statement_csv("2026-10"), "a,b\r\n1,2\r\n")
        self.assertEqual(seen, ["https://t.test/api/v1/statements/2026-10?format=csv|text/csv"])

    def test_statement_and_receipt_pdf_are_bytes(self) -> None:
        seen: List[str] = []

        def transport(method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float) -> Tuple[int, Dict[str, str], bytes]:
            seen.append(url + "|" + headers["accept"])
            return 200, {"content-type": "application/pdf"}, b"%PDF-1.7\n\xff\xfe"

        client = Client("k", "https://t.test", transport=transport)
        self.assertEqual(client.billing.statement_pdf("2026-10", lang="de"), b"%PDF-1.7\n\xff\xfe")
        self.assertEqual(client.billing.receipt_pdf("led_01234567890123456789"), b"%PDF-1.7\n\xff\xfe")
        self.assertEqual(
            seen,
            [
                "https://t.test/api/v1/statements/2026-10?format=pdf&lang=de|application/pdf",
                "https://t.test/api/v1/ledger/led_01234567890123456789/receipt|application/pdf",
            ],
        )


class Pagination(unittest.TestCase):
    def test_iter_follows_the_cursor(self) -> None:
        client, stub = make(
            (200, {"servers": [{"id": "a"}, {"id": "b"}], "nextCursor": "c1"}),
            (200, {"servers": [{"id": "c"}], "nextCursor": None}),
        )
        ids = [s["id"] for s in client.servers.iter(limit=2)]
        self.assertEqual(ids, ["a", "b", "c"])
        self.assertEqual(stub.calls[0]["query"], {"limit": "2"})
        self.assertEqual(stub.calls[1]["query"], {"limit": "2", "cursor": "c1"})

    def test_iter_events(self) -> None:
        client, stub = make((200, {"events": [{"id": "e1"}], "nextCursor": None}))
        self.assertEqual([e["id"] for e in client.servers.iter_events("ins_1")], ["e1"])
        self.assertEqual(stub.calls[0]["path"], "/api/v1/servers/ins_1/events")


class Errors(unittest.TestCase):
    CASES = [
        (400, "invalid_body", ValidationError),
        (422, "idempotency_key_reused", ValidationError),
        (401, "unauthenticated", AuthenticationError),
        (402, "insufficient_balance", InsufficientBalanceError),
        (402, "owner_debt_elsewhere", InsufficientBalanceError),
        (403, "forbidden", PermissionDeniedError),
        (403, "key_limit_reached", PermissionDeniedError),
        (404, "not_found", NotFoundError),
        (409, "invalid_state", ConflictError),
        (429, "rate_limited", RateLimitError),
        (503, "no_capacity", ServerError),
    ]

    def test_status_maps_to_class(self) -> None:
        for status, code, cls in self.CASES:
            with self.subTest(status=status):
                client, _ = make(
                    (status, {"error": {"code": code, "message": "msg"}}, {"x-request-id": "req_1", "retry-after": "7"}),
                    max_retries=0,
                )
                with self.assertRaises(cls) as ctx:
                    client.me()
                err = ctx.exception
                self.assertIsInstance(err, ApiError)
                self.assertEqual((err.code, err.status, err.request_id, err.retry_after), (code, status, "req_1", 7.0))

    def test_request_id_falls_back_to_the_error_body(self) -> None:
        client, _ = make((404, {"error": {"code": "not_found", "message": "x", "requestId": "req_b"}}, {}), max_retries=0)
        with self.assertRaises(NotFoundError) as ctx:
            client.me()
        self.assertEqual(ctx.exception.request_id, "req_b")
        self.assertIsNone(ctx.exception.fields)

    def test_other_creates_forward_an_idempotency_key(self) -> None:
        answer = (201, {"template": {"id": "tpl_1"}}, {})
        client, stub = make(answer, answer, max_retries=0)
        client.templates.create({"name": "x", "image": "ubuntu", "launchMode": "ssh"}, idempotency_key="k-1")
        client.templates.create({"name": "x", "image": "ubuntu", "launchMode": "ssh"})
        self.assertEqual(stub.calls[0]["headers"].get("idempotency-key"), "k-1")
        self.assertNotIn("idempotency-key", stub.calls[1]["headers"])

    def test_validation_error_exposes_fields_and_docs_url(self) -> None:
        fields = [{"path": "name", "message": "name must not be empty."}]
        body = {"error": {"code": "invalid_body", "message": "name must not be empty.", "fields": fields,
                          "requestId": "req_v", "docsUrl": "https://x/docs/troubleshooting#api-error-codes"}}
        client, _ = make((400, body, {}), max_retries=0)
        with self.assertRaises(ValidationError) as ctx:
            client.me()
        self.assertEqual(ctx.exception.fields, fields)
        self.assertEqual(ctx.exception.docs_url, "https://x/docs/troubleshooting#api-error-codes")

    def test_conflict_exposes_alternatives(self) -> None:
        alts = [{"planId": "pln_b", "name": "RTX 4090", "hourlyPriceMicros": "990000", "withinAgreed": False}]
        body = {"error": {"code": "plan_unavailable", "message": "Out of stock.", "requestId": "req_a",
                          "alternatives": alts}}
        client, _ = make((409, body, {}), max_retries=0)
        with self.assertRaises(ConflictError) as ctx:
            client.me()
        self.assertEqual(ctx.exception.alternatives, alts)
        client, _ = make((409, {"error": {"code": "invalid_state", "message": "x"}}, {}), max_retries=0)
        with self.assertRaises(ConflictError) as ctx:
            client.me()
        self.assertIsNone(ctx.exception.alternatives)

    def test_deprecated_contract_expired_code_reads_as_rental_ended(self) -> None:
        for code in ("contract_expired", "rental_ended"):
            client, _ = make((409, {"error": {"code": code, "message": "The rental period ended."}}, {}), max_retries=0)
            with self.assertRaises(ConflictError) as ctx:
                client.me()
            self.assertEqual(ctx.exception.code, "rental_ended")

    def test_connection_error(self) -> None:
        client, _ = make(ApidlyConnectionError("down"), max_retries=0)
        with self.assertRaises(ApidlyConnectionError):
            client.me()

    def test_non_json_error_body_still_raises_a_typed_error(self) -> None:
        stub = lambda *a: (502, {}, b"<html>bad gateway</html>")  # noqa: E731
        client = Client(api_key="k", base_url="https://t.test", transport=stub, max_retries=0, sleep=lambda s: None)
        with self.assertRaises(ServerError) as ctx:
            client.me()
        self.assertEqual(ctx.exception.code, "http_502")


class Retries(unittest.TestCase):
    def test_get_retries_on_429_using_retry_after(self) -> None:
        slept: List[float] = []
        client, stub = make(
            (429, {"error": {"code": "rate_limited", "message": "x"}}, {"retry-after": "2"}),
            (200, {"ok": 1}),
            sleep=slept.append,
        )
        self.assertEqual(client.me(), {"ok": 1})
        self.assertEqual(len(stub.calls), 2)
        self.assertEqual(slept, [2.0])

    def test_create_retries_with_the_same_key(self) -> None:
        client, stub = make(
            (503, {"error": {"code": "no_capacity", "message": "x"}}),
            (201, {"deployment": {}, "server": None}),
        )
        client.servers.create("p", "t", "l", 50)
        self.assertEqual(len(stub.calls), 2)
        self.assertEqual(stub.calls[0]["headers"]["idempotency-key"], stub.calls[1]["headers"]["idempotency-key"])

    def test_bare_post_is_not_retried_and_retries_are_capped(self) -> None:
        down = (503, {"error": {"code": "x", "message": "x"}})
        client, stub = make(down)
        with self.assertRaises(ServerError):
            client.servers.start("a")
        self.assertEqual(len(stub.calls), 1)
        client, stub = make(down, max_retries=1)
        with self.assertRaises(ServerError):
            client.me()
        self.assertEqual(len(stub.calls), 2)

    def test_connection_errors_retry_for_get(self) -> None:
        client, stub = make(ApidlyConnectionError("x"), (200, {"ok": 1}))
        self.assertEqual(client.me(), {"ok": 1})
        self.assertEqual(len(stub.calls), 2)


class VerifyWebhook(unittest.TestCase):
    secret = "whsec_test"
    body = '{"id":"evt_1","type":"server.running"}'
    t = 1_800_000_000

    def sig(self, secret: Optional[str] = None, ts: Optional[int] = None) -> str:
        ts = self.t if ts is None else ts
        return hmac.new((secret or self.secret).encode(), f"{ts}.{self.body}".encode(), hashlib.sha256).hexdigest()

    def test_accepts_valid_str_or_bytes(self) -> None:
        h = f"t={self.t},v1={self.sig()}"
        self.assertTrue(verify_webhook(self.body, h, self.secret, 300, now=self.t + 10))
        self.assertTrue(verify_webhook(self.body.encode(), h, self.secret, 300, now=self.t))

    def test_accepts_either_signature_during_rotation(self) -> None:
        h = f"t={self.t}, v1={self.sig('old')}, v1={self.sig()}"
        self.assertTrue(verify_webhook(self.body, h, self.secret, 300, now=self.t))

    def test_rejects_bad_input(self) -> None:
        h = f"t={self.t},v1={self.sig()}"
        cases = [
            (self.body, h, "other", self.t),
            (self.body + " ", h, self.secret, self.t),
            (self.body, h, self.secret, self.t + 301),
            (self.body, h, self.secret, self.t - 301),
            (self.body, "", self.secret, self.t),
            (self.body, f"t=x,v1={self.sig()}", self.secret, self.t),
            (self.body, f"t={self.t},v1=zz", self.secret, self.t),
            (self.body, f"v1={self.sig()}", self.secret, self.t),
            (self.body, h, "", self.t),
        ]
        for i, (body, header, secret, now) in enumerate(cases):
            with self.subTest(case=i):
                self.assertFalse(verify_webhook(body, header, secret, 300, now=now))

    def test_hostile_header_is_rejected_not_raised(self) -> None:
        # The header is attacker-controlled: it must never turn into an exception (a 500 in the receiver).
        cases = [
            f"t=²,v1={self.sig()}",  # a Unicode digit that str.isdigit() accepts but int() refuses
            f"t={self.t},v1=éé",  # non-ASCII text where compare_digest wants ASCII
        ]
        for i, header in enumerate(cases):
            with self.subTest(case=i):
                self.assertFalse(verify_webhook(self.body, header, self.secret, 300, now=self.t))

    def test_matches_the_documented_javascript_vector(self) -> None:
        # Same algorithm as the JS SDK and docs/webhooks: HMAC-SHA256 hex of "<t>.<raw body>".
        digest = hmac.new(b"s", b"1700000000.{}", hashlib.sha256).hexdigest()
        self.assertTrue(verify_webhook("{}", f"t=1700000000,v1={digest}", "s", 300, now=1700000000))


class BillingFilters(unittest.TestCase):
    def test_ledger_and_invoice_filters(self) -> None:
        client, stub = make((200, {}))
        client.billing.list_ledger(from_="2026-11-01", to="2026-12-01", server_id="ins_1")
        client.billing.list_invoices(kind="topup", from_="2026-11-01")
        self.assertEqual(stub.calls[0]["query"], {"from": "2026-11-01", "to": "2026-12-01", "serverId": "ins_1"})
        self.assertEqual(stub.calls[1]["query"], {"kind": "topup", "from": "2026-11-01"})


class ServerListFilters(unittest.TestCase):
    def test_filters_are_query_parameters(self) -> None:
        client, stub = make((200, {"servers": []}))
        client.servers.list(status=["running", "stopped"], pricing="interruptible", q="train")
        self.assertEqual(
            stub.calls[0]["query"], {"status": "running,stopped", "pricing": "interruptible", "q": "train"}
        )


class ApiKeyRotateEditVolumeRename(unittest.TestCase):
    def test_paths_and_bodies(self) -> None:
        client, stub = make((200, {}))
        client.api_keys.rotate("key_1", grace_minutes=60)
        client.api_keys.update("key_1", name="ci", scope="read")
        client.volumes.rename("vol_1", "datasets")
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [("POST", "/api/v1/api-keys/key_1/rotate"),
                ("PATCH", "/api/v1/api-keys/key_1"),
                ("PATCH", "/api/v1/volumes/vol_1"),],
        )
        self.assertEqual(stub.calls[0]["body"], {"graceMinutes": 60})
        self.assertEqual(stub.calls[1]["body"], {"name": "ci", "scope": "read"})
        self.assertEqual(stub.calls[2]["body"], {"name": "datasets"})


class RenameAndMaxPrice(unittest.TestCase):
    def test_paths_and_bodies(self) -> None:
        client, stub = make((200, {}))
        client.ssh_keys.rename("ssh_1", "Work laptop")
        client.servers.get_max_price("ins_1")
        client.servers.raise_max_price("ins_1", "1500000")
        client.ssh_keys.get("ssh_1")
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [("PATCH", "/api/v1/ssh-keys/ssh_1"),
                ("GET", "/api/v1/servers/ins_1/max-price"),
                ("POST", "/api/v1/servers/ins_1/max-price"),
                ("GET", "/api/v1/ssh-keys/ssh_1"),],
        )
        self.assertIsNone(stub.calls[3]["body"])
        self.assertEqual(stub.calls[0]["body"], {"name": "Work laptop"})
        self.assertEqual(stub.calls[2]["body"], {"maxHourlyPriceMicros": "1500000"})


class BackupScheduleTiming(unittest.TestCase):
    def test_schedule_timing_and_restore(self) -> None:
        client, stub = make((200, {}))
        client.transfers.create_schedule("c", "i", "/a", "b")
        client.transfers.create_schedule(
            "c", "i", "/a", "b", frequency="weekly", weekday=0, hour_utc=2, ends_at="2030-01-01T00:00:00Z"
        )
        client.transfers.restore("tr_1")
        client.transfers.restore("tr_1", instance_id="i2")
        self.assertEqual(
            stub.calls[0]["body"],
            {"connectionId": "c", "instanceId": "i", "instancePath": "/a", "cloudPath": "b"},
        )
        self.assertEqual(stub.calls[1]["body"]["frequency"], "weekly")
        self.assertEqual(stub.calls[1]["body"]["weekday"], 0)
        self.assertEqual(stub.calls[1]["body"]["hourUtc"], 2)
        self.assertEqual(stub.calls[1]["body"]["endsAt"], "2030-01-01T00:00:00Z")
        self.assertEqual((stub.calls[2]["method"], stub.calls[2]["path"]), ("POST", "/api/v1/transfers/tr_1/restore"))
        self.assertEqual(stub.calls[2]["body"], {})
        self.assertEqual(stub.calls[3]["body"], {"instanceId": "i2"})


class ServerBenchmarks(unittest.TestCase):
    def test_list_and_record(self) -> None:
        client, stub = make((200, {}))
        body = {"suite": "gpu-bench", "version": "1", "startedAt": "2026-11-24T10:00:00Z", "results": [], "errors": ["x"]}
        client.servers.benchmarks("ins_1")
        client.servers.record_benchmark("ins_1", body)
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [("GET", "/api/v1/servers/ins_1/benchmarks"), ("POST", "/api/v1/servers/ins_1/benchmarks")],
        )
        self.assertEqual(stub.calls[1]["body"], body)


class HardRebootUsageHistoryWebhooks(unittest.TestCase):
    def test_paths_queries_and_bodies(self) -> None:
        client, stub = make((200, {}))
        client.servers.hard_reboot("ins_1")
        client.servers.usage("ins_1", from_="2026-11-01")
        client.templates.duplicate("tpl_1")
        client.templates.list_revisions("tpl_1")
        client.templates.restore_revision("tpl_1", 3)
        client.webhooks.update("wh_1", active=False)
        client.webhooks.rotate_secret("wh_1")
        client.webhooks.test("wh_1")
        client.webhooks.redeliver("dlv_1")
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("POST", "/api/v1/servers/ins_1/hard-reboot"),
                ("GET", "/api/v1/servers/ins_1/usage"),
                ("POST", "/api/v1/templates/tpl_1/duplicate"),
                ("GET", "/api/v1/templates/tpl_1/revisions"),
                ("POST", "/api/v1/templates/tpl_1/revisions/3/restore"),
                ("PATCH", "/api/v1/webhooks/wh_1"),
                ("POST", "/api/v1/webhooks/wh_1/rotate-secret"),
                ("POST", "/api/v1/webhooks/wh_1/test"),
                ("POST", "/api/v1/webhooks/deliveries/dlv_1/redeliver"),
            ],
        )
        self.assertEqual(stub.calls[1]["query"], {"from": "2026-11-01"})
        self.assertEqual(stub.calls[5]["body"], {"active": False})


class CancelRolesInboxSupportLogs(unittest.TestCase):
    def test_paths_queries_and_bodies(self) -> None:
        client, stub = make((200, {}))
        client.reservations.quote_cancel("rsv_1")
        client.reservations.cancel("rsv_1", "5000000", "2026-11-21T10:00:00.000Z")
        client.team.create_role("Ops", ["servers.view"])
        client.team.update_role("rol_1", "Ops", [], description="x")
        client.team.delete_role("rol_1")
        client.team.resend_invitation("inv_1")
        client.notifications.inbox(limit=5)
        client.notifications.mark_read()
        client.support.list_tickets(status="open")
        client.support.create_ticket("Help", "it will not start", server_id="ins_1")
        client.support.get_ticket("tkt_1")
        client.support.reply("tkt_1", "thanks")
        client.support.close("tkt_1")
        got = [(c["method"], c["path"]) for c in stub.calls]
        self.assertEqual(
            got,
            [
                ("GET", "/api/v1/reservations/rsv_1/cancel"),
                ("POST", "/api/v1/reservations/rsv_1/cancel"),
                ("POST", "/api/v1/team/roles"),
                ("PATCH", "/api/v1/team/roles/rol_1"),
                ("DELETE", "/api/v1/team/roles/rol_1"),
                ("POST", "/api/v1/team/invitations/inv_1/resend"),
                ("GET", "/api/v1/notifications"),
                ("POST", "/api/v1/notifications/read"),
                ("GET", "/api/v1/support/tickets"),
                ("POST", "/api/v1/support/tickets"),
                ("GET", "/api/v1/support/tickets/tkt_1"),
                ("POST", "/api/v1/support/tickets/tkt_1/messages"),
                ("POST", "/api/v1/support/tickets/tkt_1/close"),
            ],
        )
        self.assertEqual(stub.calls[1]["body"], {"expectedRefundMicros": "5000000", "quotedAt": "2026-11-21T10:00:00.000Z"})
        self.assertEqual(stub.calls[6]["query"], {"limit": "5"})
        self.assertEqual(stub.calls[9]["body"], {"subject": "Help", "message": "it will not start", "serverId": "ins_1"})


class ServerTags(unittest.TestCase):
    def test_auto_extend_switch(self) -> None:
        client, stub = make((200, {}))
        client.servers.auto_extend("ins_1", True)
        client.servers.auto_extend("ins_1", False)
        self.assertEqual(stub.calls[0]["body"], {"autoExtend": True})
        self.assertEqual(stub.calls[1]["body"], {"autoExtend": False})

    def test_keep_on_start_error_switch(self) -> None:
        client, stub = make((200, {}))
        client.servers.keep_on_start_error("ins_1", True)
        client.servers.keep_on_start_error("ins_1", False)
        self.assertEqual(stub.calls[0]["method"], "PATCH")
        self.assertEqual(stub.calls[0]["body"], {"keepOnStartError": True})
        self.assertEqual(stub.calls[1]["body"], {"keepOnStartError": False})

    def test_bulk_action(self) -> None:
        client, stub = make((200, {}))
        client.servers.bulk_action("destroy", ["ins_1", "ins_2"])
        client.servers.bulk_action("stop", ["ins_1"], force=True)
        self.assertEqual(stub.calls[0]["method"], "POST")
        self.assertEqual(stub.calls[0]["body"], {"action": "destroy", "serverIds": ["ins_1", "ins_2"]})
        self.assertEqual(stub.calls[1]["body"], {"action": "stop", "serverIds": ["ins_1"], "force": True})

    def test_bulk_action_by_tags(self) -> None:
        client, stub = make((200, {}))
        client.servers.bulk_action("stop", tags=["batch"], dry_run=True)
        client.servers.bulk_action("destroy", tags=["batch", "old"], expect_count=3)
        self.assertEqual(stub.calls[0]["body"], {"action": "stop", "tags": ["batch"], "dryRun": True})
        self.assertEqual(stub.calls[1]["body"], {"action": "destroy", "tags": ["batch", "old"], "expectCount": 3})
        with self.assertRaises(ValueError):
            client.servers.bulk_action("stop")
        with self.assertRaises(ValueError):
            client.servers.bulk_action("stop", ["ins_1"], tags=["batch"])

    def test_clone_and_launch_again_send_secret_values_again(self) -> None:
        client, stub = make((201, {}))
        client.servers.clone("ins_1", label="copy", secret_env={"HF_TOKEN": "hf_x"}, idempotency_key="k1")
        client.deployments.launch_again("dep_1", secret_env={"API_KEY": "v"}, idempotency_key="k2")
        client.servers.clone("ins_1", idempotency_key="k3")
        self.assertEqual(stub.calls[0]["path"], "/api/v1/servers/ins_1/clone")
        self.assertEqual(stub.calls[0]["body"], {"label": "copy", "secretEnv": {"HF_TOKEN": "hf_x"}})
        self.assertEqual(stub.calls[1]["path"], "/api/v1/deployments/dep_1/launch-again")
        self.assertEqual(stub.calls[1]["body"], {"secretEnv": {"API_KEY": "v"}})
        self.assertEqual(stub.calls[2]["body"], {})

    def test_tag_edits_and_filter(self) -> None:
        client, stub = make((200, {}))
        client.servers.tag("ins_1", add=["a"], remove=["b"])
        client.servers.tag("ins_1", set=["x"])
        client.servers.list(tag=["team-a", "batch"])
        self.assertEqual(stub.calls[0]["method"], "PATCH")
        self.assertEqual(stub.calls[0]["body"], {"addTags": ["a"], "removeTags": ["b"]})
        self.assertEqual(stub.calls[1]["body"], {"tags": ["x"]})
        self.assertEqual(stub.calls[2]["query"]["tag"], "team-a,batch")


if __name__ == "__main__":
    unittest.main()
