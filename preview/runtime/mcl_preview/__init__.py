"""Isolated local preview runtime for MCL Cloud Spaces.

This package is intentionally independent of Mesocosm's desktop services and
of the hosted Space worker.  The only product runtime it embeds is ``mcl_sdk``.
"""

from .errors import PreviewError

__all__ = ["PreviewError"]
