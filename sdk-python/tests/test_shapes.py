"""Every response TypedDict in ``apidly.types`` against its schema in the OpenAPI snapshot.

A TypedDict must not carry a key the API does not send, and must list every key the schema has (``EXACT``), except
the few shapes documented as a partial view (``SUBSET``). A new TypedDict must be added to one of the maps below.
"""

import json
import os
import unittest
from typing import Any, Dict, Set

from apidly import types as t

SNAPSHOT = os.path.join(os.path.dirname(__file__), "openapi.snapshot.json")


def _ok(path: str) -> str:
    return f"/paths/{path.replace('~', '~0').replace('/', '~1')}/get/responses/200/content/application~1json/schema"


#: TypedDict name -> JSON pointer of its schema (a bare name is ``/components/schemas/<name>``).
EXACT: Dict[str, str] = {
    "TeamRole": "Role",
    "ServerEvent": "Event",
    "GpuBenchmarkMetric": "/components/schemas/GpuBenchmark/properties/metrics/items",
    "WebhookDelivery": _ok("/webhooks/{id}/deliveries") + "/properties/deliveries/items",
    "EndpointModelCache": "/components/schemas/Endpoint/properties/modelCache",
    "TopupBonus": _ok("/billing/topup-bonus") + "/properties/topupBonus",
    "RolesResponse": _ok("/team/roles"),
    "ServersPage": _ok("/servers"),
    "PlansPage": _ok("/plans"),
    "TemplatesPage": _ok("/templates"),
    "SshKeysPage": _ok("/ssh-keys"),
    "DeploymentsPage": _ok("/deployments"),
    "LedgerPage": _ok("/ledger"),
    "InvoicesPage": _ok("/invoices"),
    "MembersPage": _ok("/team/members"),
    "BenchmarksPage": _ok("/benchmarks"),
    "GpusPage": _ok("/gpus"),
    "EventsPage": _ok("/servers/{id}/events"),
}
#: Shapes that are documented as a part of a larger object.
SUBSET: Dict[str, str] = {}
#: Not described with properties in the document (free-form objects).
UNCHECKED = {"TemplateConstraints", "EndpointJobInput"}


def _is_typeddict(obj: Any) -> bool:
    """``typing.is_typeddict`` (Python 3.10+) for 3.9 too."""
    return isinstance(obj, type) and issubclass(obj, dict) and hasattr(obj, "__total__")


class Shapes(unittest.TestCase):
    spec: Dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        with open(SNAPSHOT, encoding="utf-8") as f:
            cls.spec = json.load(f)

    def _at(self, pointer: str) -> Any:
        if not pointer.startswith("/"):
            pointer = "/components/schemas/" + pointer
        node: Any = self.spec
        for part in pointer.split("/")[1:]:
            node = node[part.replace("~1", "/").replace("~0", "~")]
        return node

    def _props(self, schema: Any) -> Set[str]:
        if "$ref" in schema:
            return self._props(self._at(schema["$ref"][1:]))
        keys = set(schema.get("properties", {}))
        for k in ("allOf", "anyOf", "oneOf"):
            for part in schema.get(k, []):
                keys |= self._props(part)
        return keys

    def test_every_typeddict_matches_its_schema(self) -> None:
        schemas = self.spec["components"]["schemas"]
        problems = []
        checked = []
        for name, obj in sorted(vars(t).items()):
            if not _is_typeddict(obj) or name in UNCHECKED:
                continue
            checked.append(name)
            pointer = EXACT.get(name) or SUBSET.get(name) or (name if name in schemas else None)
            if pointer is None:
                problems.append(f"{name}: no schema mapped (add it to EXACT, SUBSET or UNCHECKED)")
                continue
            have = set(obj.__annotations__)
            want = self._props(self._at(pointer))
            self.assertTrue(want, f"{name}: the schema at {pointer} has no properties")
            extra = sorted(have - want)
            if extra:
                problems.append(f"{name}: keys the API does not send: {extra}")
            missing = sorted(want - have)
            if missing and name not in SUBSET:
                problems.append(f"{name}: keys missing from the TypedDict: {missing}")
        self.assertIn("Server", checked)
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
