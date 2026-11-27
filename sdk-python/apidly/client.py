from __future__ import annotations

import http.client
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import warnings
from typing import (
    Any,
    Callable,
    Dict,
    Iterator,
    List,
    Mapping,
    Optional,
    Tuple,
    TypeVar,
    Union,
    cast,
)

from . import types as t
from ._version import DEFAULT_BASE_URL, __version__
from .errors import ApidlyConnectionError, ApidlyError, error_from_response
from .operations import OPERATIONS

#: (method, url, headers, body, timeout seconds) -> (status, response headers with lower-case names, body bytes).
#: Raise ``ApidlyConnectionError`` when there is no HTTP answer. Pass your own to ``Client(transport=...)`` for tests.
Transport = Callable[
    [str, str, Dict[str, str], Optional[bytes], float],
    Tuple[int, Dict[str, str], bytes],
]

JSON = Dict[str, Any]

_DOTS = (".", "..")

_ClientT = TypeVar("_ClientT", bound="Client")

#: Longest wait between two attempts, in seconds; a longer ``retry-after`` is raised to the caller instead.
_MAX_RETRY_WAIT_S = 30.0
# ``wait_job``: the pause after a look that came back before the time it asked the server to hold it, and its cap.
_WAIT_MIN_PAUSE_S = 1.0
_WAIT_MAX_PAUSE_S = 10.0


def _forms(s: str) -> List[str]:
    """The value and its percent-decoded form (a server decodes it once)."""
    return [s, urllib.parse.unquote(s)]


def _path_segment(value: Any, name: str = "id") -> str:
    """One URL path segment (an id), encoded. An empty id, ``.``, ``..`` or one with a slash (also after
    percent-decoding) is refused before any request: placed in the path it would address another endpoint
    (``ssh_keys.get("..")`` would ask for ``/api/v1/``)."""
    s = str(value if value is not None else "")
    if any(v == "" or v in _DOTS or "/" in v or "\\" in v for v in _forms(s)):
        raise ApidlyError(f'Invalid {name} {json.dumps(s)}: it cannot be empty, "." or "..", or contain a slash.')
    return urllib.parse.quote(s, safe="")


def _sub_path(value: Any, name: str = "path") -> str:
    """A forwarded sub-path (an endpoint's proxied path, ``a/b``): each part encoded; a ``.`` or ``..`` part (also once
    decoded) is refused, since it would climb out of the endpoint's path. Empty parts are kept."""
    s = str(value if value is not None else "")
    for part in s.split("/"):
        for v in _forms(part):
            if any(x in _DOTS for x in v.replace("\\", "/").split("/")):
                raise ApidlyError(f'Invalid {name} {json.dumps(s)}: it cannot contain a "." or ".." part.')
    return "/".join(urllib.parse.quote(p, safe="") for p in s.split("/"))


