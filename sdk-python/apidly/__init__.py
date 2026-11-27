"""Python client for the Apidly Cloud API. Standard library only."""

from ._version import DEFAULT_BASE_URL, __version__
from .client import Client, Transport, urllib_transport
from .errors import (
    ApidlyConnectionError,
    ApidlyError,
    ApiError,
    AuthenticationError,
    ConflictError,
    InsufficientBalanceError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    ServerError,
    ValidationError,
)
from .operations import OPERATIONS
from .webhook import verify_webhook

__all__ = [
    "DEFAULT_BASE_URL",
    "OPERATIONS",
    "ApiError",
    "ApidlyConnectionError",
    "ApidlyError",
    "AuthenticationError",
    "Client",
    "ConflictError",
    "InsufficientBalanceError",
    "NotFoundError",
    "PermissionDeniedError",
    "RateLimitError",
    "ServerError",
    "Transport",
    "ValidationError",
    "__version__",
    "urllib_transport",
    "verify_webhook",
]
