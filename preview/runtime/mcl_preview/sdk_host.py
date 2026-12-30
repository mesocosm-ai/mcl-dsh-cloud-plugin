"""One private, structured-only MCL SDK host for a single preview instance.

No desktop services, hosted worker, real DB, process runner, network port or
ambient credential/configuration is consulted here.  The SDK still owns the
compiler, method namespaces, flow interpreter, state patches and DbFacade.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .errors import PreviewError

CONTRACT_VERSION = "2.2.0"
RENDERER_VERSION = "1.3.0"
SDK_VERSION = "0.7.0"
PROFILE = "strict"
DENIED_BUILTINS = frozenset(
    {
        "execute_skill", "call_mcp", "trigger_agent_session",
        "agent_session_state", "space_files", "http", "tasks", "env",
        "documents", "urls", "open", "eval", "exec", "__import__",
        "compile", "getattr", "setattr", "globals", "locals",
    }
)


def sha256_json(value: Any) -> str:
    raw = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def mode_from_manifest(text: str) -> Tuple[str, str]:
    """Read only the two supported, versioned host switches from frontmatter."""
    if not str(text or "").lstrip().startswith("---"):
        return "compat", ""
    lines = str(text).splitlines()
    runtime = "compat"
    dispatch = ""
    for line in lines[1:]:
        if line.strip() == "---":
            break
        m = re.match(r"^\s*(runtime|runtime_mode|event_dispatch|event_dispatch_mode)\s*:\s*([\w-]+)", line)
        if not m:
            continue
        if m.group(1).startswith("runtime"):
            runtime = m.group(2).strip().lower()
        else:
            dispatch = m.group(2).strip().lower()
    if runtime not in {"compat", "strict", "legacy"}:
        raise PreviewError("PREVIEW_VERSION_MISMATCH", f"Unsupported runtime mode in SPACE.md: {runtime}")
    if dispatch and dispatch not in {"nearest", "bubble"}:
        raise PreviewError("PREVIEW_VERSION_MISMATCH", f"Unsupported event_dispatch: {dispatch}")
    return runtime, dispatch


class PreviewDataStore:
    """The SDK reference adapter plus whole-method rollback used by preview.

    Production database performance and concurrent writers are explicitly not
    emulated.  Query/cursor/version/DbFacade change records stay SDK-owned.
    """

    def __init__(self, collections: Optional[Dict[str, Any]] = None) -> None:
        from mcl_sdk.application.runtime.datastore import InMemoryDataStore

        normalized: Dict[str, Dict[str, Any]] = {}
        for name, rows in (collections or {}).items():
            if isinstance(rows, dict):
                normalized[str(name)] = {str(k): copy.deepcopy(v) for k, v in rows.items()}
            elif isinstance(rows, list):
                normalized[str(name)] = {
                    str(row.get("id")): copy.deepcopy(row)
                    for row in rows if isinstance(row, dict) and row.get("id") is not None and isinstance(row, dict)
                }
            else:
                raise PreviewError("INVALID_SEED", f"Collection {name!r} must be an object or an array of records")
        self._store = InMemoryDataStore(normalized)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._store, name)

    def snapshot(self) -> Dict[str, Any]:
        return copy.deepcopy(self._store._collections)

    def restore(self, snapshot: Dict[str, Any]) -> None:
        # InMemoryDataStore.restore replaces the records but predates preview's
        # rollback needs: refresh its revisions/cache so a failed method cannot
        # leave a cached page of its uncommitted writes visible.
        self._store._collections = copy.deepcopy(snapshot)
        self._store._versions = {}
        self._store._revisions = {}
        self._store._query_cache = {}


class DeniedCapabilityRuntime:
    """No host capability backend is ever installed for preview.

    The real SDK still owns method execution and capability bindings. Every
    non-allowlisted operation is rejected *at the capability boundary* before
    any socket, task, signer or document adapter can be constructed.  Empty
    bindings intentionally satisfy the closed flow grammar; call targets resolve
    to a visible CAPABILITY_DENIED rather than a Python traceback or a real I/O.
    """

    def __init__(self, audit: List[Dict[str, Any]]) -> None:
        self.audit = audit

    def port_names(self) -> Tuple[str, ...]:
        return ("http", "urls", "files", "documents", "env", "tasks", "space_files")

    def enabled(self, name: str) -> bool:
        return False

    def _boundary(self, capability: str) -> Dict[str, Any]:
        def denied(*args: Any, **kwargs: Any) -> Any:
            from mcl_sdk.infrastructure.capabilities.models import CapabilityError, CapabilityFailure
            self.audit.append({"suite": capability, "outcome": "CAPABILITY_DENIED", "at": time.time()})
            # Real SDK port failure shape: callers may inspect result.ok or
            # catch CapabilityError; a truthy stub dict must never look like
            # a successful send. No underlying backend is called.
            raise CapabilityError(CapabilityFailure("CAPABILITY_DENIED", f"Local preview denies {capability}. No real external or host operation was invoked.", details={"capability": capability, "mode": "local-preview", "simulated": False}))
        class Port:
            def __getattr__(self, name: str) -> Any:
                if name.startswith("__"):
                    raise AttributeError(name)
                return denied
        return {"http": Port(), "urls": Port(), "files": Port(), "documents": Port(), "env": Port(), "tasks": Port(), "space_files": Port()}[capability]

    def invocation(self, budget: Any = None, context: Optional[Dict[str, Any]] = None, *, compat_imports: Optional[bool] = None) -> Any:
        if compat_imports is True:
            raise PreviewError("CAPABILITY_DENIED", "Compatibility imports are not enabled in local preview.")
        from types import SimpleNamespace
        bindings = {key: self._boundary(key) for key in ("http", "urls", "files", "documents", "env", "tasks", "space_files")}
        return SimpleNamespace(bindings=bindings, facade_modules={}, extra_builtins={}, extra_exceptions={}, compat_imports=False)

    def status(self) -> Dict[str, Any]:
        return {"enabled": {key: False for key in self.port_names()}, "compat_imports": False, "modules": [], "audit": {"count": len(self.audit)}}


class SdkPreviewHost:
    def __init__(
        self,
        *,
        sdk_root: str,
        files_root: str,
        sources: Dict[str, str],
        data: Optional[Dict[str, Any]] = None,
        collections: Optional[Dict[str, Any]] = None,
    ) -> None:
        root = Path(sdk_root).resolve()
        if not (root / "mcl_sdk" / "application" / "compiler" / "page_compiler.py").is_file():
            raise PreviewError(
                "PREVIEW_RUNTIME_UNAVAILABLE",
                "A compatible local mcl_sdk checkout is required; configure previewSdkRoot.",
                details={"component": "mcl_sdk", "expected": str(root)},
            )
        if str(root) not in sys.path:
            sys.path.insert(0, str(root))
        try:
            from mcl_sdk.application.compiler.orchestrator import CompileOrchestrator, CompileRequest
            from mcl_sdk.application.compiler.page_compiler import PageArtifactCompiler
            from mcl_sdk.application.runtime.executor import MCSExecutionRuntime, ServiceFallbackManager
            from mcl_sdk.application.runtime.datastore import DbFacade
            from mcl_sdk.domain.contract.compatibility import CompatibilityProfileRegistry
            from mcl_sdk.domain.contract.pages import PageRouteError, normalize_route
            from mcl_sdk.domain.contract.schema import (
                ExecutionIRMethod, ExecutionMode, LanguageType, MethodNamespace,
            )
            from mcl_sdk.domain.contract.skill import analyze_skill_flow
            from mcl_sdk.domain.parser.flow_ir import compile_flow
            from mcl_sdk.domain.parser.script_parser import ScriptBlockParser
            from mcl_sdk.infrastructure.repository.snapshot_repo import SnapshotRepository
        except Exception as exc:
            raise PreviewError(
                "PREVIEW_RUNTIME_UNAVAILABLE",
                "The configured Python SDK could not be imported in this interpreter.",
                details={"component": "mcl_sdk", "exception": type(exc).__name__},
            ) from exc
        self.root = root
        self.files_root = Path(files_root).resolve()
        self.files_root.mkdir(parents=True, exist_ok=True)
        self._normalize_route = normalize_route
        self._PageArtifactCompiler = PageArtifactCompiler
        self._MethodNamespace = MethodNamespace
        self._ExecutionIRMethod = ExecutionIRMethod
        self._ExecutionMode = ExecutionMode
        self._LanguageType = LanguageType
        self._CompileRequest = CompileRequest
        self._normalized_sources = {k: str(v) for k, v in sources.items()}
        manifest = self._normalized_sources.get("SPACE.md", "")
        runtime, dispatch = mode_from_manifest(manifest)
        if runtime == "legacy":
            raise PreviewError(
                "PREVIEW_VERSION_MISMATCH",
                "This preview contracts to the structured dom runtime; legacy compatibility is not claimed.",
                details={"runtime_mode": runtime, "supported": ["compat", "strict"]},
            )
        self.runtime_mode = runtime
        self.event_dispatch = dispatch or "nearest"
        self.profile = PROFILE
        self.orchestrator = CompileOrchestrator()
        self.page_compiler = self._PageArtifactCompiler(orchestrator=self.orchestrator)
        self.snapshot_repo = SnapshotRepository()
        self.executor = MCSExecutionRuntime(
            fallback_manager=ServiceFallbackManager(),
            snapshot_repo=self.snapshot_repo,
            capabilities=None,
            engine="tree",
            compat_imports=False,
        )
        self.executor.engine = "tree"
        self.executor.skill_executor = self._deny
        self.executor.mcp_executor = self._deny
        self.executor.agent_session_executor = self._deny
        self.executor.agent_session_state_executor = self._deny
        self.executor.space_files_executor = None
        self.data = copy.deepcopy(data or {})
        if not isinstance(self.data, dict):
            raise PreviewError("INVALID_SEED", "Seed data must be an object")
        self.store = PreviewDataStore(collections)
        self.initial_data = copy.deepcopy(self.data)
        self.initial_collections = self.store.snapshot()
        self.initial_files = self._snapshot_files()
        self.artifacts: Dict[str, Dict[str, Any]] = {}
        self._artifact_objects: Dict[str, Any] = {}
        self.page_sources: Dict[str, str] = {}
        self.pages: Dict[str, Dict[str, Any]] = {}
        self.routes: Dict[str, str] = {}
        self.methods: Dict[Tuple[str, str, str], Any] = {}
        self._state_versions: Dict[str, int] = {}
        self._data_version = 1
        self._files_commit_version = 0
        self.denied_audit: List[Dict[str, Any]] = []
        self._files_port = None
        self._capability_runtime = DeniedCapabilityRuntime(self.denied_audit)
        self.invocations = 0
        self._files_commit_version = 0
        self.files_version = 0
        self.last_data_commit = False
        self.last_files_commit = False
        self._compile()

    def _deny(self, *args: Any, **kwargs: Any) -> Any:
        self.denied_audit.append({"suite": "host-bridge", "outcome": "CAPABILITY_DENIED", "at": time.time()})
        raise RuntimeError("CAPABILITY_DENIED: external host integrations are disabled in local preview")

    def _make_files_port(self) -> Any:
        # Kept for defensive capability diagnostics; never instantiated by
        # SdkPreviewHost. All real host ports stay closed in local preview.
        return None

    def _diag_dict(self, item: Any) -> Dict[str, Any]:
        raw = item.model_dump(mode="json") if hasattr(item, "model_dump") else dict(item)
        if isinstance(raw.get("severity"), str):
            raw["severity"] = raw["severity"]
        return raw

    def _file_ports_summary(self) -> Dict[str, Any]:
        return {"files": "denied", "policy": {k: False for k in ("http", "urls", "files", "documents", "env", "tasks", "space_files")},
                "compat_imports": False, "modules": []}

    def _snapshot_files(self) -> Dict[str, bytes]:
        result: Dict[str, bytes] = {}
        if not self.files_root.is_dir():
            return result
        for path in sorted(self.files_root.rglob("*")):
            if path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(self.files_root):
                result[path.relative_to(self.files_root).as_posix()] = path.read_bytes()
        return result

    def reset_private_state(self) -> None:
        """Discard every preview-local mutation and restore the original seed."""
        self.data = copy.deepcopy(self.initial_data)
        self.store.restore(self.initial_collections)
        if self.files_root.exists():
            for path in sorted(self.files_root.rglob("*"), reverse=True):
                if path.is_file() or path.is_symlink():
                    path.unlink()
                elif path.is_dir():
                    path.rmdir()
        for rel, data in self.initial_files.items():
            target = self.files_root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        self._data_version = 1
        self.files_version = 0
        self._state_versions = {route: 0 for route in self.routes}
        self.denied_audit = []
        self.invocations = 0
        self.last_data_commit = False
        self.last_files_commit = False

    def _compile(self) -> None:
        self.page_sources = {
            name: text for name, text in self._normalized_sources.items()
            if name.endswith(".mcl") and (name == "main.mcl" or name.startswith("sub_pages/"))
        }
        if "main.mcl" not in self.page_sources:
            raise PreviewError("COMPILE_FAILED", "The draft needs main.mcl.", details={"diagnostics": [
                {"severity": "Error", "code": "PAGE_SOURCE_MISSING", "message": "main.mcl is required"}
            ]})
        diagnostics: List[Dict[str, Any]] = []
        mcs_source = self._normalized_sources.get("main.mcs", "")
        mcs_snapshot = None
        if mcs_source.strip():
            mcs_snapshot = self.orchestrator.compile(self._CompileRequest(
                source_code=mcs_source,
                language_type=self._LanguageType.MCS,
                contract_version=CONTRACT_VERSION,
                profile_name=self.profile,
                target="preview-local",
                runtime_mode=self.runtime_mode,
                compat_imports=False,
                capability_names=(),
            ))
            diagnostics.extend(self._diag_dict(d) for d in mcs_snapshot.diagnostics)
        service_methods = list((getattr(mcs_snapshot, "executable_artifacts", None) or {}).get("methods", []))
        entry_ir: Dict[str, Any] = {}
        for relative, source in sorted(self.page_sources.items()):
            # Cloud Space routes mirror the source path (sub_pages/plan.mcl → /sub_pages/plan).
            route = "/" if relative == "main.mcl" else "/" + relative[:-4]
            try:
                normalized = self._normalize_route(route)
                artifact = self.page_compiler.compile_page(
                    route=normalized,
                    source=source,
                    contract_version=CONTRACT_VERSION,
                    profile_name=self.profile,
                    source_path=relative,
                    runtime_mode=self.runtime_mode,
                )
            except Exception as exc:
                raise PreviewError("COMPILE_FAILED", f"Could not compile {relative}: {type(exc).__name__}") from exc
            item_diags = list(artifact.diagnostics)
            page_snapshot = self.page_compiler.snapshot_for(artifact, CONTRACT_VERSION, self.runtime_mode)
            page_methods: List[Any] = []
            if page_snapshot is not None:
                page_methods = self._page_methods(page_snapshot, normalized)
            for method in page_methods:
                if method.execution_mode != self._ExecutionMode.STRUCTURED.value:
                    item_diags.append({
                        "severity": "Error", "code": "PREVIEW_UNSUPPORTED_FLOW", "path": relative,
                        "message": f"Page method {method.method_name!r} is outside the closed structured subset; it will not be run through Python exec.",
                    })
            blocking = [d for d in item_diags if str(d.get("severity", "")).lower() in {"error", "fatal"}]
            diagnostics.extend({**d, "path": d.get("path") or relative} for d in item_diags)
            if blocking or page_snapshot is None:
                self.pages[normalized] = {"ok": False, "diagnostics": [self._diag_dict(d) for d in blocking]}
                continue
            sid = uuid.uuid4().hex
            clone = copy.deepcopy(mcs_snapshot) if mcs_snapshot is not None else self.orchestrator.compile(
                self._CompileRequest(
                    source_code=source, language_type=self._LanguageType.MCL,
                    contract_version=CONTRACT_VERSION, profile_name=self.profile,
                    target="preview-local", runtime_mode=self.runtime_mode,
                    compat_imports=False, capability_names=(),
                )
            )
            clone.snapshot_id = sid
            existing = list((clone.executable_artifacts or {}).get("methods", []))
            clone.executable_artifacts = {"methods": existing + list(service_methods or []) + list(page_methods or [])}
            self.snapshot_repo.save(clone)
            art = artifact.model_dump(mode="json")
            art["contract_version"] = CONTRACT_VERSION
            art["runtime_mode"] = self.runtime_mode
            art["event_dispatch"] = self.event_dispatch
            art["renderer_version"] = RENDERER_VERSION
            art["page_view_snapshot_id"] = str(page_snapshot.snapshot_id)
            self.pages[normalized] = {"ok": True, "artifact": art, "diagnostics": [self._diag_dict(d) for d in item_diags]}
            self._artifact_objects[normalized] = artifact
            self.routes[normalized] = sid
            self._state_versions[normalized] = 0
            if normalized == "/":
                entry_ir = art.get("ir", {})
        errors = [d for d in diagnostics if str(d.get("severity", "")).lower() in {"error", "fatal"}]
        if errors or not any(item.get("ok") for item in self.pages.values()):
            raise PreviewError("COMPILE_FAILED", "The draft has blocking compiler diagnostics.", details={"diagnostics": diagnostics[:40]})
        if self.routes:
            self.methods = {}
            for route, sid in self.routes.items():
                snapshot = self.snapshot_repo.get(sid)
                for method in (getattr(snapshot, "executable_artifacts", None) or {}).get("methods", []):
                    key = (str(method.namespace), str(method.route or ""), str(method.method_name))
                    self.methods[key] = method
        self.diagnostics = diagnostics
        self.revision_digest = hashlib.sha256(
            json.dumps({"sources": self._normalized_sources, "contract": CONTRACT_VERSION,
                        "runtime_mode": self.runtime_mode, "dispatch": self.event_dispatch},
                       sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()

    def _page_methods(self, snapshot: Any, route: str) -> List[Any]:
        from mcl_sdk.domain.contract.compatibility import CompatibilityProfileRegistry
        from mcl_sdk.domain.contract.pages import normalize_route
        from mcl_sdk.domain.contract.schema import ExecutionIRMethod, ExecutionMode, MethodNamespace
        from mcl_sdk.domain.contract.skill import analyze_skill_flow
        from mcl_sdk.domain.parser.flow_ir import compile_flow
        from mcl_sdk.domain.parser.script_parser import ScriptBlockParser
        code = ""
        for child in getattr(snapshot.ast_node, "children", []):
            if getattr(child, "node_type", "") == "script":
                code = child.properties.get("code", "")
                break
        if not code:
            return []
        parsed = ScriptBlockParser().parse(code)
        profile = CompatibilityProfileRegistry.get_profile(self.profile)
        methods: List[Any] = []
        for name, script_method in parsed.methods.items():
            analysis = analyze_skill_flow(script_method.flowCode, profile, "MCL")
            method = ExecutionIRMethod(
                method_name=name,
                input_contract=script_method.metadata.get("input", {}),
                return_contract=script_method.metadata.get("return", {}),
                flow_steps=[{"type": "raw_code", "code": analysis.normalized_code}],
                fallback_policies=[],
                bridge_tags=analysis.bridge_tags,
                namespace=MethodNamespace.PAGE.value,
                route=normalize_route(route),
            )
            flow = compile_flow(analysis.normalized_code, inputs=method.input_contract, compat_imports=False, capability_names=())
            method.required_capabilities = list(flow.capabilities)
            if flow.supported:
                method.execution_mode = ExecutionMode.STRUCTURED.value
                method.structured_ir = flow.ir
            else:
                method.execution_mode = ExecutionMode.UNSUPPORTED.value
                method.unsupported_reasons = list(flow.reasons)
            methods.append(method)
        return methods

    def runtime_info(self) -> Dict[str, Any]:
        return {
            "sdk_version": SDK_VERSION, "contract_version": CONTRACT_VERSION,
            "renderer_version": RENDERER_VERSION, "runtime_mode": self.runtime_mode,
            "event_dispatch": self.event_dispatch, "profile": self.profile,
            "execution": "structured", "engine": "tree", "compat_imports": False,
            "capability_policy": "deny all host integrations in local preview; private in-memory data only",
            "ports": self._file_ports_summary(), "revision_digest": self.revision_digest,
        }

    def public_pages(self) -> Dict[str, Any]:
        pages: Dict[str, Any] = {}
        for route, info in self.pages.items():
            if not info.get("ok"):
                continue
            a = info["artifact"]
            pages[route] = {
                "route": route, "ir": a.get("ir", {}), "style_text": a.get("style_text", ""),
                "page_namespace": a.get("page_namespace", ""), "initial_state": a.get("initial_state", {}),
                "poll_manifests": a.get("poll_manifests", []), "flow_ir_version": a.get("flow_ir_version", 0),
                "local_methods": a.get("local_methods", {}), "state_ownership": a.get("state_ownership", {}),
                "method_inputs": a.get("method_inputs", {}), "script_methods": a.get("script_methods", []),
                "source_hash": a.get("source_hash", ""),
            }
        return pages

    def public_routes(self) -> List[str]:
        return list(self.pages.keys())

    def method_names(self) -> Dict[str, Any]:
        page: Dict[str, List[str]] = {}
        service: List[str] = []
        for (ns, route, name) in self.methods:
            if ns == "service":
                service.append(name)
            else:
                page.setdefault(route, []).append(name)
        return {"page_methods": {k: sorted(v) for k, v in sorted(page.items())}, "service_methods": sorted(set(service))}

    def get_page(self, route: str) -> Dict[str, Any]:
        try:
            normalized = self._normalize_route(route)
        except Exception as exc:
            raise PreviewError("ROUTE_NOT_FOUND", f"Unknown preview route: {route}") from exc
        info = self.pages.get(normalized)
        if not info or not info.get("ok"):
            raise PreviewError("ROUTE_NOT_FOUND", f"No compiled page for {normalized}", details={"routes": self.public_routes()})
        return {"route": normalized, "artifact": info["artifact"], "initial_state": self._initial_state(normalized)}

    def _initial_state(self, route: str) -> Dict[str, Any]:
        artifact = self.pages[route]["artifact"]
        return {**copy.deepcopy(artifact.get("initial_state", {})), **copy.deepcopy(self.data)}

    def _resolve(self, method: str, route: str, kind: str, renderer: bool) -> Tuple[str, str, Any]:
        raw = str(method or "").strip()
        if not raw or not re.fullmatch(r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?", raw):
            raise PreviewError("METHOD_NOT_FOUND", "A plain MCL page or MCS method name is required.")
        normalized = raw
        if raw.startswith("mcs."):
            namespace, name = "service", raw[4:]
        elif raw.startswith("self."):
            namespace, name = "page", raw[5:]
        else:
            name = raw
            namespace = ""
        if kind == "mcs":
            namespace, name = "service", name if not raw.startswith("mcs.") else raw[4:]
        elif kind == "page":
            namespace, name = "page", name if not raw.startswith("self.") else raw[5:]
        if not namespace:
            page_method = self.methods.get(("page", route, name))
            service_method = self.methods.get(("service", "", name))
            if renderer:
                namespace = "page" if page_method is not None else "service"
            else:
                namespace = "service" if service_method is not None else "page"
        found = self.methods.get((namespace, route if namespace == "page" else "", name))
        if found is None:
            hint = self.method_names()
            raise PreviewError(
                "METHOD_NOT_FOUND",
                f"No {namespace} method {name!r} is available on {route if namespace == 'page' else 'the service namespace'}.",
                details={"namespace": namespace, "route": route, **hint},
            )
        return namespace, name, found

    @staticmethod
    def _capability_attempt(name: str, method: Any) -> Optional[List[str]]:
        reasons: List[str] = []
        for cap in list(getattr(method, "required_capabilities", None) or []):
            if str(cap) not in {"files"}:
                reasons.append(str(cap))
        code = str(((getattr(method, "flow_steps", None) or [{}])[0] or {}).get("code") or "")
        for denied in DENIED_BUILTINS:
            if re.search(rf"(?<![\w.]){re.escape(denied)}\s*\(", code):
                reasons.append(denied)
        # The structured grammar permits capability names; this host installs
        # no real port. self.files is the documented façade spelling and
        # receives the same explicit denial as bare capability ports.
        if re.search(r"\bself\.files\b", code):
            reasons.append("files")
        return sorted(set(reasons)) or None

    def _structured_input_return(self, value: Any) -> Any:
        return value

    def invoke(
        self,
        *,
        method: str,
        route: str = "/",
        kind: str = "auto",
        args: Optional[Dict[str, Any]] = None,
        state: Optional[Dict[str, Any]] = None,
        component_context_map: Optional[Dict[str, Any]] = None,
        renderer: bool = False,
        query: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        try:
            normalized = self._normalize_route(route or "/")
        except Exception as exc:
            raise PreviewError("ROUTE_NOT_FOUND", f"Unknown preview route: {route}") from exc
        if normalized not in self.routes:
            # Match the hosted init convention: pages without init are valid.
            if method in {"init", "self.init", "__page_init__"} and kind not in {"mcs"}:
                return self._response(normalized, "page", "init", {}, {}, [], {}, [], method_return_data=None)
            raise PreviewError("ROUTE_NOT_FOUND", f"No compiled page for {normalized}", details={"routes": self.public_routes()})
        if renderer and method in {"init", "__page_init__"} and ("page", normalized, "init") not in self.methods:
            return self._response(normalized, "page", "init", {}, {}, [], {}, [], method_return_data=None)
        ns, name, method_ir = self._resolve(method, normalized, kind, renderer)
        # Deny the whole method BEFORE SDK execution when its compiled flow
        # requires a non-preview capability. This is deliberately conservative:
        # no partial business effects, callbacks, or looks-successful returns
        # from a blocked integration. The deny-only runtime stays installed as
        # the final boundary even if an executor reaches a port directly.
        denied = self._capability_attempt(name, method_ir)
        if denied:
            self.denied_audit.append({"method": name, "namespace": ns, "capabilities": denied,
                                       "outcome": "CAPABILITY_DENIED", "at": time.time()})
            return self._response(normalized, ns, name, {}, {}, [], {}, [],
                                  error={"code": "CAPABILITY_DENIED",
                                         "message": "Local preview denies external or host capabilities. No integration was called and this method made no state or data changes.",
                                         "details": {"method": name, "capabilities": denied, "mode": "local-preview", "simulated": False}, "retryable": False},
                                  denied_audit=True)
        mode = str(getattr(method_ir, "execution_mode", "") or "")
        if mode != "structured" or not getattr(method_ir, "structured_ir", None):
            reasons = list(getattr(method_ir, "unsupported_reasons", None) or [])
            return self._response(
                normalized, ns, name, {}, {}, [], {}, [],
                error={"code": "RUNTIME_ERROR", "message": "Method is outside the closed structured interpreter subset; Python exec fallback is disabled in preview.",
                       "details": {"method": name, "reasons": reasons[:10], "execution_mode": mode}, "retryable": False},
            )
        snapshot_id = self.routes[normalized]
        snapshot = self.snapshot_repo.get(snapshot_id)
        page_snapshot = self.page_compiler.snapshot_for(self._artifact_objects[normalized], CONTRACT_VERSION, self.runtime_mode)
        # A direct invoke without an explicit state seed starts from this
        # page's compiled initial state; an explicit seed overlays it. The
        # renderer's live state is already the full visible state, so this is
        # also the correct merge for page_action RPCs.
        state_seed = {**self._initial_state(normalized), **copy.deepcopy(state or {})}
        # Store operations are real SDK operations against the private copy.
        saved = self.store.snapshot()
        saved_data = copy.deepcopy(self.data)
        saved_files = self._snapshot_files()
        self.executor.capabilities = self._capability_runtime
        self.executor.compat_imports = False
        invocation_id = uuid.uuid4().hex
        try:
            response = self.executor.execute(
                snapshot_id,
                name,
                copy.deepcopy(args or {}),
                space_data=copy.deepcopy(self.data),
                execution_context={
                    "space_id": f"local-preview:{invocation_id}", "task_id": "",
                    "component_context_map": copy.deepcopy(component_context_map or {}),
                    "invocation_id": invocation_id, "initiator_session_id": "",
                    "page_view_snapshot": page_snapshot,
                },
                state_seed=state_seed,
                full_space_data=False,
                data_store=self.store,
                route={"path": normalized, "query": dict(query or {})},
                namespace=ns,
            )
        except Exception as exc:
            self.store.restore(saved)
            self.data = saved_data
            self._restore_files(saved_files)
            return self._response(normalized, ns, name, {}, {}, [], {}, [],
                                  error={"code": "RUNTIME_ERROR", "message": f"Preview method failed: {type(exc).__name__}", "retryable": False})
        if not response.is_success:
            self.store.restore(saved)
            self.data = saved_data
            self._restore_files(saved_files)
            err = response.structured_error
            code = str(getattr(err, "error_code", "") or getattr(err, "code", "") or "RUNTIME_ERROR")
            message = str(getattr(err, "error_message", "") or getattr(err, "message", "") or "Preview method failed")
            if code in {"CAPABILITY_UNAVAILABLE", "CAPABILITY_DENIED"}:
                code, message = "CAPABILITY_DENIED", "This local preview scenario does not provide the requested host capability. No external integration was called."
                self.denied_audit.append({"method": name, "namespace": ns, "outcome": code, "at": time.time()})
            details = getattr(err, "details", None) or {}
            if hasattr(details, "model_dump"):
                details = details.model_dump()
            return self._response(normalized, ns, name, {}, {}, [], {}, [], error={"code": code, "message": message,
                                  "retryable": bool(getattr(err, "is_retryable", False)), "details": details},
                                  invocation_id=invocation_id)
        # Commit successful self.data changes and expose the SDK's change records.
        data_changed = dict(response.space_data_patch or {})
        removed = list(response.removed_roots or [])
        if data_changed or removed:
            self.data.update(copy.deepcopy(data_changed))
            for root in removed:
                self.data.pop(root, None)
            self._data_version += 1
        self.last_data_commit = bool(data_changed or removed or response.record_changes)
        current_files = self._snapshot_files()
        self.last_files_commit = current_files != saved_files
        if self.last_files_commit:
            self.files_version += 1
        self.invocations += 1
        self._state_versions[normalized] = self._state_versions.get(normalized, 0) + 1
        return self._response(normalized, ns, name, dict(response.state_patch or {}), dict(data_changed),
                              list(response.state_removed_keys or []), {
                                  f"{c.get('collection')}/{c.get('record_id')}": c
                                  for c in (response.record_changes or [])
                              }, removed, method_return_data=response.method_return_data,
                              touched=list(response.touched_collections or []), method_engine=response.engine,
                              invocation_id=invocation_id, execution_mode=response.execution_mode)

    def _restore_files(self, snapshot: Dict[str, bytes]) -> None:
        if self._snapshot_files() == snapshot:
            return
        if self.files_root.exists():
            for path in sorted(self.files_root.rglob("*"), reverse=True):
                if path.is_file() or path.is_symlink():
                    path.unlink()
                elif path.is_dir():
                    path.rmdir()
        for rel, data in snapshot.items():
            target = self.files_root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)

    def _response(self, route: str, namespace: str, method: str, patch: Dict[str, Any], data_patch: Dict[str, Any],
                  removed_keys: List[str], fallback_records: Any, removed_roots: List[str],
                  *, method_return_data: Any = None, error: Optional[Dict[str, Any]] = None,
                  touched: Optional[List[str]] = None, method_engine: Optional[str] = None,
                  invocation_id: Optional[str] = None, execution_mode: Optional[str] = None,
                  denied_audit: bool = False) -> Dict[str, Any]:
        records = list(fallback_records.values()) if isinstance(fallback_records, dict) else []
        payload: Dict[str, Any] = {
            "isSuccess": error is None,
            "isPersisted": bool(data_patch or removed_roots or records) and error is None,
            "returnData": method_return_data if error is None else {},
            "methodReturnData": method_return_data if error is None else None,
            "statePatch": patch, "stateRemovedKeys": removed_keys,
            "spaceDataPatch": data_patch, "dataRemovedRoots": removed_roots,
            "dataPatch": data_patch,
            "recordChanges": records, "touchedCollections": list(touched or []),
            "dataVersion": self._data_version, "stateVersion": self._state_versions.get(route, 0),
            "clientActionList": [], "route": route, "namespace": namespace, "method": method,
            "invocationId": invocation_id, "executionMode": execution_mode or "structured",
            "engine": method_engine or "tree", "stale": False,
            "dataCommitted": bool(data_patch or removed_roots or records) if error is None else False,
            "filesCommitted": bool(self.last_files_commit) if error is None else False,
            "filesVersion": self.files_version,
        }
        if error is not None:
            payload["structuredError"] = error
        if denied_audit:
            payload["denied_audit"] = len(self.denied_audit)
        return payload
