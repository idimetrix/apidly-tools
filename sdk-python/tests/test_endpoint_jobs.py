"""Endpoint job retry, purge, health and the waiting job read. Run from packages/sdk-python:  python3 -m unittest"""

import json
import types
import unittest
import uuid
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock
from urllib.parse import parse_qs, urlsplit

import apidly.client as client_module
from apidly import Client, ConflictError, RateLimitError


class Stub:
    """Records each call (with its timeout) and answers from a list; the last answer repeats."""

    def __init__(self, *answers: Any) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.answers = list(answers or [(200, {})])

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
                "timeout": timeout,
            }
        )
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        status, payload, *rest = answer
        return status, (rest[0] if rest else {}), json.dumps(payload).encode()


def make(*answers: Any, **kw: Any) -> Tuple[Client, Stub, List[float]]:
    stub = Stub(*answers)
    sleeps: List[float] = []
    c = Client(api_key="apc_live_x", base_url="https://t.test/api/v1/", transport=stub, sleep=sleeps.append, **kw)
    return c, stub, sleeps


def job(status: str) -> Tuple[int, Dict[str, Any]]:
    return (200, {"job": {"id": "job_1", "status": status}})


def fake_clock(*readings: float) -> Any:
    """A stand-in for the ``time`` module whose ``monotonic`` returns the readings in turn (the last repeats)."""
    values = list(readings)

    def monotonic() -> float:
        return values.pop(0) if len(values) > 1 else values[0]

    return types.SimpleNamespace(monotonic=monotonic)


class CreateAndRead(unittest.TestCase):
    def test_keep_request_is_sent_only_when_set(self) -> None:
        c, stub, _ = make()
        c.endpoints.create_job("ep_1", {"input": {"x": 1}}, keep_request=True)
        c.endpoints.create_job("ep_1", {"input": {"x": 1}})
        self.assertEqual(stub.calls[0]["body"], {"input": {"x": 1}, "keepRequest": True})
        self.assertEqual(stub.calls[1]["body"], {"input": {"x": 1}})

    def test_create_job_sends_a_random_idempotency_key_per_call(self) -> None:
        c, stub, _ = make((201, {"job": {"id": "job_1"}}))
        c.endpoints.create_job("ep_1", {"input": {"x": 1}})
        c.endpoints.create_job("ep_1", {"input": {"x": 1}})
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("POST", "/api/v1/endpoints/ep_1/jobs"))
        keys = [x["headers"]["idempotency-key"] for x in stub.calls]
        for k in keys:
            uuid.UUID(k)
        self.assertNotEqual(keys[0], keys[1])
        self.assertNotIn("idempotency_key", stub.calls[0]["body"])

    def test_create_job_with_a_given_key_reuses_it_when_retried(self) -> None:
        c, stub, sleeps = make((503, {"error": {"code": "unavailable", "message": "busy"}}), (201, {"job": {}}))
        c.endpoints.create_job("ep_1", {"input": {}}, idempotency_key="job-k-1")
        self.assertEqual([x["headers"]["idempotency-key"] for x in stub.calls], ["job-k-1", "job-k-1"])
        self.assertEqual(sleeps, [0.5])

    def test_get_job_without_wait_has_no_query_and_the_client_timeout(self) -> None:
        c, stub, _ = make(timeout=20)
        c.endpoints.get_job("ep_1", "job_1")
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("GET", "/api/v1/endpoints/ep_1/jobs/job_1"))
        self.assertEqual(stub.calls[0]["query"], {})
        self.assertEqual(stub.calls[0]["timeout"], 20)

    def test_get_job_wait_seconds_is_a_query_and_stretches_the_timeout(self) -> None:
        c, stub, _ = make(timeout=20)
        c.endpoints.get_job("ep_1", "job_1", wait_seconds=55)
        c.endpoints.get_job("ep_1", "job_1", wait_seconds=2)
        self.assertEqual(stub.calls[0]["path"], "/api/v1/endpoints/ep_1/jobs/job_1")
        self.assertEqual(stub.calls[0]["query"], {"waitSeconds": "55"})
        self.assertEqual(stub.calls[0]["timeout"], 70)  # wait + 15 s beats the 20 s client timeout
        self.assertEqual(stub.calls[1]["timeout"], 20)  # the client timeout is longer than 2 + 15

    def test_get_job_wait_escapes_the_path_like_the_plain_read(self) -> None:
        c, stub, _ = make()
        c.endpoints.get_job("ep 1", "job 1", wait_seconds=5)
        c.endpoints.get_job("ep 1", "job 1")
        self.assertEqual(stub.calls[0]["path"], stub.calls[1]["path"])


