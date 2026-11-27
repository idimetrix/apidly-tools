"""Transport behaviour against a real local HTTP server and the default urllib transport: retries, retry-after,
idempotency keys, timeouts, cut answers, pagination, errors and secrets. Nothing leaves 127.0.0.1."""

import gc
import json
import os
import threading
import time
import unittest
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Optional, Tuple

import apidly
from apidly import (
    ApidlyConnectionError,
    ApidlyError,
    Client,
    NotFoundError,
    RateLimitError,
    ServerError,
)
from apidly.errors import retry_after_seconds

KEY = "ak_live_SECRET123"

Answer = Callable[[BaseHTTPRequestHandler], None]


def json_answer(status: int, body: Any, headers: Optional[Dict[str, str]] = None) -> Answer:
    def send(h: BaseHTTPRequestHandler) -> None:
        data = json.dumps(body).encode()
        h.send_response(status)
        h.send_header("content-type", "application/json")
        h.send_header("content-length", str(len(data)))
        for k, v in (headers or {}).items():
            h.send_header(k, v)
        h.end_headers()
        h.wfile.write(data)

    return send


def silent(h: BaseHTTPRequestHandler) -> None:
    time.sleep(0.5)  # longer than the client's timeout in the tests that use it


def cut(h: BaseHTTPRequestHandler) -> None:
    h.send_response(200)
    h.send_header("content-type", "application/json")
    h.send_header("content-length", "100")
    h.end_headers()
    h.wfile.write(b'{"gpus": [')
    h.wfile.flush()
    h.close_connection = True


