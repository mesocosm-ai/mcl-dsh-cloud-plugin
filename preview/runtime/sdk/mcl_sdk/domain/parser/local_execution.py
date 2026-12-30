"""Compile-time analysis for pure view methods executed in the browser.

The browser renderer can execute a page method locally only when the compiled
flow IR is *deterministic* and touches nothing but page state.  This module
turns one page's script block into the artifact fields consumed by the browser
runtime:

``local_methods[name]``
    ``purity`` (``view`` / ``navigate`` / ``service`` / ``unknown``), the flow
    IR for local methods, declared inputs, state read/write roots and, for
    non-local methods, the reasons that kept them on the server.

``state_ownership[root]``
    ``client`` (only view methods write it), ``shared`` (view and service
    methods write it) or ``server`` (only service methods write it).  Reads and
    writes are closed transitively over page-method calls.

The analysis is deliberately conservative: anything not in the closed
whitelist below is left to the cloud runtime.  Calling another *page* method is
allowed; the browser interpreter falls back to the cloud when that call reaches
a method that is not local (for example ``open_dir_detail``'s rare
``self.load_dirs()`` error branch).
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

from ..contract.compatibility import CompatibilityProfileRegistry
from ..contract.skill import analyze_skill_flow
from .flow_ir import FLOW_IR_VERSION, RUNTIME_SELF_ATTRIBUTES, compile_flow

# Builtins the browser interpreter implements with Python-compatible semantics.
LOCAL_BUILTINS = frozenset(
    {
        "abs",
        "all",
        "any",
        "bool",
        "chr",
        "dict",
        "divmod",
        "enumerate",
        "float",
        "format",
        "int",
        "isinstance",
        "len",
        "list",
        "max",
        "min",
        "ord",
        "pow",
        "range",
        "reversed",
        "round",
        "set",
        "sorted",
        "str",
        "sum",
        "tuple",
        "zip",
    }
)

# Exception names usable in local try/except blocks.
LOCAL_EXCEPTIONS = frozenset(
    {
        "Exception",
        "ValueError",
        "TypeError",
        "KeyError",
        "IndexError",
        "RuntimeError",
        "ZeroDivisionError",
        "AttributeError",
    }
)

# Container / string methods the browser interpreter implements.  The gate is
# on the method *name*; the receiver is checked at runtime (a mismatch throws
# and the LocalInvoker falls back to the cloud).
LOCAL_METHODS = frozenset(
    {
        # dict
        "get",
        "keys",
        "values",
        "items",
        "copy",
        "setdefault",
        "pop",
        # list / tuple
        "append",
        "extend",
        "insert",
        "remove",
        "clear",
        "sort",
        "reverse",
        "count",
        "index",
        # str
        "strip",
        "lstrip",
        "rstrip",
        "split",
        "rsplit",
        "splitlines",
        "join",
        "replace",
        "lower",
        "upper",
        "startswith",
        "endswith",
        "find",
        "capitalize",
        "title",
        # set
        "add",
        "discard",
    }
)

# Methods that mutate the receiver in place.
LOCAL_MUTATING_METHODS = frozenset(
    {
        "append",
        "extend",
        "insert",
        "remove",
        "pop",
        "clear",
        "sort",
        "reverse",
        "setdefault",
        "update",
        "add",
        "discard",
    }
)

# self.<name> members that are host capabilities / server services.  Accessing
# them (or calling them) forces the method to stay on the cloud runtime.
SERVICE_SELF_ATTRS = frozenset(
    {
        "data",
        "db",
        "call",
        "execute_skill",
        "call_mcp",
        "trigger_agent_session",
        "agent_session_state",
    }
)
NAVIGATION_SELF_ATTRS = frozenset({"navigate", "back", "replace"})

# Reading a rendered component is a pure browser operation: the renderer owns
# the component tree and its live input values.  The analyzer records the
# statically known ids so the host can still send them to a service method
# (T2 minimal context) and so the browser can answer the handle locally (T1).
COMPONENT_READ_ATTR = "get_view_component"

# Names that require host capabilities (or non-deterministic modules).
CAPABILITY_NAMES = frozenset({"http", "files", "documents", "env", "tasks", "urls", "open"})

_INIT_METHOD = "init"


def _iter_nodes(value: Any) -> Iterable[Dict[str, Any]]:
    stack: List[Any] = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, list):
            stack.extend(reversed(item))
            continue
        if not isinstance(item, dict):
            continue
        if "op" in item:
            yield item
        for child in item.values():
            if isinstance(child, (dict, list)):
                stack.append(child)


class _MethodAnalysis:
    __slots__ = (
        "name",
        "inputs",
        "flow_code",
        "ir",
        "direct_status",
        "reasons",
        "reads",
        "writes",
        "calls",
        "navigates",
        "aliases",
        "local_names",
        "remote",
        "component_reads",
        "bridge_calls",
    )

    def __init__(self, name: str, inputs: Dict[str, Any], flow_code: str, ir: Optional[Dict[str, Any]]):
        self.name = name
        self.inputs = dict(inputs or {})
        self.flow_code = flow_code
        self.ir = ir
        self.direct_status = "unknown"
        self.reasons: List[Dict[str, str]] = []
        self.reads: Set[str] = set()
        self.writes: Set[str] = set()
        self.calls: Set[str] = set()
        self.navigates = False
        self.aliases: Dict[str, Set[str]] = {}
        self.local_names: Set[str] = set()
        # Remote calls that can be forwarded one by one while the method still
        # runs in the browser (`mcs.*` today).
        self.remote: Set[str] = set()
        # Component ids this method reads through `self.get_view_component(id)`.
        # Only static string ids are recorded; a dynamic id keeps the method on
        # the server because the browser cannot prove which handle is meant.
        self.component_reads: Set[str] = set()
        # Number of `mcs.*` calls seen so far. Used to tell whether a `try`
        # body contains a bridged call (see MCL-LOCAL-TRY-BRIDGE).
        self.bridge_calls = 0


class _Walker:
    """Read/write/call extraction over one method's flow IR."""

    def __init__(self, method: _MethodAnalysis, page_methods: Set[str]) -> None:
        self.m = method
        self.page_methods = page_methods

    # -- helpers ---------------------------------------------------------
    def _reason(self, code: str, message: str) -> None:
        self.m.reasons.append({"code": code, "message": message})

    def _service(self, message: str) -> None:
        if self.m.direct_status != "service":
            self.m.direct_status = "service"
        self._reason("MCL-LOCAL-SERVICE", message)

    def _bridge(self, message: str) -> None:
        """Mark a remote call the browser can forward on demand.

        A page method whose only remote work is ``mcs.*`` stays runnable in the
        browser: the call becomes one request, the rest of the body keeps
        mutating local state.  Any stronger trigger (``db``, ``ctx``, capability
        call, import) still turns the whole method into a service method, which
        keeps the sandbox-equivalence guarantee for those.
        """
        self.m.remote.add("mcs")
        self.m.bridge_calls += 1
        self._reason("MCL-LOCAL-BRIDGE", message)
        if self.m.direct_status == "local":
            self.m.direct_status = "bridge"

    def _unknown(self, message: str) -> None:
        if self.m.direct_status == "unknown":
            self._reason("MCL-LOCAL-UNKNOWN", message)

    def _self_root(self, node: Any) -> Optional[str]:
        if not isinstance(node, dict) or node.get("op") != "attr":
            return None
        owner = node.get("value")
        if not isinstance(owner, dict) or owner.get("op") != "name" or owner.get("id") != "self":
            return None
        name = str(node.get("name") or "")
        if not name or name in RUNTIME_SELF_ATTRIBUTES:
            return None
        if (
            name in self.page_methods
            or name in SERVICE_SELF_ATTRS
            or name in NAVIGATION_SELF_ATTRS
            or name == COMPONENT_READ_ATTR
        ):
            return None
        return name

    def _roots(self, node: Any, seen: Optional[Set[int]] = None) -> Set[str]:
        """State roots an expression may read through self/aliases."""
        if not isinstance(node, dict):
            return set()
        if seen is None:
            seen = set()
        ident = id(node)
        if ident in seen:
            return set()
        seen.add(ident)
        root = self._self_root(node)
        if root:
            return {root}
        if node.get("op") == "name":
            return set(self.m.aliases.get(str(node.get("id")), set()))
        found: Set[str] = set()
        for key, value in node.items():
            if key in {"line", "op"}:
                continue
            if isinstance(value, dict):
                found |= self._roots(value, seen)
            elif isinstance(value, list):
                for item in value:
                    if isinstance(item, (dict, list)):
                        found |= self._roots(item, seen)
        return found

    # -- entry -----------------------------------------------------------
    def run(self) -> None:
        ir = self.m.ir or {}
        # Names bound inside the method shadow capability names (a local
        # `tasks = []` is not the host capability `tasks`).
        for node in _iter_nodes(ir):
            op = node.get("op")
            if op == "name_target":
                self.m.local_names.add(str(node.get("id") or ""))
            elif op in {"tuple_target", "list_target"}:
                for item in node.get("items") or []:
                    if isinstance(item, dict) and item.get("op") == "name_target":
                        self.m.local_names.add(str(item.get("id") or ""))
            elif op == "lambda":
                for param in node.get("params") or []:
                    if isinstance(param, dict):
                        self.m.local_names.add(str(param.get("name") or ""))
        self.block(ir.get("body") or [])

    def block(self, statements: Any) -> None:
        for statement in statements or []:
            if isinstance(statement, dict):
                self.statement(statement)

    def statement(self, s: Dict[str, Any]) -> None:
        op = s.get("op")
        if op == "assign":
            self.expr(s.get("value"))
            targets = s.get("targets") or []
            value = s.get("value")
            value_roots = self._roots(value) if isinstance(value, dict) else set()
            for target in targets:
                self.target(target, read_current=False)
            if len(targets) == 1 and isinstance(targets[0], dict) and targets[0].get("op") == "name_target":
                name = str(targets[0].get("id"))
                if value_roots and isinstance(value, dict) and value.get("op") in {"attr", "subscript", "name"}:
                    self.m.aliases[name] = set(value_roots)
                else:
                    self.m.aliases.pop(name, None)
            return
        if op == "augassign":
            self.expr(s.get("value"))
            self.target(s.get("target"), read_current=True)
            return
        if op == "if":
            self.expr(s.get("test"))
            self.block(s.get("body"))
            self.block(s.get("orelse"))
            return
        if op == "for":
            self.expr(s.get("iter"))
            target = s.get("target")
            roots = self._roots(s.get("iter"))
            self.target(target, read_current=False)
            if isinstance(target, dict) and target.get("op") == "name_target":
                if roots:
                    self.m.aliases[str(target.get("id"))] = set(roots)
                else:
                    self.m.aliases.pop(str(target.get("id")), None)
            self.block(s.get("body"))
            self.block(s.get("orelse"))
            return
        if op == "while":
            self.expr(s.get("test"))
            self.block(s.get("body"))
            self.block(s.get("orelse"))
            return
        if op == "return":
            self.expr(s.get("value"))
            return
        if op == "expr":
            self.expr(s.get("value"))
            return
        if op == "raise":
            self.expr(s.get("exc"))
            self.expr(s.get("cause"))
            return
        if op == "try":
            bridge_calls_before = self.m.bridge_calls
            self.block(s.get("body"))
            # A `try` around `mcs.*` is legal — the browser forwards the call and
            # replays the body — but it only works while the runtime keeps
            # `PendingMcsCall` out of `except`. Flag it at compile time so a
            # runtime regression shows up as a diagnostic instead of a silently
            # skipped request. Correctness never depends on this warning.
            if self.m.bridge_calls > bridge_calls_before and s.get("handlers"):
                self._reason(
                    "MCL-LOCAL-TRY-BRIDGE",
                    "`try` 包住了 `mcs.*` 调用：本地回放依赖运行时把 PendingMcsCall 当作控制信号穿透，"
                    "SDK < 0.7.1 会把待办的上云调用当成业务异常吞掉（方法静默不执行）。",
                )
            for handler in s.get("handlers") or []:
                if isinstance(handler, dict):
                    self.expr(handler.get("type"))
                    self.block(handler.get("body"))
            self.block(s.get("orelse"))
            self.block(s.get("finalbody"))
            return
        if op == "delete":
            for target in s.get("targets") or []:
                self.target(target, read_current=False)
            return
        if op == "import":
            self._service("imports a module; imports are not local")
            return
        if op == "with":
            self._unknown("with blocks are not supported locally")
            return
        if op in {"pass", "break", "continue"}:
            return
        self._unknown(f"unsupported statement opcode {op}")

    def target(self, target: Any, *, read_current: bool) -> None:
        if not isinstance(target, dict):
            return
        op = target.get("op")
        if op == "name_target":
            return
        if op == "attr_target":
            owner = target.get("value")
            self.expr(owner)
            root = self._self_root({"op": "attr", "value": owner, "name": target.get("name")})
            if root:
                self.m.writes.add(root)
                if read_current:
                    self.m.reads.add(root)
                return
            roots = self._roots(owner)
            self.m.writes |= roots
            return
        if op == "index_target":
            self.expr(target.get("value"))
            self.expr(target.get("index"))
            roots = self._roots(target.get("value"))
            self.m.writes |= roots
            if read_current:
                self.m.reads |= roots
            return
        if op == "tuple_target":
            for item in target.get("items") or []:
                self.target(item, read_current=read_current)
            return
        self._unknown(f"unsupported assignment target {op}")

    def expr(self, node: Any) -> None:
        if not isinstance(node, dict):
            return
        op = node.get("op")
        if op == "name":
            name = str(node.get("id") or "")
            if name in CAPABILITY_NAMES and name not in self.m.local_names:
                self._service(f"uses host capability `{name}`")
            return
        if op == "attr":
            owner = node.get("value")
            name = str(node.get("name") or "")
            if isinstance(owner, dict) and owner.get("op") == "name" and owner.get("id") == "self":
                if name == COMPONENT_READ_ATTR:
                    self._component_unknown(
                        "uses self.get_view_component without a static component id"
                    )
                    return
                if name in SERVICE_SELF_ATTRS:
                    self._service(f"uses self.{name}")
                    return
                if name in NAVIGATION_SELF_ATTRS:
                    self.m.navigates = True
                    return
                if name == "route":
                    return
                if name in self.page_methods:
                    self.m.calls.add(name)
                    return
                self.m.reads.add(name)
                return
            if isinstance(owner, dict) and owner.get("op") == "name":
                owner_name = str(owner.get("id") or "")
                if owner_name in {"mcs", "db", "ctx"} or (
                    owner_name in CAPABILITY_NAMES and owner_name not in self.m.local_names
                ):
                    self._service(f"uses {owner_name}.{name}")
                    return
            self.expr(owner)
            return
        if op == "call":
            self.call(node)
            return
        if op == "lambda":
            for param in node.get("params") or []:
                if isinstance(param, dict):
                    self.expr(param.get("default"))
            self.expr(node.get("body"))
            return
        if op == "comprehension":
            for clause in node.get("clauses") or []:
                if not isinstance(clause, dict):
                    continue
                self.expr(clause.get("iter"))
                self.target(clause.get("target"), read_current=False)
                for condition in clause.get("ifs") or []:
                    self.expr(condition)
            self.expr(node.get("key"))
            self.expr(node.get("value"))
            return
        if op == "set":
            self._unknown("set literals are not supported locally")
            return
        for key, value in node.items():
            if key in {"line", "op"}:
                continue
            if isinstance(value, dict):
                self.expr(value)
            elif isinstance(value, list):
                for item in value:
                    if isinstance(item, (dict, list)):
                        self.expr(item)

    def call(self, node: Dict[str, Any]) -> None:
        func = node.get("func") or {}
        for argument in node.get("args") or []:
            if isinstance(argument, dict) and argument.get("op") == "starred":
                self.expr(argument.get("value"))
            else:
                self.expr(argument)
        for keyword in node.get("kwargs") or []:
            if isinstance(keyword, dict):
                self.expr(keyword.get("value"))

        if not isinstance(func, dict):
            self._unknown("call target is not statically resolvable")
            return
        op = func.get("op")
        if op == "name":
            name = str(func.get("id") or "")
            if name in LOCAL_BUILTINS or name in LOCAL_EXCEPTIONS:
                return
            if name in CAPABILITY_NAMES:
                self._service(f"calls host capability `{name}`")
                return
            self._unknown(f"calls non-whitelisted builtin `{name}`")
            return
        if op != "attr":
            self._unknown("dynamic call target")
            return
        name = str(func.get("name") or "")
        owner = func.get("value")
        owner_name = str(owner.get("id") or "") if isinstance(owner, dict) and owner.get("op") == "name" else ""
        if owner_name == "self":
            if name == COMPONENT_READ_ATTR:
                self.component_read(node)
                return
            if name in SERVICE_SELF_ATTRS:
                self._service(f"calls self.{name}")
                return
            if name in NAVIGATION_SELF_ATTRS:
                self.m.navigates = True
                return
            if name in self.page_methods:
                self.m.calls.add(name)
                return
            # self.<state root>.<method>(...)
            self.expr(owner)
            root = self._self_root(owner)
            roots = {root} if root else self._roots(owner)
            if name not in LOCAL_METHODS:
                self._unknown(f"calls non-whitelisted method `{name}` on page state")
                return
            if name in LOCAL_MUTATING_METHODS:
                self.m.writes |= roots
            return
        if owner_name == "mcs":
            self._bridge(f"calls mcs.{name}")
            return
        if owner_name in {"mcs", "db", "ctx"} or (
            owner_name in CAPABILITY_NAMES and owner_name not in self.m.local_names
        ):
            self._service(f"calls {owner_name}.{name}")
            return
        self.expr(owner)
        if name not in LOCAL_METHODS:
            self._unknown(f"calls non-whitelisted method `{name}`")
            return
        if name in LOCAL_MUTATING_METHODS:
            self.m.writes |= self._roots(owner)

    def component_read(self, node: Dict[str, Any]) -> None:
        """Record a static ``self.get_view_component("<id>")`` read.

        The browser owns the component tree and the live input values, so the
        read itself needs no request.  Only a string literal is safe: a dynamic
        id would make the recorded ``component_reads`` a guess and a service
        method could then receive a different component than the one the page
        actually rendered.
        """
        if node.get("kwargs"):
            self._component_unknown("get_view_component accepts a positional component id only")
            return
        args = node.get("args") or []
        if len(args) != 1:
            self._component_unknown("get_view_component needs exactly one component id")
            return
        argument = args[0]
        if not isinstance(argument, dict) or argument.get("op") != "const":
            self._component_unknown("get_view_component id is not a static string literal")
            return
        component_id = argument.get("value")
        if not isinstance(component_id, str) or not component_id.strip():
            self._component_unknown("get_view_component id is not a static string literal")
            return
        self.m.component_reads.add(component_id.strip())

    def _component_unknown(self, message: str) -> None:
        """Demote to ``unknown``: the id is not statically resolvable."""
        if self.m.direct_status in {"local", "bridge"}:
            self.m.direct_status = "unknown"
        self._reason("MCL-LOCAL-UNKNOWN", message)


