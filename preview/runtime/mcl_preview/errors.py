from __future__ import annotations

from typing import Any, Dict, Optional


class PreviewError(Exception):
    """A stable, model-facing error. Never carries credentials or tracebacks."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: Optional[Dict[str, Any]] = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = retryable

    def as_payload(self, **extra: Any) -> Dict[str, Any]:
        return {
            "ok": False,
            **extra,
            "error": {
                "code": self.code,
                "message": self.message,
                "retryable": self.retryable,
                **({"details": self.details} if self.details else {}),
            },
        }
