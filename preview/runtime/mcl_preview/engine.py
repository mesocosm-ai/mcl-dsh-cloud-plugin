"""Preview session engine: serial actions, immutable evidence, bounded lifetime.

The engine never runs real Space services. Each live instance owns its private
SDK host, browser, files root and action queue. Evidence is content-addressed
and independent of the live runtime so expiry cannot invalidate stable PNGs.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import re
import secrets
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import parse_qsl, urlsplit

from .browser import ChromiumSession, chrome_binary, chrome_version, sys_platform
from .errors import PreviewError
from .page_observer import RefBook, build_model, clip_text, computed_styles, public_structure, public_structure_from_nodes, raw_dom, resolve_live_target, round_live_target
from .sdk_host import CONTRACT_VERSION, RENDERER_VERSION, SDK_VERSION, SdkPreviewHost, sha256_json

DEFAULT_IDLE_SECONDS = 1800
MIN_IDLE_SECONDS = 60
MAX_IDLE_SECONDS = 3600
DEFAULT_EVIDENCE_SECONDS = 48 * 3600
MAX_EVIDENCE_BYTES = 64 * 1024 * 1024
MAX_EVIDENCE_ITEMS = 160
MAX_ACTIVE = 2
DEFAULT_VIEWPORT = {"width": 1440, "height": 900}
UI_METHODS = {"click", "type", "select", "press", "hover", "focus", "scroll", "navigate", "setViewport", "back", "closeDialog", "forward", "reload", "runPoll", "dismissDialog"}
ASSET_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
    ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav",
}


def _now() -> float:
    return time.time()


def _iso(ts: Optional[float] = None) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts if ts is not None else _now()))


def _int_in_range(value: Any, default: int, low: int, high: int, name: str) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value:
        raise PreviewError("INVALID_ARGS", f"{name} must be an integer between {low} and {high}.")
    result = int(value)
    if result < low or result > high:
        raise PreviewError("INVALID_ARGS", f"{name} must be between {low} and {high}.")
    return result


def _viewport(raw: Any) -> Dict[str, int]:
    if raw is None:
        return dict(DEFAULT_VIEWPORT)
    if not isinstance(raw, dict):
        raise PreviewError("INVALID_ARGS", "viewport must be an object with width and height in CSS pixels.")
    return {"width": _int_in_range(raw.get("width"), 1440, 240, 3840, "viewport.width"),
            "height": _int_in_range(raw.get("height"), 900, 240, 2160, "viewport.height")}


def _query(raw: Any) -> Dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict) or len(raw) > 30:
        raise PreviewError("INVALID_ARGS", "query must be a flat object of up to 30 string values.")
    result: Dict[str, str] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not key or len(key) > 80 or not isinstance(value, str) or len(value) > 500:
            raise PreviewError("INVALID_ARGS", "query keys and values must be bounded strings.")
        result[key] = value
    return result


def _route(raw: Any, routes: List[str]) -> str:
    value = str(raw or "/").strip()
    if not value.startswith("/") or value.startswith("//") or "?" in value or "#" in value or "\\" in value or any(ord(ch) < 32 for ch in value):
        raise PreviewError("ROUTE_NOT_FOUND", "Only an explicit compiled preview route is allowed.", details={"routes": routes})
    value = value.rstrip("/") or "/"
    if value not in routes:
        raise PreviewError("ROUTE_NOT_FOUND", f"No compiled page at {value}.", details={"routes": routes})
    return value


def _file_sha(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _tree_manifest(root: Path, *, ignore: Tuple[str, ...] = ()) -> Dict[str, str]:
    result: Dict[str, str] = {}
    if not root.is_dir():
        return result
    for path in sorted(root.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if any(rel == prefix or rel.startswith(prefix.rstrip("/") + "/") for prefix in ignore):
            continue
        result[rel] = _file_sha(path)
    return result


def _manifest_digest(manifest: Dict[str, str]) -> str:
    return sha256_json(manifest)


def _read_workspace(root: str, limit_bytes: int = 12_000_000) -> Tuple[Dict[str, str], Dict[str, str]]:
    """Read the named draft tree once, without following links or running code."""
    base = Path(root).expanduser().resolve(strict=True)
    if not base.is_dir():
        raise PreviewError("INVALID_SOURCE", "source.root must be a Space workspace directory.")
    sources: Dict[str, str] = {}
    hashes: Dict[str, str] = {}
    total = 0
    allowed = re.compile(r"^(?:SPACE\.md|main\.mcs|main\.mcl|sub_pages/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.mcl)$")
    for path in sorted(base.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        rel = path.relative_to(base).as_posix()
        if not allowed.fullmatch(rel):
            continue
        real = path.resolve(strict=True)
        if not real.is_relative_to(base):
            continue
        raw = real.read_bytes()
        total += len(raw)
        if total > limit_bytes:
            raise PreviewError("INVALID_SOURCE", "Draft source exceeds the configured byte budget.")
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise PreviewError("INVALID_SOURCE", f"Source {rel} is not UTF-8 text.") from exc
        sources[rel] = text
        hashes[rel] = hashlib.sha256(raw).hexdigest()
    if "main.mcl" not in sources:
        raise PreviewError("INVALID_SOURCE", "The source workspace needs main.mcl.", details={"root": str(base)})
    return sources, hashes


def _read_snapshot(root: str, limit_bytes: int = 24_000_000) -> Tuple[Dict[str, str], Dict[str, Any], Dict[str, Any], Dict[str, str]]:
    """Read an explicitly authorized portable snapshot; never a DB/profile."""
    base = Path(root).expanduser().resolve(strict=True)
    manifest_path = base / "snapshot.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise PreviewError("INVALID_SOURCE", "A snapshot directory needs snapshot.json, sources/, optional data.json and assets/.")
    if manifest_path.stat().st_size > 2_000_000:
        raise PreviewError("INVALID_SOURCE", "Snapshot manifest exceeds its byte budget.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1:
        raise PreviewError("INVALID_SOURCE", "Unsupported snapshot manifest schema.")
    if manifest.get("containsCredentials") is True or manifest.get("containsProductionDatabase") is True:
        raise PreviewError("INVALID_SOURCE", "Snapshots containing credentials or production database files are refused.")
    source_root = base / "sources"
    files = manifest.get("sources")
    if not isinstance(files, dict) or "main.mcl" not in files:
        raise PreviewError("INVALID_SOURCE", "Snapshot manifest needs a sources map containing main.mcl.")
    sources: Dict[str, str] = {}
    hashes: Dict[str, str] = {}
    total = 0
    for rel, expected in files.items():
        if not isinstance(rel, str) or not re.fullmatch(r"(?:SPACE\.md|main\.mcs|main\.mcl|sub_pages/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.mcl)", rel):
            raise PreviewError("INVALID_SOURCE", f"Snapshot source path is not allowed: {rel}")
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise PreviewError("INVALID_SOURCE", "Snapshot source hashes must be SHA-256.")
        path = (source_root / rel).resolve(strict=True)
        if not path.is_relative_to(source_root.resolve()) or not path.is_file() or path.is_symlink():
            raise PreviewError("INVALID_SOURCE", f"Snapshot source is outside the snapshot sources directory: {rel}")
        raw = path.read_bytes()
        total += len(raw)
        if total > limit_bytes:
            raise PreviewError("INVALID_SOURCE", "Snapshot source exceeds its byte budget.")
        if hashlib.sha256(raw).hexdigest() != expected:
            raise PreviewError("PREVIEW_VERSION_MISMATCH", f"Snapshot source hash mismatch: {rel}")
        sources[rel] = raw.decode("utf-8")
        hashes[rel] = expected
    data: Dict[str, Any] = {}
    data_path = base / "data.json"
    if data_path.is_file() and not data_path.is_symlink():
        if data_path.stat().st_size > 16_000_000:
            raise PreviewError("INVALID_SOURCE", "Snapshot logical data exceeds its byte budget.")
        payload = json.loads(data_path.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            raise PreviewError("INVALID_SOURCE", "Snapshot data.json must be an object.")
        data = payload.get("data", {}) if isinstance(payload.get("data"), dict) else payload
        collections = payload.get("collections", {}) if isinstance(payload.get("collections"), dict) else {}
    else:
        collections = {}
    assets = manifest.get("assets", {})
    if not isinstance(assets, dict):
        raise PreviewError("INVALID_SOURCE", "Snapshot assets must be a map.")
    return sources, data, collections, {"hashes": hashes, "assets": assets, "manifest": manifest}


class PreviewInstance:
    """A single live preview. All public operations enter through the Runner lock."""
    def __init__(self, *, preview_id: str, runner: "PreviewRunner", spec: Dict[str, Any], admitted_at: float, idle_timeout: int) -> None:
        self.id = preview_id
        self.runner = runner
        self.spec = spec
        self.admitted_at = admitted_at
        self.deadline = admitted_at + idle_timeout
        self.idle_timeout = idle_timeout
        self.last_activity = admitted_at
        self.state = "starting"
        self.end_reason: Optional[str] = None
        self.ended_at: Optional[float] = None
        self.revision = ""
        self.revision_digest = ""
        self.route = "/"
        self.query: Dict[str, str] = {}
        self.seq = 0
        self.observations: Dict[int, Dict[str, Any]] = {}
        self.observation_order: List[int] = []
        self.refs = RefBook()
        self.sdk: Optional[SdkPreviewHost] = None
        self.browser: Optional[ChromiumSession] = None
        self.root: Optional[Path] = None
        self.idempotent: Dict[str, Dict[str, Any]] = {}
        self.idempotent_order: List[str] = []
        self.in_flight: Optional[Dict[str, Any]] = None
        self.actions: List[Dict[str, Any]] = []
        self.cleanup: Dict[str, Any] = {"browser": None, "sdk": None, "files": None, "error": None}
        self.cleanup_attempts = 0
        self.generation = secrets.token_hex(8)
        self.browser_epoch = 0
        self.access_token = secrets.token_urlsafe(32)
        self.started = False

    @property
    def active(self) -> bool:
        return self.state in {"ready", "starting"} and self.end_reason is None

    def info(self) -> Dict[str, Any]:
        return {
            "previewId": self.id, "state": self.state, "execution": "local-preview", "revision": self.revision,
            "revisionDigest": self.revision_digest, "route": self.route, "query": dict(self.query),
            "lastSeq": self.seq, "generation": self.generation,
            "admittedAt": _iso(self.admitted_at), "lastActivityAt": _iso(self.last_activity),
            "deadlineAt": _iso(self.deadline), "idleTimeoutSec": self.idle_timeout,
            "endedAt": _iso(self.ended_at) if self.ended_at else None, "endReason": self.end_reason,
            "runtime": self.sdk.runtime_info() if self.sdk is not None else self.spec.get("runtime"),
            "scene": self.spec.get("scene"), "source": self.spec.get("source_label"), "appearance": self.spec.get("appearance"),
            "dataVersion": self.sdk._data_version if self.sdk is not None else self.spec.get("dataVersion", 1),
            "filesVersion": self.sdk.files_version if self.sdk is not None else 0,
            "cleanup": self.cleanup, "cleanupAttempts": self.cleanup_attempts,
            "browser": self.browser.version if self.browser is not None else self.spec.get("browserVersion"),
            "profile": self.spec.get("profile"), "polling": self.spec.get("poll_polling", False),
        }

    def require_live(self) -> None:
        if not self.active:
            raise PreviewError("PREVIEW_EXPIRED", f"Preview {self.id} is {self.state}; open a new preview with the same revision to recover.", details={"previewId": self.id, "state": self.state, "reason": self.end_reason, "endedAt": _iso(self.ended_at) if self.ended_at else None})

    def touch(self, now: Optional[float] = None) -> None:
        self.last_activity = now if now is not None else self.runner.clock()
        self.deadline = self.last_activity + self.idle_timeout

    def record_action(self, method: str, surface: str, outcome: str, **extra: Any) -> None:
        self.actions.append({"at": _iso(), "method": method, "surface": surface, "outcome": outcome, **extra})
        if len(self.actions) > 100:
            self.actions.pop(0)


class PreviewRunner:
    """Local-only preview manager. No network listener or public endpoint."""
    def __init__(self, *, state_dir: str, sdk_root: str, data_root: str, workspace_root: str = "", capsule_dir: str = "", chrome_path: str = "", idle_timeout: int = DEFAULT_IDLE_SECONDS, evidence_ttl: int = DEFAULT_EVIDENCE_SECONDS, max_active: int = 1, poll_polling: bool = False, clock: Optional[Callable[[], float]] = None, tool_timeout_ms: int = 15_000) -> None:
        self.clock = clock or _now
        self.data_root = Path(data_root).expanduser().resolve()
        self.state_dir = Path(state_dir).expanduser().resolve()
        self.workspace_root = Path(workspace_root).expanduser().resolve() if workspace_root else None
        self.sdk_root = str(Path(sdk_root).expanduser().resolve())
        self.capsule_dir = Path(capsule_dir).expanduser().resolve() if capsule_dir else Path(__file__).resolve().parents[2] / "host"
        self.chrome_path = chrome_path
        self.idle_timeout = _int_in_range(idle_timeout, DEFAULT_IDLE_SECONDS, MIN_IDLE_SECONDS, MAX_IDLE_SECONDS, "idleTimeoutSec")
        self.evidence_ttl = _int_in_range(evidence_ttl, DEFAULT_EVIDENCE_SECONDS, 60, 7 * 24 * 3600, "evidenceTtlSec")
        self.max_active = _int_in_range(max_active, 1, 1, 8, "maxActive")
        self.poll_polling = bool(poll_polling)
        self.tool_timeout_ms = _int_in_range(tool_timeout_ms, 15_000, 500, 120_000, "toolTimeoutMs")
        self._lock = threading.RLock()
        self._instances: Dict[str, PreviewInstance] = {}
        self._history: Dict[str, PreviewInstance] = {}
        self._evidence: Dict[str, Dict[str, Any]] = {}
        self._last_sweep = 0.0
        self._diagnostics: List[Dict[str, Any]] = []
        self._ensure_private(self.state_dir)
        self._ensure_private(self.data_root)
        self._ensure_private(self.state_dir / "evidence")
        self._ensure_private(self.state_dir / "live")
        self._load_evidence()
        self.orphans = self._sweep_orphans()
        self._evidence_sweep()

    @staticmethod
    def _ensure_private(path: Path) -> None:
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        if os.name != "nt":
            try:
                os.chmod(path, 0o700)
            except OSError:
                pass

    def _load_evidence(self) -> None:
        index = self.state_dir / "evidence" / "index.json"
        if not index.is_file():
            return
        try:
            rows = json.loads(index.read_text(encoding="utf-8"))
            if isinstance(rows, dict):
                self._evidence = {k: v for k, v in rows.items() if isinstance(v, dict)}
        except Exception:
            self._evidence = {}

    def _persist_evidence(self) -> None:
        index = self.state_dir / "evidence" / "index.json"
        tmp = index.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._evidence, ensure_ascii=False, separators=(",", ":"), default=str), encoding="utf-8")
        os.replace(tmp, index)

    def _evidence_sweep(self) -> None:
        now = self.clock()
        changed = False
        for eid in list(self._evidence):
            entry = self._evidence[eid]
            if float(entry.get("expiresAtTs", 0)) <= now:
                self._delete_evidence(eid)
                changed = True
        if changed:
            self._persist_evidence()

    def _delete_evidence(self, eid: str) -> None:
        entry = self._evidence.pop(eid, None)
        if not entry:
            return
        path = entry.get("path")
        if isinstance(path, str):
            candidate = Path(path).resolve()
            if candidate.is_relative_to((self.state_dir / "evidence").resolve()):
                try:
                    candidate.unlink()
                except OSError:
                    pass

    def _sweep_orphans(self) -> List[Dict[str, Any]]:
        """Clean only previews this Runner owns, identified by an instance record."""
        cleaned: List[Dict[str, Any]] = []
        live = self.state_dir / "live"
        for record in sorted(live.glob("*.json")):
            try:
                data = json.loads(record.read_text(encoding="utf-8"))
                pid = int(data.get("pid", 0))
                root = Path(str(data.get("root", ""))).resolve()
                if pid and pid != os.getpid() and data.get("runnerPid") == pid:
                    # Previous Runner process is gone; kill only its recorded
                    # browser process group, never an arbitrary pid.
                    if os.name != "nt":
                        try:
                            os.killpg(pid, 15)
                        except (ProcessLookupError, PermissionError, OSError):
                            pass
                    else:
                        import subprocess
                        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
                if root.is_relative_to(self.state_dir / "live") and root.exists() and root != self.state_dir / "live":
                    shutil.rmtree(root, ignore_errors=False)
                    cleaned.append({"previewId": data.get("previewId"), "rootRemoved": not root.exists()})
                elif root == self.state_dir / "live":
                    raise ValueError("refusing broad root")
                record.unlink(missing_ok=True)
            except Exception as exc:
                self._diagnostics.append({"at": _iso(), "kind": "orphan-cleanup", "error": type(exc).__name__})
        return cleaned

    def _evidence_dir(self) -> Path:
        return self.state_dir / "evidence"

    def _store_evidence(self, *, preview_id: str, revision: str, kind: str, data: bytes, mime: str, meta: Dict[str, Any]) -> Dict[str, Any]:
        now = self.clock()
        self._evidence_sweep()
        total = sum(int(v.get("bytes", 0)) for v in self._evidence.values())
        while self._evidence and (len(self._evidence) >= MAX_EVIDENCE_ITEMS or total + len(data) > MAX_EVIDENCE_BYTES):
            oldest = min(self._evidence, key=lambda key: float(self._evidence[key].get("createdAtTs", 0)))
            total -= int(self._evidence[oldest].get("bytes", 0))
            self._delete_evidence(oldest)
        digest = hashlib.sha256(data).hexdigest()
        eid = "ev_" + digest[:20]
        ext = ".png" if mime == "image/png" else ".json"
        path = self._evidence_dir() / f"{eid}{ext}"
        if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            tmp = path.with_suffix(".tmp")
            tmp.write_bytes(data)
            os.replace(tmp, path)
            if os.name != "nt":
                try:
                    os.chmod(path, 0o600)
                except OSError:
                    pass
        entry = {"artifactId": eid, "kind": kind, "mime": mime, "bytes": len(data), "sha256": digest, "path": str(path), "previewId": preview_id, "revision": revision, "createdAtTs": now, "expiresAtTs": now + self.evidence_ttl, "meta": meta}
        self._evidence[eid] = entry
        self._persist_evidence()
        return self._public_artifact(entry)

    @staticmethod
    def _public_artifact(entry: Dict[str, Any]) -> Dict[str, Any]:
        return {"artifactId": entry["artifactId"], "kind": entry["kind"], "mime": entry["mime"], "bytes": entry["bytes"], "sha256": entry["sha256"], "path": entry["path"], "previewId": entry["previewId"], "revision": entry["revision"], "createdAt": _iso(entry["createdAtTs"]), "expiresAt": _iso(entry["expiresAtTs"])}

    def _artifact(self, artifact_id: str) -> Dict[str, Any]:
        self._evidence_sweep()
        entry = self._evidence.get(artifact_id)
        if not entry or not Path(entry.get("path", "")).is_file():
            raise PreviewError("ARTIFACT_EXPIRED", "The retained preview artifact does not exist or its retention period ended.")
        return entry

    def _read_artifact(self, artifact_id: str) -> Tuple[Dict[str, Any], bytes]:
        entry = self._artifact(artifact_id)
        data = Path(entry["path"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != entry.get("sha256"):
            raise PreviewError("ARTIFACT_CORRUPT", "The retained preview artifact failed its integrity check.")
        return entry, data

    def _release_live(self, instance: PreviewInstance, reason: str, *, allow_started: bool = True) -> None:
        if instance.state == "closed" or instance.state == "expired":
            return
        instance.state = "expired" if reason in {"idle", "ttl", "runner-shutdown", "orphan"} else "closed"
        instance.end_reason = reason
        instance.ended_at = self.clock()
        instance.refs.begin("")
        instance.idempotent.clear()
        instance.idempotent_order.clear()
        instance.access_token = ""
        # Revocation happens before cleanup; no late SDK request can be accepted.
        sdk = instance.sdk
        browser = instance.browser
        instance.sdk = None
        instance.browser = None
        errors: List[str] = []
        if browser is not None:
            try:
                outcome = browser.release()
                instance.cleanup["browser"] = outcome
                if outcome.get("error"):
                    errors.append(str(outcome["error"]))
            except Exception as exc:
                errors.append(f"browser:{type(exc).__name__}")
                instance.cleanup["browser"] = {"released": False, "error": type(exc).__name__}
        if sdk is not None:
            try:
                sdk.reset_private_state()
                sdk.executor.memory_state.clear()
                sdk.executor._compile_cache.clear()
                sdk.executor._flow_program_cache.clear()
                sdk.executor._view_registry_cache.clear()
                sdk.snapshot_repo._snapshots.clear()
                sdk.page_compiler.cache.clear()
                sdk.page_compiler._snapshots.clear()
                sdk._artifact_objects.clear()
                sdk.pages.clear()
                sdk.routes.clear()
                sdk.methods.clear()
                sdk.data.clear()
                sdk.store.restore({})
                sdk._capability_runtime = None
                sdk._files_port = None
                sdk.executor.capabilities = None
                # Remove private files after clearing SDK references.
                if sdk.files_root.exists():
                    shutil.rmtree(sdk.files_root, ignore_errors=False)
                instance.cleanup["sdk"] = {"released": True}
            except Exception as exc:
                errors.append(f"sdk:{type(exc).__name__}")
                instance.cleanup["sdk"] = {"released": False, "error": type(exc).__name__}
        root = instance.root
        if root is not None and root.is_relative_to(self.state_dir / "live") and root != self.state_dir / "live":
            for _ in range(8):
                try:
                    if root.exists():
                        shutil.rmtree(root, ignore_errors=False)
                    break
                except OSError:
                    time.sleep(0.04)
            instance.cleanup["files"] = {"released": not root.exists()}
            if root.exists():
                errors.append("files-cleanup-failed")
        instance.cleanup["error"] = "; ".join(errors) if errors else None
        instance.cleanup_attempts += 1
        try:
            (self.state_dir / "live" / f"{instance.id}.json").unlink(missing_ok=True)
        except OSError:
            pass
        self._history[instance.id] = instance
        while len(self._history) > 64:
            oldest = next(iter(self._history))
            self._history.pop(oldest, None)

    def _retry_cleanup(self, instance: PreviewInstance) -> None:
        if instance.cleanup.get("error"):
            root = instance.root
            if root is not None and root.is_relative_to(self.state_dir / "live") and root.exists():
                try:
                    shutil.rmtree(root, ignore_errors=False)
                    instance.cleanup["files"] = {"released": not root.exists()}
                    instance.cleanup["error"] = None if not root.exists() else instance.cleanup.get("error")
                    instance.cleanup_attempts += 1
                except OSError:
                    pass

    def sweep(self, *, force: bool = False) -> List[Dict[str, Any]]:
        now = self.clock()
        expired: List[Dict[str, Any]] = []
        for instance in list(self._instances.values()):
            if instance.active and now >= instance.deadline:
                # Grace is only for an already admitted operation. It never
                # extends the lease for new calls and is bounded by the tool
                # timeout plus 10 seconds. A running sync SDK call is not
                # interrupted mid-commit; its real outcome is still recorded.
                in_flight = instance.in_flight is not None
                grace = (self.tool_timeout_ms / 1000.0 + 10.0) if in_flight else 0.0
                if not in_flight or now >= instance.deadline + grace:
                    self._release_live(instance, "idle")
                    expired.append(instance.info())
        self._evidence_sweep()
        self._last_sweep = now
        return expired

    def _new_instance(self, spec: Dict[str, Any], idle_timeout: int) -> PreviewInstance:
        now = self.clock()
        pid = "pv_" + secrets.token_hex(8)
        instance = PreviewInstance(preview_id=pid, runner=self, spec=spec, admitted_at=now, idle_timeout=idle_timeout)
        instance.root = self.state_dir / "live" / pid
        self._ensure_private(instance.root)
        return instance

    def _start(self, instance: PreviewInstance, *, sources: Dict[str, str], data: Dict[str, Any], collections: Dict[str, Any], assets: Dict[str, Tuple[bytes, str]], appearance: Dict[str, Any], viewport: Dict[str, int], route: str, query: Dict[str, str]) -> PreviewInstance:
        try:
            root = instance.root
            assert root is not None
            files_root = root / "files"
            self._ensure_private(files_root)
            for rel, (raw, _mime) in assets.items():
                target = files_root / rel
                if not target.resolve().is_relative_to(files_root.resolve()):
                    raise PreviewError("INVALID_SOURCE", "Asset path escapes the preview files root.")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(raw)
            instance.sdk = SdkPreviewHost(sdk_root=self.sdk_root, files_root=str(files_root), sources=sources, data=data, collections=collections)
            sdk = instance.sdk
            if route not in sdk.routes:
                raise PreviewError("ROUTE_NOT_FOUND", f"Initial route {route} is not compiled in this revision.", details={"routes": sdk.public_routes()})
            instance.revision_digest = sdk.revision_digest
            instance.revision = "draft-" + sdk.revision_digest[:12]
            instance.route = route
            instance.query = dict(query)
            # Register assets under opaque names; no draft code can name a host path.
            asset_manifest: Dict[str, Any] = {}
            for index, (rel, (raw, mime)) in enumerate(sorted(assets.items())):
                opaque = "asset_" + hashlib.sha256(f"{instance.id}:{rel}".encode("utf-8")).hexdigest()[:18]
                asset_manifest[opaque] = {"root": str(files_root), "path": str(files_root / rel), "mime": mime, "name": opaque}
            browser = ChromiumSession(
                preview_id=instance.id, capsule_dir=self.capsule_dir, state_root=root / "browser",
                host_css=appearance["css"], appearance_version=appearance["version"], viewport=viewport,
                theme=appearance["theme"], locale=appearance["locale"], timezone=appearance["timezone"],
                color_scheme=appearance["color_scheme"], reduced_motion=appearance["reduced_motion"],
                poll_polling=bool(instance.spec.get("poll_polling", False)), chrome_path=self.chrome_path,
                timeout_ms=self.tool_timeout_ms,
            )
            browser.snapshot = {"revision": instance.revision, "route": route, "query": dict(query), "dataVersion": 1, "assets": asset_manifest}
            browser.runtime_info = sdk.runtime_info()
            browser.pages = sdk.public_pages()
            browser.on_rpc = lambda name, payload: self._browser_rpc(instance, name, payload)
            instance.browser = browser
            instance.spec["browserVersion"] = browser.version
            (self.state_dir / "live" / f"{instance.id}.json").write_text(json.dumps({"pid": os.getpid(), "runnerPid": os.getpid(), "previewId": instance.id, "root": str(root), "generation": instance.generation}, ensure_ascii=False), encoding="utf-8")
            browser.launch()
            settle = browser.settle(timeout_ms=min(6000, self.tool_timeout_ms))
            if not settle.get("stable"):
                raise PreviewError("RUNTIME_ERROR", "The preview mounted but did not reach a stable first observation.", details={"errors": settle.get("errors"), "error": settle.get("error")})
            instance.state = "ready"
            instance.started = True
            instance.touch(self.clock())
            return instance
        except Exception:
            # A failed start is never retained as a live preview.
            self._release_live(instance, "startup-failed")
            raise

    def _browser_rpc(self, instance: PreviewInstance, name: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        # Called synchronously by the browser's protocol pump, never from a
        # public HTTP route. It must only mutate this instance's SDK sandbox.
        if not instance.active or instance.sdk is None or instance.browser is None:
            return {"isSuccess": False, "structuredError": {"code": "PREVIEW_EXPIRED", "message": "The preview is no longer live."}}
        sdk = instance.sdk
        try:
            # During an in-page navigation the outgoing page can have one
            # already-dispatched response in flight. Its epoch/route rejects
            # it. The new route's action, although observed after mount, must
            # execute before instance.route is committed by _observe.
            route = str(payload.get("route") or instance.route)
            epoch = int(payload.get("epoch") or 0)
            # Every new mount increments the harness epoch by one; destroying
            # the old mount first also increments it (so open → ready is epoch
            # 1, and navigating can mount epoch 3). No action executes while a
            # navigation is pending. RPCs are served under the instance lock,
            # so the harness is the authority: reject a response from an older
            # mount, never accept an epoch above the current page's counter,
            # and never accept another route/token/generation. Expiry above
            # invalidates the callback and all tokens before this point.
            harness = instance.browser.harness_health() if instance.browser is not None else {}
            current_epoch = int(harness.get("epoch") or 0)
            current_route = str(harness.get("route") or "")
            # Do not call settle() here: many bridge calls can happen in one
            # renderer action and a nested settle would itself try to use the
            # same browser protocol connection. The page state fields are
            # sufficient under the serialised per-instance action lock.
            if route not in sdk.public_routes() or epoch < instance.browser_epoch or epoch > current_epoch or route != current_route:
                return {"isSuccess": False, "structuredError": {"code": "STALE_ROUTE_RESPONSE", "message": "The page response belongs to a different route."}}
            instance.browser_epoch = epoch
            query = _query(payload.get("query") if payload.get("query") is not None else harness.get("query"))
            if name == "mcs_bridge":
                return sdk.invoke(method=str(payload.get("method") or ""), route=route, kind="mcs", args=payload.get("args") or {}, renderer=True, query=query)
            if name == "page_action":
                component_id = str(payload.get("componentId") or "")
                if component_id.startswith("poll:") and not payload.get("manualPoll"):
                    return {"isSuccess": False, "structuredError": {"code": "CAPABILITY_DENIED", "message": "Automatic polling is paused in local preview. Use @ui.runPoll explicitly."}}
                return sdk.invoke(method=str(payload.get("method") or ""), route=route, args=payload.get("args") or {}, state=payload.get("state") or {}, component_context_map=payload.get("componentContext") or {}, renderer=True, query=query)
            return {"isSuccess": False, "structuredError": {"code": "RUNTIME_ERROR", "message": "Unknown preview RPC."}}
        except PreviewError as exc:
            return {"isSuccess": False, "structuredError": {"code": exc.code, "message": exc.message, "details": exc.details}}
        except Exception as exc:
            return {"isSuccess": False, "structuredError": {"code": "RUNTIME_ERROR", "message": f"Preview runtime failed: {type(exc).__name__}"}}

    def _appearance(self, name: str) -> Dict[str, Any]:
        table = {"website": ("website.css", "website-light-v1", "website", "light"), "desktop": ("desktop.css", "desktop-light-v1", "desktop", "light"), "neutral": ("neutral.css", "neutral-light-v1", "neutral", "light")}
        if name not in table:
            raise PreviewError("INVALID_ARGS", "appearance must be website, desktop or neutral.")
        file_name, version, theme, scheme = table[name]
        path = Path(__file__).resolve().parents[2] / "fixtures" / "appearance" / file_name
        if not path.is_file():
            raise PreviewError("PREVIEW_RUNTIME_UNAVAILABLE", f"Host appearance baseline is missing: {file_name}")
        return {"theme": theme, "name": name, "version": version, "css": path.read_text(encoding="utf-8"), "locale": "en-US", "timezone": "Asia/Shanghai", "color_scheme": scheme, "reduced_motion": "no-preference"}

    def _admit(self, instance: PreviewInstance) -> None:
        # Expired previews are reclaimed before quota is evaluated. Never evict
        # a live preview merely because it is the oldest.
        self.sweep()
        live = [i for i in self._instances.values() if i.active]
        if len(live) >= self.max_active:
            raise PreviewError("PREVIEW_QUOTA_EXCEEDED", f"Local preview limit reached ({self.max_active}). Close an existing preview or wait for idle expiry.", details={"limit": self.max_active, "active": [i.id for i in live]})
        self._instances[instance.id] = instance

    def _source(self, source: Any) -> Tuple[Dict[str, str], Dict[str, Any], Dict[str, Any], Dict[str, Tuple[bytes, str]], Dict[str, Any]]:
        if not isinstance(source, dict):
            raise PreviewError("INVALID_ARGS", "source must be an object: {kind:'workspace'|'snapshot'|'inline'|'seed', ...}.")
        kind = str(source.get("kind") or "")
        data: Dict[str, Any] = {}
        collections: Dict[str, Any] = {}
        assets: Dict[str, Tuple[bytes, str]] = {}
        provenance: Dict[str, Any] = {"kind": kind, "simulated": True}
        if kind == "inline":
            raw_sources = source.get("sources")
            if not isinstance(raw_sources, dict):
                raise PreviewError("INVALID_ARGS", "inline source needs sources: {path: MCL text}.")
            sources = {}
            for rel, text in raw_sources.items():
                if not isinstance(rel, str) or not isinstance(text, str) or not re.fullmatch(r"(?:SPACE\.md|main\.mcs|main\.mcl|sub_pages/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.mcl)", rel):
                    raise PreviewError("INVALID_SOURCE", f"Inline source path is not allowed: {rel}")
                if len(text.encode("utf-8")) > 4_000_000:
                    raise PreviewError("INVALID_SOURCE", f"Inline source is too large: {rel}")
                sources[rel] = text
            if "main.mcl" not in sources:
                raise PreviewError("INVALID_SOURCE", "inline source needs main.mcl.")
            provenance.update({"label": "inline draft", "origin": "caller-supplied"})
        elif kind in {"workspace", "snapshot"}:
            root = source.get("root")
            if not root:
                raise PreviewError("INVALID_ARGS", f"{kind} source needs root.")
            if kind == "workspace":
                sources, hashes = _read_workspace(str(root))
                provenance.update({"label": str(Path(root).expanduser().resolve()), "origin": "local-workspace", "sourceHashes": hashes, "sourceDigest": _manifest_digest(hashes)})
            else:
                sources, data, collections, snap_meta = _read_snapshot(str(root))
                provenance.update({"label": str(Path(root).expanduser().resolve()), "origin": "portable-snapshot", "sourceHashes": snap_meta["hashes"], "sourceDigest": _manifest_digest(snap_meta["hashes"]), "snapshot": snap_meta["manifest"].get("provenance", {}), "redacted": bool(snap_meta["manifest"].get("redacted", False))})
                assets = self._read_assets(Path(root).expanduser().resolve(), snap_meta["assets"])
        elif kind == "seed":
            named = str(source.get("name") or "")
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}", named):
                raise PreviewError("INVALID_ARGS", "seed.name must be a fixture name.")
            fixture_root = Path(__file__).resolve().parents[2] / "fixtures" / "seeds"
            fixture = fixture_root / f"{named}.json"
            if not fixture.is_file():
                raise PreviewError("INVALID_ARG", "Unknown named seed.", details={"available": sorted(p.stem for p in fixture_root.glob("*.json"))})
            payload = json.loads(fixture.read_text(encoding="utf-8"))
            sources = {}
            for rel, text in payload.get("sources", {}).items():
                if not isinstance(rel, str) or not isinstance(text, str) or not re.fullmatch(r"(?:SPACE\.md|main\.mcs|main\.mcl|sub_pages/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.mcl)", rel):
                    raise PreviewError("INVALID_SOURCE", f"Seed source path is not allowed: {rel}")
                sources[rel] = text
            data = payload.get("data", {})
            collections = payload.get("collections", {})
            for rel, meta in payload.get("assets", {}).items():
                if not isinstance(rel, str) or ".." in rel or rel.startswith("/") or "\\" in rel:
                    raise PreviewError("INVALID_SOURCE", "Seed asset path is not allowed.")
                asset_file = fixture_root / str(meta["file"])
                raw = asset_file.read_bytes()
                if len(raw) > 4 * 1024 * 1024:
                    raise PreviewError("INVALID_SOURCE", "Seed asset exceeds its byte budget.")
                assets[rel] = (raw, ASSET_MIME.get(Path(rel).suffix.lower(), "application/octet-stream"))
            if not isinstance(data, dict) or not isinstance(collections, dict):
                raise PreviewError("INVALID_SOURCE", "Seed data and collections must be objects.")
            provenance.update({"label": named, "origin": "named-fixture", "fixtureDigest": hashlib.sha256(fixture.read_bytes()).hexdigest()})
        elif kind == "snapshot":
            raise PreviewError("INVALID_ARGS", "Unsupported snapshot source.")
        else:
            raise PreviewError("INVALID_ARGS", "source.kind must be workspace, snapshot, inline or seed. Cloud comparison and real integrations are not enabled.")
        # Inline sources may also supply explicit logical seed data, but never
        # host paths or credentials. The caller chooses what to put in a review.
        if kind in {"inline", "workspace"}:
            if source.get("data") is not None:
                if not isinstance(source["data"], dict):
                    raise PreviewError("INVALID_ARGS", "source.data must be an object.")
                data = copy.deepcopy(source["data"])
            if source.get("collections") is not None:
                if not isinstance(source["collections"], dict):
                    raise PreviewError("INVALID_ARGS", "source.collections must be an object.")
                collections = copy.deepcopy(source["collections"])
        return sources, data, collections, assets, provenance

    @staticmethod
    def _read_assets(base: Path, manifest: Any) -> Dict[str, Tuple[bytes, str]]:
        result: Dict[str, Tuple[bytes, str]] = {}
        if not isinstance(manifest, dict):
            return result
        total = 0
        for rel, meta in manifest.items():
            if not isinstance(rel, str) or ".." in rel or rel.startswith("/") or "\\" in rel or not isinstance(meta, dict):
                raise PreviewError("INVALID_SOURCE", "Snapshot asset path is not allowed.")
            path = (base / "assets" / rel).resolve(strict=True)
            if not path.is_relative_to((base / "assets").resolve()) or not path.is_file() or path.is_symlink():
                raise PreviewError("INVALID_SOURCE", f"Snapshot asset escapes assets/: {rel}")
            raw = path.read_bytes()
            total += len(raw)
            if len(raw) > 4 * 1024 * 1024 or total > 24 * 1024 * 1024:
                raise PreviewError("INVALID_SOURCE", "Snapshot asset exceeds its byte budget.")
            mime = ASSET_MIME.get(path.suffix.lower(), "")
            if not mime:
                raise PreviewError("INVALID_SOURCE", f"Unsupported snapshot asset type: {rel}")
            result[rel] = (raw, mime)
        return result

    def open(self, args: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self.sweep()
            if not isinstance(args, dict):
                raise PreviewError("INVALID_ARGS", "Preview open arguments must be an object.")
            idle = _int_in_range(args.get("idleTimeoutSec"), self.idle_timeout, MIN_IDLE_SECONDS, MAX_IDLE_SECONDS, "idleTimeoutSec")
            viewport = _viewport(args.get("viewport"))
            appearance_name = str(args.get("appearance") or "website")
            appearance = self._appearance(appearance_name)
            if args.get("pollPolling") is not None and not isinstance(args.get("pollPolling"), bool):
                raise PreviewError("INVALID_ARGS", "pollPolling must be a boolean.")
            if args.get("pollPolling") is True or self.poll_polling:
                raise PreviewError("CAPABILITY_DENIED", "Automatic polling is not enabled in local preview. Poll manifests register paused; omit pollPolling or pass false, then advance explicitly with @ui.runPoll.", details={"mode": "local-preview", "simulated": False})
            sources, data, collections, assets, provenance = self._source(args.get("source"))
            # Validate the revision before consuming quota or launching a browser.
            probe_spec = {"source_label": provenance["label"], "scene": args.get("scene") or provenance.get("label"), "appearance": {k: appearance[k] for k in ("name", "theme", "version")}, "poll_polling": False}
            instance = self._new_instance({**probe_spec, "runtime": {"sdk_version": SDK_VERSION, "contract_version": CONTRACT_VERSION, "renderer_version": RENDERER_VERSION}}, idle)
            try:
                # Compile once to get a deterministic revision and validate the
                # initial route before starting a browser process.
                probe = SdkPreviewHost(sdk_root=self.sdk_root, files_root=str(instance.root / "probe"), sources=sources, data=data, collections=collections)
                routes = probe.public_routes()
                route = _route(args.get("route") or "/", routes)
                query = _query(args.get("query"))
                if args.get("route") and "?" in str(args.get("route")):
                    raise PreviewError("INVALID_ARGS", "Pass route and query separately; route must not include a query string.")
                instance.revision = "draft-" + probe.revision_digest[:12]
                instance.revision_digest = probe.revision_digest
                instance.spec["runtime"] = probe.runtime_info()
                instance.spec["scene"] = args.get("scene") or provenance["label"]
                instance.spec["source_label"] = provenance["label"]
                instance.spec["provenance"] = provenance
                instance.spec["appearance"] = {k: appearance[k] for k in ("name", "theme", "version")}
                # Keep only logical input for reset. Never retain a path to
                # credentials or a reference to a live SDK/browser object.
                instance.spec["_open_source"] = copy.deepcopy(args.get("source"))
                instance.spec["_initial_route"] = route
                instance.spec["_initial_query"] = dict(query)
                self._admit(instance)
                self._start(instance, sources=sources, data=data, collections=collections, assets=assets, appearance=appearance, viewport=viewport, route=route, query=query)
                instance.touch(self.clock())
                observation = self._observe(instance, mode="brief", capture=True)
                instance.record_action("open", "browser", "ready", route=route, revision=instance.revision)
                return {"ok": True, "execution": "local-preview", "previewId": instance.id, "revision": instance.revision, "runtime": instance.sdk.runtime_info(), "provenance": provenance, "polling": {"enabled": bool(instance.spec.get("poll_polling")), "manifests": self._poll_manifest(instance)}, "observation": observation}
            except Exception:
                if instance.active:
                    self._release_live(instance, "startup-failed")
                raise

    def _poll_manifest(self, instance: PreviewInstance) -> List[Dict[str, Any]]:
        if instance.sdk is None or instance.route not in instance.sdk.pages:
            return []
        return [{k: m.get(k) for k in ("poll_name", "target_method", "interval_ms", "auto_start", "overlap_policy", "stop_condition", "stop_expression")} for m in instance.sdk.pages[instance.route]["artifact"].get("poll_manifests", [])]

    def _settle_browser(self, browser: ChromiumSession, *, timeout_ms: int) -> Dict[str, Any]:
        """Drive the private RPC outbox while waiting, without refreshing any lease."""
        import time as _time
        deadline = _time.monotonic() + max(0.25, min(timeout_ms, self.tool_timeout_ms) / 1000.0)
        last: Dict[str, Any] = {}
        while _time.monotonic() < deadline:
            browser.pump()
            remaining = max(120, int((deadline - _time.monotonic()) * 1000))
            last = browser.settle(timeout_ms=min(remaining, 1200))
            if last.get("stable"):
                return last
            if last.get("pendingRpc") or last.get("pendingNavigation"):
                _time.sleep(0.025)
                continue
            # A native dialog or an explicit JS error can block normal settle;
            # return the real timeout state instead of spinning the budget.
            if browser.pending_dialog is not None or last.get("error"):
                return last
            if last.get("timedOut"):
                return last
        browser.pump()
        return last if isinstance(last, dict) else {}

    def _observe(self, instance: PreviewInstance, *, mode: str = "brief", capture: bool = True, region: Optional[Dict[str, Any]] = None, full_page: bool = False) -> Dict[str, Any]:
        instance.require_live()
        browser = instance.browser
        assert browser is not None
        settle = self._settle_browser(browser, timeout_ms=min(5000, self.tool_timeout_ms))
        health = browser.harness_health()
        epoch = health.get("epoch")
        if isinstance(epoch, int):
            instance.browser_epoch = epoch
        instance.route = str(settle.get("route") or instance.route)
        instance.query = dict(settle.get("query") or {})
        stable = bool(settle.get("stable"))
        instance.seq += 1
        seq = instance.seq
        obs_id = f"{instance.id}:{seq}"
        raw, model = build_model(browser, instance.refs, obs_id)
        structure = public_structure(instance.refs, interactive_only=(mode != "full"), offset=0, limit=24 if mode == "brief" else 96)
        # Opening and action observations are bounded to actionable / landmark
        # nodes. A follow-up preview_get returns generic prose nodes too; it
        # uses frozen document data, never a later live DOM.
        if mode == "brief":
            full_view = public_structure(instance.refs, interactive_only=False, offset=0, limit=120)
            structure["total"] = full_view["total"]
        if mode == "brief":
            # Keep the opening observation small: interactive controls and a
            # few landmark nodes, while retaining refs for all visible nodes.
            structure["nodes"] = [n for n in structure["nodes"] if n.get("interactive") or n.get("role") in {"heading", "dialog", "alert", "img"} or n.get("mcl_component") in {"heading", "dialog", "form_field", "markdown", "notice", "progress", "table", "chart"}][:42]
            structure["returned"] = len(structure["nodes"])
            structure["truncated"] = structure["total"] > structure["returned"]
        observation: Dict[str, Any] = {
            "observationId": obs_id, "previewId": instance.id, "seq": seq, "revision": instance.revision,
            "revisionDigest": instance.revision_digest, "route": instance.route, "query": dict(instance.query),
            "generation": instance.generation, "state": "ready" if stable and not settle.get("error") else ("error" if settle.get("error") else "timeout"),
            "stable": stable, "timedOut": not stable, "capturedAt": _iso(), "elapsedMs": settle.get("elapsedMs"),
            "execution": "local-preview", "surface": "browser", "evidence": {"sameFrame": False, "relation": "same-observation, not frame-atomic", "note": "PNG and live DOM/style reads belong to one observation boundary; no cross-call pixel atomicity is claimed."},
            "environment": {"viewport": dict(browser.viewport), "dpr": browser.dpr, "pixels": {"width": int(browser.viewport["width"] * browser.dpr), "height": int(browser.viewport["height"] * browser.dpr)}, "appearance": instance.spec["appearance"], "locale": browser.locale, "timezone": browser.timezone, "colorScheme": browser.color_scheme, "reducedMotion": browser.reduced_motion, "renderer": browser.version, "userAgent": browser.user_agent_raw, "fonts": (settle.get("environment") or {}).get("fonts"), "fontsStatus": (settle.get("environment") or {}).get("fontsStatus")},
            "runtime": {"sdkVersion": SDK_VERSION, "contractVersion": CONTRACT_VERSION, "rendererVersion": RENDERER_VERSION, "execution": "local-preview", "sdkEngine": "tree", "eventDispatch": instance.sdk.event_dispatch if instance.sdk else None, "localExecution": settle.get("localExecution"), "dataVersion": instance.sdk._data_version if instance.sdk else None, "filesVersion": instance.sdk.files_version if instance.sdk else None, "pollStates": settle.get("pollStates"), "calls": settle.get("calls"), "errors": settle.get("errors"), "error": settle.get("error"), "rendererDiagnostics": settle.get("rendererDiagnostics")},
            "structure": structure, "text": clip_text(model.get("text"), 700) if mode == "brief" else str(model.get("text", ""))[:12000],
            "checks": model.get("checks", []), "scroll": model.get("scroll"), "focused": model.get("focused"),
            "history": {"length": (settle.get("history") or {}).get("length"), "depth": (settle.get("history") or {}).get("depth")},
            "polling": {"enabled": bool(instance.spec.get("poll_polling")), "manifests": self._poll_manifest(instance)},
            "screenshot": None, "styles": None, "mutationCount": settle.get("mutationCount"),
        }
        # Retain the raw visible node metadata for this seq so later paged
        # reads stay historical and do not consult global mutable caches.
        raw_view = copy.deepcopy(raw)
        if capture:
            try:
                clip = None
                if region is not None:
                    clip = {**region, "scale": browser.dpr}
                png, meta = browser.screenshot(clip=clip, full_page=full_page)
                artifact = self._store_evidence(preview_id=instance.id, revision=instance.revision, kind="screenshot", data=png, mime="image/png", meta={"seq": seq, "route": instance.route, "query": dict(instance.query), "revision": instance.revision, "viewport": dict(browser.viewport), "pixels": meta.get("pixels"), "stable": stable, "sameFrame": False})
                observation["screenshot"] = {"artifactId": artifact["artifactId"], "path": artifact["path"], "mime": "image/png", "bytes": artifact["bytes"], "sha256": artifact["sha256"], "pixels": meta.get("pixels"), "viewport": meta.get("viewport"), "cssViewport": meta.get("cssViewport"), "kind": meta.get("kind"), "stable": stable, "expiresAt": artifact["expiresAt"]}
            except PreviewError as exc:
                if exc.code in {"PREVIEW_EXPIRED", "DIALOG_OPEN"}:
                    observation["screenshotError"] = {"code": exc.code, "message": exc.message}
                    if exc.code == "PREVIEW_EXPIRED":
                        raise
                else:
                    observation["screenshotError"] = {"code": exc.code, "message": exc.message}
        # Persist compact immutable readings separately from the live instance.
        stored = {k: v for k, v in observation.items() if k not in {"styles"}}
        stored["styleReadings"] = model.get("styles", {})
        stored["text"] = str(model.get("text", ""))[:24000]
        stored["refs"] = {ref: dict(entry) for ref, entry in instance.refs.by_ref.items()}
        stored["_rawNodes"] = raw_view
        raw_artifact = self._store_evidence(preview_id=instance.id, revision=instance.revision, kind="observation", data=json.dumps(stored, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), mime="application/json", meta={"seq": seq})
        observation["observationArtifact"] = {"artifactId": raw_artifact["artifactId"], "path": raw_artifact["path"], "sha256": raw_artifact["sha256"], "expiresAt": raw_artifact["expiresAt"]}
        instance.observations[seq] = {"observation": copy.deepcopy(observation), "styles": copy.deepcopy(model.get("styles", {})), "refs": {ref: dict(entry) for ref, entry in instance.refs.by_ref.items()}, "raw_nodes": copy.deepcopy(raw_view)}
        instance.observation_order.append(seq)
        while len(instance.observation_order) > 24:
            old = instance.observation_order.pop(0)
            instance.observations.pop(old, None)
        return observation

    def _get_observation(self, instance: PreviewInstance, seq: Optional[int]) -> Dict[str, Any]:
        if seq is None:
            if not instance.observation_order:
                raise PreviewError("RUNTIME_ERROR", "No observation is available yet.")
            return instance.observations[instance.observation_order[-1]]
        if seq not in instance.observations:
            # Retained evidence can be read after expiry, but never revives a
            # browser or mints refs for an old observation.
            for artifact in self._evidence.values():
                if artifact.get("previewId") == instance.id and artifact.get("kind") == "observation" and artifact.get("meta", {}).get("seq") == seq:
                    _, raw = self._read_artifact(artifact["artifactId"])
                    stored = json.loads(raw.decode("utf-8"))
                    stored["styles"] = stored.get("styleReadings", {})
                    return {"observation": stored, "styles": stored.get("styleReadings", {}), "refs": stored.get("refs", {}), "historyOnly": True}
            raise PreviewError("TARGET_NOT_FOUND", f"Observation seq {seq} is not retained for this preview.")
        return instance.observations[seq]

    def get(self, args: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self.sweep()
            pid = str(args.get("previewId") or "")
            instance = self._instances.get(pid) or self._history.get(pid)
            seq = args.get("seq")
            # Stable evidence outlives the in-memory instance registry and
            # Runner restarts. It is read-only here, never a revived browser;
            # unknown and expired IDs without a valid retained artifact fail.
            artifact_only = args.get("artifactId") is not None and seq is None
            if instance is None and not artifact_only:
                raise PreviewError("PREVIEW_EXPIRED", "Unknown preview instance. Open a preview first.")
            if instance is None:
                entry, raw = self._read_artifact(str(args.get("artifactId")))
                if entry.get("previewId") != pid:
                    raise PreviewError("ARTIFACT_NOT_FOUND", "The artifact belongs to another preview or is no longer retained.")
                if entry.get("kind") == "observation":
                    stored = json.loads(raw.decode("utf-8"))
                    return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": True, "observation": stored, "artifact": self._public_artifact(entry)}
                return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": True, "artifact": self._public_artifact(entry)}
            seq = args.get("seq")
            if seq is not None:
                if isinstance(seq, bool) or not isinstance(seq, int) or seq < 1:
                    raise PreviewError("INVALID_ARGS", "seq must be a positive integer returned by an observation.")
            history_only = not instance.active
            if history_only and seq is None and args.get("artifactId") is None:
                raise PreviewError("PREVIEW_EXPIRED", "This preview has expired. Read a retained seq/artifactId or open a fresh preview.", details={"previewId": pid, "reason": instance.end_reason, "lastSeq": instance.seq})
            # Artifact reads never require or wake a browser.
            artifact_id = args.get("artifactId")
            if artifact_id:
                entry, raw = self._read_artifact(str(artifact_id))
                if entry.get("previewId") != pid:
                    raise PreviewError("ARTIFACT_NOT_FOUND", "This artifact belongs to another preview.")
                if entry.get("kind") == "observation":
                    stored = json.loads(raw.decode("utf-8"))
                    return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": True, "observation": stored, "artifact": self._public_artifact(entry)}
                return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": True, "artifact": self._public_artifact(entry)}
            selected = self._get_observation(instance, seq)
            observation = copy.deepcopy(selected["observation"])
            if history_only or selected.get("historyOnly"):
                return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": True, "observation": observation}
            # A retained observation is immutable. Current reads may only add
            # requested views on top of a copy; they never rewrite stored seq.
            if observation.get("observationId") != instance.refs.observation_id:
                return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": True, "observation": observation}
            instance.touch(self.clock())
            # Current reads may inspect styles/geometry without performing a new
            # action; they do not rotate refs or advance the observation seq.
            ref_arg = args.get("ref") or args.get("target")
            if args.get("styles") or ref_arg or args.get("interactiveOnly") or args.get("offset") is not None or args.get("limit") is not None:
                if ref_arg:
                    resolved = self._resolve_for_observation(instance, ref_arg, observation["seq"])
                    ref = resolved.get("ref") or (ref_arg if isinstance(ref_arg, str) and ref_arg.startswith("ref_") else None)
                    if not ref:
                        raise PreviewError("INVALID_ARGS", "Use a current ref or a locator to inspect a target.")
                    styles = selected["styles"].get(ref)
                    if styles is None:
                        raise PreviewError("TARGET_NOT_FOUND", "The target has no computed style reading in this observation.")
                    observation["target"] = {"ref": ref, "styles": styles, "geometry": next((n for n in selected["observation"].get("structure", {}).get("nodes", []) if n.get("ref") == ref), None)}
                if args.get("interactiveOnly") or args.get("offset") is not None or args.get("limit") is not None:
                    # Public structure is rebuilt from the stored refs and raw
                    # nodes; no browser call is made on a read.
                    raw_nodes = selected.get("raw_nodes") or observation.get("_rawNodes")
                    if not raw_nodes:
                        # Older retained JSON can be read but needs its stored
                        # structure; no global cache is consulted.
                        raise PreviewError("PREVIEW_EXPIRED", "That observation's raw structure is no longer retained. Use the stored structure or observe again.")
                    page_refs = RefBook()
                    page_refs.observation_id = observation["observationId"]
                    page_refs.by_ref = copy.deepcopy(selected.get("refs") or observation.get("refs") or {})
                    page_refs.by_key = {v["key"]: k for k, v in page_refs.by_ref.items()}
                    observation["structure"] = public_structure_from_nodes(raw_nodes, page_refs, interactive_only=bool(args.get("interactiveOnly")), offset=_int_in_range(args.get("offset"), 0, 0, 100000, "offset"), limit=_int_in_range(args.get("limit"), 48, 1, 120, "limit"))
                if args.get("styles"):
                    observation["styles"] = selected["styles"]
            observation.pop("_rawNodes", None)
            return {"ok": True, "execution": "local-preview", "previewId": pid, "historyOnly": False, "observation": observation, "state": instance.info()}

    def _resolve_for_observation(self, instance: PreviewInstance, target: Any, seq: int) -> Dict[str, Any]:
        if instance.refs.observation_id != f"{instance.id}:{seq}":
            if isinstance(target, str) and target.startswith("ref_"):
                raise PreviewError("STALE_REF", "That ref belongs to a retired observation. Observe again or use a fresh locator.")
        try:
            return resolve_live_target(instance.browser, instance.refs, target)
        except PreviewError:
            raise

    def reset(self, args: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self.sweep()
            pid = str(args.get("previewId") or "")
            old = self._instances.get(pid)
            if old is None:
                raise PreviewError("PREVIEW_EXPIRED", "Unknown preview instance. Open a preview first.")
            if not old.active:
                raise PreviewError("PREVIEW_EXPIRED", "The old preview is no longer active. Open the original revision for a fresh instance.", details={"previewId": pid, "reason": old.end_reason})
            # Preserve admission data only; no live state crosses generations.
            spec = copy.deepcopy(old.spec)
            viewport = dict(old.browser.viewport)
            route = str(spec.get("_initial_route") or old.route)
            query = dict(spec.get("_initial_query") or old.query)
            idle = old.idle_timeout
            appearance_name = spec.get("appearance", {}).get("name", "website")
            sources, data, collections, assets, provenance = self._source(spec["_open_source"])
            self._release_live(old, "reset")
            new = self._new_instance(spec, idle)
            try:
                self._admit(new)
                self._start(new, sources=sources, data=data, collections=collections, assets=assets, appearance=self._appearance(appearance_name), viewport=viewport, route=route, query=query)
                new.touch(self.clock())
                observation = self._observe(new, mode="brief", capture=True)
                new.record_action("reset", "browser", "ready", oldPreviewId=pid)
                return {"ok": True, "execution": "local-preview", "previewId": new.id, "previousPreviewId": pid, "reset": True, "revision": new.revision, "observation": observation}
            except Exception:
                if new.active:
                    self._release_live(new, "startup-failed")
                raise

    def close(self, args: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            pid = str(args.get("previewId") or "")
            instance = self._instances.get(pid) or self._history.get(pid)
            if instance is None:
                raise PreviewError("PREVIEW_EXPIRED", "Unknown preview instance.")
            was_active = instance.active
            if was_active:
                self._release_live(instance, "closed")
            else:
                self._retry_cleanup(instance)
            info = instance.info()
            return {"ok": True, "execution": "local-preview", "previewId": pid, "closed": True, "alreadyClosed": not was_active, "state": info["state"], "endReason": info["endReason"], "released": info["cleanup"], "historyRetained": len([e for e in self._evidence.values() if e.get("previewId") == pid])}

    def _resolve_method(self, instance: PreviewInstance, method: str, kind: str, route: str) -> Tuple[str, str]:
        sdk = instance.sdk
        assert sdk is not None
        raw = method.strip()
        if raw.startswith("@"):
            raise PreviewError("INVALID_ARGS", "@ui actions must be invoked through the preview UI operation path.")
        ns, name, _ = sdk._resolve(raw, route, kind, renderer=False)
        return ns, name

    def invoke(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """The preview branch of the one cloud_space_invoke tool."""
        with self._lock:
            self.sweep()
            pid = str(args.get("previewId") or "")
            instance = self._instances.get(pid)
            if instance is None:
                raise PreviewError("PREVIEW_EXPIRED", "This previewId does not name a live preview. No production method was called.", details={"previewId": pid})
            instance.require_live()
            method = str(args.get("method") or "").strip()
            if not method:
                raise PreviewError("INVALID_ARGS", "method is required.")
            if args.get("args") is not None and not isinstance(args.get("args"), dict):
                raise PreviewError("INVALID_ARGS", "args must be an object.")
            if args.get("state") is not None and not isinstance(args.get("state"), dict):
                raise PreviewError("INVALID_ARGS", "state must be an object.")
            kind = str(args.get("kind") or "auto").lower()
            if kind not in {"auto", "mcs", "page", "ui"}:
                raise PreviewError("INVALID_ARGS", "kind must be auto, mcs, page or ui.")
            if method.startswith("@ui.") or kind == "ui":
                if not method.startswith("@ui."):
                    raise PreviewError("INVALID_ARGS", "kind ui requires an @ui.* method selector.")
                return self._ui(instance, method[len("@ui."):], args)
            # An explicit route must match the observation's actual route.
            requested_route = args.get("route")
            if requested_route is not None:
                try:
                    normalized = _route(requested_route, instance.sdk.public_routes())
                except PreviewError:
                    raise
                if normalized != instance.route:
                    raise PreviewError("ROUTE_NOT_FOUND", "The requested route does not match the current preview route. Use @ui.navigate to change it explicitly.", details={"expected": instance.route, "requested": normalized})
            route = instance.route
            if method in {"@ui", "ui"}:
                raise PreviewError("INVALID_ARGS", "Use @ui.<action> with an explicit action.")
            try:
                ns, name = self._resolve_method(instance, method, kind, route)
            except PreviewError as exc:
                if exc.code == "METHOD_NOT_FOUND" and method.startswith("@"):
                    raise PreviewError("INVALID_ARGS", f"Unsupported UI action {method}. Supported: @ui.{', @ui.'.join(sorted(UI_METHODS))}.") from exc
                raise
            canonical = f"{'self.' if ns == 'page' else 'mcs.'}{name}"
            key = str(args.get("idempotencyKey") or "").strip()
            if key:
                if len(key) > 200 or any(ord(c) < 32 for c in key):
                    raise PreviewError("INVALID_ARGS", "idempotencyKey must be a short printable string.")
                prior = instance.idempotent.get(key)
                if prior is not None:
                    if prior.get("method") != canonical or prior.get("args") != (args.get("args") or {}):
                        raise PreviewError("IDEMPOTENCY_CONFLICT", "That idempotencyKey was already used for a different preview operation.")
                    return {**copy.deepcopy(prior["result"]), "idempotentReplay": True}
            instance.in_flight = {"method": canonical, "startedAt": self.clock()}
            try:
                result = instance.sdk.invoke(method=canonical, route=route, kind=ns, args=args.get("args") or {}, state=args.get("state") or {}, query=dict(instance.query))
                instance.touch(self.clock())
                instance.record_action(canonical, "runtime", "ok" if result.get("isSuccess") else str((result.get("structuredError") or {}).get("code") or "error"), executionMode="structured")
                response: Dict[str, Any] = {
                    "ok": bool(result.get("isSuccess")), "execution": "local-preview", "previewId": instance.id, "revision": instance.revision,
                    "method": canonical, "kind": ns, "route": route, "seq": instance.seq, "surface": "runtime", "stable": None,
                    "returnData": result.get("methodReturnData") if result.get("isSuccess") else None,
                    "statePatch": result.get("statePatch", {}) if result.get("isSuccess") else {}, "stateRemovedKeys": result.get("stateRemovedKeys", []),
                    "dataPatch": {"spaceData": result.get("spaceDataPatch", {}), "records": result.get("recordChanges", []), "removedRoots": result.get("dataRemovedRoots", [])},
                    "dataVersion": result.get("dataVersion"), "filesVersion": result.get("filesVersion"),
                    "commit": {"data": bool(result.get("dataCommitted")), "files": bool(result.get("filesCommitted")), "note": "Preview-local commit only. Data and files are separate commit boundaries; a failed method rolls back preview-local writes."},
                    "runtime": {"engine": result.get("engine"), "executionMode": result.get("executionMode"), "contractVersion": CONTRACT_VERSION, "sdkVersion": SDK_VERSION, "scene": instance.spec.get("scene"), "revision": instance.revision},
                    "visualEffect": "not_checked", "note": "A direct method call proves runtime behavior only, not that a control is visible, clickable or visually updated. Observe again or use @ui.* for interface verification.",
                    "idempotentReplay": False,
                }
                if not result.get("isSuccess"):
                    response["error"] = result.get("structuredError") or {"code": "RUNTIME_ERROR", "message": "Preview method failed."}
                    if result.get("denied_audit"):
                        response["capabilityAudit"] = {"denied": result.get("denied_audit"), "outcome": "CAPABILITY_DENIED"}
                if key:
                    instance.idempotent[key] = {"method": canonical, "args": copy.deepcopy(args.get("args") or {}), "result": copy.deepcopy(response)}
                    instance.idempotent_order.append(key)
                    while len(instance.idempotent_order) > 256:
                        instance.idempotent.pop(instance.idempotent_order.pop(0), None)
                return response
            finally:
                instance.in_flight = None

    def _ui(self, instance: PreviewInstance, action: str, args: Dict[str, Any]) -> Dict[str, Any]:
        if action not in UI_METHODS:
            raise PreviewError("INVALID_ARGS", f"Unsupported UI action @ui.{action}. Supported: {', '.join('@ui.' + x for x in sorted(UI_METHODS))}.")
        browser = instance.browser
        assert browser is not None
        key = str(args.get("idempotencyKey") or "").strip()
        if key:
            if len(key) > 200 or any(ord(c) < 32 for c in key):
                raise PreviewError("INVALID_ARGS", "idempotencyKey must be a short printable string.")
            prior = instance.idempotent.get(key)
            if prior is not None:
                if prior.get("method") != "@ui." + action or prior.get("args") != (args.get("args") or {}):
                    raise PreviewError("IDEMPOTENCY_CONFLICT", "That idempotencyKey was already used for a different preview operation.")
                return {**copy.deepcopy(prior["result"]), "idempotentReplay": True}
        raw_args = args.get("args") or {}
        if not isinstance(raw_args, dict):
            raise PreviewError("INVALID_ARGS", "args must be an object.")
        requested_route = args.get("route")
        if requested_route is not None and _route(requested_route, instance.sdk.public_routes()) != instance.route:
            raise PreviewError("ROUTE_NOT_FOUND", "The requested route does not match the current preview route. Use @ui.navigate explicitly.", details={"expected": instance.route, "requested": requested_route})
        instance.in_flight = {"method": "@ui." + action, "startedAt": self.clock()}
        before_seq = instance.seq
        before = instance.observations.get(before_seq, {}).get("observation") if before_seq else None
        before_mutations = browser.evaluate("window.__MCL_PREVIEW_STATE__.mutationCount")
        delivered = False
        hit: Optional[Dict[str, Any]] = None
        effect: Dict[str, Any] = {}
        try:
            pre = self._settle_browser(browser, timeout_ms=min(3000, self.tool_timeout_ms))
            if not pre.get("stable"):
                raise PreviewError("SETTLE_TIMEOUT", "The page was not stable before the action; observe it before attempting another input.")
            if action in {"click", "type", "select", "hover", "focus"} and raw_args.get("target") is None:
                raise PreviewError("INVALID_ARGS", f"@ui.{action} needs args.target.")
            # scroll without a target is a real native wheel at the visible
            # viewport center. A named target uses that control's center.
            # Validate the whole action before any input is dispatched.
            target = None
            if action in {"click", "type", "select", "hover", "focus"} or (action in {"scroll", "press"} and raw_args.get("target") is not None):
                target = self._resolve_for_observation(instance, raw_args.get("target"), before_seq)
            if action == "click":
                button = str(raw_args.get("button") or "left")
                if button not in {"left", "right", "middle"}:
                    raise PreviewError("INVALID_ARGS", "button must be left, right or middle.")
                live = target["live"]
                if not live.get("visible"):
                    raise PreviewError("TARGET_NOT_VISIBLE", "The target is not visible.", details=round_live_target(live))
                if live.get("disabled"):
                    raise PreviewError("DISABLED", "The target is disabled.", details=round_live_target(live))
                if not live.get("hitInside"):
                    raise PreviewError("OBSCURED", "The target is covered at its click point.", details=round_live_target(live))
                hit = round_live_target(live)
                x, y = live["center"]["x"], live["center"]["y"]
                browser.mouse("mouseMoved", x, y)
                browser.mouse("mousePressed", x, y, button=button)
                browser.mouse("mouseReleased", x, y, button=button)
                delivered = True
            elif action == "hover":
                live = target["live"]
                if not live.get("visible"):
                    raise PreviewError("TARGET_NOT_VISIBLE", "The target is not visible.", details=round_live_target(live))
                hit = round_live_target(live)
                x, y = live["center"]["x"], live["center"]["y"]
                browser.mouse("mouseMoved", x, y)
                delivered = True
            elif action == "scroll":
                direction = str(raw_args.get("direction") or "down")
                distance = _int_in_range(raw_args.get("distance"), 300, 1, 2000, "args.distance")
                if direction not in {"up", "down", "left", "right"}:
                    raise PreviewError("INVALID_ARGS", "direction must be up, down, left or right.")
                if target is not None:
                    live = target["live"]
                    if not live.get("visible"):
                        raise PreviewError("TARGET_NOT_VISIBLE", "The scroll target is not visible.")
                    if not live.get("hitInside"):
                        raise PreviewError("OBSCURED", "The scroll target is covered at its center.")
                    hit = round_live_target(live)
                    x, y = live["center"]["x"], live["center"]["y"]
                else:
                    x, y = browser.viewport["width"] / 2, browser.viewport["height"] / 2
                    hit = {"kind": "viewport", "x": x, "y": y}
                dx = distance if direction == "right" else (-distance if direction == "left" else 0)
                dy = distance if direction == "down" else (-distance if direction == "up" else 0)
                browser.mouse("mouseMoved", x, y)
                browser.conn.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy}) if browser.conn is not None else None
                delivered = True
            elif action == "focus":
                live = target["live"]
                if not live.get("visible"):
                    raise PreviewError("TARGET_NOT_VISIBLE", "The focus target is not visible.")
                if live.get("disabled"):
                    raise PreviewError("DISABLED", "The focus target is disabled.")
                hit = round_live_target(live)
                if not live.get("hitInside"):
                    raise PreviewError("OBSCURED", "The focus target is covered at its center.")
                x, y = live["center"]["x"], live["center"]["y"]
                browser.mouse("mousePressed", x, y)
                browser.mouse("mouseReleased", x, y)
                delivered = True
            elif action == "type":
                live = target["live"]
                if not live.get("visible"):
                    raise PreviewError("TARGET_NOT_VISIBLE", "The input target is not visible.")
                if live.get("disabled"):
                    raise PreviewError("DISABLED", "The input target is disabled.")
                if not live.get("editable"):
                    raise PreviewError("NOT_EDITABLE", "The target is not an editable text control.", details=round_live_target(live))
                if not live.get("hitInside"):
                    raise PreviewError("OBSCURED", "The editable control is covered at its center.")
                if not isinstance(raw_args.get("clear", False), bool) or any(key not in {"target", "text", "clear"} for key in raw_args):
                    raise PreviewError("INVALID_ARGS", "type accepts only target, text (string) and optional clear (boolean).")
                text = raw_args.get("text")
                clear = raw_args.get("clear", False)
                if text is not None and not isinstance(text, str):
                    raise PreviewError("INVALID_ARGS", "type text must be a string.")
                if text is None and not clear:
                    raise PreviewError("INVALID_ARGS", "type needs text or clear:true.")
                if text is not None and (len(text) > 10000 or re.search(r"[\x00-\x08\x0b-\x1f\x7f]", text)):
                    raise PreviewError("INVALID_ARGS", "Typed text is outside the bounded printable-text input contract.")
                hit = round_live_target(live)
                x, y = live["center"]["x"], live["center"]["y"]
                browser.mouse("mousePressed", x, y)
                browser.mouse("mouseReleased", x, y)
                selected = False
                if clear:
                    # Use Chromium's native editing command, not a synthesized
                    # DOM value assignment. Ctrl+A is not a text-editing command
                    # on macOS (it moves to line start) and a controlled input
                    # may re-render between individual keystrokes.
                    native = browser.js("""(() => {
                      const e=document.activeElement; if(!e||!['INPUT','TEXTAREA'].includes(e.tagName)) return {ok:false};
                      let ok=false; try { ok=e.select(); } catch {}
                      if(!ok || e.selectionStart!==0 || e.selectionEnd!==(e.value||'').length) {
                        try { ok=document.execCommand('selectAll'); } catch { ok=false; }
                      }
                      return {ok:ok && e.selectionStart===0 && e.selectionEnd===(e.value||'').length && (e.value||'').length>=0,start:e.selectionStart,end:e.selectionEnd};
                    })()""")
                    selected = bool(isinstance(native, dict) and native.get("ok"))
                if text:
                    browser.conn.send("Input.insertText", {"text": text}) if browser.conn is not None else None
                if clear and text:
                    # A native selection cleared by typing replaces the complete
                    # value. Verify the real control rather than assuming the
                    # selection command worked; never retry a delivered insert.
                    actual = browser.js("document.activeElement && document.activeElement.value")
                    if actual != text:
                        if not selected:
                            raise PreviewError("SETTLE_TIMEOUT", "Clear could not select the complete editable value; no text was replaced.", details={"delivered": False})
                        delivered = True
                        raise PreviewError("SETTLE_TIMEOUT", "The replacement text was inserted, but the native control did not equal the requested complete value. Observe before taking another action.", details={"delivered": True, "expectedCharacters": len(text), "actualCharacters": len(actual) if isinstance(actual, str) else None})
                delivered = True
                effect["typed"] = {"clear": clear, "characters": len(text or ""), "completeValueVerified": (actual == text) if clear and text else None}
            elif action == "select":
                live = target["live"]
                if not live.get("visible"):
                    raise PreviewError("TARGET_NOT_VISIBLE", "The select target is not visible.")
                if live.get("disabled"):
                    raise PreviewError("DISABLED", "The select target is disabled.")
                if live.get("tag") != "SELECT":
                    raise PreviewError("NOT_EDITABLE", "The target is not a native select control.")
                if not live.get("hitInside"):
                    raise PreviewError("OBSCURED", "The select is covered at its center.")
                value = raw_args.get("value")
                if not isinstance(value, (str, int, float)) or isinstance(value, bool):
                    raise PreviewError("INVALID_ARGS", "select needs a string/number value.")
                hit = round_live_target(live)
                x, y = live["center"]["x"], live["center"]["y"]
                browser.mouse("mousePressed", x, y)
                browser.mouse("mouseReleased", x, y)
                # Keyboard selection drives the real native control. This is
                # not a direct assignment to the page's state or DOM value.
                browser.send_key("Home")
                wanted = str(value)
                found = False
                for _ in range(256):
                    current = browser.js("document.activeElement && document.activeElement.tagName === 'SELECT' ? document.activeElement.value : null")
                    if current is None:
                        break
                    if current == wanted:
                        found = True
                        break
                    browser.send_key("ArrowDown")
                if not found:
                    # A native select popup may not be keyboard-navigable in
                    # headless Chromium. Do not mutate the control; report it.
                    raise PreviewError("TARGET_NOT_FOUND", "The requested option was not reachable through keyboard selection.", details={"value": wanted})
                browser.send_key("Enter")
                delivered = True
            elif action == "press":
                key = raw_args.get("key")
                if not isinstance(key, str) or not key or len(key) > 20:
                    raise PreviewError("INVALID_ARGS", "press needs a key name or one ASCII key.")
                mods = raw_args.get("modifiers") or []
                if not isinstance(mods, list) or any(str(m).lower() not in {"alt", "control", "ctrl", "meta", "cmd", "shift"} for m in mods):
                    raise PreviewError("INVALID_ARGS", "modifiers must contain alt, control, meta or shift.")
                flags = 0
                for m in mods:
                    flags |= {"alt": 1, "control": 2, "ctrl": 2, "meta": 4, "cmd": 4, "shift": 8}[str(m).lower()]
                # Validate the complete key spec before pressing a target;
                # an invalid key must never deliver half an input action.
                browser.key_spec(key, flags)
                if target is not None:
                    live = target["live"]
                    if not live.get("visible"):
                        raise PreviewError("TARGET_NOT_VISIBLE", "The key target is not visible.")
                    if live.get("disabled"):
                        raise PreviewError("DISABLED", "The key target is disabled.")
                    hit = round_live_target(live)
                    if not live.get("hitInside"):
                        raise PreviewError("OBSCURED", "The key target is covered at its center.")
                    x, y = live["center"]["x"], live["center"]["y"]
                    browser.mouse("mousePressed", x, y)
                    browser.mouse("mouseReleased", x, y)
                browser.send_key(key, flags)
                delivered = True
            elif action == "navigate":
                route = _route(raw_args.get("route") or raw_args.get("path") or "", instance.sdk.public_routes())
                query = _query(raw_args.get("query"))
                replace = raw_args.get("replace", False)
                if not isinstance(replace, bool):
                    raise PreviewError("INVALID_ARGS", "replace must be a boolean.")
                # Start navigation without awaiting its page promise from JS.
                # The mount's init RPC needs the Runner to pump the outbox;
                # awaiting here would hold the protocol turn until that RPC
                # timed out. The persisted state below waits for the actual
                # route; it never treats the click/dispatch as completion.
                browser.evaluate(f"void window.__preview.navigate({json.dumps({'route': route, 'query': query, 'replace': replace})}); true")
                delivered = True
                effect["navigation"] = {"requested": route, "replace": replace}
            elif action == "back":
                res = browser.js("window.__preview.back()")
                delivered = bool(isinstance(res, dict) and res.get("navigated"))
                effect["navigation"] = res
                if not delivered:
                    raise PreviewError("ROUTE_NOT_FOUND", "There is no earlier in-preview history entry to return to.", details={"reason": (res or {}).get("reason") if isinstance(res, dict) else None})
            elif action == "forward":
                res = browser.js("window.__preview.forward()")
                delivered = bool(isinstance(res, dict) and res.get("navigated"))
                effect["navigation"] = res
                if not delivered:
                    raise PreviewError("ROUTE_NOT_FOUND", "There is no next in-preview history entry.", details={"reason": (res or {}).get("reason") if isinstance(res, dict) else None})
            elif action == "reload":
                browser.evaluate("void window.__preview.reload(); true")
                delivered = True
            elif action == "setViewport":
                width = _int_in_range(raw_args.get("width"), browser.viewport["width"], 240, 3840, "args.width")
                height = _int_in_range(raw_args.get("height"), browser.viewport["height"], 240, 2160, "args.height")
                effect["viewport"] = browser.set_viewport(width, height)
                delivered = True
            elif action == "closeDialog":
                if browser.pending_dialog is not None:
                    browser.dismiss_native_dialog()
                    delivered = True
                    effect["nativeDialogDismissed"] = True
                else:
                    # Prefer a real close control inside the open dialog. If
                    # none is reachable, Escape is a real keyboard dismissal.
                    raw_nodes = raw_dom(browser)["nodes"]
                    open_dialogs = [n for n in raw_nodes if n.get("visible") and (n.get("role") == "dialog" or n.get("mcl_component") == "dialog")]
                    if not open_dialogs:
                        raise PreviewError("TARGET_NOT_FOUND", "No open dialog was found.")
                    close_node = next((n for n in raw_nodes if n.get("visible") and n.get("interactive") and (n.get("name") in {"×", "关闭", "Close", "close"} or "dialog-close" in str(n.get("key") or "")) and n.get("role") == "button"), None)
                    if close_node is not None:
                        live = browser.js(f"((key) => {{ const el=document.querySelector('#mcl-preview-host [data-mcl-instance-key=\"'+CSS.escape(key)+'\"]'); if(!el) return null; const r=el.getBoundingClientRect(); const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return {{found:true,center:{{x:r.left+r.width/2,y:r.top+r.height/2}},hitInside:Boolean(hit&&(hit===el||el.contains(hit))),visible:r.width>0&&r.height>0}}; }})({json.dumps(close_node['key'])})")
                        if live and live.get("visible") and live.get("hitInside"):
                            browser.mouse("mousePressed", live["center"]["x"], live["center"]["y"])
                            browser.mouse("mouseReleased", live["center"]["x"], live["center"]["y"])
                            delivered = True
                            hit = {"kind": "dialog-close", "componentId": close_node.get("component_id")}
                    if not delivered:
                        browser.send_key("Escape")
                        delivered = True
                        hit = {"kind": "keyboard", "key": "Escape"}
            elif action == "dismissDialog":
                if browser.pending_dialog is None:
                    raise PreviewError("TARGET_NOT_FOUND", "No native browser dialog is open.")
                browser.dismiss_native_dialog()
                delivered = True
            elif action == "runPoll":
                name = raw_args.get("pollName") or raw_args.get("name")
                if not isinstance(name, str) or not name:
                    raise PreviewError("INVALID_ARGS", "runPoll needs args.pollName from the paused manifest.")
                manifest = self._poll_manifest(instance)
                if not any(str(item.get("poll_name") or "") == name for item in manifest):
                    raise PreviewError("TARGET_NOT_FOUND", "No paused poll with that name is registered on this route.", details={"pollName": name, "available": [item.get("poll_name") for item in manifest]})
                delivered = True
                effect["pollRequested"] = name
                # runPoll is async and may issue page RPCs. Do not await its
                # promise inside evaluate: pump those RPCs through the outbox.
                browser.evaluate(f"void window.__preview.runPoll({json.dumps(name)}); true")
            # Wait for the effect to settle, but never retry a delivered action.
            after = self._observe(instance, mode="brief", capture=True)
            after_mutations = after.get("mutationCount", 0)
            changed = after_mutations != before_mutations or (before is not None and (before.get("route") != after.get("route") or before.get("query") != after.get("query") or before.get("text") != after.get("text")))
            effect.update({"delivered": delivered, "hit": hit, "mutations": int(after_mutations) - int(before_mutations or 0) if isinstance(before_mutations, (int, float)) and isinstance(after_mutations, (int, float)) else None,
                           "changed": changed, "location": {"route": instance.route, "query": dict(instance.query)}, "history": after.get("history"),
                           "stable": after.get("stable"), "state": after.get("state"), "runtime": after.get("runtime"), "structure": after.get("structure"), "checks": after.get("checks"), "screenshot": after.get("screenshot")})
            if not after.get("stable"):
                error = {"code": "SETTLE_TIMEOUT", "message": "The action was delivered, but the page did not become stable before the observation budget.", "retryable": False, "details": {"delivered": delivered, "seq": instance.seq}}
            elif after.get("runtime", {}).get("error"):
                error = after["runtime"]["error"]
            else:
                # Browser/renderer call facts and domain errors must not be
                # hidden by a dispatch-level success. A renderer fallback can
                # still return ok=true; surface its returned MCS error/last
                # call even when no page state error was raised.
                last_bad_call = next((c for c in reversed(after.get("runtime", {}).get("calls") or []) if c.get("outcome") not in {None, "OK"} and c.get("at", "") >= (before.get("capturedAt", "") if before else "")), None)
                if last_bad_call:
                    error = {"code": str(last_bad_call.get("outcome") or "RUNTIME_ERROR"), "message": "The rendered page reported an error after this input. Read runtime.Calls and observe again.", "retryable": False}
                else:
                    error = None
            if action == "closeDialog" and delivered and error is None:
                # Do not call a dialog dismissed merely because its handler
                # ran. The real rendered overlay is authoritative. This also
                # surfaces the known production DOM incremental-patch defect.
                residual = browser.js("Boolean(document.querySelector('#mcl-preview-host [data-mcl-dialog-overlay], #mcl-preview-host [data-mcl-dialog-open=true]'))")
                effect["visualDismissal"] = not bool(residual)
                if residual:
                    error = {"code": "RUNTIME_ERROR", "message": "The close input was delivered and the page handler ran, but the rendered dialog/overlay is still visible in the DOM. Do not assume the dialog was dismissed.", "retryable": False, "details": {"delivered": True, "visualDismissal": False, "seq": instance.seq}}
            response: Dict[str, Any] = {"ok": error is None and delivered, "execution": "local-preview", "previewId": instance.id, "revision": instance.revision, "method": "@ui." + action, "kind": "ui", "route": instance.route, "query": dict(instance.query), "seq": instance.seq, "surface": "browser", "delivered": delivered, "hit": hit, "effect": effect, "stable": after.get("stable"), "state": after.get("state"), "runtime": after.get("runtime"), "observation": after, "error": error, "idempotentReplay": False}
            instance.record_action("@ui." + action, "browser", "ok" if response["ok"] else str((error or {}).get("code") or "error"), seq=instance.seq, delivered=delivered)
            if key:
                instance.idempotent[key] = {"method": "@ui." + action, "args": copy.deepcopy(raw_args), "result": copy.deepcopy(response)}
                instance.idempotent_order.append(key)
                while len(instance.idempotent_order) > 256:
                    instance.idempotent.pop(instance.idempotent_order.pop(0), None)
            return response
        except PreviewError as exc:
            instance.record_action("@ui." + action, "browser", exc.code, delivered=delivered)
            if delivered and exc.code == "SETTLE_TIMEOUT":
                return {"ok": False, "execution": "local-preview", "previewId": instance.id, "revision": instance.revision, "method": "@ui." + action, "kind": "ui", "route": instance.route, "seq": instance.seq, "surface": "browser", "delivered": True, "hit": hit, "error": {"code": exc.code, "message": exc.message, "retryable": False}}
            raise
        finally:
            instance.in_flight = None
            instance.touch(self.clock())

    def status(self) -> Dict[str, Any]:
        with self._lock:
            expired = self.sweep()
            return {"ok": True, "execution": "local-preview", "active": [i.info() for i in self._instances.values() if i.active], "expiredThisSweep": [i["previewId"] for i in expired], "limits": {"maxActive": self.max_active, "idleTimeoutSec": self.idle_timeout, "evidenceTtlSec": self.evidence_ttl}, "evidenceCount": len(self._evidence), "orphansCleaned": self.orphans, "diagnostics": self._diagnostics[-12:]}

    def shutdown(self) -> Dict[str, Any]:
        with self._lock:
            for instance in list(self._instances.values()):
                if instance.active:
                    self._release_live(instance, "runner-shutdown")
            self._persist_evidence()
            return {"ok": True, "closed": [i.id for i in self._instances.values() if not i.active], "cleanupErrors": [i.id for i in self._instances.values() if i.cleanup.get("error")]}

    def diagnostics(self) -> Dict[str, Any]:
        binary = chrome_binary(self.chrome_path)
        version = chrome_version(binary) if binary is not None else None
        return {"ok": binary is not None, "execution": "local-preview", "sdkRoot": self.sdk_root, "sdkVersion": SDK_VERSION, "contractVersion": CONTRACT_VERSION, "rendererVersion": RENDERER_VERSION, "browser": {"available": binary is not None, "path": str(binary) if binary else None, "version": version[1] if version else None}, "limits": {"maxActive": self.max_active, "idleTimeoutSec": self.idle_timeout, "evidenceTtlSec": self.evidence_ttl}, "capabilities": {"local": ["compiled dom pages", "structured MCS/page methods", "real Chromium input and screenshots", "private logical data and asset copies"], "not_enabled": ["cloud-sandbox comparison", "real HTTP/email/payment/notifications", "named network/agent simulations", "automatic polling", "real Agent/skills/MCP/tasks", "native browser/system windows", "arbitrary uploaded asset loading"]}, "stateDir": str(self.state_dir), "dataRoot": str(self.data_root)}

    def evidence(self, args: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self._evidence_sweep()
            pid = str(args.get("previewId") or "")
            instance = self._instances.get(pid)
            entries = [self._public_artifact(e) for e in self._evidence.values() if e.get("previewId") == pid and float(e.get("expiresAtTs", 0)) > self.clock()]
            return {"ok": True, "previewId": pid, "active": bool(instance and instance.active), "artifacts": entries, "state": instance.info() if instance else None}

    def read_artifact(self, artifact_id: str) -> Tuple[Dict[str, Any], bytes]:
        with self._lock:
            return self._read_artifact(artifact_id)

    def cleanup_history(self) -> Dict[str, Any]:
        with self._lock:
            self._evidence_sweep()
            return {"ok": True, "evidenceCount": len(self._evidence)}
