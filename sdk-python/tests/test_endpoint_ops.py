"""Endpoint metrics window, worker and job logs, presets and releases. Run from packages/sdk-python:  python3 -m unittest"""

import json
import unittest
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

from apidly import Client


class Stub:
    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []

    def __call__(
        self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float
    ) -> Tuple[int, Dict[str, str], bytes]:
        parts = urlsplit(url)
        self.calls.append(
            {
                "method": method,
                "path": parts.path,
                "query": {k: v[0] for k, v in parse_qs(parts.query).items()},
                "body": json.loads(body) if body else None,
            }
        )
        return 200, {}, b"{}"


def make() -> Tuple[Client, Stub]:
    stub = Stub()
    return Client(api_key="apc_live_x", base_url="https://t.test/api/v1/", transport=stub), stub


class EndpointOps(unittest.TestCase):
    def test_metrics_window(self) -> None:
        c, stub = make()
        c.endpoints.metrics("ep_1", window="1h")
        self.assertEqual(stub.calls[0]["path"], "/api/v1/endpoints/ep_1/metrics")
        self.assertEqual(stub.calls[0]["query"], {"window": "1h"})

    def test_worker_and_job_logs(self) -> None:
        c, stub = make()
        c.endpoints.logs("ep_1", tail=20, worker="ins_9")
        c.endpoints.job_logs("ep_1", "job_7", tail=50)
        self.assertEqual(stub.calls[0]["query"], {"tail": "20", "worker": "ins_9"})
        self.assertEqual(stub.calls[1]["path"], "/api/v1/endpoints/ep_1/jobs/job_7/logs")
        self.assertEqual(stub.calls[1]["query"], {"tail": "50"})

    def test_presets(self) -> None:
        c, stub = make()
        c.endpoints.presets("ep_1")
        c.endpoints.apply_preset("ep_1", "always_warm")
        self.assertEqual((stub.calls[0]["method"], stub.calls[0]["path"]), ("GET", "/api/v1/endpoints/ep_1/presets"))
        self.assertEqual(stub.calls[1]["method"], "POST")
        self.assertEqual(stub.calls[1]["body"], {"preset": "always_warm"})

    def test_releases_and_restore(self) -> None:
        c, stub = make()
        c.endpoints.releases("ep_1", limit=5)
        c.endpoints.restore_release("ep_1", 3)
        self.assertEqual(stub.calls[0]["query"], {"limit": "5"})
        self.assertEqual(
            (stub.calls[1]["method"], stub.calls[1]["path"]), ("POST", "/api/v1/endpoints/ep_1/releases/3/restore")
        )


if __name__ == "__main__":
    unittest.main()