def _analyze_method(name: str, script_method: Any, profile_name: str, page_methods: Set[str]) -> _MethodAnalysis:
    inputs = script_method.metadata.get("input", {}) or {}
    profile = CompatibilityProfileRegistry.get_profile(profile_name or "strict")
    try:
        normalized = analyze_skill_flow(script_method.flowCode, profile, "MCL").normalized_code
    except Exception:  # noqa: BLE001 - malformed scripts are not local
        normalized = script_method.flowCode or "pass"
    result = compile_flow(normalized, inputs=inputs)
    method = _MethodAnalysis(name, inputs, normalized, result.ir)
    if not result.supported or result.ir is None:
        method.direct_status = "unknown"
        method.reasons = [
            {"code": str(reason.get("code") or "MCL-LOCAL-UNKNOWN"), "message": str(reason.get("message") or "")}
            for reason in result.reasons
        ] or [{"code": "MCL-LOCAL-UNKNOWN", "message": "flow IR is unavailable"}]
        return method

    method.direct_status = "local"
    walker = _Walker(method, page_methods)
    walker.run()
    if method.direct_status in {"local", "bridge"} and any(
        reason.get("code") == "MCL-LOCAL-SERVICE" for reason in method.reasons
    ):
        method.direct_status = "service"

    if name == _INIT_METHOD:
        method.direct_status = "service"
        method.reasons.append(
            {"code": "MCL-LOCAL-INIT", "message": "page init always runs on the server"}
        )
    return method