def urllib_transport(
    method: str,
    url: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    timeout: float,
) -> Tuple[int, Dict[str, str], bytes]:
    """The default transport: the standard library's urllib, no third-party code."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:  # noqa: S310 (https base URL)
                return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
        except urllib.error.HTTPError as e:
            try:
                return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()
            finally:
                e.close()  # an error answer holds the connection open too
    except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
        # HTTPException: an answer cut in the middle (IncompleteRead) or a malformed one; no usable HTTP answer.
        raise ApidlyConnectionError(f"Could not reach {url}: {e}") from e


def _iterate(
    list_fn: Callable[..., Any], key: str, **params: Any
) -> Iterator[Any]:
    cursor = params.pop("cursor", None)
    seen: set[Any] = set()
    while True:
        page = list_fn(cursor=cursor, **params)
        items: List[Any] = page.get(key) or []
        yield from items
        cursor = page.get("nextCursor")
        if not cursor:
            return
        if cursor in seen:
            # A cursor that comes back would loop forever; stop with an error instead.
            raise ApidlyError(f"The list returned the cursor {json.dumps(cursor)} twice.")
        seen.add(cursor)


class _Resource:
    def __init__(self, client: "Client") -> None:
        self._c = client


class _Team(_Resource):
    def list_members(
        self, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> t.MembersPage:
        """One page of the organization's members."""
        return cast(t.MembersPage, self._c._call("team.list_members", query={"limit": limit, "cursor": cursor}))

    def iter_members(self, limit: Optional[int] = None) -> Iterator[t.Member]:
        """Every member, following ``nextCursor`` across pages."""
        return _iterate(self.list_members, "members", limit=limit)

    def list_roles(self) -> t.RolesResponse:
        """Built-in and custom roles with their permissions (needs the `team.manage` permission)."""
        return cast(t.RolesResponse, self._c._call("team.list_roles"))

    def list_invitations(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """Pending invitations (needs ``team.manage``): ``{"invitations": [...], "nextCursor": ...}``."""
        return self._c._call("team.list_invitations", query={"limit": limit, "cursor": cursor})

    def iter_invitations(self, limit: Optional[int] = None) -> Iterator[JSON]:
        """Every pending invitation, following ``nextCursor`` across pages."""
        return _iterate(self.list_invitations, "invitations", limit=limit)

    def invite(self, email: str, role: Optional[str] = None, idempotency_key: Optional[str] = None) -> JSON:
        """Invite by email; ``role`` is ``admin``, ``member`` (default) or a custom role id. Needs scope ``full`` and
        ``team.manage``. A random Idempotency-Key is sent unless you pass one."""
        body: JSON = {"email": email}
        if role is not None:
            body["role"] = role
        return self._c._call("team.invite", body=body, idempotency_key=idempotency_key or str(uuid.uuid4()))

    def revoke_invitation(self, id: str) -> JSON:
        """Revoke a pending invitation."""
        return self._c._call("team.revoke_invitation", {"id": id})

    def create_role(self, name: str, permissions: List[str], description: Optional[str] = None) -> JSON:
        """Create a custom role (owner key, at most 10). ``permissions`` are names from ``list_roles``. Needs scope ``full``.
        Returns ``{"role": ...}``."""
        body: JSON = {"name": name, "permissions": list(permissions)}
        if description is not None:
            body["description"] = description
        return self._c._call("team.create_role", body=body)

    def update_role(self, id: str, name: str, permissions: List[str], description: Optional[str] = None) -> JSON:
        """Replace name, description and permissions of a custom role (owner key). Returns ``{"role": ...}``."""
        body: JSON = {"name": name, "permissions": list(permissions)}
        if description is not None:
            body["description"] = description
        return self._c._call("team.update_role", {"id": id}, body=body)

    def delete_role(self, id: str) -> JSON:
        """Delete a custom role; 409 ``role_in_use`` while members or invitations hold it."""
        return self._c._call("team.delete_role", {"id": id})

    def resend_invitation(self, id: str) -> JSON:
        """Send an invitation again with a fresh link (valid 7 days)."""
        return self._c._call("team.resend_invitation", {"id": id})

    def update_member(self, user_id: str, role: str) -> JSON:
        """Change a member's role (``admin``, ``member`` or a custom role id)."""
        return self._c._call("team.update_member", {"userId": user_id}, body={"role": role})

    def remove_member(self, user_id: str) -> JSON:
        """Remove a member (not the key's own creator)."""
        return self._c._call("team.remove_member", {"userId": user_id})

    def set_member_spending_limit(self, user_id: str, monthly_limit_cents: Optional[int]) -> JSON:
        """Set (US cents) or remove (``None``) a member's monthly spending limit over the servers they launch. At the
        limit their launches and starts answer 403 ``member_limit_reached``; nothing running is stopped. Needs
        ``team.manage`` and ``billing.manage``; 404 ``feature_unavailable`` where spending limits are not available."""
        return self._c._call(
            "team.set_member_spending_limit",
            {"userId": user_id},
            body={"monthlyLimitCents": monthly_limit_cents},
        )


class _Plans(_Resource):
    def list(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        gpu: Optional[str] = None,
        min_vram_gb: Optional[float] = None,
        min_ram_gb: Optional[float] = None,
        min_vcpus: Optional[int] = None,
        region: Optional[str] = None,
        hosting: Optional[str] = None,
        max_price_usd: Optional[Any] = None,
        min_perf_score: Optional[float] = None,
        availability: Optional[str] = None,
        sort: Optional[str] = None,
        max_vram_gb: Optional[float] = None,
        min_gpus: Optional[int] = None,
        max_gpus: Optional[int] = None,
        min_disk_gb: Optional[float] = None,
        query: Optional[str] = None,
        min_perf_index: Optional[float] = None,
    ) -> t.PlansPage:
        """Filters and sort run on the server (keep them the same while paging). ``min_vram_gb`` is per GPU;
        ``region`` is na, eu, ap or other; ``hosting`` is datacenter, independent or any; ``max_price_usd`` is per hour;
        ``sort`` is recommended, price, perf, perf_per_dollar or vram (``perf`` orders by the Apidly performance index,
        one GPU of the reference model = 100). ``min_perf_index`` is the least index; ``min_perf_score`` is its
        deprecated name (same scale). ``query`` sets the same filters as one line,
        for example ``"vram>=24 gpus>=2 price<1.5 sort=perf_per_dollar"``; a line the API cannot read raises an
        ``ApiError`` with code ``invalid_query`` and the reason."""
        q = {
            "limit": limit,
            "cursor": cursor,
            "gpu": gpu,
            "minVramGb": min_vram_gb,
            "minRamGb": min_ram_gb,
            "minVcpus": min_vcpus,
            "region": region,
            "hosting": hosting,
            "maxPriceUsd": max_price_usd,
            "minPerfIndex": min_perf_index if min_perf_index is not None else min_perf_score,
            "availability": availability,
            "sort": sort,
            "maxVramGb": max_vram_gb,
            "minGpus": min_gpus,
            "maxGpus": max_gpus,
            "minDiskGb": min_disk_gb,
            "query": query,
        }
        return cast(t.PlansPage, self._c._call("plans.list", query=q))

    def iter(self, limit: Optional[int] = None, **filters: Any) -> Iterator[t.Plan]:
        """Walk every page; takes the same keyword filters as ``list``."""
        return _iterate(self.list, "plans", limit=limit, **filters)


    def history(self, id: str) -> JSON:
        """30-day price and availability of one plan as seen in our catalogue: ``planId``, ``days`` (``None`` where
        there is no snapshot), ``minMicros``, ``maxMicros``, ``observedDays``."""
        return self._c._call("plans.history", {"id": id})

    def list_watches(self) -> JSON:
        """Plans the key's member is watching: ``{"planIds": [...]}``."""
        return self._c._call("plans.list_watches")

    def watch(self, plan_id: str) -> JSON:
        """Watch an unavailable plan for 14 days: one email to the key's member when it is back. Calling this is
        their request for that email (``consent: true``). Returns ``{"watch": {"planId", "expiresAt"}}``."""
        return self._c._call("plans.watch", body={"planId": plan_id, "consent": True})

    def unwatch(self, plan_id: str) -> JSON:
        """Stop watching a plan. Needs scope ``servers``, like ``watch``."""
        return self._c._call("plans.unwatch", {"planId": plan_id})


class _PlanFilters(_Resource):
    def list(self) -> JSON:
        """The organization's saved plan filters (the deploy wizard's saved searches): ``{"presets": [...]}``."""
        return self._c._call("plan_filters.list")

    def create(self, name: str, filters: Mapping[str, Any], idempotency_key: Optional[str] = None) -> JSON:
        """Save a filter set (``{"core": {...}, "hw": {...}}``) under a name, at most 10. Returns ``{"preset": ...}``."""
        return self._c._call(
            "plan_filters.create",
            body={"name": name, "filters": dict(filters)},
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )

    def delete(self, id: str) -> JSON:
        """Delete a saved filter. Needs scope ``servers``, like saving one."""
        return self._c._call("plan_filters.delete", {"id": id})


class _Organization(_Resource):
    def update(
        self,
        name: Optional[str] = None,
        billing_email: Any = ...,
        country: Any = ...,
    ) -> JSON:
        """Rename the organization or change its billing email or country (``None`` clears those two). Only the
        arguments you pass are sent. Needs scope ``full``. Returns ``{"organization": {...}}``."""
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if billing_email is not ...:
            body["billingEmail"] = billing_email
        if country is not ...:
            body["country"] = country
        return self._c._call("organization.update", body=body)

    def defaults(self) -> JSON:
        """Launch defaults: ``{"defaults": {"sshKeyIds", "autoStopHours", "region"}}``. ``servers.create`` installs the
        default SSH keys when the request names none and adds the automatic stop (hours; 0 = none) when it sends no
        ``automation``; ``region`` is a soft preference that only orders suggestions. ``None`` = not chosen."""
        return self._c._call("organization.defaults")

    def set_defaults(
        self,
        ssh_key_ids: Any = ...,
        auto_stop_hours: Any = ...,
        region: Any = ...,
    ) -> JSON:
        """Change the launch defaults; only the arguments you pass are sent, ``None`` resets one to not chosen.
        ``auto_stop_hours`` is 1 to 720, or 0 for no automatic stop. Needs scope ``full`` and ``settings.manage``."""
        body: Dict[str, Any] = {}
        if ssh_key_ids is not ...:
            body["sshKeyIds"] = None if ssh_key_ids is None else list(ssh_key_ids)
        if auto_stop_hours is not ...:
            body["autoStopHours"] = auto_stop_hours
        if region is not ...:
            body["region"] = region
        return self._c._call("organization.set_defaults", body=body)


class _Profile(_Resource):
    def get(self) -> JSON:
        """Display name, language and time zone of the member the key acts for: ``{"profile": {...}}``. Needs scope
        ``full``. E-mail, password, two-factor and passkeys are never available through an API key."""
        return self._c._call("profile.get")

    def update(self, name: Optional[str] = None, locale: Optional[str] = None, time_zone: Any = ...) -> JSON:
        """Change the display name, language and/or time zone (an IANA name; ``None`` = UTC). Needs scope ``full``."""
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if locale is not None:
            body["locale"] = locale
        if time_zone is not ...:
            body["timeZone"] = time_zone
        return self._c._call("profile.update", body=body)

    def sign_ins(self) -> JSON:
        """Sign-ins of the key's member in the last 90 days, newest first: ``{"signIns": [{"at", "method", "network",
        "browser", "os", "commandLine"}]}``. ``network`` is the /24 or /48, never the full address; no location. Needs
        scope ``full``. 404 ``feature_unavailable`` while the sign-in history is off."""
        return self._c._call("profile.sign_ins")


class _Children(_Resource):
    """Sub-accounts: organizations under this one with their own members, servers, keys and wallet (no card)."""

    def list(self) -> JSON:
        """``{"children": [...]}`` with balance, this month's usage and limit. 404 ``feature_unavailable`` while off."""
        return self._c._call("children.list")

    def create(self, name: str, spend_limit_cents: Optional[int] = None, idempotency_key: Optional[str] = None) -> JSON:
        """Create a sub-account. Needs scope ``full`` and ``children.manage``. Fund it with ``credit_transfers.create``."""
        body: Dict[str, Any] = {"name": name}
        if spend_limit_cents is not None:
            body["spendLimitCents"] = spend_limit_cents
        return self._c._call(
            "children.create", body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )

    def usage(self) -> JSON:
        """This month's usage and balances of the organization and every sub-account, with the sum."""
        return self._c._call("children.usage")

    def get(self, id: str) -> JSON:
        """One sub-account by id."""
        return self._c._call("children.get", {"id": id})

    def update(self, id: str, name: Optional[str] = None, spend_limit_cents: Any = ...) -> JSON:
        """Rename or change the monthly limit (``None`` removes it). Only the arguments you pass are sent."""
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if spend_limit_cents is not ...:
            body["spendLimitCents"] = spend_limit_cents
        return self._c._call("children.update", {"id": id}, body=body)

    def suspend(self, id: str) -> JSON:
        """Pause: writes there are refused and its servers stop (disks kept)."""
        return self._c._call("children.suspend", {"id": id})

    def resume(self, id: str) -> JSON:
        """Resume a paused sub-account; its servers stay stopped until started."""
        return self._c._call("children.resume", {"id": id})

    def close(self, id: str) -> JSON:
        """Close: no servers, volumes, open requests or balance may be left."""
        return self._c._call("children.close", {"id": id})


class _CreditTransfers(_Resource):
    """Paid credit moved between the organization and its own sub-accounts (never promotional credit, never to a card)."""

    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """``{"transfers", "nextCursor", "available", "limits"}``. 404 ``feature_unavailable`` while transfers are off."""
        return self._c._call("credit_transfers.list", query={"limit": limit, "cursor": cursor})

    def create(
        self,
        child_id: str,
        direction: str,
        amount_cents: int,
        note: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Move ``amount_cents`` to (``"to_child"``) or from (``"to_parent"``) a sub-account. Pass your own
        ``idempotency_key`` to make a retry safe. Needs scope ``full``, ``children.manage`` and ``billing.manage``."""
        body: Dict[str, Any] = {"childId": child_id, "direction": direction, "amountCents": amount_cents}
        if note is not None:
            body["note"] = note
        return self._c._call(
            "credit_transfers.create", body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )


class _Benchmarks(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None, gpu: Optional[str] = None) -> t.BenchmarksPage:
        """Measured performance per GPU class: medians over our own benchmark runs. ``gpu`` filters by exact model name."""
        return cast(t.BenchmarksPage, self._c._call("benchmarks.list", query={"limit": limit, "cursor": cursor, "gpu": gpu}))

    def iter(self, limit: Optional[int] = None, gpu: Optional[str] = None) -> Iterator[t.GpuBenchmark]:
        """Every benchmark row, following ``nextCursor`` across pages."""
        return _iterate(self.list, "benchmarks", limit=limit, gpu=gpu)


class _Gpus(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> t.GpusPage:
        """One page of GPU models with their lowest hourly price and availability."""
        return cast(t.GpusPage, self._c._call("gpus.list", query={"limit": limit, "cursor": cursor}))

    def iter(self, limit: Optional[int] = None) -> Iterator[t.GpuModel]:
        """Every GPU model, following ``nextCursor`` across pages."""
        return _iterate(self.list, "gpus", limit=limit)


class _Regions(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """One page of the regions your servers run in, with a server count each."""
        return self._c._call("regions.list", query={"limit": limit, "cursor": cursor})

    def iter(self, limit: Optional[int] = None) -> Iterator[JSON]:
        """Every region, following ``nextCursor`` across pages."""
        return _iterate(self.list, "regions", limit=limit)


class _Templates(_Resource):
    def list(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        q: Optional[str] = None,
        category: Optional[str] = None,
        source: Optional[str] = None,
        vram_gb: Optional[int] = None,
    ) -> t.TemplatesPage:
        """One page of templates (built-in and your organization's own).

        Optional filters: ``q`` (text in the name, slug, summary, image or category), ``category``, ``source``
        (``builtin`` or ``own``) and ``vram_gb`` (only templates that run on a GPU with that much memory).
        """
        query = {
            "limit": limit,
            "cursor": cursor,
            "q": q,
            "category": category,
            "source": source,
            "vramGb": vram_gb,
        }
        return cast(t.TemplatesPage, self._c._call("templates.list", query=query))

    def iter(
        self,
        limit: Optional[int] = None,
        q: Optional[str] = None,
        category: Optional[str] = None,
        source: Optional[str] = None,
        vram_gb: Optional[int] = None,
    ) -> Iterator[t.Template]:
        """Every template, following ``nextCursor`` across pages (same filters as ``list``)."""
        return _iterate(self.list, "templates", limit=limit, q=q, category=category, source=source, vram_gb=vram_gb)

    def get(self, id: str) -> JSON:
        """``{"template": Template}``."""
        return self._c._call("templates.get", {"id": id})

    def create(self, body: Mapping[str, Any], idempotency_key: Optional[str] = None) -> JSON:
        """Needs an owner or admin key with scope ``full``. ``body`` is the API's JSON (camelCase). Returns ``{"template": ...}``.
        Pass ``idempotency_key`` to make a retry safe."""
        return self._c._call("templates.create", body=body, idempotency_key=idempotency_key)

    def update(self, id: str, body: Mapping[str, Any]) -> JSON:
        """Only the fields to change. Returns ``{"template": ...}``."""
        return self._c._call("templates.update", {"id": id}, body=body)

    def delete(self, id: str) -> JSON:
        """Deletes the template, or hides it when servers still use it. Returns ``{"deleted": bool, "hidden": bool}``."""
        return self._c._call("templates.delete", {"id": id})

    def share(self, id: str, body: Optional[Mapping[str, Any]] = None) -> JSON:
        """Creates a public share link (``/t/<token>``). Secrets, registry logins and, by default, the start script are never shared. Returns ``{"share": ...}``."""
        return self._c._call("templates.share", {"id": id}, body=body or {})

    def unshare(self, id: str, share_id: Optional[str] = None) -> JSON:
        """Revokes one link (``share_id``) or every active link of the template. Returns ``{"revoked": int}``."""
        return self._c._call("templates.unshare", {"id": id}, query={"shareId": share_id})

    def duplicate(self, id: str) -> JSON:
        """Copies one of your organization's templates under a new id. Needs scope ``full``. Returns ``{"template": ...}``."""
        return self._c._call("templates.duplicate", {"id": id})

    def list_revisions(self, id: str) -> JSON:
        """Revision history, newest first (secret values are never included). Returns ``{"revisions": [...]}``."""
        return self._c._call("templates.list_revisions", {"id": id})

    def restore_revision(self, id: str, rev: int) -> JSON:
        """Restores an older revision as a new one; history is never rewritten. Needs scope ``full``."""
        return self._c._call("templates.restore_revision", {"id": id, "rev": str(rev)})

    def list_shares(self, id: str) -> JSON:
        """The template's share links with status and counts: ``{"shares": [...]}``. Needs scope ``full``."""
        return self._c._call("templates.list_shares", {"id": id})

    def export(self, id: str) -> JSON:
        """The portable template file (no secret values, no registry login)."""
        return self._c._call("templates.export", {"id": id})

    def import_file(self, file: Any, idempotency_key: Optional[str] = None) -> JSON:
        """Create a template from an exported file (the dict from ``export`` or its JSON text). Returns ``{"template": ...}``."""
        text = file if isinstance(file, str) else json.dumps(file)
        return self._c._call(
            "templates.import_file", body={"json": text}, idempotency_key=idempotency_key or str(uuid.uuid4())
        )

    def import_shared(self, token: str, idempotency_key: Optional[str] = None) -> JSON:
        """Copy a shared template (share link token) into your organization. Returns ``{"template": ...}``."""
        return self._c._call(
            "templates.import_shared", {"token": token}, idempotency_key=idempotency_key or str(uuid.uuid4())
        )

    def report_shared(
        self, token: str, reason: str, details: str = "", idempotency_key: Optional[str] = None
    ) -> JSON:
        """Report a shared template to our staff (``reason``: malware, illegal, secrets or other); opens a ticket."""
        return self._c._call(
            "templates.report_shared",
            {"token": token},
            body={"reason": reason, "details": details},
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )


class _Referrals(_Resource):
    def get(self) -> JSON:
        """``{"referrals": {...}}``: your referral code and programme statistics."""
        return self._c._call("referrals.get")


class _SshKeys(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> t.SshKeysPage:
        """One page of the organization's saved SSH keys."""
        return cast(t.SshKeysPage, self._c._call("ssh_keys.list", query={"limit": limit, "cursor": cursor}))

    def iter(self, limit: Optional[int] = None) -> Iterator[t.SshKey]:
        """Every saved SSH key, following ``nextCursor`` across pages."""
        return _iterate(self.list, "keys", limit=limit)

    def get(self, id: str) -> JSON:
        """One key of the organization, the same fields as a list item: ``{"key": SshKey}``. 404 ``not_found`` for an id that is not yours."""
        return self._c._call("ssh_keys.get", {"id": id})

    def create(self, name: str, public_key: str) -> JSON:
        """Returns ``{"key": SshKey}``."""
        return self._c._call("ssh_keys.create", body={"name": name, "publicKey": public_key})

    def rename(self, id: str, name: str) -> JSON:
        """Only the name changes; servers that carry the key are untouched. Needs scope ``full``. ``{"key": SshKey}``."""
        return self._c._call("ssh_keys.rename", {"id": id}, body={"name": name})

    def delete(self, id: str) -> JSON:
        """Delete a saved SSH key (servers that carry it keep it)."""
        return self._c._call("ssh_keys.delete", {"id": id})


class _Servers(_Resource):
    def list(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        include_destroyed: bool = False,
        status: Optional[Union[str, List[str]]] = None,
        pricing: Optional[str] = None,
        q: Optional[str] = None,
        tag: Optional[Union[str, List[str]]] = None,
    ) -> t.ServersPage:
        """Optional filters: ``status`` (one or several of provisioning, starting, running, stopping, stopped,
        restarting, error, suspended, interrupted, destroyed), ``pricing`` ("on_demand" or "interruptible"), ``q``
        (text in the id, label, GPU model, note or any tag) and ``tag`` (one tag or a list: the server must carry
        every one). Repeat the same filters on every page."""
        query = {
            "limit": limit,
            "cursor": cursor,
            "includeDestroyed": 1 if include_destroyed else None,
            "status": ",".join(status) if isinstance(status, (list, tuple)) else status,
            "pricing": pricing,
            "q": q,
            "tag": ",".join(tag) if isinstance(tag, (list, tuple)) else tag,
        }
        return cast(t.ServersPage, self._c._call("servers.list", query=query))

    def iter(
        self,
        limit: Optional[int] = None,
        include_destroyed: bool = False,
        status: Optional[Union[str, List[str]]] = None,
        pricing: Optional[str] = None,
        q: Optional[str] = None,
        tag: Optional[Union[str, List[str]]] = None,
    ) -> Iterator[t.Server]:
        """Every server matching the filters, following ``nextCursor`` across pages."""
        return _iterate(
            self.list,
            "servers",
            limit=limit,
            include_destroyed=include_destroyed,
            status=status,
            pricing=pricing,
            q=q,
            tag=tag,
        )

    def create(
        self,
        plan_id: str,
        template_id: str,
        label: str,
        disk_gb: int,
        ssh_key_ids: Optional[List[str]] = None,
        env: Optional[Mapping[str, str]] = None,
        volume_id: Optional[str] = None,
        volume_mount_path: Optional[str] = None,
        constraints: Optional[Mapping[str, Any]] = None,
        pricing: Optional[str] = None,
        tags: Optional[List[str]] = None,
        idempotency_key: Optional[str] = None,
        web_terminal: bool = False,
        fallback_plan_ids: Optional[List[str]] = None,
        allow_self_stop: bool = False,
        automation: Optional[Mapping[str, Any]] = None,
        dry_run: bool = False,
        variable_set_ids: Optional[List[str]] = None,
    ) -> JSON:
        """Request a server. Returns ``{"deployment": ..., "server": ..., "automation": ...}``; ``server`` is None while
        our team reviews the request (some new servers are reviewed before they start). ``automation`` (the fields of
        ``servers.set_automation``, for example ``{"maxRuntimeHours": 2}``) is kept with the request and applied once the
        server exists; the answer's ``automation.saved`` says whether it was stored. A random Idempotency-Key is sent unless you pass ``idempotency_key``. ``web_terminal=True``
        reserves one extra port and runs a browser terminal on the server (404 ``feature_unavailable`` while the platform does
        not offer it); read its address and password with ``servers.terminal(id)``."""
        body: JSON = {
            "planId": plan_id,
            "templateId": template_id,
            "label": label,
            "diskGb": disk_gb,
            "sshKeyIds": list(ssh_key_ids or []),
            "env": dict(env or {}),
        }
        if volume_id is not None:
            body["volumeId"] = volume_id
        if volume_mount_path is not None:
            body["volumeMountPath"] = volume_mount_path
        if constraints is not None:
            body["constraints"] = dict(constraints)
        if pricing is not None:
            body["pricing"] = pricing
        if tags:
            body["tags"] = list(tags)
        if fallback_plan_ids:
            body["fallbackPlanIds"] = list(fallback_plan_ids)
        if allow_self_stop:
            body["allowSelfStop"] = True
        if web_terminal:
            body["webTerminal"] = True
        if automation is not None:
            body["automation"] = dict(automation)
        if variable_set_ids:
            # Saved variable sets (ids or names); a variable in ``env`` wins over every set.
            body["variableSetIds"] = list(variable_set_ids)
        if dry_run:
            # Nothing is created, so no Idempotency-Key is needed.
            return self._c._call("servers.create", body=body, query={"dryRun": "1"})
        return self._c._call("servers.create", body=body, idempotency_key=idempotency_key or str(uuid.uuid4()))

    def estimate(self, plan_id: str, template_id: str, label: str, disk_gb: int, **kwargs: Any) -> JSON:
        """Check a server request and price it without creating anything (``servers.create`` with ``dry_run=True``;
        same arguments). Returns ``{"dryRun": True, "quote": {...}}``: ``hourlyPriceUsd`` (compute per running hour),
        ``storageHourlyUsd`` (disk, while the server exists), ``totalHourlyUsd``, ``balanceUsd`` and ``blockers``, the
        reasons a real request would be refused today (for example ``insufficient_balance``; empty when it would pass).
        A request that cannot work at all (unknown plan, disk out of range) raises as ``servers.create`` would."""
        kwargs.pop("dry_run", None)
        return self.create(plan_id, template_id, label, disk_gb, dry_run=True, **kwargs)

    def get(self, id: str) -> JSON:
        """``{"server": Server}``."""
        return self._c._call("servers.get", {"id": id})

    def rename(self, id: str, label: str) -> JSON:
        """Change a server's label."""
        return self._c._call("servers.rename", {"id": id}, body={"label": label})

    def set_note(self, id: str, note: Optional[str]) -> JSON:
        """Set the server's note (plain text, up to 2,000 characters; stays with us, never sent to the host), or clear it
        with ``None``. Returns ``{"server": Server}``."""
        return self._c._call("servers.tag", {"id": id}, body={"note": note})

    def auto_extend(self, id: str, enabled: bool) -> JSON:
        """Switch "move me automatically" on or off: shortly before the machine's ``availableUntil`` the server is
        replaced on a new machine (same plan, template, variables and SSH keys). Disk contents are NOT moved. 404
        ``feature_unavailable`` while the platform has it off; 409 ``auto_extend_unavailable`` for a server with a volume
        or a reserved term. Returns ``{"server": Server}``."""
        return self._c._call("servers.tag", {"id": id}, body={"autoExtend": bool(enabled)})

    def keep_on_start_error(self, id: str, enabled: bool) -> JSON:
        """Switch "never close this server automatically on start errors" on or off. While on, a fatal error the app
        prints while starting is reported in ``startWarning`` and the server keeps running (and charged). 409
        ``invalid_state`` for a destroyed server. Returns ``{"server": Server}``."""
        return self._c._call("servers.tag", {"id": id}, body={"keepOnStartError": bool(enabled)})

    def tag(
        self,
        id: str,
        set: Optional[List[str]] = None,
        add: Optional[List[str]] = None,
        remove: Optional[List[str]] = None,
    ) -> JSON:
        """Edit a server's tags: ``set`` replaces the list, ``add`` and ``remove`` edit it (remove first). Up to 10
        tags of 1 to 32 characters (``a-z``, ``0-9``, ``-``, ``_``, ``.``, ``:``). Returns ``{"server": Server}``."""
        body: JSON = {}
        if set is not None:
            body["tags"] = list(set)
        if add is not None:
            body["addTags"] = list(add)
        if remove is not None:
            body["removeTags"] = list(remove)
        return self._c._call("servers.tag", {"id": id}, body=body)

    def delete(self, id: str) -> JSON:
        """Deletes the server and its disk. Needs an owner or admin key with scope ``full``."""
        return self._c._call("servers.delete", {"id": id})

    def start(self, id: str) -> JSON:
        """Start a stopped server. Not retried: it is a bare POST."""
        return self._c._call("servers.start", {"id": id})

    def stop(self, id: str) -> JSON:
        """Stop a running server; its disk is kept (and billed while stopped). Not retried."""
        return self._c._call("servers.stop", {"id": id})

    def restart(self, id: str) -> JSON:
        """Restart a running server. Not retried."""
        return self._c._call("servers.restart", {"id": id})

    def logs(
        self,
        id: str,
        tail: Optional[int] = None,
        since: Optional[str] = None,
        until: Optional[str] = None,
        after: Optional[str] = None,
    ) -> JSON:
        """``{"logs", "cursor", "gap", "timeFilter"}``; ``tail`` is 1 to 1000 lines (default 200).

        ``since`` / ``until`` (ISO 8601 with a zone, or ``15m``, ``2h``, ``1d`` back) keep only lines that start with a
        date-time and its zone; ``timeFilter["untimedLines"]`` counts the others. ``after`` (a previous answer's
        ``cursor``) returns only lines written since; ``gap`` is true when some may have been missed."""
        return self._c._call(
            "servers.logs", {"id": id}, query={"tail": tail, "since": since, "until": until, "after": after}
        )

    def exec(self, id: str, command: str) -> JSON:
        """Run one command through the constrained command runner and wait up to 60 seconds. Works only while the
        server is stopped (409 ``exec_needs_stopped`` otherwise; use SSH on a running one) and only for ``ls``, ``du``
        and ``rm``. Not an interactive shell. Returns ``output``, ``truncated`` and ``timedOut`` (True: no result in time, it may still be running)."""
        return self._c._call("servers.exec", {"id": id}, body={"command": command})

    def terminal(self, id: str) -> JSON:
        """Address and password of the browser terminal of a running server created with ``webTerminal: True`` in the
        create body. Returns ``{"terminal": {"url", "host", "port", "username", "password", "secure", "selfSigned",
        "reachable"}}``. The page is served by the machine itself over HTTPS with a certificate it made at boot (browsers
        warn). 404 ``feature_unavailable`` while the platform does not offer it; 404 ``terminal_not_enabled`` for a server
        created without it. ``reachable`` False: it did not answer a check just now (still starting, or it could not start;
        the server itself is unaffected)."""
        return self._c._call("servers.terminal", {"id": id})

    def save_image(
        self,
        id: str,
        registry_id: str,
        repository: str,
        tag: Optional[str] = None,
        include_workspace: bool = False,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Script (and a one-line ``command``) that saves a running server as an image in your own registry. Nothing runs
        from the API: paste ``command`` into the server's terminal; the script asks for the registry token there (or reads
        ``REGISTRY_TOKEN``), so no token passes through this call. Returns ``{"imageSave": {"target", "base",
        "baseLoginNeeded", "includeWorkspace", "registry", "command", "script", "template"}}``. 404
        ``feature_unavailable`` while the platform does not offer it; 409 ``invalid_state`` unless the server is running.
        Pass ``idempotency_key`` to make a retry safe."""
        body: Dict[str, Any] = {"registryId": registry_id, "repository": repository}
        if tag is not None:
            body["tag"] = tag
        if include_workspace:
            body["includeWorkspace"] = True
        return self._c._call("servers.save_image", {"id": id}, body=body, idempotency_key=idempotency_key)

    def list_events(self, id: str, limit: Optional[int] = None, cursor: Optional[str] = None) -> t.EventsPage:
        """One page of a server's events, newest first."""
        return cast(t.EventsPage, self._c._call("servers.list_events", {"id": id}, query={"limit": limit, "cursor": cursor}))

    def iter_events(self, id: str, limit: Optional[int] = None) -> Iterator[t.ServerEvent]:
        """Every event of a server, following ``nextCursor`` across pages."""
        return _iterate(lambda **kw: self.list_events(id, **kw), "events", limit=limit)


    def list_ssh_keys(self, id: str) -> JSON:
        """Saved keys of the organization, each flagged ``attached`` on this server: ``{"keys": [...], "live": bool}``."""
        return self._c._call("servers.list_ssh_keys", {"id": id})

    def attach_ssh_key(self, id: str, key_id: str) -> JSON:
        """Attach a saved key to a running server. Needs scope ``full``. Returns the updated list."""
        return self._c._call("servers.attach_ssh_key", {"id": id}, body={"keyId": key_id})

    def detach_ssh_key(self, id: str, key_id: str) -> JSON:
        """Remove a saved key from a running server (it stays saved). Needs scope ``full``."""
        return self._c._call("servers.detach_ssh_key", {"id": id, "keyId": key_id})

    def gateway(self, id: str) -> JSON:
        """HTTPS addresses of a server: ``{"enabled", "baseDomain", "customDomains", "routes": [...], "available": [...]}``."""
        return self._c._call("servers.gateway", {"id": id})

    def expose_port(self, id: str, port: int, access: str = "private") -> JSON:
        """Give a mapped port of a running server an HTTPS address (``access`` is ``private`` or ``public``). Needs scope ``servers``."""
        return self._c._call("servers.expose_port", {"id": id}, body={"port": port, "access": access})

    def set_port_access(self, id: str, port: int, access: str) -> JSON:
        """Make an address ``public`` or ``private``. Needs scope ``servers``."""
        return self._c._call("servers.set_port_access", {"id": id, "port": port}, body={"access": access})

    def set_port_allowed_ips(self, id: str, port: int, allowed_ips: Optional[List[str]]) -> JSON:
        """Inbound IP allowlist of an address: only visitors from these CIDR blocks or addresses (IPv4 or IPv6, up to
        20) reach the port; anyone else gets 403 from the edge. ``None`` or ``[]`` lets anyone in again. Needs scope
        ``servers``."""
        return self._c._call(
            "servers.set_port_access", {"id": id, "port": port}, body={"allowedIps": allowed_ips}
        )

    def remove_port(self, id: str, port: int) -> JSON:
        """Remove the HTTPS address of a port (the app address cannot be removed). Needs scope ``full``."""
        return self._c._call("servers.remove_port", {"id": id, "port": port})

    def port_link(self, id: str, port: int, domain: Optional[str] = None) -> JSON:
        """A signed link that opens a private address for one hour: ``{"url", "expiresAt"}``. ``domain`` picks one of
        the port's active custom domains instead of its gateway address."""
        body: Dict[str, Any] = {} if domain is None else {"domain": domain}
        return self._c._call("servers.port_link", {"id": id, "port": port}, body=body)

    def attach_domain(self, id: str, port: int, domain: str) -> JSON:
        """Attach a customer domain; returns the DNS records to create (``txt`` to prove ownership, ``cname`` to point traffic). Needs scope ``full``."""
        return self._c._call("servers.attach_domain", {"id": id, "port": port}, body={"domain": domain})

    def verify_domain(self, id: str, port: int, domain_id: str) -> JSON:
        """Re-check the DNS records and ask for the certificate; call until ``status`` is ``active``. Needs scope ``full``."""
        return self._c._call("servers.verify_domain", {"id": id, "port": port, "domainId": domain_id})

    def detach_domain(self, id: str, port: int, domain_id: str) -> JSON:
        """Detach a customer domain. Needs scope ``full``."""
        return self._c._call("servers.detach_domain", {"id": id, "port": port, "domainId": domain_id})

    def metrics(self, id: str, range: Optional[str] = None) -> JSON:
        """Utilisation samples, oldest first; ``range`` is 1h (default), 6h, 24h or 48h. ``{"samples", "current"}``."""
        return self._c._call("servers.metrics", {"id": id}, query={"range": range})

    def get_max_price(self, id: str) -> JSON:
        """Interruptible servers: ``maxHourlyPriceMicros`` (the most charged per hour of compute) and
        ``limitHourlyPriceMicros`` (the highest it may be raised to), decimal strings; both None when not interruptible."""
        return self._c._call("servers.get_max_price", {"id": id})

    def raise_max_price(self, id: str, max_hourly_price_micros: str) -> JSON:
        """Raise the maximum price of an interruptible server. It only goes up, never above the limit from
        ``get_max_price``. ``max_hourly_price_micros`` is whole micros as a string ("1500000" is $1.50). Needs scope ``full``."""
        return self._c._call(
            "servers.raise_max_price", {"id": id}, body={"maxHourlyPriceMicros": str(max_hourly_price_micros)}
        )

    def download_logs(self, id: str) -> str:
        """The last 1000 log lines as plain text (the same file the console downloads)."""
        return cast(str, self._c._call("servers.download_logs", {"id": id}, text=True))

    def clone(
        self,
        id: str,
        label: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        secret_env: Optional[Mapping[str, str]] = None,
    ) -> JSON:
        """Launch a copy: a new server with the settings this one was launched with (plan, template, disk, SSH keys,
        variables and secret values, ports, pricing mode) and its current tags, labelled "<label> copy" unless
        ``label`` is given. Not copied: the volume, automation rules and files on the disk. Same rules and answer as
        ``create``: ``{"deployment", "server", "sourceServerId"}``. Secret values are cleared 24 hours after a server
        is destroyed; the copy then answers ``secret_values_cleared`` with the names (``details.names``) until you send
        each value again in ``secret_env``."""
        body: JSON = {} if label is None else {"label": label}
        if secret_env:
            body["secretEnv"] = dict(secret_env)
        return self._c._call(
            "servers.clone", {"id": id}, body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )

    def save_as_template(
        self,
        id: str,
        name: Optional[str] = None,
        summary: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Save this server's launch settings (image, start script, ports, disk, variable names) as a new private
        template of your organization. Secret values are never copied: each secret is saved by name with an empty value
        (``secretsToFill``) to fill in on the template or at launch; ``secret:NAME`` references to your secrets store
        are kept (``secretRefs``). ``name`` defaults to the server's label; 409 ``name_taken`` when another template has
        it. Answer: ``{"template", "sourceServerId", "secretsToFill", "secretRefs", "secretRule"}``. Needs scope ``full``."""
        body: JSON = {}
        if name is not None:
            body["name"] = name
        if summary is not None:
            body["summary"] = summary
        return self._c._call(
            "servers.save_as_template", {"id": id}, body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )

    def avoid_machine(self, id: str, reason: Optional[str] = None) -> JSON:
        """Never place your organization's servers on this server's machine again (later launches, clones, endpoint
        workers and group servers take the next offer). The server itself is untouched. Answer:
        ``{"avoided": {...}, "created": bool}`` (``created`` is false when the machine was already avoided). 409
        ``volume_on_machine`` while one of your volumes lives on that machine."""
        body: JSON = {} if reason is None else {"reason": reason}
        return self._c._call("servers.avoid_machine", {"id": id}, body=body)

    def list_avoided_machines(self) -> JSON:
        """Machines your organization avoids, oldest first: ``{"avoided": [...], "max": 100}``. Each entry names the
        server it was marked from; the machine itself is never shown."""
        return self._c._call("servers.list_avoided_machines")

    def unavoid_machine(self, entry_id: str) -> JSON:
        """Stop avoiding a machine (``entry_id`` from ``list_avoided_machines``): later launches may use it again."""
        return self._c._call("servers.unavoid_machine", {"id": entry_id})

    def launch_file(self, id: str) -> JSON:
        """The ``POST /servers`` body that launches a server like this one (``launchFile``), to keep and pass to
        ``servers.create`` later. Secret values are never in it: their names are in ``secretsToFill``; ``notCopied``
        names what a file cannot carry (volume, one-off times, port and start-command overrides). Nothing is created."""
        return self._c._call("servers.launch_file", {"id": id})

    def benchmarks(self, id: str) -> JSON:
        """Benchmarks run on this server, newest first (at most 20): ``{"runs": [...], "max": 20}``. Each figure comes
        with our measured median of the same GPU class (``reference``, None when not measured) and
        ``percentOfReference``. Self-reported: only your organization sees them."""
        return self._c._call("servers.benchmarks", {"id": id})

    def record_benchmark(self, id: str, result: JSON) -> JSON:
        """Record the JSON our benchmark script printed on the server (run it over your SSH; the CLI's
        ``apidly servers benchmark ID`` does both). Only the five standard tests are accepted; other fields of the
        script's output are ignored. Answer: ``{"run": {...}}`` compared with our median."""
        return self._c._call("servers.record_benchmark", {"id": id}, body=result)

    def tag_many(
        self,
        server_ids: List[str],
        add: Optional[List[str]] = None,
        remove: Optional[List[str]] = None,
    ) -> JSON:
        """Add and/or remove tags on up to 100 servers in one call. ``results`` has one entry per server: ``ok`` with
        the new ``tags``, or not ``ok`` with the ``error`` that server would have answered alone."""
        body: JSON = {"serverIds": list(server_ids)}
        if add is not None:
            body["addTags"] = list(add)
        if remove is not None:
            body["removeTags"] = list(remove)
        return self._c._call("servers.tag_many", body=body)

    def bulk_action(
        self,
        action: str,
        server_ids: Optional[List[str]] = None,
        force: bool = False,
        tags: Optional[List[str]] = None,
        expect_count: Optional[int] = None,
        dry_run: bool = False,
    ) -> JSON:
        """Start, stop, restart or destroy up to 100 servers in one call (while the platform offers it; otherwise
        ``feature_unavailable``). ``action`` is "start", "stop", "restart" or "destroy". ``results`` has one entry per
        server: ``ok`` with its new ``status``, or not ``ok`` with the ``error`` that server would have answered alone.
        ``force`` skips the unfinished-transfer check. A destroy cannot be undone.

        Instead of ``server_ids``, ``tags`` selects every server that carries all of them (at most 100).
        ``dry_run=True`` (tags only) answers ``matched`` and acts on nothing. A destroy by tags needs ``expect_count``,
        the number of servers you expect to delete (409 ``confirmation_mismatch`` when the tags match another number)."""
        if (server_ids is None) == (tags is None):
            raise ValueError("Pass either server_ids or tags.")
        body: JSON = {"action": action}
        if server_ids is not None:
            body["serverIds"] = list(server_ids)
        if tags is not None:
            body["tags"] = list(tags)
        if expect_count is not None:
            body["expectCount"] = expect_count
        if dry_run:
            body["dryRun"] = True
        if force:
            body["force"] = True
        return self._c._call("servers.bulk_action", body=body)

    def automation_calendar(self, id: str, weeks: Optional[int] = None) -> str:
        """The server's planned starts and stops (weekly schedule windows, a scheduled stop or destroy) as iCalendar
        text for a calendar app. ``weeks`` is 1 to 12 (default 4)."""
        return cast(
            str,
            self._c._call("servers.automation_calendar", {"id": id}, query={"weeks": weeks}, text=True),
        )

    def hard_reboot(self, id: str) -> JSON:
        """Stop a running server and start it again (a cleaner restart than ``restart``). Files, ``/workspace``
        included, are kept. 409 unless it is running."""
        return self._c._call("servers.hard_reboot", {"id": id})

    def usage(self, id: str, from_: Optional[str] = None, to: Optional[str] = None) -> JSON:
        """Hourly charges of one server (one row per hour and kind: ``compute``, ``storage`` or ``transfer``): ``{"usage": [...], "totals": {...}}`` with compute, storage, transfer and total (micros as decimal strings).
        ``from_`` and ``to`` are ISO dates."""
        return self._c._call("servers.usage", {"id": id}, query={"from": from_, "to": to})

    def billing(self, id: str) -> JSON:
        """What one server has cost: compute, storage, data transfer (``transferMicros``, ``monthTransferMicros``) and total since creation and this month: ``{"billing": {...}}``."""
        return self._c._call("servers.billing", {"id": id})

    def portal_health(self, id: str) -> JSON:
        """Whether each mapped port of a running server answers: ``{"ports": [{"internal", "reachable"}], "checkedAt"}``."""
        return self._c._call("servers.portal_health", {"id": id})

    def recreate(self, id: str) -> JSON:
        """DESTRUCTIVE: erases every file on the server, ``/workspace`` included, and recreates it from a freshly
        pulled image of the same configuration. Attached volumes and cloud copies are not affected; the SSH and app
        ports change. Ask the person before calling it. Owner, admin or the member who launched it.
        ``{"server": Server}``."""
        return self._c._call("servers.recreate", {"id": id})

    def recycle(self, id: str) -> JSON:
        """Deprecated alias of :meth:`recreate` (same DESTRUCTIVE action) through the old path
        ``POST /servers/{id}/recycle``. Emits a ``DeprecationWarning``; call ``recreate(id)`` instead."""
        warnings.warn(
            "servers.recycle() is deprecated; use servers.recreate()",
            DeprecationWarning,
            stacklevel=2,
        )
        return self._c._call("servers.recycle", {"id": id})

    def get_automation(self, id: str) -> JSON:
        """``{"rules": {...}, "nextStopAt": str | None}``: maximum runtime, idle stop, scheduled destroy, spend cap and
        schedule, and when the time rules will stop the running server next."""
        return self._c._call("servers.get_automation", {"id": id})

    def set_automation(self, id: str, rules: Mapping[str, Any]) -> JSON:
        """Set or clear rules: a key sent as ``None`` clears that rule, a key left out is unchanged. Keys:
        ``maxRuntimeHours``, ``idle`` (``{"thresholdPct", "minutes"}``), ``destroyAt``, ``stopAt`` (ISO date-time or None; a time in the past or less than a minute ahead is 400 ``invalid_stop_time``), ``spendCapCents``, ``schedule``."""
        return self._c._call("servers.set_automation", {"id": id}, body=dict(rules))

    def clear_automation(self, id: str) -> JSON:
        """Clear every rule of the server. Needs scope ``servers``."""
        return self._c._call("servers.clear_automation", {"id": id})

    def quote_reservation(self, id: str) -> JSON:
        """Price the reserved terms (1, 3, 6 months) of a running server; nothing is charged."""
        return self._c._call("servers.quote_reservation", {"id": id})

    def reserve(
        self,
        id: str,
        months: int,
        accept_terms: bool,
        expected_total_micros: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        accept_expiry: Optional[bool] = None,
    ) -> JSON:
        """Reserve a running server for a term; debits the whole term once. ``accept_terms=True`` is your express
        request; ``accept_expiry=True`` accepts a term that ends after the machine's availability. A random
        Idempotency-Key is sent unless you pass one."""
        if accept_terms is not True:
            raise ApidlyError("accept_terms must be True: it is the express request the console asks for.")
        body: Dict[str, Any] = {"months": months, "acceptTerms": True}
        if expected_total_micros is not None:
            body["expectedTotalMicros"] = expected_total_micros
        if accept_expiry is not None:
            body["acceptExpiry"] = accept_expiry
        return self._c._call(
            "servers.reserve", {"id": id}, body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )

    def extend_reservation(
        self,
        id: str,
        months: int,
        accept_terms: bool,
        expected_total_micros: Optional[str] = None,
        accept_expiry: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Add a 1, 3 or 6 month term to the server's active reservation (``quote_reservation`` prices the extension
        when a term is active). Debits the added term once; ``extension_failed`` (409) means nothing was charged. A
        random Idempotency-Key is sent unless you pass one."""
        if accept_terms is not True:
            raise ApidlyError("accept_terms must be True: it is the express request the console asks for.")
        body: Dict[str, Any] = {"months": months, "acceptTerms": True}
        if expected_total_micros is not None:
            body["expectedTotalMicros"] = expected_total_micros
        if accept_expiry is not None:
            body["acceptExpiry"] = accept_expiry
        return self._c._call(
            "servers.extend_reservation", {"id": id}, body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )


class _Reservations(_Resource):
    def list(
        self, limit: Optional[int] = None, cursor: Optional[str] = None, status: Optional[str] = None
    ) -> JSON:
        """``{"reservations": [...], "nextCursor"}``."""
        return self._c._call("reservations.list", query={"limit": limit, "cursor": cursor, "status": status})

    def iter(self, limit: Optional[int] = None, status: Optional[str] = None) -> Iterator[JSON]:
        """Every reservation, following ``nextCursor`` across pages."""
        return _iterate(self.list, "reservations", limit=limit, status=status)

    def quote_cancel(self, id: str) -> JSON:
        """What ending a reservation now would refund: ``{"quote": {...}}`` (read only; 404 ``feature_unavailable``
        while reserved pricing is off). Needs scope ``full``."""
        return self._c._call("reservations.quote_cancel", {"id": id})

    def cancel(
        self, id: str, expected_refund_micros: str, quoted_at: str, idempotency_key: Optional[str] = None
    ) -> JSON:
        """End a reservation early at the quoted refund: pass ``refundMicros`` and ``quotedAt`` of the quote. Returns
        ``{"reservation", "creditedMicros", "creditedUsd"}``. A random Idempotency-Key is sent unless you pass one."""
        return self._c._call(
            "reservations.cancel",
            {"id": id},
            body={"expectedRefundMicros": str(expected_refund_micros), "quotedAt": quoted_at},
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )


class _Endpoints(_Resource):
    def list(self) -> JSON:
        """``{"endpoints": [...]}``; 404 ``feature_unavailable`` while serverless endpoints are off."""
        return self._c._call("endpoints.list")

    def create(self, body: Mapping[str, Any], idempotency_key: Optional[str] = None) -> JSON:
        """Pass ``idempotency_key`` to make a retry safe. Without ``monthlySpendCapUsd`` the endpoint gets the
        platform's default monthly cap for new endpoints, if one is set (``monthlySpendCapFromDefault`` is then
        ``True``); ``None`` means no cap."""
        return self._c._call("endpoints.create", body=dict(body), idempotency_key=idempotency_key)

    def create_from_model(
        self,
        model: str,
        *,
        name: Optional[str] = None,
        hf_token_secret: Optional[str] = None,
        min_workers: Optional[int] = None,
        max_workers: Optional[int] = None,
        dry_run: bool = False,
        idempotency_key: Optional[str] = None,
        model_cache: Optional[Mapping[str, Any]] = None,
    ) -> JSON:
        """Create an endpoint from a model id in one call: the server picks the worker template, the cheapest plan in
        stock that fits, the disk and the variables (``fromModel`` in the answer). ``dry_run=True`` answers the choice
        and its hourly price without creating anything. A gated model needs ``hf_token_secret``, the name of a stored
        secret holding a Hub access token. ``model_cache`` (``{"enabled": True, "sizeGb": 10 to 1000}`` or
        ``{"enabled": False}``) adds ``sizeGb`` to each worker's disk (billed at the plan's disk price) so a worker that
        starts again on its own machine finds the weights it downloaded; it is refused with 404 ``feature_unavailable``
        while the model cache is switched off for the account."""
        body: Dict[str, Any] = {"model": model}
        for key, value in (
            ("name", name),
            ("hfTokenSecret", hf_token_secret),
            ("minWorkers", min_workers),
            ("maxWorkers", max_workers),
            ("modelCache", None if model_cache is None else dict(model_cache)),
        ):
            if value is not None:
                body[key] = value
        return self._c._call(
            "endpoints.create",
            body=body,
            query={"dryRun": "1"} if dry_run else None,
            idempotency_key=idempotency_key,
        )

    def get(self, id: str) -> JSON:
        """The endpoint with its workers and recent scaling events."""
        return self._c._call("endpoints.get", {"id": id})

    def update(self, id: str, body: Mapping[str, Any]) -> JSON:
        """Change an endpoint's scaling settings (only the fields given), e.g. ``{"rateLimitPerMinute": 300}`` (1-1200,
        ``None`` for the platform limit), ``{"autoRollback": True}`` (roll back by itself when a new worker fails its
        health check during an update), ``{"monthlySpendCapUsd": 50}`` (``None`` removes it),
        ``{"resumeAtNewMonth": True}`` (an endpoint paused by its monthly cap resumes by itself when a new UTC month
        starts below the cap; default stays paused) or ``{"releaseStoppedAtCap": True}`` (a stopped endpoint releases its
        stopped workers at the cap so their disks stop billing; ``spendCap.afterCap`` in ``get`` shows what keeps
        charging)."""
        return self._c._call("endpoints.update", {"id": id}, body=dict(body))

    def delete(self, id: str) -> JSON:
        """Delete an endpoint: requests stop at once, workers are released within minutes."""
        return self._c._call("endpoints.delete", {"id": id})

    def pause(self, id: str) -> JSON:
        """Refuse requests and release workers."""
        return self._c._call("endpoints.pause", {"id": id})

    def resume(self, id: str) -> JSON:
        """Resume a paused endpoint."""
        return self._c._call("endpoints.resume", {"id": id})

    def metrics(self, id: str, range: Optional[str] = None, window: Optional[str] = None) -> JSON:
        """Requests, jobs, queue wait and execution percentiles, job outcomes, workers, cold starts and cost per hour and
        per 1000 calls over time. ``window`` (or the older ``range``) is ``1h``, ``24h`` or ``7d``."""
        return self._c._call("endpoints.metrics", {"id": id}, query={"window": window, "range": range})

    def proxy_get(
        self, id: str, path: str, query: Optional[Mapping[str, Any]] = None, session_id: Optional[str] = None
    ) -> Any:
        """GET a path on a ready worker, e.g. ``v1/models``. The answer is parsed as JSON (None when it is not JSON).
        ``session_id`` is sent as ``X-Session-Id``: requests with the same value reach the same worker (sticky session)."""
        return self._c._call(
            "endpoints.proxy_get", {"id": id, "...path": path.lstrip("/")}, query=query, session_id=session_id
        )

    def proxy(self, id: str, path: str, body: Any = None, session_id: Optional[str] = None) -> Any:
        """POST a JSON body to a path on a ready worker. ``session_id``: see ``proxy_get``."""
        return self._c._call(
            "endpoints.proxy", {"id": id, "...path": path.lstrip("/")}, body=body, session_id=session_id
        )

    def openai(
        self,
        id: str,
        path: str,
        body: Any = None,
        method: str = "POST",
        query: Optional[Mapping[str, Any]] = None,
    ) -> Any:
        """Call the OpenAI-style base URL of a ready worker, e.g. ``chat/completions`` (POST) or ``models`` (``method="GET"``)."""
        if method.upper() == "GET":
            return self.openai_get(id, path, query)
        return self._c._call("endpoints.openai", {"id": id, "...path": path.lstrip("/")}, body=body)

    def openai_get(self, id: str, path: str, query: Optional[Mapping[str, Any]] = None) -> Any:
        """GET a path under ``v1`` on the OpenAI-style base URL of a ready worker, e.g. ``models``."""
        return self._c._call("endpoints.openai_get", {"id": id, "...path": path.lstrip("/")}, query=query)

    def list_jobs(self, id: str, limit: Optional[int] = None) -> JSON:
        """Recent async jobs of an endpoint."""
        return self._c._call("endpoints.list_jobs", {"id": id}, query={"limit": limit})

    def create_job(
        self,
        id: str,
        body: Mapping[str, Any],
        *,
        priority: Optional[int] = None,
        queue_ttl_seconds: Optional[int] = None,
        result_ttl_seconds: Optional[int] = None,
        keep_request: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Queue an async job (request up to 1 MB). ``priority`` (-10 to 10, default 0): a waiting job with a higher
        priority goes to a worker first, oldest first within one priority. ``queue_ttl_seconds`` (60-3600) and
        ``result_ttl_seconds`` (60-86400) shorten how long the job waits for a worker and how long its answer is kept.
        ``keep_request=True`` keeps the request body after the job ends, so ``retry_job`` can send it again.
        The keyword arguments override the same keys in ``body``. A random Idempotency-Key is sent unless you pass
        ``idempotency_key``, so a retried submit never queues the job twice."""
        extra = {
            "priority": priority,
            "queueTtlSeconds": queue_ttl_seconds,
            "resultTtlSeconds": result_ttl_seconds,
            "keepRequest": keep_request,
        }
        body = {**body, **{k: v for k, v in extra.items() if v is not None}}
        return self._c._call(
            "endpoints.create_job",
            {"id": id},
            body=dict(body),
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )

    def get_job(self, id: str, job_id: str, wait_seconds: Optional[int] = None) -> JSON:
        """Status of one job, with its answer once finished. ``wait_seconds`` (up to 60) holds the answer until the job
        has ended or that time has passed; ``wait_job`` repeats it for longer waits."""
        if not wait_seconds:
            return self._c._call("endpoints.get_job", {"id": id, "jobId": job_id})
        path = f"/endpoints/{_path_segment(id)}/jobs/{_path_segment(job_id, 'jobId')}"
        return cast(
            JSON,
            self._c._send(
                "GET",
                path,
                {"waitSeconds": wait_seconds},
                None,
                None,
                timeout=max(self._c.timeout, wait_seconds + 15),
            ),
        )

    def wait_job(self, id: str, job_id: str, timeout_seconds: float = 600) -> JSON:
        """Wait until a job has ended (succeeded, failed, cancelled or expired) and return ``{"job": ...}`` with its
        answer. Each call waits up to 60 seconds on the server; this repeats it until ``timeout_seconds`` (default 600)
        have passed, then returns the job as it is (check ``job["status"]``). A server that does not hold the read (an
        older one ignores ``waitSeconds``) is not polled in a tight loop: after a look that came back early the next one
        waits 1 second, doubling up to 10 seconds while it keeps answering early."""
        until = time.monotonic() + timeout_seconds
        pause = _WAIT_MIN_PAUSE_S
        while True:
            started = time.monotonic()
            left = int(until - started + 0.999)
            wait = max(1, min(60, left))
            res = self.get_job(id, job_id, wait_seconds=wait)
            status = (res.get("job") or {}).get("status") if isinstance(res, dict) else None
            if status in ("succeeded", "failed", "cancelled", "expired") or left <= 60:
                return res
            if time.monotonic() - started < wait:
                self._c._sleep(pause)
                pause = min(pause * 2, _WAIT_MAX_PAUSE_S)
            else:
                pause = _WAIT_MIN_PAUSE_S

    def cancel_job(self, id: str, job_id: str) -> JSON:
        """Cancel a job that has not finished."""
        return self._c._call("endpoints.cancel_job", {"id": id, "jobId": job_id})

    def retry_job(
        self,
        id: str,
        job_id: str,
        *,
        priority: Optional[int] = None,
        queue_ttl_seconds: Optional[int] = None,
        result_ttl_seconds: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Send a job that failed, was cancelled or expired again as a new job (``retryOf`` names the original).
        Priority and lifetimes are the original's unless set here. 409 ``job_request_gone`` when its request is no
        longer stored (submit with ``keep_request=True`` to keep it). A random Idempotency-Key is sent unless given."""
        body = {
            k: v
            for k, v in {
                "priority": priority,
                "queueTtlSeconds": queue_ttl_seconds,
                "resultTtlSeconds": result_ttl_seconds,
            }.items()
            if v is not None
        }
        return self._c._call(
            "endpoints.retry_job",
            {"id": id, "jobId": job_id},
            body=body,
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )

    def purge_jobs(self, id: str, older_than_seconds: Optional[int] = None, dry_run: bool = False) -> JSON:
        """Cancel every job still waiting for a worker (running jobs are not touched). ``older_than_seconds`` only
        those that waited that long; ``dry_run=True`` only counts them. Returns ``{"count", "dryRun"}``. Needs scope
        ``full``."""
        body: dict = {"dryRun": dry_run}
        if older_than_seconds is not None:
            body["olderThanSeconds"] = older_than_seconds
        return self._c._call("endpoints.purge_jobs", {"id": id}, body=body)

    def health(self, id: str) -> JSON:
        """Health summary: workers by state, queue, recent results, update and pause state, ``status`` (ok,
        degraded, down, paused) and ``reasons``."""
        return self._c._call("endpoints.health", {"id": id})

    def list_requests(
        self,
        id: str,
        status: Optional[str] = None,
        kind: Optional[str] = None,
        limit: Optional[int] = None,
        before: Optional[str] = None,
        format: Optional[str] = None,
    ) -> Any:
        """Per-request log (kept 7 days, newest first)."""
        return self._c._call(
            "endpoints.list_requests",
            {"id": id},
            query={"status": status, "kind": kind, "limit": limit, "before": before, "format": format},
        )

    def logs(self, id: str, tail: Optional[int] = None, worker: Optional[str] = None) -> JSON:
        """Recent log lines of every worker server, or of one with ``worker`` (its server id):
        ``{"workers": [{"serverId", "label", "status", "logs", "error"}], "skipped": int}``."""
        return self._c._call("endpoints.logs", {"id": id}, query={"tail": tail, "worker": worker})

    def job_logs(self, id: str, job_id: str, tail: Optional[int] = None) -> JSON:
        """The log tail of the worker that ran a job: ``{"job": {"available", "reason", "logs", "serverId", ...}}``;
        ``reason`` is ``not_dispatched``, ``worker_gone`` or ``unreadable`` when there is no log."""
        return self._c._call("endpoints.job_logs", {"id": id, "jobId": job_id}, query={"tail": tail})

    def presets(self, id: str) -> JSON:
        """The scaling presets (``scale_to_zero``, ``always_warm``, ``burst``) with their settings and hourly cost idle
        and at full load (micros as decimal strings)."""
        return self._c._call("endpoints.presets", {"id": id})

    def apply_preset(self, id: str, preset: str) -> JSON:
        """Apply a scaling preset (never a rolling update). Returns ``{"endpoint"}``."""
        return self._c._call("endpoints.apply_preset", {"id": id}, body={"preset": preset})

    def releases(self, id: str, limit: Optional[int] = None) -> JSON:
        """Past configurations, newest first, with who, when, ``changes`` and ``changesFromCurrent`` (variable names
        only): ``{"releases": [...], "hasMore": bool}``."""
        return self._c._call("endpoints.releases", {"id": id}, query={"limit": limit})

    def restore_release(self, id: str, version: int) -> JSON:
        """Put release ``version`` back; a change of the worker setup starts a rolling update. Returns
        ``{"endpoint", "changed"}`` (``changed`` False when nothing differed)."""
        return self._c._call("endpoints.restore_release", {"id": id, "version": str(version)}, body={})

    def rollout(self, id: str, action: str) -> JSON:
        """Control the rolling update that follows a change of template, disk, environment or constraints (``update``).
        ``action``: ``resume`` a paused one, ``cancel`` a running one (workers keep running as they are), ``start`` it again
        for workers on an older setup, or ``rollback`` to the settings from before the update."""
        return self._c._call("endpoints.rollout", {"id": id}, body={"action": action})

    def groups(self, id: str) -> JSON:
        """``{"groups": [...]}``: the worker groups with plan prices and the throughput learned from worker reports."""
        return self._c._call("endpoints.groups", {"id": id})

    def set_groups(self, id: str, groups: List[Mapping[str, Any]]) -> JSON:
        """Replace the worker groups: up to 5, filled in the order given, each ``{"name", "planIds", "maxWorkers", "minWorkers"?,
        "maxPriceUsd"?}``. An empty list returns to one implicit group."""
        return self._c._call("endpoints.set_groups", {"id": id}, body={"groups": [dict(g) for g in groups]})


class _Volumes(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """``{"volumes": [...], "limits", "nextCursor"}``. Mount one by passing ``volumeId`` to ``servers.create``."""
        return self._c._call("volumes.list", query={"limit": limit, "cursor": cursor})

    def iter(self, limit: Optional[int] = None) -> Iterator[JSON]:
        """Every volume, following ``nextCursor`` across pages."""
        return _iterate(self.list, "volumes", limit=limit)

    def fit(self, plan: str) -> JSON:
        """Ids of your free volumes a server of this plan (slug) can mount: ``{"fits": [...], "checked": n}``."""
        return self._c._call("volumes.fit", query={"plan": plan})

    def options(self, size_gb: int, plan_id: Optional[str] = None) -> JSON:
        """With ``plan_id``: ``{"option": {...}}``, the price of a volume on a machine that has that GPU plan now (pass
        its ``hourlyMicros`` to ``create``; ``offer`` is the deprecated name of ``option``). Without it: storage prices
        by region only."""
        query: Dict[str, Any] = {"sizeGb": size_gb}
        if plan_id is not None:
            query["planId"] = plan_id
        return self._c._call("volumes.options", query=query)

    def offers(self, size_gb: int, plan_id: Optional[str] = None) -> JSON:
        """Deprecated alias of :meth:`options` (same call, through the new path). Emits a ``DeprecationWarning``."""
        warnings.warn(
            "volumes.offers() is deprecated; use volumes.options()",
            DeprecationWarning,
            stacklevel=2,
        )
        return self.options(size_gb, plan_id)

    def create(
        self,
        name: str,
        size_gb: int,
        region: Optional[str] = None,
        shown_hourly_micros: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        plan_id: Optional[str] = None,
    ) -> JSON:
        """Needs scope ``full``. Pass ``plan_id``: the volume is created on a machine that offers that GPU plan, and
        every server that mounts it runs there (``region`` alone is refused with ``volume_plan_required``). Billed per
        second while it exists; refused when the price rose since the offer. Pass ``idempotency_key`` to make a retry safe."""
        body: Dict[str, Any] = {"name": name, "sizeGb": size_gb, "shownHourlyMicros": shown_hourly_micros}
        if plan_id is not None:
            body["planId"] = plan_id
        if region is not None:
            body["region"] = region
        return self._c._call("volumes.create", body=body, idempotency_key=idempotency_key)

    def availability(self, id: str) -> JSON:
        """Whether a server with this volume can start now: ``state`` is ``available_now`` (with ``plans``),
        ``busy``, ``no_fit``, ``in_use`` (a server or an import uses it), ``legacy`` or ``unknown``."""
        return self._c._call("volumes.availability", {"id": id})

    def get(self, id: str) -> JSON:
        """One volume by id."""
        return self._c._call("volumes.get", {"id": id})

    def delete(self, id: str, confirm: str) -> JSON:
        """Deletes the data for good; ``confirm`` must equal the volume's name."""
        return self._c._call("volumes.delete", {"id": id}, query={"confirm": confirm})

    def rename(self, id: str, name: str) -> JSON:
        """Only the name changes; a mounted volume keeps working. Needs scope ``full``. ``{"volume": Volume}``."""
        return self._c._call("volumes.rename", {"id": id}, body={"name": name})

    def import_quote(self, id: str, body: JSON) -> JSON:
        """Price of filling this volume; nothing is launched. ``body``: ``{"source": {...}, "folder"?, "expectedSizeGb"?,
        "maxMinutes"?}`` with a ``url``, ``huggingface`` or ``bucket`` source. 404 ``feature_unavailable`` while volume
        import is off. ``{"quote": {...}}``."""
        return self._c._call("volumes.import_quote", {"id": id}, body=body)

    def import_data(self, id: str, body: JSON, idempotency_key: Optional[str] = None) -> JSON:
        """Starts an import (needs scope ``full``): the quote's body plus ``shownMaxChargeMicros``. Follow it with
        ``transfers.get`` (kind ``import``). Pass ``idempotency_key`` to make a retry safe. ``{"transfer": Transfer,
        "quote": {...}}``."""
        return self._c._call("volumes.import_data", {"id": id}, body=body, idempotency_key=idempotency_key)


class _Transfers(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """One page of data transfers."""
        return self._c._call("transfers.list", query={"limit": limit, "cursor": cursor})

    def iter(self, limit: Optional[int] = None) -> Iterator[JSON]:
        """Every data transfer, following ``nextCursor`` across pages."""
        return _iterate(self.list, "transfers", limit=limit)

    def start(self, body: Mapping[str, Any], idempotency_key: Optional[str] = None) -> JSON:
        """``{"kind": "copy", "srcInstanceId", "dstInstanceId", "srcPath", "dstPath"}``, or ``kind`` ``backup`` /
        ``restore`` with ``connectionId``, ``instanceId``, ``instancePath``, ``cloudPath`` (404 ``feature_unavailable``
        while cloud storage is off). Pass ``idempotency_key`` to make a retry safe."""
        return self._c._call("transfers.start", body=dict(body), idempotency_key=idempotency_key)

    def get(self, id: str) -> JSON:
        """One data transfer by id."""
        return self._c._call("transfers.get", {"id": id})

    def cancel(self, id: str) -> JSON:
        """Needs scope ``full``."""
        return self._c._call("transfers.cancel", {"id": id})

    def restore(
        self,
        id: str,
        instance_id: Optional[str] = None,
        acknowledge_insecure_host: Optional[bool] = None,
    ) -> JSON:
        """Restore a finished backup onto its own server, or onto ``instance_id`` (a running server of the organization).
        Files with the same name there are overwritten (404 ``feature_unavailable`` while cloud storage is off)."""
        body: Dict[str, Any] = {}
        if instance_id is not None:
            body["instanceId"] = instance_id
        if acknowledge_insecure_host is not None:
            body["acknowledgeInsecureHost"] = acknowledge_insecure_host
        return self._c._call("transfers.restore", {"id": id}, body=body)

    def list_schedules(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """Cloud backup schedules: hourly, daily or weekly (404 ``feature_unavailable`` while cloud storage is off)."""
        return self._c._call("transfers.list_schedules", query={"limit": limit, "cursor": cursor})

    def create_schedule(
        self,
        connection_id: str,
        instance_id: str,
        instance_path: str,
        cloud_path: str,
        frequency: Optional[str] = None,
        weekday: Optional[int] = None,
        hour_utc: Optional[int] = None,
        ends_at: Optional[str] = None,
    ) -> JSON:
        """``frequency`` is ``hourly``, ``daily`` (default) or ``weekly``. Times are UTC: ``hour_utc`` 0-23 and
        ``weekday`` (0 = Sunday, required with ``weekly``). ``ends_at`` is an optional ISO end time."""
        body: Dict[str, Any] = {
            "connectionId": connection_id,
            "instanceId": instance_id,
            "instancePath": instance_path,
            "cloudPath": cloud_path,
        }
        for key, value in (("frequency", frequency), ("weekday", weekday), ("hourUtc", hour_utc), ("endsAt", ends_at)):
            if value is not None:
                body[key] = value
        return self._c._call("transfers.create_schedule", body=body)

    def delete_schedule(self, id: str) -> JSON:
        """Delete a transfer schedule."""
        return self._c._call("transfers.delete_schedule", {"id": id})


class _CloudConnections(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """Credentials are never returned. 404 ``feature_unavailable`` while the feature is off."""
        return self._c._call("cloud_connections.list", query={"limit": limit, "cursor": cursor})

    def create(self, body: Mapping[str, Any]) -> JSON:
        """Owner or admin key with scope ``full``. ``kind`` ``s3`` or ``b2`` with ``name``, ``bucket``, ``accessKeyId``,
        ``secretAccessKey`` (and ``endpoint``, ``region`` for s3)."""
        return self._c._call("cloud_connections.create", body=dict(body))

    def delete(self, id: str) -> JSON:
        """Delete a cloud storage connection."""
        return self._c._call("cloud_connections.delete", {"id": id})


class _Registries(_Resource):
    def list(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """Host, username and the last four characters of the token; never the token."""
        return self._c._call("registries.list", query={"limit": limit, "cursor": cursor})

    def create(self, host: str, username: str, token: str) -> JSON:
        """Owner or admin key with scope ``full``; the token is write-only."""
        return self._c._call("registries.create", body={"host": host, "username": username, "token": token})

    def delete(self, id: str) -> JSON:
        """Delete a saved registry login."""
        return self._c._call("registries.delete", {"id": id})

    def update(self, id: str, username: Optional[str] = None, token: Optional[str] = None) -> JSON:
        """Rotate the username and/or token (the host does not change). Never returns the token."""
        body = {k: v for k, v in {"username": username, "token": token}.items() if v is not None}
        return self._c._call("registries.update", {"id": id}, body=body)

    def check(self, id: str) -> JSON:
        """Try a saved login against the registry's own sign-in (nothing is pulled): ``{"check": {"host", "result",
        "reason"}}``; ``result`` is ``accepted``, ``refused`` or ``unchecked`` (``reason`` says why)."""
        return self._c._call("registries.check", {"id": id})


class _VariableSets(_Resource):
    """Saved variable sets (behind ``launch.variableSets``): named sets of environment variables, secret values
    included, attached to a launch with ``servers.create(..., variable_set_ids=[...])`` or ``variableSetIds`` in the
    body. Values are write-only: every answer carries the variable names only."""

    def list(self) -> JSON:
        return self._c._call("variable_sets.list")

    def create(self, name: str, variables: Dict[str, str]) -> JSON:
        return self._c._call("variable_sets.create", body={"name": name, "variables": variables})

    def get(self, id: str) -> JSON:
        """By id or name."""
        return self._c._call("variable_sets.get", {"id": id})

    def update(
        self, id: str, name: Optional[str] = None, variables: Optional[Dict[str, Optional[str]]] = None
    ) -> JSON:
        """``variables`` are merged in: a value replaces, ``None`` removes."""
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if variables is not None:
            body["variables"] = variables
        return self._c._call("variable_sets.update", {"id": id}, body=body)

    def delete(self, id: str) -> JSON:
        return self._c._call("variable_sets.delete", {"id": id})


class _ApiKeys(_Resource):
    def list(self) -> JSON:
        """Active keys, never the secrets, with ``lastUsedAt``, ``lastUsedNetwork`` (the /24 or /48 of the last caller, never
        the full address) and ``callCount`` (approximate). Needs the ``api_keys.manage`` permission."""
        return self._c._call("api_keys.list")

    def create(
        self,
        name: str,
        scope: Optional[str] = None,
        expires_at: Optional[str] = None,
        allowed_cidrs: Optional[List[str]] = None,
        permissions: Optional[List[str]] = None,
        endpoint_id: Optional[str] = None,
        monthly_limit_cents: Optional[int] = None,
    ) -> JSON:
        """Create a key; the secret is in ``["key"]["key"]`` of this response only. Needs a key with scope ``full``; the
        new key acts as the same member. ``allowed_cidrs`` (up to 20 blocks) makes it refuse other addresses with 401.
        ``endpoint_id`` binds it to one serverless endpoint: it can then only call that endpoint's proxy and jobs routes.
        ``monthly_limit_cents`` sets a monthly spending limit (when spending limits per key are offered; 404
        ``feature_unavailable`` otherwise)."""
        body: Dict[str, Any] = {"name": name}
        if scope is not None:
            body["scope"] = scope
        if expires_at is not None:
            body["expiresAt"] = expires_at
        if allowed_cidrs is not None:
            body["allowedCidrs"] = list(allowed_cidrs)
        if permissions is not None:
            body["permissions"] = list(permissions)
        if endpoint_id is not None:
            body["endpointId"] = endpoint_id
        if monthly_limit_cents is not None:
            body["monthlyLimitCents"] = monthly_limit_cents
        return self._c._call("api_keys.create", body=body)

    def revoke(self, id: str) -> JSON:
        """Revoke an API key; calls with it fail from then on."""
        return self._c._call("api_keys.revoke", {"id": id})

    def update(
        self,
        id: str,
        name: Optional[str] = None,
        scope: Optional[str] = None,
        permissions: Optional[List[str]] = None,
        expires_at: Optional[str] = None,
        allowed_cidrs: Optional[List[str]] = None,
    ) -> JSON:
        """Edit a key: ``name`` freely; ``scope``, ``permissions`` and ``expires_at`` only narrow (403
        ``key_change_widens`` otherwise); ``allowed_cidrs`` replaces the IP allowlist (``[]`` removes it). The secret and
        id do not change. ``{"key": ApiKey}``."""
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if scope is not None:
            body["scope"] = scope
        if permissions is not None:
            body["permissions"] = list(permissions)
        if expires_at is not None:
            body["expiresAt"] = expires_at
        if allowed_cidrs is not None:
            body["allowedCidrs"] = list(allowed_cidrs)
        return self._c._call("api_keys.update", {"id": id}, body=body)

    def rotate(self, id: str, grace_minutes: int = 0) -> JSON:
        """New secret for a key, same settings and a new id; the secret is in ``["key"]["key"]`` of this response only.
        ``grace_minutes`` 0 revokes the old secret at once, up to 1440 keeps it working that long
        (``["previous"]["endsAt"]``)."""
        return self._c._call("api_keys.rotate", {"id": id}, body={"graceMinutes": grace_minutes})

    def set_spending_limit(self, id: str, monthly_limit_cents: Optional[int]) -> JSON:
        """Set a key's monthly spending limit in US cents, or remove it with ``None``. It counts the usage this UTC month
        of the servers and endpoints launched with the key and the storage of volumes created with it; at the limit,
        new launches, starts and volume creates with that key answer 403 ``key_limit_reached``, and servers already
        running are not stopped and volumes are not deleted. ``{"key": {"id", "monthlyLimitMicros",
        "monthToDateMicros", ...}}``."""
        return self._c._call(
            "api_keys.set_spending_limit", {"id": id}, body={"monthlyLimitCents": monthly_limit_cents}
        )


class _Alerts(_Resource):
    """Notify-only alerts: one email and one ``alert.triggered`` webhook per episode; an alert never stops a server.
    404 ``feature_unavailable`` while the platform has alerts switched off."""

    def list(self, server_id: Optional[str] = None) -> JSON:
        """The organization's alerts; with ``server_id``, that server's and the organization-wide ones."""
        return self._c._call("alerts.list", query={"serverId": server_id})

    def create(self, body: Mapping[str, Any]) -> JSON:
        """``kind``: ``gpu_idle``, ``disk_full``, ``gpu_memory``, ``server_stopped`` or ``spend_today``; optional
        ``serverId`` (absent = every server), ``thresholdPercent``, ``minutes`` (gpu_idle), ``amountCents``
        (spend_today, required). ``{"kind": "gpu_idle"}`` alone is the "idle for 30 minutes" preset."""
        return self._c._call("alerts.create", body=dict(body))

    def get(self, alert_id: str) -> JSON:
        """One alert rule by id."""
        return self._c._call("alerts.get", {"id": alert_id})

    def update(self, alert_id: str, body: Mapping[str, Any]) -> JSON:
        """Level or switch only: ``thresholdPercent``, ``minutes``, ``amountCents``, ``enabled``."""
        return self._c._call("alerts.update", {"id": alert_id}, body=dict(body))

    def delete(self, alert_id: str) -> JSON:
        """Delete an alert rule."""
        return self._c._call("alerts.delete", {"id": alert_id})


class _Budget(_Resource):
    def get(self) -> JSON:
        """Monthly budget, alert levels and this month's spend."""
        return self._c._call("budget.get")

    def set(self, body: Mapping[str, Any]) -> JSON:
        """Amounts in cents; ``None`` clears an amount. Keys: ``monthlyBudgetCents``, ``alertThresholds``,
        ``hardStop`` (needs ``confirmHardStop: True``), ``lowBalanceCents``."""
        return self._c._call("budget.set", body=dict(body))

    def status(self) -> JSON:
        """This month's spend against the budget: ``{"status": {"month", "level", "percent", "hardStop", ...}}``."""
        return self._c._call("budget.status")


class _Notifications(_Resource):
    def get(self) -> JSON:
        """Email and in-app switches of the key's member, the organization's webhook switch, ``runningReminderHours`` (hours before the "still running" reminder, ``None`` = off) and ``weeklySummary`` (the weekly spend summary mail, off by default)."""
        return self._c._call("notifications.get")

    def set(self, body: Mapping[str, Any]) -> JSON:
        """``{"user": {category: {"email", "inApp"}}, "org": {category: {"webhook"}}, "runningReminderHours": 1..720 or None, "weeklySummary": bool}``; every part optional."""
        return self._c._call("notifications.set", body=dict(body))

    def inbox(self, limit: Optional[int] = None) -> JSON:
        """The in-app notifications of the member the key acts as, newest first: ``{"items": [...], "unread": int}``. ``limit`` is 1 to 100."""
        return self._c._call("notifications.inbox", query={"limit": limit})

    def mark_read(self) -> JSON:
        """Mark every in-app notification as read."""
        return self._c._call("notifications.mark_read")


class _Support(_Resource):
    def list_tickets(
        self, limit: Optional[int] = None, cursor: Optional[str] = None, status: Optional[str] = None
    ) -> JSON:
        """``{"tickets": [...], "nextCursor"}``; ``status`` is ``open``, ``pending`` or ``closed``."""
        return self._c._call("support.list_tickets", query={"limit": limit, "cursor": cursor, "status": status})

    def iter_tickets(self, limit: Optional[int] = None, status: Optional[str] = None) -> Iterator[JSON]:
        """Every support ticket, following ``nextCursor`` across pages."""
        return _iterate(self.list_tickets, "tickets", limit=limit, status=status)

    def create_ticket(
        self,
        subject: str,
        message: str,
        category: Optional[str] = None,
        priority: Optional[str] = None,
        server_id: Optional[str] = None,
    ) -> JSON:
        """Open a ticket; ``priority`` is ``low``, ``normal`` (default) or ``high``. Returns ``{"ticket": ...}``."""
        body: JSON = {"subject": subject, "message": message}
        if category is not None:
            body["category"] = category
        if priority is not None:
            body["priority"] = priority
        if server_id is not None:
            body["serverId"] = server_id
        return self._c._call("support.create_ticket", body=body)

    def get_ticket(self, id: str) -> JSON:
        """One ticket with its messages, oldest first: ``{"ticket": {..., "messages": [...]}}``."""
        return self._c._call("support.get_ticket", {"id": id})

    def reply(self, id: str, message: str) -> JSON:
        """Reply to a ticket (reopens it; 409 ``ticket_closed`` on a closed one)."""
        return self._c._call("support.reply", {"id": id}, body={"message": message})

    def close(self, id: str) -> JSON:
        """Close a ticket."""
        return self._c._call("support.close", {"id": id})


class _Activity(_Resource):
    def list(
        self,
        category: Optional[str] = None,
        actor: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> JSON:
        """The organization's activity trail, newest first. Needs ``activity.view``. ``from_``/``to`` are UTC days."""
        return self._c._call(
            "activity.list",
            query={"category": category, "actor": actor, "from": from_, "to": to, "limit": limit, "cursor": cursor},
        )

    def iter(
        self,
        category: Optional[str] = None,
        actor: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Iterator[JSON]:
        """Every activity entry, following ``nextCursor`` across pages."""
        return _iterate(self.list, "activity", category=category, actor=actor, from_=from_, to=to, limit=limit)

    def export(
        self,
        category: Optional[str] = None,
        actor: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
    ) -> str:
        """The filtered trail as CSV text (at most 5,000 rows)."""
        return cast(
            str,
            self._c._call(
                "activity.export", query={"category": category, "actor": actor, "from": from_, "to": to}, text=True
            ),
        )

    def networks(self) -> JSON:
        """Networks (/24, /48) the organization was used from in the last 90 days: ``{"networks": [{"network",
        "firstSeenAt", "lastSeenAt", "events", "signIns", "keys", "actors"}]}``. 404 ``feature_unavailable`` while off."""
        return self._c._call("activity.networks")


class _Secrets(_Resource):
    def list(self) -> JSON:
        """``{"secrets": [{"name", "last4", "updatedAt"}]}``: names only, never values. Reference one as an environment
        value ``secret:NAME``. Needs scope ``servers`` or higher."""
        return self._c._call("secrets.list")

    def set(self, name: str, value: str) -> JSON:
        """Create a secret or rotate its value (write-only). Needs an owner or admin key with scope ``full``."""
        return self._c._call("secrets.set", body={"name": name, "value": value})

    def delete(self, name: str) -> JSON:
        """409 ``secret_in_use`` while a template or request references it."""
        return self._c._call("secrets.delete", query={"name": name})

    def list_scoped(
        self, template_id: Optional[str] = None, endpoint_id: Optional[str] = None
    ) -> JSON:
        """Secrets limited to one template or endpoint: ``{"secrets": [{"id", "name", "scope": {"type", "id", "name"},
        "last4", "updatedAt"}]}``, never values. 404 ``feature_unavailable`` while the platform has them switched off."""
        query: Dict[str, Any] = {}
        if template_id:
            query["templateId"] = template_id
        if endpoint_id:
            query["endpointId"] = endpoint_id
        return self._c._call("secrets.list_scoped", query=query)

    def set_scoped(
        self,
        name: str,
        value: str,
        template_id: Optional[str] = None,
        endpoint_id: Optional[str] = None,
    ) -> JSON:
        """Create a secret that only launches of one template, or workers of one endpoint, can use (give exactly one
        id), or rotate its value. It wins over an organization-wide secret of the same name. Needs an owner or admin key
        with scope ``full``."""
        body: Dict[str, Any] = {"name": name, "value": value}
        if template_id:
            body["templateId"] = template_id
        if endpoint_id:
            body["endpointId"] = endpoint_id
        return self._c._call("secrets.set_scoped", body=body)

    def delete_scoped(self, secret_id: str) -> JSON:
        """409 ``secret_in_use`` while its template or endpoint references the name and no organization-wide secret
        would take over."""
        return self._c._call("secrets.delete_scoped", {"id": secret_id})


class _ScheduledActions(_Resource):
    def list(
        self, status: Optional[str] = None, server_id: Optional[str] = None
    ) -> JSON:
        """``{"scheduledActions": [...]}``: pending first, then the latest finished. 404 ``feature_unavailable`` while
        the platform has scheduled actions switched off."""
        query: Dict[str, Any] = {}
        if status:
            query["status"] = status
        if server_id:
            query["serverId"] = server_id
        return self._c._call("scheduled_actions.list", query=query)

    def create(
        self,
        action: str,
        run_at: str,
        server_id: Optional[str] = None,
        deployment_id: Optional[str] = None,
        label: Optional[str] = None,
        time_zone: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> JSON:
        """Schedule one action: ``start``, ``stop`` or ``destroy`` a server (``server_id``), or ``launch`` an earlier
        request again (``deployment_id``). ``run_at`` is ISO 8601 with a zone, 1 minute to 90 days away. It runs once;
        a refusal at that time is recorded and mailed, never retried."""
        body: Dict[str, Any] = {"action": action, "runAt": run_at}
        if server_id:
            body["serverId"] = server_id
        if deployment_id:
            body["deploymentId"] = deployment_id
        if label:
            body["label"] = label
        if time_zone:
            body["timeZone"] = time_zone
        return self._c._call(
            "scheduled_actions.create",
            body=body,
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )

    def cancel(self, action_id: str) -> JSON:
        """Cancel a pending action; 409 ``not_cancellable`` once it ran."""
        return self._c._call("scheduled_actions.cancel", {"id": action_id})


class _Models(_Resource):
    def resolve(self, model: str, max_hourly_usd: Optional[str] = None) -> JSON:
        """Run a model by name, as data: what the model is, the GPU memory, disk and time it needs (an estimate), the
        template and plan that fit, ``launch`` (the template, disk and variables to pass to ``servers.create``) and the
        request to send once it runs. ``model`` is a Hub id (``Qwen/Qwen2.5-7B-Instruct``), a Hub page address or an
        Ollama tag (``llama3.2:3b``). Read only, any key scope; nothing is launched."""
        body: Dict[str, Any] = {"model": model}
        if max_hourly_usd is not None:
            body["maxHourlyUsd"] = max_hourly_usd
        return self._c._call("models.resolve", body=body)


class _Deployments(_Resource):
    def list(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        status: Optional[str] = None,
    ) -> t.DeploymentsPage:
        """One page of server requests (deployments), newest first."""
        return cast(t.DeploymentsPage, self._c._call("deployments.list", query={"limit": limit, "cursor": cursor, "status": status}))

    def iter(self, limit: Optional[int] = None, status: Optional[str] = None) -> Iterator[t.Deployment]:
        """Every deployment, following ``nextCursor`` across pages."""
        return _iterate(self.list, "deployments", limit=limit, status=status)

    def get(self, id: str) -> JSON:
        """One deployment by id."""
        return self._c._call("deployments.get", {"id": id})

    def cancel(self, id: str) -> JSON:
        """Cancel a request that waits for approval."""
        return self._c._call("deployments.cancel", {"id": id})

    def launch_again(
        self,
        id: str,
        label: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        secret_env: Optional[Mapping[str, str]] = None,
    ) -> JSON:
        """A new request with the settings of this one, in any state (failed, cancelled, declined). Same rules and
        answer as ``servers.create``: ``{"deployment", "server", "sourceDeploymentId"}``. When the stored secret
        values were cleared (``secret_values_cleared``, names in ``details.names``), send them again in ``secret_env``."""
        body: JSON = {} if label is None else {"label": label}
        if secret_env:
            body["secretEnv"] = dict(secret_env)
        return self._c._call(
            "deployments.launch_again", {"id": id}, body=body, idempotency_key=idempotency_key or str(uuid.uuid4())
        )


class _Billing(_Resource):
    def balance(self) -> JSON:
        """``{"balance": Balance}``."""
        return self._c._call("billing.balance")

    def summary(self) -> JSON:
        """``{"summary": {...}}``, read-only: balance and runway, ``autoTopup``, ``defaultCard`` (brand and last 4),
        ``subscription`` and the top-up ``limits``. Needs ``billing.view``."""
        return self._c._call("billing.summary")

    def disable_auto_topup(self) -> JSON:
        """Turns auto top-up off; amount and threshold are kept: ``{"autoTopup": {"enabled": False, ...}}``.

        The API never turns it on (that needs the consent shown in the console). Needs ``billing.manage`` and scope
        ``full``; 404 ``feature_unavailable`` while the switch is off.
        """
        return self._c._call("billing.disable_auto_topup", body={"enabled": False})

    def list_ledger(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        type: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        server_id: Optional[str] = None,
    ) -> t.LedgerPage:
        """Optional filters: ``type``, ``from_`` (inclusive) and ``to`` (exclusive) as a date or date-time, and
        ``server_id``. Repeat the same filters on every page."""
        query = {"limit": limit, "cursor": cursor, "type": type, "from": from_, "to": to, "serverId": server_id}
        return cast(t.LedgerPage, self._c._call("billing.list_ledger", query=query))

    def iter_ledger(
        self,
        limit: Optional[int] = None,
        type: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        server_id: Optional[str] = None,
    ) -> Iterator[t.LedgerEntry]:
        """Every ledger entry, following ``nextCursor`` across pages."""
        return _iterate(self.list_ledger, "entries", limit=limit, type=type, from_=from_, to=to, server_id=server_id)

    def list_invoices(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        kind: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
    ) -> t.InvoicesPage:
        """Optional filters: ``kind`` (topup, subscription or statement), ``from_`` (inclusive) and ``to``
        (exclusive) as a date or date-time. Repeat the same filters on every page."""
        query = {"limit": limit, "cursor": cursor, "kind": kind, "from": from_, "to": to}
        return cast(t.InvoicesPage, self._c._call("billing.list_invoices", query=query))

    def iter_invoices(
        self,
        limit: Optional[int] = None,
        kind: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
    ) -> Iterator[t.Invoice]:
        """Every invoice, following ``nextCursor`` across pages."""
        return _iterate(self.list_invoices, "invoices", limit=limit, kind=kind, from_=from_, to=to)

    def usage(
        self,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        group_by: Optional[str] = None,
        server_id: Optional[str] = None,
    ) -> JSON:
        """Charges grouped by ``group_by``: ``instance`` (default), ``day``, ``gpu``, ``member``, ``template``, ``tag`` or
        ``apiKey`` (the API key each server was launched with; ``none`` for servers launched without one).

        Returns ``rows``, ``nextCursor`` and the total. Under ``tag`` a server with several tags is in several rows; the
        total still counts each charge once. ``server_id`` (with ``instance`` or ``day``) keeps one server's compute and
        disk charges: ``group_by="day", server_id=...`` is that server's charges per UTC day.
        """
        q = {"limit": limit, "cursor": cursor, "from": from_, "to": to, "groupBy": group_by, "serverId": server_id}
        return self._c._call("billing.usage", query=q)

    def iter_usage(
        self,
        limit: Optional[int] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        group_by: Optional[str] = None,
        server_id: Optional[str] = None,
    ) -> Iterator[t.UsageRow]:
        """Every usage row, following ``nextCursor`` across pages."""
        return _iterate(self.usage, "rows", limit=limit, from_=from_, to=to, group_by=group_by, server_id=server_id)

    def list_statements(self, limit: Optional[int] = None, cursor: Optional[str] = None) -> JSON:
        """Monthly statements (UTC months), newest first: ``{"statements": [{"month", "from", "to", "current"}], ...}``."""
        return self._c._call("billing.list_statements", query={"limit": limit, "cursor": cursor})

    def iter_statements(self, limit: Optional[int] = None) -> Iterator[JSON]:
        """Every monthly statement, following ``nextCursor`` across pages."""
        return _iterate(self.list_statements, "statements", limit=limit)

    def statement(self, month: str) -> JSON:
        """One month's statement (``YYYY-MM``): ``{"statement": {totals, credits, servers, volumes, days}}``."""
        return self._c._call("billing.statement", {"month": month})

    def statement_csv(self, month: str) -> str:
        """The month's statement as CSV text."""
        return cast(str, self._c._call("billing.statement_csv", {"month": month}, query={"format": "csv"}, text=True))

    def statement_pdf(self, month: str, lang: Optional[str] = None) -> bytes:
        """The month's statement as a PDF file (bytes). ``lang`` is the label language (English when the PDF font cannot draw it)."""
        return cast(bytes, self._c._call("billing.statement_pdf", {"month": month}, query={"format": "pdf", "lang": lang}, binary=True))

    def receipt_pdf(self, entry_id: str, lang: Optional[str] = None) -> bytes:
        """The payment receipt of a top-up ledger entry (``id`` of an entry of type ``topup``) as a PDF file (bytes)."""
        return cast(bytes, self._c._call("billing.receipt_pdf", {"id": entry_id}, query={"lang": lang}, binary=True))

    def invoice_html(self, invoice_id: str, lang: Optional[str] = None) -> str:
        """One invoice as its printable HTML page."""
        return cast(str, self._c._call("billing.invoice_html", {"id": invoice_id}, query={"lang": lang}, text=True))

    def export(
        self,
        kind: str = "usage",
        group_by: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        type: Optional[str] = None,
    ) -> str:
        """Usage (``kind="usage"``, grouped by ``group_by``) or ledger (``kind="ledger"``) of a whole range as CSV text."""
        return cast(
            str,
            self._c._call(
                "billing.export",
                query={"kind": kind, "groupBy": group_by, "from": from_, "to": to, "type": type},
                text=True,
            ),
        )

    def request_refund(self, amount_cents: int, reason: str, idempotency_key: Optional[str] = None) -> JSON:
        """Ask for a refund: opens a billing ticket; no money moves until a person decides. Returns ``{"ticketId"}``."""
        return self._c._call(
            "billing.request_refund",
            body={"amountCents": amount_cents, "reason": reason},
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )

    def redeem_promo(self, code: str) -> JSON:
        """Redeem a promo code: adds its promotional credit (never refundable) to the balance. Returns ``{"promo"}``.
        Raises with ``invalid_code``, ``already_redeemed`` or ``not_new_account`` when it cannot."""
        return self._c._call("billing.redeem_promo", body={"code": code})

    def topup_bonus(self) -> JSON:
        """``{"topupBonus": {"firstPayment", "firstPaymentExtraCents", "firstPaymentMinCents", "tiers": [{"minCents",
        "bonusCents"}]}}``: the promotional credit a paid top-up earns (used for servers like any credit,
        never refunded or transferred; the amount charged never changes). Raises ``feature_unavailable`` (404) while the
        bonus is not offered. Needs ``billing.view``."""
        return self._c._call("billing.topup_bonus")

    def topup(self, amount_cents: int, accept_terms: bool, idempotency_key: Optional[str] = None) -> JSON:
        """Start a hosted checkout to add credit. ``accept_terms=True`` is your express request and acknowledgement, the
        same the console asks for. Open ``["topup"]["checkoutUrl"]`` in a browser; the API never charges a saved card."""
        if accept_terms is not True:
            raise ApidlyError("accept_terms must be True: it is the express request the console asks for.")
        return self._c._call(
            "billing.topup",
            body={"amountCents": amount_cents, "acceptTerms": True},
            idempotency_key=idempotency_key or str(uuid.uuid4()),
        )


    def get_details(self) -> JSON:
        """Billing name, address and tax ID: ``{"details": {...}}``."""
        return self._c._call("billing.get_details")

    def set_details(self, details: Mapping[str, Any]) -> JSON:
        """Send every field (``billingName``, ``line1``, ``line2``, ``city``, ``state``, ``postalCode``, ``country``,
        ``taxId``). Needs scope ``full``."""
        return self._c._call("billing.set_details", body=dict(details))


class _Webhooks(_Resource):
    def list(self) -> JSON:
        """``{"webhooks": [...], "events": [...], "max": int}``. Needs an owner or admin key with scope ``full``."""
        return self._c._call("webhooks.list")

    def create(
        self,
        url: str,
        events: List[str],
        description: Optional[str] = None,
        format: Optional[str] = None,
    ) -> JSON:
        """Returns ``{"webhook": ..., "secret": str}`` (``endpoint`` is a deprecated alias of ``webhook``); the signing secret is in this response only.

        ``format``: ``"json"`` (default, signed envelope) or ``"slack"``, ``"discord"``, ``"teams"`` (a short message posted to
        that app's incoming-webhook URL, without a signature header)."""
        body: JSON = {"url": url, "events": list(events)}
        if format is not None:
            body["format"] = format
        if description is not None:
            body["description"] = description
        return self._c._call("webhooks.create", body=body)

    def update(
        self,
        id: str,
        url: Optional[str] = None,
        events: Optional[List[str]] = None,
        description: Optional[str] = None,
        active: Optional[bool] = None,
        format: Optional[str] = None,
    ) -> JSON:
        """Change the endpoint; only the fields passed change. Needs scope ``full``. Returns ``{"webhook": ...}``.

        ``format`` (``json``, ``slack``, ``discord``, ``teams``) is checked together with the URL."""
        body: JSON = {}
        if url is not None:
            body["url"] = url
        if format is not None:
            body["format"] = format
        if events is not None:
            body["events"] = list(events)
        if description is not None:
            body["description"] = description
        if active is not None:
            body["active"] = active
        return self._c._call("webhooks.update", {"id": id}, body=body)

    def delete(self, id: str) -> JSON:
        """Delete a webhook endpoint."""
        return self._c._call("webhooks.delete", {"id": id})

    def rotate_secret(self, id: str) -> JSON:
        """Issues a new signing secret (``{"webhook": ..., "secret": str}``, in this response only; ``endpoint`` is a deprecated alias); the old one keeps signing for 24 hours."""
        return self._c._call("webhooks.rotate_secret", {"id": id})

    def test(self, id: str) -> JSON:
        """Sends a signed test event. Returns ``{"delivery": ...}``."""
        return self._c._call("webhooks.test", {"id": id})

    def redeliver(self, delivery_id: str) -> JSON:
        """Sends one past delivery again. Returns ``{"delivery": ...}``."""
        return self._c._call("webhooks.redeliver", {"deliveryId": delivery_id})

    def list_deliveries(self, id: str, limit: Optional[int] = None) -> JSON:
        """``{"deliveries": [...]}``; ``limit`` is 1 to 100."""
        return self._c._call("webhooks.list_deliveries", {"id": id}, query={"limit": limit})


class _Groups(_Resource):
    def list(self) -> JSON:
        """The organization's server groups."""
        return self._c._call("groups.list")

    def create(self, body: Mapping[str, Any]) -> JSON:
        """``body``: name, planId, templateId, diskGb, desiredCount, ... (see the API reference)."""
        return self._c._call("groups.create", body=body)

    def get(self, id: str) -> JSON:
        """The group with its member servers and events."""
        return self._c._call("groups.get", {"id": id})

    def update(self, id: str, body: Mapping[str, Any]) -> JSON:
        """Change a server group (only the fields given)."""
        return self._c._call("groups.update", {"id": id}, body=body)

    def delete(self, id: str) -> JSON:
        """Its servers keep running, unmanaged."""
        return self._c._call("groups.delete", {"id": id})

    def pause(self, id: str) -> JSON:
        """Pause a server group."""
        return self._c._call("groups.pause", {"id": id})

    def resume(self, id: str) -> JSON:
        """Resume a paused group."""
        return self._c._call("groups.resume", {"id": id})


class Client:
    """The Apidly Cloud API client. Every method returns the API's own JSON; list methods have an ``iter`` twin.

    One client can be shared between threads: it keeps no state between requests, and the default transport opens a
    connection per request. Use it as a context manager (``with Client() as client:``) to close a custom transport
    that has a ``close()`` method.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        *,
        transport: Optional[Transport] = None,
        max_retries: int = 2,
        timeout: float = 60.0,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.api_key = api_key if api_key is not None else os.environ.get("APIDLY_API_KEY", "")
        url = base_url or os.environ.get("APIDLY_API_URL") or DEFAULT_BASE_URL
        url = url.strip().rstrip("/")
        self.base_url = url[: -len("/api/v1")] if url.endswith("/api/v1") else url
        self.transport: Transport = transport or urllib_transport
        self.max_retries = max_retries
        self.timeout = timeout
        self._sleep = sleep
        self.team = _Team(self)
        self.plans = _Plans(self)
        self.plan_filters = _PlanFilters(self)
        self.organization = _Organization(self)
        self.profile = _Profile(self)
        self.children = _Children(self)
        self.credit_transfers = _CreditTransfers(self)
        self.gpus = _Gpus(self)
        self.benchmarks = _Benchmarks(self)
        self.regions = _Regions(self)
        self.templates = _Templates(self)
        self.referrals = _Referrals(self)
        self.ssh_keys = _SshKeys(self)
        self.servers = _Servers(self)
        self.secrets = _Secrets(self)
        self.scheduled_actions = _ScheduledActions(self)
        self.models = _Models(self)
        self.deployments = _Deployments(self)
        self.billing = _Billing(self)
        self.webhooks = _Webhooks(self)
        self.groups = _Groups(self)
        self.reservations = _Reservations(self)
        self.endpoints = _Endpoints(self)
        self.volumes = _Volumes(self)
        self.transfers = _Transfers(self)
        self.cloud_connections = _CloudConnections(self)
        self.registries = _Registries(self)
        self.variable_sets = _VariableSets(self)
        self.api_keys = _ApiKeys(self)
        self.alerts = _Alerts(self)
        self.budget = _Budget(self)
        self.notifications = _Notifications(self)
        self.support = _Support(self)
        self.activity = _Activity(self)

    def __repr__(self) -> str:
        """Shows the address and whether a key is set, never the key itself."""
        return f"Client(base_url={self.base_url!r}, api_key={'set' if self.api_key else 'unset'})"

    def close(self) -> None:
        """Close the transport when it has a ``close()`` method; the default one keeps nothing open."""
        close = getattr(self.transport, "close", None)
        if callable(close):
            close()

    def __enter__(self: _ClientT) -> _ClientT:
        """Use the client in a ``with`` block; it is closed at the end."""
        return self

    def __exit__(self, *exc: object) -> None:
        """Close the client at the end of a ``with`` block."""
        self.close()

    def me(self) -> JSON:
        """The organization, the key in use and the wallet."""
        return self._call("me")

    def openapi(self) -> JSON:
        """The OpenAPI document (no key needed)."""
        return self._call("openapi")

    def quickstart(
        self,
        goal: Optional[str] = None,
        max_hourly_usd: Optional[str] = None,
        hours: Optional[float] = None,
    ) -> JSON:
        """The template and plan the console's Quick start would choose for a goal.

        ``goal`` is one of ``chat``, ``images``, ``train``, ``notebook``, ``transcribe``, ``api``, ``server``. Without it
        the answer is the goal menu: ``status`` ``"choose_goal"`` and ``goalOptions``, each goal with its title and all-in
        price per running hour.
        ``max_hourly_usd`` keeps to plans within that price per running hour; ``hours`` adds ``totalMicros``.
        Read only: nothing is launched.
        """
        return self._call(
            "quickstart",
            query={"goal": goal, "maxHourlyUsd": max_hourly_usd, "hours": hours},
        )

    def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
    ) -> Any:
        """Low-level request for an endpoint the typed methods do not cover yet. ``path`` is under /api/v1.

        ``timeout`` (seconds, per attempt) overrides the client's for this call."""
        return self._send(method.upper(), path, query, body, idempotency_key, timeout=timeout)

    def _call(
        self,
        name: str,
        params: Optional[Mapping[str, Union[str, int]]] = None,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = None,
        idempotency_key: Optional[str] = None,
        text: bool = False,
        binary: bool = False,
        session_id: Optional[str] = None,
    ) -> JSON:
        """Call one operation. Typed as JSON; the ``text`` and ``binary`` callers cast to ``str`` and ``bytes``."""
        method, template, action = OPERATIONS[name]
        values = dict(params or {})
        if action:
            values["action"] = action
        path = template
        for k, v in values.items():
            path = path.replace("{" + k + "}", _sub_path(v) if k == "...path" else _path_segment(v, k))
        return cast(JSON, self._send(method.upper(), path, query, body, idempotency_key, text, binary, session_id))

    def _send(
        self,
        method: str,
        path: str,
        query: Optional[Mapping[str, Any]],
        body: Any,
        idempotency_key: Optional[str],
        text: bool = False,
        binary: bool = False,
        session_id: Optional[str] = None,
        timeout: Optional[float] = None,
    ) -> Any:
        url = f"{self.base_url}/api/v1{path}"
        pairs = [(k, str(v)) for k, v in (query or {}).items() if v is not None and v != ""]
        if pairs:
            url += "?" + urllib.parse.urlencode(pairs)
        accept = "application/pdf" if binary else ("text/csv" if text else "application/json")
        headers = {"accept": accept, "user-agent": f"apidly-python/{__version__}"}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        if idempotency_key:
            headers["idempotency-key"] = idempotency_key
        if session_id:
            headers["x-session-id"] = session_id
        data: Optional[bytes] = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["content-type"] = "application/json"
        attempts = self.max_retries + 1 if (method == "GET" or idempotency_key) else 1
        n = 0
        while True:
            n += 1
            try:
                status, res_headers, raw = self.transport(
                    method, url, headers, data, self.timeout if timeout is None else timeout
                )
            except ApidlyConnectionError:
                if n < attempts:
                    self._sleep(min(0.5 * 2 ** (n - 1), 8.0))
                    continue
                raise
            if binary and 200 <= status < 300:
                return raw
            parsed: Any = None
            if raw:
                try:
                    parsed = json.loads(raw)
                except ValueError:
                    parsed = None
            if 200 <= status < 300:
                return raw.decode("utf-8-sig") if text else parsed
            err = error_from_response(status, parsed, res_headers)
            wait = err.retry_after or 0.5 * 2 ** (n - 1)
            # A ``retry-after`` longer than the longest wait is the caller's to honour: retrying sooner would be
            # refused again.
            if n < attempts and status in (429, 502, 503, 504) and wait <= _MAX_RETRY_WAIT_S:
                self._sleep(wait)
                continue
            raise err