class Wait(unittest.TestCase):
    def test_returns_as_soon_as_the_job_has_ended(self) -> None:
        for end in ("succeeded", "failed", "cancelled", "expired"):
            c, stub, _ = make(job("queued"), job("running"), job(end))
            res = c.endpoints.wait_job("ep_1", "job_1")
            self.assertEqual(res["job"]["status"], end)
            self.assertEqual(len(stub.calls), 3)
            self.assertEqual([x["query"]["waitSeconds"] for x in stub.calls], ["60", "60", "60"])

    def test_gives_up_at_the_timeout_and_returns_the_job_as_it_is(self) -> None:
        c, stub, _ = make(job("running"))
        # until = 0 + 90; first look 90 s left (waits 60, held until 60), second 30 s left (waits 30 and is the last).
        with mock.patch.object(client_module, "time", fake_clock(0, 0, 60, 60, 1000)):
            res = c.endpoints.wait_job("ep_1", "job_1", timeout_seconds=90)
        self.assertEqual(res["job"]["status"], "running")
        self.assertEqual([x["query"]["waitSeconds"] for x in stub.calls], ["60", "30"])

    def test_a_spent_or_tiny_timeout_still_looks_once(self) -> None:
        c, stub, _ = make(job("queued"))
        with mock.patch.object(client_module, "time", fake_clock(0, 5)):
            res = c.endpoints.wait_job("ep_1", "job_1", timeout_seconds=0)
        self.assertEqual(res["job"]["status"], "queued")
        self.assertEqual([x["query"]["waitSeconds"] for x in stub.calls], ["1"])

    def test_an_answer_without_a_job_is_not_treated_as_ended(self) -> None:
        c, stub, _ = make((200, {}), job("succeeded"))
        res = c.endpoints.wait_job("ep_1", "job_1")
        self.assertEqual(res["job"]["status"], "succeeded")
        self.assertEqual(len(stub.calls), 2)

    def test_busy_answers_during_the_wait_back_off_then_continue(self) -> None:
        c, stub, sleeps = make(
            (429, {"error": {"code": "rate_limited", "message": "slow"}}, {"retry-after": "3"}),
            (503, {"error": {"code": "unavailable", "message": "busy"}}),
            job("succeeded"),
        )
        res = c.endpoints.wait_job("ep_1", "job_1")
        self.assertEqual(res["job"]["status"], "succeeded")
        self.assertEqual(sleeps, [3.0, 1.0])  # Retry-After first, then the doubling backoff (0.5, 1.0, ...)
        self.assertEqual(len(stub.calls), 3)

    def test_an_old_server_that_answers_at_once_is_paused_for_1_s_doubling_to_10_s(self) -> None:
        clock = {"now": 0.0}
        c, stub, sleeps = make(*([job("running")] * 7), job("succeeded"))
        # The clock only moves when the client sleeps: every look comes back at once, ignoring waitSeconds.
        c._sleep = lambda s: (sleeps.append(s), clock.__setitem__("now", clock["now"] + s))
        with mock.patch.object(client_module, "time", types.SimpleNamespace(monotonic=lambda: clock["now"])):
            res = c.endpoints.wait_job("ep_1", "job_1")
        self.assertEqual(res["job"]["status"], "succeeded")
        self.assertEqual(len(stub.calls), 8)
        self.assertEqual(sleeps, [1.0, 2.0, 4.0, 8.0, 10.0, 10.0, 10.0])

    def test_the_pause_is_bounded_by_the_timeout(self) -> None:
        clock = {"now": 0.0}
        c, stub, sleeps = make(job("queued"))
        c._sleep = lambda s: (sleeps.append(s), clock.__setitem__("now", clock["now"] + s))
        with mock.patch.object(client_module, "time", types.SimpleNamespace(monotonic=lambda: clock["now"])):
            res = c.endpoints.wait_job("ep_1", "job_1", timeout_seconds=180)
        self.assertEqual(res["job"]["status"], "queued")
        self.assertLessEqual(len(stub.calls), 16)
        self.assertTrue(all(1.0 <= s <= 10.0 for s in sleeps))
        self.assertGreaterEqual(clock["now"], 120.0)

    def test_no_pause_after_a_held_read_and_the_pause_starts_again_at_1_s(self) -> None:
        clock = {"now": 0.0}
        c, stub, sleeps = make(job("running"), job("running"), job("running"), job("succeeded"))
        c._sleep = lambda s: (sleeps.append(s), clock.__setitem__("now", clock["now"] + s))
        transport = c.transport
        seen = {"n": 0}

        def held_second(*a: Any) -> Any:
            out = transport(*a)
            seen["n"] += 1
            if seen["n"] == 2:
                clock["now"] += 60  # this look was held for the 60 s it asked for
            return out

        c.transport = held_second
        with mock.patch.object(client_module, "time", types.SimpleNamespace(monotonic=lambda: clock["now"])):
            res = c.endpoints.wait_job("ep_1", "job_1")
        self.assertEqual(res["job"]["status"], "succeeded")
        self.assertEqual(len(stub.calls), 4)
        self.assertEqual(sleeps, [1.0, 1.0])

    def test_rate_limit_past_the_retries_is_raised(self) -> None:
        c, stub, sleeps = make((429, {"error": {"code": "rate_limited", "message": "slow"}}, {"retry-after": "1"}))
        with self.assertRaises(RateLimitError):
            c.endpoints.wait_job("ep_1", "job_1")
        self.assertEqual(len(stub.calls), 3)  # one try plus max_retries=2
        self.assertEqual(sleeps, [1.0, 1.0])


