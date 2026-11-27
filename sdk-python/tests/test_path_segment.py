"""An id placed in a URL path must never move the path: ``ssh_keys.get("..")`` used to request /api/v1/."""

import unittest
from typing import Dict, List, Optional, Tuple

from apidly import ApidlyError, Client
from apidly.client import _path_segment, _sub_path


class _Record:
    def __init__(self) -> None:
        self.urls: List[str] = []

    def __call__(
        self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float
    ) -> Tuple[int, Dict[str, str], bytes]:
        self.urls.append(url)
        return 200, {"content-type": "application/json"}, b"{}"


def _make() -> Tuple[Client, _Record]:
    rec = _Record()
    return Client(api_key="apc_live_x", base_url="https://t.test", transport=rec), rec


BAD = [".", "..", "", "a/b", "a\\b", "%2e%2e", "%2E", "a%2Fb", "%5C"]


class PathSegments(unittest.TestCase):
    def test_refuses_a_path_moving_id_before_any_request(self) -> None:
        for bad in BAD:
            client, rec = _make()
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ApidlyError, r'cannot be empty, "\." or "\.\.", or contain a slash'):
                    client.ssh_keys.get(bad)
                with self.assertRaises(ApidlyError):
                    client.servers.get(bad)
                self.assertEqual(rec.urls, [])

    def test_still_encodes_an_ordinary_id(self) -> None:
        client, rec = _make()
        client.ssh_keys.get("ssh 1?x")
        self.assertEqual(rec.urls, ["https://t.test/api/v1/ssh-keys/ssh%201%3Fx"])
        self.assertEqual(_path_segment("..."), "...")
        self.assertEqual(_path_segment("a.b"), "a.b")

    def test_sub_path_refuses_dot_parts_keeps_the_rest(self) -> None:
        self.assertEqual(_sub_path("v1/chat/completions"), "v1/chat/completions")
        self.assertEqual(_sub_path("v1//x/"), "v1//x/")
        for bad in ["..", "v1/../admin", "./x", "v1/%2e%2e/x", "a%2F..%2Fb"]:
            with self.subTest(bad=bad):
                with self.assertRaises(ApidlyError):
                    _sub_path(bad)
        client, rec = _make()
        with self.assertRaises(ApidlyError):
            client.endpoints.proxy("ep_1", "../../servers", {})
        with self.assertRaises(ApidlyError):
            client.endpoints.proxy("..", "v1/models", {})
        self.assertEqual(rec.urls, [])


if __name__ == "__main__":
    unittest.main()
