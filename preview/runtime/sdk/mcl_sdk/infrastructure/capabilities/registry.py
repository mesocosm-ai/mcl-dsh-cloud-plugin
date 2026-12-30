"""Optional capability modules: a generic, deny-by-default extension port.

A host opts in by naming dotted module paths in ``MCL_CAP_MODULES``.  Each
module must expose ``CAPABILITY_MODULE`` — an object with ``name``,
``describe()`` and ``create(config, audit) -> CapabilityPort``.  Nothing here
knows what any module does: the loader is deliberately free of domain nouns so
the core never depends on an optional capability package.

Failures are isolated: a module that cannot be imported, has the wrong shape or
raises while constructing its port is reported in ``module_errors`` and simply
does not get a port.  The rest of the runtime keeps working.
"""

from __future__ import annotations

import importlib
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from .base import CapabilityPort

BUILTIN_PORTS = ("http", "urls", "files", "documents", "env", "tasks")


@dataclass(frozen=True)
class ModuleRecord:
    name: str
    module_path: str
    version: str = ""
    description: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "module": self.module_path,
            "version": self.version,
            "description": self.description,
        }


def load_modules(
    paths: Tuple[str, ...],
    config: Any,
    audit: Any,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Import and construct the configured modules; never raise for one module."""

    loaded: Dict[str, Any] = {}
    errors: List[Dict[str, Any]] = []
    for path in paths:
        try:
            module = importlib.import_module(path)
        except Exception as exc:  # noqa: BLE001 - reported, not fatal
            errors.append({"module": path, "code": "MODULE_IMPORT_FAILED", "message": f"{type(exc).__name__}: {exc}"})
            continue
        descriptor = getattr(module, "CAPABILITY_MODULE", None)
        if descriptor is None:
            errors.append({"module": path, "code": "MODULE_DESCRIPTOR_MISSING", "message": "模块没有 CAPABILITY_MODULE"})
            continue
        name = str(getattr(descriptor, "name", "") or "")
        if not name:
            errors.append({"module": path, "code": "MODULE_NAME_MISSING", "message": "模块没有 name"})
            continue
        if name in BUILTIN_PORTS:
            errors.append({"module": path, "code": "MODULE_NAME_CONFLICT", "message": f"端口名 {name} 已被内建能力占用"})
            continue
        try:
            port = descriptor.create(config, audit)
        except Exception as exc:  # noqa: BLE001 - reported, not fatal
            errors.append({"module": path, "code": "MODULE_CREATE_FAILED", "message": f"{type(exc).__name__}: {exc}"})
            continue
        if not isinstance(port, CapabilityPort):
            errors.append({"module": path, "code": "MODULE_PORT_INVALID", "message": "create() 未返回 CapabilityPort"})
            continue
        if str(getattr(port, "name", "")) != name:
            errors.append({"module": path, "code": "MODULE_PORT_NAME_MISMATCH", "message": "端口 name 与模块声明不一致"})
            continue
        loaded[name] = descriptor
    return loaded, errors


def module_status(modules: Dict[str, Any]) -> Dict[str, Any]:
    status: Dict[str, Any] = {}
    for name, descriptor in modules.items():
        describe = getattr(descriptor, "describe", None)
        if callable(describe):
            try:
                status[name] = describe()
                continue
            except Exception:  # noqa: BLE001 - status must never break
                pass
        status[name] = {"name": name}
    return status


__all__ = [
    "BUILTIN_PORTS",
    "ModuleRecord",
    "load_modules",
    "module_status",
]