class RetryPurgeHealth(unittest.TestCase):
    def test_retry_sends_only_the_fields_set_and_a_random_key(self) -> None:
        c, stub, _ = make((201, {"job": {"id": "job_2", "retryOf": "job_1"}}))
        res = c.endpoints.retry_job("ep_1", "job_1")
        c.endpoints.retry_job("ep_1", "job_1", priority=5, queue_ttl_seconds=120, result_ttl_seconds=600)
        self.assertEqual(res["job"]["retryOf"], "job_1")
        self.assertEqual(
            (stub.calls[0]["method"], stub.calls[0]["path"]), ("POST", "/api/v1/endpoints/ep_1/jobs/job_1/retry")
        )
        self.assertEqual(stub.calls[0]["body"], {})
        self.assertEqual(stub.calls[1]["body"], {"priority": 5, "queueTtlSeconds": 120, "resultTtlSeconds": 600})
        keys = [x["headers"]["idempotency-key"] for x in stub.calls]
        for k in keys:
            uuid.UUID(k)
        self.assertNotEqual(keys[0], keys[1])

    def test_retry_with_a_given_key_reuses_it_when_retried(self) -> None:
        c, stub, sleeps = make((503, {"error": {"code": "unavailable", "message": "busy"}}), (201, {"job": {}}))
        c.endpoints.retry_job("ep_1", "job_1", idempotency_key="k-1")
        self.assertEqual([x["headers"]["idempotency-key"] for x in stub.calls], ["k-1", "k-1"])
        self.assertEqual(sleeps, [0.5])

    def test_retry_of_a_job_whose_request_is_gone_is_a_conflict(self) -> None:
        c, _, _ = make((409, {"error": {"code": "job_request_gone", "message": "gone"}}))
        with self.assertRaises(ConflictError) as e:
            c.endpoints.retry_job("ep_1", "job_1")
        self.assertEqual(e.exception.code, "job_request_gone")

    def test_purge_bodies(self) -> None:
        c, stub, _ = make((200, {"count": 3, "dryRun": True}))
        res = c.endpoints.purge_jobs("ep_1", dry_run=True)
        c.endpoints.purge_jobs("ep_1", older_than_seconds=300)
        c.endpoints.purge_jobs("ep_1")
        self.assertEqual(res, {"count": 3, "dryRun": True})
        self.assertEqual(
            [(x["method"], x["path"]) for x in stub.calls], [("POST", "/api/v1/endpoints/ep_1/jobs/purge")] * 3
        )
        self.assertEqual(
            [x["body"] for x in stub.calls],
            [{"dryRun": True}, {"dryRun": False, "olderThanSeconds": 300}, {"dryRun": False}],
        )
        self.assertNotIn("idempotency-key", stub.calls[0]["headers"])

    def test_purge_is_not_retried(self) -> None:
        c, stub, _ = make((503, {"error": {"code": "unavailable", "message": "busy"}}))
        with self.assertRaises(Exception):
            c.endpoints.purge_jobs("ep_1")
        self.assertEqual(len(stub.calls), 1)

    def test_health_is_a_get(self) -> None:
        body = {"health": {"status": "ok", "reasons": []}}
        c, stub, _ = make((200, body))
        self.assertEqual(c.endpoints.health("ep_1"), body)
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("GET", "/api/v1/endpoints/ep_1/health"))


if __name__ == "__main__":
    unittest.main()
