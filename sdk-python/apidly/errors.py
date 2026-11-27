"""Typed errors. Branch on ``code`` (stable machine code), not on ``message``."""

from __future__ import annotations

import datetime
import email.utils
import math
import time
from typing import Any, Dict, List, Optional, Type, cast


class ApidlyError(Exception):
    """Base class of everything this package raises."""


class ApidlyConnectionError(ApidlyError):
    """The request never produced an HTTP answer (network down, timeout, DNS)."""


class ApiError(ApidlyError):
    """The API answered with an error status."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        request_id: Optional[str] = None,
        retry_after: Optional[float] = None,
        body: Any = None,
        fields: Optional[List[Dict[str, str]]] = None,
        docs_url: Optional[str] = None,
        alternatives: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        super().__init__(f"{message} ({code}, HTTP {status})")
        self.status = status
        self.code = code
        self.message = message
        self.request_id = request_id
        #: Seconds from the ``retry-after`` header, when present.
        self.retry_after = retry_after
        self.body = body
        #: One ``{"path", "message"}`` per invalid field on validation errors, else ``None``.
        self.fields = fields
        #: Where this error code is explained, when the API sent it.
        self.docs_url = docs_url
        #: 409 ``plan_unavailable`` from ``servers.create``: in-stock plans like the one asked for
        #: (``planId``, ``name``, ``hourlyPriceMicros``, ``withinAgreed``), cheapest first; else ``None``.
        self.alternatives = alternatives


class ValidationError(ApiError):
    """400, and 422 ``idempotency_key_reused``."""


class AuthenticationError(ApiError):
    """401: missing, malformed, unknown, revoked or expired key."""


class InsufficientBalanceError(ApiError):
    """402: ``insufficient_balance``, or ``owner_debt_elsewhere`` (the organization's owner has an unpaid balance on another organization they own)."""


class PermissionDeniedError(ApiError):
    """403: ``forbidden``, ``insufficient_scope``, ``org_suspended``, ``key_limit_reached`` (a key's monthly limit; it covers volumes as well as servers) or ``member_limit_reached`` (a team member's monthly limit; it covers servers, reserved terms, sub-accounts, endpoints and volumes)."""


class NotFoundError(ApiError):
    """404."""


class ConflictError(ApiError):
    """409: the current state does not allow it (``ownership_debt``: ownership cannot move while the organization owes money; add credit first)."""


class RateLimitError(ApiError):
    """429. See ``retry_after``."""


class ServerError(ApiError):
    """5xx (``no_capacity`` is a 503: no machine has room right now; ``servers.create``, ``start``, ``restart`` and ``redeploy`` can answer it, so try again later)."""


def _class_for(status: int) -> Type[ApiError]:
    if status in (400, 422):
        return ValidationError
    return {
        401: AuthenticationError,
        402: InsufficientBalanceError,
        403: PermissionDeniedError,
        404: NotFoundError,
        409: ConflictError,
        429: RateLimitError,
    }.get(status, ServerError if status >= 500 else ApiError)


#: Deprecated error codes an older API may still send, mapped to the current code. ``code`` on a raised error is always
#: the current one, so code that checks for ``rental_ended`` also handles an answer that said ``contract_expired``.
LEGACY_ERROR_CODES: Dict[str, str] = {
    "contract_expired": "rental_ended",
}


def _current_code(code: str) -> str:
    return LEGACY_ERROR_CODES.get(code, code)


def retry_after_seconds(value: Optional[str], now: Optional[float] = None) -> Optional[float]:
    """Seconds to wait from a ``retry-after`` header: delay-seconds (``"3"``) or an HTTP date; ``None`` when absent,
    unreadable or not in the future."""
    s = (value or "").strip()
    if not s:
        return None
    try:
        seconds = float(s)
    except ValueError:
        try:
            at = email.utils.parsedate_to_datetime(s)
        except (TypeError, ValueError, IndexError):
            return None
        if at.tzinfo is None:
            at = at.replace(tzinfo=datetime.timezone.utc)
        seconds = float(math.ceil(at.timestamp() - (time.time() if now is None else now)))
    return seconds if seconds > 0 and math.isfinite(seconds) else None


def error_from_response(status: int, body: Any, headers: Dict[str, str]) -> ApiError:
    """Build the typed error for an HTTP failure."""
    found: Any = cast(Dict[str, Any], body).get("error") if isinstance(body, dict) else None
    err = cast(Dict[str, Any], found) if isinstance(found, dict) else {}
    retry = retry_after_seconds(headers.get("retry-after"))
    cls = _class_for(status)
    return cls(
        status,
        _current_code(str(err.get("code") or f"http_{status}")),
        str(
            err.get("message")
            or f"The request failed with HTTP {status}. Retry in a moment, "
            "and contact support with the request id if it continues."
        ),
        headers.get("x-request-id") or (str(err["requestId"]) if err.get("requestId") else None),
        retry,
        body,
        err.get("fields") if isinstance(err.get("fields"), list) else None,
        str(err["docsUrl"]) if err.get("docsUrl") else None,
        err.get("alternatives") if isinstance(err.get("alternatives"), list) else None,
    )