def analyze_local_methods(
    script_ast: Any,
    *,
    profile_name: str = "strict",
    state_keys: Iterable[str] = (),
) -> Tuple[int, Dict[str, Any], Dict[str, str]]:
    """Analyze a parsed script block.

    Returns ``(flow_ir_version, local_methods, state_ownership)`` ready to be
    placed on :class:`~mcl_sdk.application.compiler.page_compiler.PageArtifact`.
    """

    script_methods = getattr(script_ast, "methods", None) or {}
    if not script_methods:
        return 0, {}, {}

    page_methods = set(script_methods.keys())
    analyses: Dict[str, _MethodAnalysis] = {}
    for name, script_method in script_methods.items():
        analyses[name] = _analyze_method(name, script_method, profile_name, page_methods)

    # Transitive closure over page-method calls.  Reads/writes/navigation flow
    # from callees to callers.
    changed = True
    while changed:
        changed = False
        for method in analyses.values():
            for callee_name in list(method.calls):
                callee = analyses.get(callee_name)
                if callee is None:
                    continue
                if not callee.reads <= method.reads:
                    method.reads |= callee.reads
                    changed = True
                if not callee.writes <= method.writes:
                    method.writes |= callee.writes
                    changed = True
                if callee.navigates and not method.navigates:
                    method.navigates = True
                    changed = True
                if not callee.calls <= method.calls:
                    method.calls |= callee.calls
                    changed = True
                if not callee.component_reads <= method.component_reads:
                    method.component_reads |= callee.component_reads
                    changed = True
                if callee.remote and not callee.remote <= method.remote:
                    method.remote |= callee.remote
                    changed = True

    # A local candidate that calls a page method which is not local cannot be
    # reproduced in the browser.  Demote it conservatively: service callees
    # make it a service method, anything else stays unknown with a reason.
    changed = True
    while changed:
        changed = False
        for name, method in analyses.items():
            if method.direct_status != "local":
                continue
            blocked = sorted(
                callee for callee in method.calls
                if callee in analyses and analyses[callee].direct_status != "local"
            )
            if not blocked:
                continue
            # A caller whose only non-local callees are themselves bridgeable can
            # be bridged too: the nested call resolves through the same replay
            # memo instead of forcing the caller onto the server.
            bridge_only = [
                callee for callee in blocked if analyses[callee].direct_status == "bridge"
            ]
            hard_blocked = [callee for callee in blocked if callee not in bridge_only]
            if bridge_only and not hard_blocked:
                merged = set(method.remote)
                for callee in bridge_only:
                    merged |= analyses[callee].remote
                if merged != method.remote:
                    method.remote = merged
                    changed = True
                if method.direct_status == "local":
                    method.direct_status = "bridge"
                    changed = True
                continue
            blocked = hard_blocked
            if not blocked:
                continue
            unknown_callee = any(analyses[callee].direct_status == "unknown" for callee in blocked)
            method.direct_status = "unknown" if unknown_callee else "service"
            for callee in blocked:
                method.reasons.append(
                    {
                        "code": "MCL-LOCAL-UNKNOWN" if unknown_callee else "MCL-LOCAL-SERVICE",
                        "message": f"calls page method `{callee}` which is not local",
                    }
                )
            changed = True

    local_methods: Dict[str, Any] = {}
    for name, method in analyses.items():
        is_local = method.direct_status == "local"
        purity = "view" if is_local else method.direct_status
        if is_local and method.navigates:
            purity = "navigate"
        record: Dict[str, Any] = {
            "purity": purity,
            "inputs": dict(method.inputs),
            "reads": sorted(method.reads),
            "writes": sorted(method.writes),
        }
        if method.component_reads:
            # Hosts send exactly these ids when a *service* method still needs
            # `get_view_component`; a local method answers them from the
            # rendered tree and uploads nothing.
            record["component_reads"] = sorted(method.component_reads)
        if method.remote:
            # Declared, not yet executed: the browser-side bridge lands next; the
            # marker is what lets a host/ship-gate see the blast radius.
            record["remote"] = sorted(method.remote)
        if method.direct_status in {"local", "bridge"} and method.ir is not None:
            record["ir"] = method.ir
        if method.reasons:
            seen: Set[Tuple[str, str]] = set()
            reasons: List[Dict[str, str]] = []
            for reason in method.reasons:
                key = (str(reason.get("code")), str(reason.get("message")))
                if key not in seen:
                    seen.add(key)
                    reasons.append({"code": key[0], "message": key[1]})
            record["reasons"] = reasons
        local_methods[name] = record

    # Bridge methods run their body in the browser too: only the forwarded
    # `mcs.*` call leaves. Their writes are therefore local writes for
    # ownership purposes (a service read still promotes the root to `shared`).
    local_names = [
        name for name, method in analyses.items() if method.direct_status in {"local", "bridge"}
    ]
    all_roots: Set[str] = {str(key) for key in state_keys}
    for method in analyses.values():
        all_roots |= method.reads | method.writes
    local_writes: Set[str] = set()
    service_writes: Set[str] = set()
    service_reads: Set[str] = set()
    for name in local_names:
        local_writes |= analyses[name].writes
    for name, method in analyses.items():
        if name in local_names:
            continue
        service_writes |= method.writes
        # A root a service method reads must reach the server even when only a
        # local view method writes it: otherwise filtering `client` roots out of
        # the upload would silently feed the service method a stale default.
        service_reads |= method.reads

    ownership: Dict[str, str] = {}
    for root in sorted(all_roots):
        in_local = root in local_writes
        in_service = root in service_writes
        if in_local and in_service:
            ownership[root] = "shared"
        elif in_service:
            ownership[root] = "server"
        elif in_local and root in service_reads:
            ownership[root] = "shared"
        else:
            ownership[root] = "client"

    return FLOW_IR_VERSION, local_methods, ownership


