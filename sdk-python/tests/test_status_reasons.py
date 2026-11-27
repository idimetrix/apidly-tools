"""``ServerStatusReason`` lists exactly the reason codes the API sends (apps/web ``CLIENT_STATUS_REASONS``)."""

import os
import re
import typing
import unittest

from apidly import types as t

DTO = os.path.join(os.path.dirname(__file__), "..", "..", "..", "apps", "web", "src", "lib", "instances", "dto.ts")


class StatusReasonsTest(unittest.TestCase):
    def test_matches_the_api(self) -> None:
        if not os.path.exists(DTO):
            self.skipTest("not inside the monorepo")
        with open(DTO, encoding="utf-8") as f:
            block = re.search(r"CLIENT_STATUS_REASONS = \[(.*?)\] as const", f.read(), re.S)
        assert block is not None
        api = re.findall(r'^\s*"([a-z_]+)",', block.group(1), re.M)
        self.assertIn("deletion_scheduled", api)
        self.assertEqual(sorted(typing.get_args(t.ServerStatusReason)), sorted(api))


if __name__ == "__main__":
    unittest.main()