class StubServer:
    def __init__(self) -> None:
        self.answers: List[Answer] = []
        self.seen: List[Dict[str, Any]] = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def _any(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else b""
                stub.seen.append({"method": self.command, "path": self.path, "headers": dict(self.headers), "body": body})
                answer = stub.answers.pop(0) if len(stub.answers) > 1 else stub.answers[0]
                answer(self)

            do_GET = do_POST = do_PATCH = do_DELETE = _any

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def answer(self, *answers: Answer) -> None:
        self.answers = list(answers)
        self.seen = []


SERVER: StubServer


def setUpModule() -> None:
    global SERVER
    SERVER = StubServer()


def tearDownModule() -> None:
    SERVER.httpd.shutdown()
    SERVER.httpd.server_close()


def client(**kw: Any) -> Tuple[Client, List[float]]:
    sleeps: List[float] = []
    return Client(KEY, SERVER.base, sleep=sleeps.append, **kw), sleeps


class Retries(unittest.TestCase):
    def test_get_retries_on_503_and_429_waiting_as_retry_after_says(self) -> None:
        SERVER.answer(
            json_answer(503, {"error": {"code": "no_capacity", "message": "busy"}}),
            json_answer(429, {"error": {"code": "rate_limited", "message": "slow"}}, {"retry-after": "2"}),
            json_answer(200, {"plans": [], "nextCursor": None}),
        )
        c, sleeps = client()
        self.assertEqual(c.plans.list(), {"plans": [], "nextCursor": None})
        self.assertEqual(len(SERVER.seen), 3)
        self.assertEqual(sleeps, [0.5, 2.0])

    def test_create_reuses_one_idempotency_key(self) -> None:
        SERVER.answer(
            json_answer(502, {}),
            json_answer(504, {}),
            json_answer(200, {"deployment": {"id": "dep_1"}, "server": None}),
        )
        c, _ = client()
        c.servers.create(plan_id="p", template_id="t", label="l", disk_gb=20)
        keys = [s["headers"].get("Idempotency-Key") for s in SERVER.seen]
        self.assertEqual(len(keys), 3)
        self.assertEqual(len(set(keys)), 1)
        self.assertRegex(str(keys[0]), r"^[0-9a-f-]{36}$")

    def test_bare_post_is_not_retried(self) -> None:
        SERVER.answer(json_answer(503, {"error": {"code": "no_capacity", "message": "busy"}}))
        c, _ = client()
        with self.assertRaises(ServerError):
            c.servers.start("srv_1")
        self.assertEqual(len(SERVER.seen), 1)

    def test_long_retry_after_is_raised_instead_of_retrying_early(self) -> None:
        SERVER.answer(json_answer(429, {"error": {"code": "rate_limited", "message": "slow"}}, {"retry-after": "60"}))
        c, sleeps = client()
        with self.assertRaises(RateLimitError) as cm:
            c.plans.list()
        self.assertEqual(cm.exception.retry_after, 60.0)
        self.assertEqual(len(SERVER.seen), 1)
        self.assertEqual(sleeps, [])

    def test_retry_after_as_http_date(self) -> None:
        now = 1795428000.0  # Mon, 23 Nov 2026 10:00:00 GMT
        self.assertEqual(retry_after_seconds("Mon, 23 Nov 2026 10:00:05 GMT", now), 5.0)
        self.assertIsNone(retry_after_seconds("Mon, 23 Nov 2026 09:00:00 GMT", now))
        self.assertEqual(retry_after_seconds("3", now), 3.0)
        self.assertIsNone(retry_after_seconds("0", now))
        self.assertIsNone(retry_after_seconds("soon", now))
        self.assertIsNone(retry_after_seconds(None, now))


class TimeoutsAndCutAnswers(unittest.TestCase):
    def test_timeout_retries_a_get_then_raises_connection_error(self) -> None:
        SERVER.answer(silent)
        c, sleeps = client(timeout=0.1, max_retries=1)
        with self.assertRaises(ApidlyConnectionError):
            c.gpus.list()
        self.assertEqual(len(SERVER.seen), 2)
        self.assertEqual(len(sleeps), 1)

    def test_per_call_timeout_on_request(self) -> None:
        SERVER.answer(silent)
        c, _ = client(timeout=30, max_retries=0)
        started = time.monotonic()
        with self.assertRaises(ApidlyConnectionError):
            c.request("GET", "/gpus", timeout=0.1)
        self.assertLess(time.monotonic() - started, 5)

    def test_answer_cut_mid_body_is_a_connection_error_and_is_retried(self) -> None:
        SERVER.answer(cut, json_answer(200, {"gpus": [], "nextCursor": None}))
        c, _ = client()
        self.assertEqual(c.gpus.list(), {"gpus": [], "nextCursor": None})
        self.assertEqual(len(SERVER.seen), 2)


class Pagination(unittest.TestCase):
    def test_iter_walks_pages_and_stops_on_a_repeated_cursor(self) -> None:
        SERVER.answer(
            json_answer(200, {"gpus": [{"gpuModel": "A"}], "nextCursor": "c1"}),
            json_answer(200, {"gpus": [{"gpuModel": "B"}], "nextCursor": None}),
        )
        c, _ = client()
        self.assertEqual([g["gpuModel"] for g in c.gpus.iter(limit=1)], ["A", "B"])
        self.assertIn("cursor=c1", SERVER.seen[1]["path"])

        SERVER.answer(json_answer(200, {"gpus": [{"gpuModel": "A"}], "nextCursor": "same"}))
        with self.assertRaises(ApidlyError):
            list(c.gpus.iter())
        self.assertEqual(len(SERVER.seen), 2)


class ErrorsAndSecrets(unittest.TestCase):
    def test_errors_carry_status_code_request_id_and_never_the_key(self) -> None:
        SERVER.answer(json_answer(404, {"error": {"code": "not_found", "message": "No such server."}}, {"x-request-id": "req_9"}))
        c, _ = client()
        with self.assertRaises(NotFoundError) as cm:
            c.servers.get("srv_x")
        e = cm.exception
        self.assertEqual((e.status, e.code, e.request_id), (404, "not_found", "req_9"))
        self.assertEqual(SERVER.seen[0]["headers"].get("Authorization"), f"Bearer {KEY}")
        for text in (str(e), repr(e)):
            self.assertNotIn("SECRET123", text)

    def test_an_error_answer_does_not_leave_its_connection_open(self) -> None:
        SERVER.answer(json_answer(404, {"error": {"code": "not_found", "message": "No such server."}}))
        c, _ = client()
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ResourceWarning)
            with self.assertRaises(NotFoundError):
                c.servers.get("srv_x")
            gc.collect()
        self.assertEqual([w for w in caught if issubclass(w.category, ResourceWarning)], [])

    def test_repr_hides_the_key(self) -> None:
        c, _ = client()
        self.assertEqual(c.api_key, KEY)
        self.assertNotIn("SECRET123", repr(c))
        self.assertIn("api_key=set", repr(c))
        self.assertIn("api_key=unset", repr(Client("", SERVER.base)))

    def test_connection_error_names_the_address_not_the_key(self) -> None:
        c = Client(KEY, "http://127.0.0.1:9", max_retries=0)
        with self.assertRaises(ApidlyConnectionError) as cm:
            c.me()
        self.assertIn("127.0.0.1:9", str(cm.exception))
        self.assertNotIn("SECRET123", str(cm.exception))


class Lifecycle(unittest.TestCase):
    def test_context_manager_closes_a_transport_that_has_close(self) -> None:
        closed: List[bool] = []

        class Transport:
            def __call__(
                self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float
            ) -> Tuple[int, Dict[str, str], bytes]:
                return 200, {}, b'{"ok": true}'

            def close(self) -> None:
                closed.append(True)

        with Client(KEY, SERVER.base, transport=Transport()) as c:
            self.assertEqual(c.me(), {"ok": True})
        self.assertEqual(closed, [True])
        with Client(KEY, SERVER.base) as plain:  # the default transport has nothing to close
            self.assertIsInstance(plain, Client)

    def test_py_typed_marker_is_in_the_package(self) -> None:
        self.assertTrue(os.path.isfile(os.path.join(os.path.dirname(apidly.__file__), "py.typed")))


if __name__ == "__main__":
    unittest.main()