def summarize_local_methods(local_methods: Dict[str, Any]) -> Dict[str, Any]:
    """Coverage summary used by hosts, diagnostics and tests."""

    counts: Dict[str, int] = {"view": 0, "navigate": 0, "bridge": 0, "service": 0, "unknown": 0}
    unknown_reasons: Dict[str, List[Dict[str, str]]] = {}
    for name, record in (local_methods or {}).items():
        purity = str(record.get("purity") or "unknown")
        counts[purity] = counts.get(purity, 0) + 1
        if purity in {"service", "unknown"}:
            unknown_reasons[name] = list(record.get("reasons") or [])
    total = sum(counts.values())
    local_total = counts.get("view", 0) + counts.get("navigate", 0)
    # `bridge` methods run their body in the browser and forward only the
    # `mcs.*` calls, so they count as "handled without a full server run".
    browser_total = local_total + counts.get("bridge", 0)
    return {
        "total": total,
        "local": local_total,
        "browser": browser_total,
        "view": counts.get("view", 0),
        "navigate": counts.get("navigate", 0),
        "bridge": counts.get("bridge", 0),
        "service": counts.get("service", 0),
        "unknown": counts.get("unknown", 0),
        "ratio": (local_total / total) if total else 0.0,
        "browser_ratio": (browser_total / total) if total else 0.0,
        "reasons": unknown_reasons,
    }


# Warnings the host shows next to a compiled page but that never change purity.
# `MCL-LOCAL-TRY-BRIDGE` is the only one today: see `_Walker.statement("try")`.
LOCAL_WARNING_CODES = frozenset({"MCL-LOCAL-TRY-BRIDGE"})


def local_execution_diagnostics(
    local_methods: Dict[str, Any],
    source_path: str = "",
) -> List[Dict[str, Any]]:
    """Project local-execution analysis warnings into compile diagnostics.

    These are warnings, never errors: the method still runs (locally in the
    browser when it is `view`/`navigate`/`bridge`), and a host may ignore them.
    They exist so a runtime regression is visible in the compile output instead
    of only as a dead button in the panel.
    """
    diagnostics: List[Dict[str, Any]] = []
    for name, record in (local_methods or {}).items():
        for reason in record.get("reasons") or []:
            code = str(reason.get("code") or "")
            if code not in LOCAL_WARNING_CODES:
                continue
            diagnostics.append(
                {
                    "severity": "Warning",
                    "code": code,
                    "message": f"{name}: {reason.get('message') or ''}".rstrip(),
                    "path": source_path,
                }
            )
    return diagnostics
