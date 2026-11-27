from __future__ import annotations

import hashlib
import hmac
import time
from typing import Optional, Union


def verify_webhook(
    raw_body: Union[bytes, str],
    header: str,
    secret: str,
    tolerance_sec: int = 300,
    now: Optional[float] = None,
) -> bool:
    """Check the ``Apidly-Signature`` header of a webhook delivery.

    The signature is HMAC-SHA256 (hex) of ``<t>.<raw body>`` keyed by the signing secret. Pass the RAW body exactly as
    received, before any JSON parsing. While a rotated secret is still valid the header carries two ``v1`` values;
    either one may match. Deliveries older (or newer) than ``tolerance_sec`` seconds are rejected.
    """
    if not isinstance(header, str) or not secret:
        return False
    parts = [p.strip() for p in header.split(",")]
    t = next((p[2:] for p in parts if p.startswith("t=")), None)
    if t is None or not (t.isascii() and t.isdigit()):
        return False
    current = time.time() if now is None else now
    if abs(current - int(t)) > tolerance_sec:
        return False
    body = raw_body.encode() if isinstance(raw_body, str) else bytes(raw_body)
    expected = hmac.new(
        secret.encode(), t.encode() + b"." + body, hashlib.sha256
    ).hexdigest()
    return any(
        hmac.compare_digest(p[3:].encode(), expected.encode())
        for p in parts
        if p.startswith("v1=")
    )
