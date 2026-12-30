"""The private browser boundary of one preview instance.

Only this module starts Chromium and talks to its per-session DevTools socket.
The page is generated files in a private capsule (no preview HTTP listener),
using the bundled production renderer. Chromium runs with a new temporary
profile and no extension loading. This is isolation from normal user profiles,
not a security sandbox for hostile MCL drafts; see docs/preview-local.md.
"""
from __future__ import annotations

from urllib.parse import urlsplit

import base64
import copy
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
 
from .errors import PreviewError
 
MAX_RPC_BYTES = 8 * 1024 * 1024
VERSION_RE = re.compile(r"(?:Chrome|Chromium)[ /]([0-9]+(?:\.[0-9]+)+)")
DEFAULT_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
 
def executable_candidates(explicit: str = "") -> List[Path]:
    candidates: List[Path] = []
    if explicit:
        candidates.append(Path(explicit).expanduser())
    env = os.environ.get("MCL_PREVIEW_CHROME", "").strip()
    if env:
        candidates.append(Path(env).expanduser())
    if os.name == "nt":
        for hive in (os.environ.get("PROGRAMFILES", ""), os.environ.get("PROGRAMFILES(X86)", ""), os.environ.get("LOCALAPPDATA", "")):
            if hive:
                candidates.append(Path(hive) / "Google/Chrome/Application/chrome.exe")
                candidates.append(Path(hive) / "Chromium/Application/chrome.exe")
    elif sys_platform() == "darwin":
        candidates.extend([
            Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            Path("/Applications/Chromium.app/Contents/MacOS/Chromium"),
            Path.home() / "Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            Path.home() / "Applications/Chromium.app/Contents/MacOS/Chromium",
        ])
    else:
        for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
            got = shutil.which(name)
            if got:
                candidates.append(Path(got))
    return candidates

def sys_platform() -> str:
    import sys
    return sys.platform

def chrome_binary(explicit: str = "") -> Optional[Path]:
    for p in executable_candidates(explicit):
        if p.is_file() and os.access(p, os.X_OK):
            return p.resolve()
    return None

def chrome_version(binary: Optional[Path]) -> Tuple[str, str]:
    if binary is None:
        raise PreviewError("PREVIEW_BROWSER_UNAVAILABLE", "No supported local Chromium engine was found. Install Google Chrome or Chromium, or set previewChromePath / MCL_PREVIEW_CHROME.", details={"component": "chromium"})
    try:
        proc = subprocess.run([str(binary), "--version"], capture_output=True, text=True, timeout=8, env={"PATH": os.defpath})
        raw = (proc.stdout or proc.stderr or "").strip()
    except Exception as exc:
        raise PreviewError("PREVIEW_BROWSER_UNAVAILABLE", f"Chromium did not report its version: {type(exc).__name__}") from exc
    match = VERSION_RE.search(raw)
    if not match:
        raise PreviewError("PREVIEW_BROWSER_UNAVAILABLE", "The selected executable is not a recognizable Chromium build.")
    return raw[:160], match.group(1)

def _free_port() -> int:
    with socket.socket() as found:
        found.bind(("127.0.0.1", 0))
        return int(found.getsockname()[1])

def _quota_bytes(path: Path, limit: int) -> int:
    total = 0
    for root, _, files in os.walk(path, followlinks=False):
        for name in files:
            try:
                p = Path(root) / name
                if not p.is_symlink():
                    total += p.stat().st_size
                    if total > limit:
                        return total
            except OSError:
                pass
    return total

def _secure_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass

def _remove_path(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path, ignore_errors=False)
    elif path.exists() or path.is_symlink():
        path.unlink()

class CDPConnection:
    def __init__(self, ws_url: str, *, timeout: float = 16.0, on_event: Any = None) -> None:
        from websockets.sync.client import connect
        self.ws = connect(ws_url, open_timeout=5, close_timeout=1, max_size=64 * 1024 * 1024, proxy=None)
        self.next_id = 0
        self.timeout = timeout
        self.events: List[Dict[str, Any]] = []
        self._send_lock = threading.Lock()
        self._waiters: Dict[int, Tuple[threading.Event, Dict[str, Any]]] = {}
        self._closed = False
        self._on_event = on_event
        self._reader = threading.Thread(target=self._read_loop, daemon=True, name="mcl-preview-cdp-recv")
        self._reader.start()

    def _read_loop(self) -> None:
        while not self._closed:
            try:
                raw = self.ws.recv(timeout=0.5)
            except TimeoutError:
                continue
            except Exception:
                break
            try:
                message = json.loads(raw)
            except Exception:
                continue
            wanted = message.get("id")
            if wanted is not None:
                with self._send_lock:
                    entry = self._waiters.get(int(wanted))
                if entry is not None:
                    box = entry[1]
                    if "error" in message:
                        box["error"] = message["error"]
                    else:
                        box["result"] = message.get("result") or {}
                    entry[0].set()
                continue
            self.events.append(message)
            if len(self.events) > 160:
                self.events.pop(0)
            if self._on_event is not None:
                try:
                    self._on_event(message)
                except Exception:
                    pass
        with self._send_lock:
            for event, box in self._waiters.values():
                box["error"] = {"message": "CDP connection closed"}
                event.set()

    def send(self, method: str, params: Optional[Dict[str, Any]] = None, *, timeout: Optional[float] = None) -> Dict[str, Any]:
        if self._closed:
            raise RuntimeError("CDP connection closed")
        event = threading.Event()
        box: Dict[str, Any] = {}
        with self._send_lock:
            self.next_id += 1
            wanted = self.next_id
            self._waiters[wanted] = (event, box)
        try:
            self.ws.send(json.dumps({"id": wanted, "method": method, "params": params or {}}))
            # Independent budget for each browser API. Long browser work cannot
            # silently extend a stopped or expired Runner operation.
            if not event.wait(timeout=timeout if timeout is not None else self.timeout):
                raise TimeoutError(f"{method}: protocol response timed out")
            if "error" in box:
                raise RuntimeError(f"{method}: {box['error'].get('message', 'CDP error')}")
            return box.get("result") or {}
        finally:
            with self._send_lock:
                self._waiters.pop(wanted, None)
 
    def evaluate(self, expression: str, *, by_value: bool = True, await_promise: bool = True) -> Any:
        result = self.send("Runtime.evaluate", {"expression": expression, "returnByValue": by_value, "awaitPromise": await_promise, "userGesture": True})
        if result.get("exceptionDetails"):
            detail = result["exceptionDetails"]
            raise RuntimeError(str(detail.get("exception", {}).get("description") or detail.get("text") or "JS exception"))
        return (result.get("result") or {}).get("value")
 
    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.ws.close()
        except Exception:
            pass
        with self._send_lock:
            for event, box in self._waiters.values():
                box["error"] = {"message": "CDP connection closed"}
                event.set()

class ChromiumSession:
    """A fixed-revision preview in an independent ephemeral Chromium context."""
 
    def __init__(
        self,
        *,
        preview_id: str,
        capsule_dir: Path,
        state_root: Path,
        host_css: str,
        appearance_version: str,
        viewport: Dict[str, int],
        theme: str,
        locale: str,
        timezone: str,
        color_scheme: str,
        reduced_motion: str,
        poll_polling: bool,
        chrome_path: str,
        timeout_ms: int,
        tool_workers: int = 2,
        tool_limit_bytes: int = 12_000_000,
        shot_bytes: int = 12_000_000,
        profile_bytes: int = 96 * 1024 * 1024,
    ) -> None:
        self.preview_id = preview_id
        self.capsule_dir = capsule_dir
        self.state_root = state_root
        self.profile = state_root / "chromium-profile"
        self.token = ""
        self.port = 0
        self.root_pid: Optional[int] = None
        self.conn: Optional[CDPConnection] = None
        self.main_target: Optional[str] = None
        self.document_html = ""
        self.closed = False
        self.workers = tool_workers
        self.tool_limit = tool_limit_bytes
        self.shot_limit = shot_bytes
        self.profile_limit = profile_bytes
        self.closed_reason = ""
        self.viewport = dict(viewport)
        self.dpr = 1.0
        self.theme = theme
        self.host_css = host_css
        self.appearance_version = appearance_version
        self.locale = locale
        self.timezone = timezone
        self.color_scheme = color_scheme
        self.reduced_motion = reduced_motion
        self.poll_polling = poll_polling
        self.binary = chrome_binary(chrome_path)
        label_digest = hashlib.sha256(f"{state_root}:{preview_id}".encode("utf-8")).hexdigest()[:18]
        self.browser_label = f"mcl-preview:{label_digest}"
        self.user_agent_raw, self.version = chrome_version(self.binary)
        self.tool_timeout = max(0.5, timeout_ms / 1000.0)
        self.suppress_dialogs = True
        self.blocked_navigation: List[str] = []
        self.asset_failures: List[Dict[str, str]] = []
        self._last_shot_key: Optional[str] = None
        self._last_shot_checked = 0.0
        self._last_shot_bytes: Optional[bytes] = None
        self._last_access_check = 0.0
        self._closed_lock = threading.Lock()
        self.dialogs: List[Dict[str, Any]] = []
        self.pending_dialog: Optional[Dict[str, Any]] = None
        self.console_errors: List[str] = []
        self._draining = False

    def launch(self, start_url: str = "") -> None:
        """Launch a private Chromium context with a static same-file preview capsule.

        The production renderer is loaded from this preview's private directory,
        never from a production website or the user's browser tabs. RPC travels
        only over the private CDP binding to this instance's SDK callback.
        """
        if self.closed:
            raise PreviewError("PREVIEW_EXPIRED", "Preview browser has already been released.")
        self.state_root = self.state_root.resolve()
        self.profile = self.profile.resolve()
        _secure_dir(self.state_root)
        _secure_dir(self.profile)
        self.port = _free_port()
        self.token = __import__("secrets").token_urlsafe(32)
        self.origin = "mcl-preview://local"
        self.base_url = self.origin + "/app"
        self.document_html = self.build_document_html()
        self._write_capsule()
        chrome = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                  "--disable-background-networking", "--disable-component-update", "--disable-sync",
                  "--disable-extensions", "--disable-default-apps", "--disable-breakpad", "--disable-crash-reporter",
                  "--metrics-recording-only", "--no-pings", "--hide-scrollbars", "--mute-audio",
                  "--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,msEdgeTranslate",
                  "--allow-file-access-from-files", "--disable-web-security", "--disable-features=BlockInsecurePrivateNetworkRequests",
                  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                  f"--lang={self.locale}", f"--user-data-dir={self.profile}", f"--remote-debugging-port={self.port}"]
        # The preview capsule is a file:// origin inside a fresh temporary
        # profile. Its browser has no route to the public network, and its
        # debug port is loopback-only. No user profile is opened or copied.
        if sys_platform() == "darwin" and os.environ.get("MCL_PREVIEW_BROWSER_NO_SANDBOX") == "1" or os.environ.get("DSH_SANDBOX_MODE", "").lower() in {"workspace-write", "read-only"} or (hasattr(os, "geteuid") and os.geteuid() == 0):
            chrome.append("--no-sandbox")
        # A file URL must be the initial document for this Chrome build under a
        # confined host; navigating an already-created target from about:blank
        # can leave the renderer stuck in loading. It is a generated capsule,
        # never a user file or a production Space page.
        chrome.append(self.base_url)
        try:
            self.proc = subprocess.Popen(
                [str(self.binary), *chrome],
                cwd=str(self.profile), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=(os.name != "nt"),
                env={"PATH": os.defpath, "TMPDIR": str(self.state_root), "HOME": str(self.state_root),
                     "LANG": self.locale, "TZ": self.timezone, "NO_PROXY": "localhost"},
            )
        except OSError as exc:
            raise PreviewError("PREVIEW_BROWSER_UNAVAILABLE", f"Chromium could not be launched: {type(exc).__name__}") from exc
        self.root_pid = self.proc.pid
        endpoint = f"http://127.0.0.1:{self.port}"
        deadline = time.monotonic() + 9.0
        version: Dict[str, Any] = {}
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                break
            try:
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(endpoint + "/json/version", timeout=0.5) as response:
                    version = json.loads(response.read(1024 * 1024))
                break
            except Exception:
                time.sleep(0.05)
        if not version.get("webSocketDebuggerUrl"):
            self.release()
            raise PreviewError("PREVIEW_BROWSER_UNAVAILABLE", "Chromium did not open a local debug connection.", details={"version": self.version})
        ws = None
        for _ in range(150):
            for item in self._targets():
                if item.get("type") == "page" and str(item.get("url") or "").startswith(self.base_url):
                    self.main_target = str(item.get("id") or "")
                    ws = item.get("webSocketDebuggerUrl")
                    break
            if ws:
                break
            time.sleep(0.035)
        if not ws:
            self.release()
            raise PreviewError("PREVIEW_BROWSER_UNAVAILABLE", "The isolated preview page target was not found.")
        self.conn = CDPConnection(str(ws), timeout=min(14.0, max(2.0, self.tool_timeout)), on_event=self._on_event)
        self._setup_page(self.base_url)

    def _write_capsule(self) -> None:
        """Materialize only generated, versioned files inside the private root."""
        capsule = self.state_root / "capsule"
        _secure_dir(capsule)
        self.capsule_dir = capsule
        for name in ("preview-app.js", "build.json"):
            data = (Path(__file__).resolve().parents[2] / "host" / name).read_bytes()
            (capsule / name).write_bytes(data)
        boot = json.dumps({"previewId": self.preview_id, "origin": self.origin, "appPath": self.origin, "runtime": self.runtime_info,
                           "pages": self.pages, "bootRoute": self.snapshot["route"], "bootQuery": self.snapshot["query"],
                           "viewport": self.viewport, "appearance": {"id": self.appearance_version, "theme": self.theme},
                           "toolTimeoutMs": int(self.tool_timeout * 1000), "dataVersion": self.snapshot["dataVersion"],
                           "revision": self.snapshot["revision"]}, ensure_ascii=False).replace("</", "<\\/")
        page_script = "window.__MCL_PREVIEW_BOOT__ = " + boot + ";"
        (capsule / "page.js").write_text(page_script, encoding="utf-8")
        html = self.build_document_html()
        for suffix, file_name in (("app.js", "preview-app.js"), ("page.js", "page.js")):
            html = html.replace('src="/__mcl_preview__/' + self.token + '/' + suffix + '"', 'src="' + (capsule / file_name).as_uri() + '"')
        (capsule / "index.html").write_text(html, encoding="utf-8")
        self.base_url = (capsule / "index.html").as_uri()

    def build_document_html(self) -> str:
        """A static shell with only the versioned host appearance and renderer."""
        theme = self.theme
        appearance = {
            "website": {"surface": "#f4f8f7", "ink": "#102426", "muted": "#5d706f", "line": "#d6e3e0", "text": "#102426", "accent": "#0d766f"},
            "desktop": {"surface": "#f4f7f6", "ink": "#14171c", "muted": "#6b7280", "line": "#e4ebe9", "text": "#14171c", "accent": "#0e9488"},
            "neutral": {"surface": "#ffffff", "ink": "#111827", "muted": "#667085", "line": "#e5e7eb", "text": "#111827", "accent": "#2563eb"},
        }.get(theme, {"surface": "#ffffff", "ink": "#111827", "muted": "#667085", "line": "#e5e7eb", "text": "#111827", "accent": "#2563eb"})
        return (
            "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
            "<meta name=\"referrer\" content=\"no-referrer\">"
            "<meta name=\"x-mcl-preview-environment\" content=\"" + self.appearance_version + "\">"
            "<title>MCL Preview</title>"
            "<style id=\"mcl-preview-host-appearance\">" + self.host_css.replace("</style", "<\\/style") + "</style>"
            "<script>window.__mclPreviewRpcSend = (packet) => { const object = JSON.parse(packet); window.__mclPreviewRpcPending = window.__mclPreviewRpcPending || {}; window.__mclPreviewRpcPending[object.id] = JSON.stringify(object); }; window.__mclPreviewRpcOutbox = () => { const box = window.__mclPreviewRpcPending || {}; window.__mclPreviewRpcPending = {}; return JSON.stringify(box); };</script>"
            "<script src=\"/__mcl_preview__/" + self.token + "/page.js\"></script>"
            "</head><body style=\"margin:0\"><div id=\"app\" class=\"spaces-viewer\"><main class=\"spaces-viewer-main\"><div class=\"spaces-viewer-stage\"><div id=\"mcl-preview-host\" class=\"spaces-viewer-render-host\"></div></div></main></div>"
            "<script src=\"/__mcl_preview__/" + self.token + "/app.js\"></script></body></html>"
        )

    def _on_event(self, message: Dict[str, Any]) -> None:
        method = message.get("method")
        params = message.get("params") or {}
        if method == "Runtime.exceptionThrown":
            self.asset_failures.append({"url": "page-script", "error": "RUNTIME_ERROR"})
        elif method == "Page.javascriptDialogOpening":
            # Native browser dialogs cannot own or hang the host window.
            self.dialogs.append({"type": str(params.get("type") or ""), "message": str(params.get("message") or "")[:240]})
            if len(self.dialogs) > 16:
                self.dialogs.pop(0)
            self.pending_dialog = {"type": str(params.get("type") or ""), "message": str(params.get("message") or "")[:240]}
        elif method == "Runtime.consoleAPICalled" and params.get("type") == "error":
            self.console_errors.append("console-error")
            if len(self.console_errors) > 12:
                self.console_errors.pop(0)

    def _targets(self) -> List[Dict[str, Any]]:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for _ in range(3):
            try:
                with opener.open(f"http://127.0.0.1:{self.port}/json/list", timeout=2) as response:
                    rows = json.loads(response.read(4 * 1024 * 1024))
                if isinstance(rows, list):
                    return rows
            except Exception:
                time.sleep(0.06)
        return []
 
    def _setup_page(self, start_url: str) -> None:
        c = self.require_conn()
        c.send("Page.enable")
        c.send("Runtime.enable")
        c.send("DOM.enable")
        c.send("Network.enable", {"maxTotalBufferSize": 4 * 1024 * 1024, "maxResourceBufferSize": 1_000_000})
        c.send("Network.setCacheDisabled", {"cacheDisabled": True})
        c.send("Network.setBlockedURLs", {"urls": ["http://*", "https://*", "ws://*", "wss://*", "ftp://*"]})
        c.send("Emulation.setDeviceMetricsOverride", {"width": self.viewport["width"], "height": self.viewport["height"], "deviceScaleFactor": self.dpr, "mobile": False, "screenWidth": self.viewport["width"], "screenHeight": self.viewport["height"]})
        c.send("Emulation.setLocaleOverride", {"locale": self.locale})
        if self.timezone:
            c.send("Emulation.setTimezoneOverride", {"timezoneId": self.timezone})
        c.send("Emulation.setEmulatedMedia", {"media": "screen", "features": [{"name": "prefers-color-scheme", "value": self.color_scheme}, {"name": "prefers-reduced-motion", "value": self.reduced_motion}]})
        self.wait_for(lambda: bool(self.evaluate("Boolean(window.__MCL_PREVIEW_STATE__ && window.__MCL_PREVIEW_STATE__.ready)")), timeout=6)
        self.wait_for(lambda: bool(self._drain_rpc()), timeout=6)

    def _drain_rpc(self) -> bool:
        """Serve only the private outbox of this page; no network RPC endpoint."""
        if self.closed or self.conn is None or self._draining:
            return False
        self._draining = True
        try:
            outbox = self.evaluate("window.__mclPreviewRpcOutbox ? window.__mclPreviewRpcOutbox() : '{}'") or "{}"
            for item in json.loads(outbox).values():
                packet = json.loads(item)
                ident = packet.get("id")
                name = str(packet.get("name") or "")
                payload = packet.get("body") or {}
                if not isinstance(payload, dict) or len(json.dumps(payload)) > MAX_RPC_BYTES:
                    reply = {"isSuccess": False, "structuredError": {"code": "RUNTIME_ERROR", "message": "Preview RPC payload is invalid."}}
                elif payload.get("previewId") != self.preview_id:
                    reply = {"isSuccess": False, "structuredError": {"code": "PREVIEW_EXPIRED", "message": "RPC does not belong to this preview."}}
                elif name not in {"page_action", "mcs_bridge"} or not callable(self.on_rpc):
                    reply = {"isSuccess": False, "structuredError": {"code": "RUNTIME_ERROR", "message": "Preview runtime is not ready."}}
                else:
                    reply = self.on_rpc(name, payload)
                self.evaluate(f"window.__mclPreviewResolve({json.dumps(ident)}, {json.dumps(json.dumps(reply, ensure_ascii=False))})")
            return bool(outbox and outbox != "{}")
        except Exception:
            return False
        finally:
            self._draining = False

    @property
    def current_url(self) -> str:
        return str(self.evaluate("window.location.href") or "")
 
    def wait_for(self, predicate: Any, *, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.025)
        raise TimeoutError("Preview page did not finish booting")
 
    def require_conn(self) -> CDPConnection:
        if self.closed or self.conn is None:
            raise PreviewError("PREVIEW_EXPIRED", "The preview browser is no longer live.")
        return self.conn
 
    def activity(self, now: Optional[float] = None) -> float:
        return float(self.evaluate("window.__MCL_PREVIEW_STATE__?.lastMutation || 0") or 0) / 1000.0
 
    def evaluate(self, expression: str) -> Any:
        try:
            return self.require_conn().evaluate(expression)
        except PreviewError:
            raise
        except Exception as exc:
            raise PreviewError("RUNTIME_ERROR", "The preview page script failed.", details={"exception": type(exc).__name__}) from exc

    def pump(self) -> None:
        self._drain_rpc()
 
    def mark_mutation(self) -> None:
        try:
            self.evaluate("window.__MCL_PREVIEW_STATE__.lastMutation = Date.now()")
        except PreviewError:
            pass
 
    def settle(self, timeout_ms: Optional[int] = None, *, quiet_ms: int = 220) -> Dict[str, Any]:
        try:
            result = self.evaluate(f"window.__preview.settle({json.dumps({'timeoutMs': timeout_ms or min(8000, int(self.tool_timeout * 1000)), 'quietMs': quiet_ms})})")
        except PreviewError as exc:
            if self.closed:
                raise
            raise PreviewError("RUNTIME_ERROR", exc.message) from exc
        except Exception as exc:
            raise PreviewError("RUNTIME_ERROR", "Preview structure could not be observed.", details={"exception": type(exc).__name__}) from exc
        self._drain_rpc()
        if not isinstance(result, dict):
            raise PreviewError("RUNTIME_ERROR", "Preview observation returned no result.")
        return result
 
    def js(self, script: str, *, timeout: Optional[float] = None) -> Any:
        """Observation-only script; called only from trusted Runner code."""
        c = self.require_conn()
        try:
            value = c.evaluate(script, await_promise=True)
            self._drain_rpc()
            return value
        except Exception as exc:
            raise PreviewError("RUNTIME_ERROR", "Preview observation could not be completed.", details={"exception": type(exc).__name__}) from exc
 
    def set_viewport(self, width: int, height: int) -> Dict[str, Any]:
        c = self.require_conn()
        self.viewport = {"width": width, "height": height}
        c.send("Emulation.setDeviceMetricsOverride", {"width": width, "height": height, "deviceScaleFactor": self.dpr, "mobile": False, "screenWidth": width, "screenHeight": height})
        try:
            c.send("Page.bringToFront")
        except Exception:
            pass
        return {"width": width, "height": height, "pixels": {"width": int(width * self.dpr), "height": int(height * self.dpr)}, "dpr": self.dpr}
 
    def key_spec(self, key: str, modifiers: int) -> Tuple[Dict[str, Any], int]:
        # Closed mapping. Printable characters use text insertion in type();
        # press() models navigation and editing keys, including modifier flags.
        named = {
            "Enter": (13, "\r"), "Tab": (9, "\t"), "Escape": (27, ""), "Backspace": (8, ""),
            "Delete": (46, ""), "ArrowLeft": (37, ""), "ArrowUp": (38, ""), "ArrowRight": (39, ""), "ArrowDown": (40, ""),
            "Home": (36, ""), "End": (35, ""), "PageUp": (33, ""), "PageDown": (34, ""),
            "Space": (32, " "), " ": (32, " "),
        }
        if key in named:
            code, text = named[key]
            vk = code
            k = " " if key in ("Space", " ") else key
        elif len(key) == 1 and key.isalpha():
            k = key.upper() if modifiers & 8 else key
            code = ord(k.upper())
            vk = code
            text = k
        elif len(key) == 1 and key.isdigit():
            k, code, vk, text = key, ord(key), ord(key), key
        else:
            raise PreviewError("INVALID_ARGS", f"Unsupported press key: {key}. Use a key name or one ASCII letter/digit.")
        # CDP modifiers: Alt=1, Ctrl=2, Meta=4, Shift=8.
        payload = {"key": k, "code": key if len(key) > 1 else (f"Key{key.upper()}" if key.isalpha() else f"Digit{key}"), "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": code,
                   "modifiers": modifiers, "text": text if text and not (modifiers & (1 | 2 | 4)) else ""}
        if key in named and len(key) > 1:
            payload["code"] = key
        return payload, code
 
    def send_key(self, key: str, modifiers: int = 0) -> Dict[str, Any]:
        c = self.require_conn()
        spec, _ = self.key_spec(key, modifiers)
        c.send("Input.dispatchKeyEvent", {"type": "rawKeyDown", **spec})
        if spec.get("text"):
            c.send("Input.dispatchKeyEvent", {"type": "char", **spec})
        c.send("Input.dispatchKeyEvent", {"type": "keyUp", **spec})
        return {"key": key, "modifiers": modifiers}
 
    def dismiss_native_dialog(self) -> bool:
        if self.pending_dialog is None:
            return False
        self.require_conn().send("Page.handleJavaScriptDialog", {"accept": False})
        self.pending_dialog = None
        return True

    def mouse(self, kind: str, x: float, y: float, button: str = "left", click_count: int = 1, modifiers: int = 0) -> None:
        c = self.require_conn()
        c.send("Input.dispatchMouseEvent", {"type": kind, "x": x, "y": y, "button": button if kind != "mouseMoved" else "none",
                                            "buttons": (1 if button == "left" else 2 if button == "right" else 0) if kind != "mouseReleased" and kind != "mouseMoved" else 0,
                                            "clickCount": click_count, "modifiers": modifiers})
 
    def screenshot(self, *, clip: Optional[Dict[str, Any]] = None, full_page: bool = False) -> Tuple[bytes, Dict[str, Any]]:
        c = self.require_conn()
        if self.pending_dialog is not None:
            raise PreviewError("DIALOG_OPEN", "A native browser dialog is open. Use @ui.closeDialog to dismiss it.", details={"dialog": self.pending_dialog})
        params: Dict[str, Any] = {"format": "png", "fromSurface": True, "captureBeyondViewport": bool(full_page or clip)}
        if clip is not None:
            params["clip"] = clip
        elif full_page:
            metrics = c.send("Page.getLayoutMetrics")
            size = metrics.get("cssContentSize") or metrics.get("contentSize") or {}
            width = max(self.viewport["width"], float(size.get("width", self.viewport["width"])))
            height = max(self.viewport["height"], float(size.get("height", self.viewport["height"])))
            if width > 16384 or height > 16384 or width * height > 160_000_000:
                raise PreviewError("INVALID_ARGS", "Full-page area exceeds the preview image bounds; use a viewport or target-region PNG.")
            params["clip"] = {"x": 0, "y": 0, "width": width, "height": height, "scale": self.dpr}
        raw = c.send("Page.captureScreenshot", params)
        data = base64.b64decode(str(raw.get("data") or ""))
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise PreviewError("RUNTIME_ERROR", "Chromium did not return a PNG frame.")
        if len(data) > self.shot_limit:
            raise PreviewError("INVALID_ARGS", "The preview image exceeds the configured PNG byte budget.", details={"bytes": len(data), "limit": self.shot_limit})
        metrics = c.send("Page.getLayoutMetrics")
        size = metrics.get("cssLayoutViewport") or metrics.get("layoutViewport") or {}
        return data, {"pixels": {"width": int.from_bytes(data[16:20], "big"), "height": int.from_bytes(data[20:24], "big")},
                      "viewport": dict(self.viewport), "cssViewport": {"width": size.get("clientWidth"), "height": size.get("clientHeight")},
                      "kind": "viewport" if clip is None and not full_page else ("full-page" if full_page else "target"), "mime": "image/png"}
 
    def assert_profile_bounded(self) -> None:
        now = time.monotonic()
        if now - self._last_access_check < 1.0:
            return
        self._last_access_check = now
        if _quota_bytes(self.profile, self.profile_limit) > self.profile_limit:
            raise PreviewError("PREVIEW_QUOTA_EXCEEDED", "The preview temporary profile exceeded its configured byte budget.")
 
    def current_pid_roots(self) -> List[int]:
        if self.root_pid is None:
            return []
        return [int(self.root_pid)]
 
    def release(self) -> Dict[str, Any]:
        if self.closed:
            return {"released": False, "alreadyReleased": True, "error": None}
        self.closed = True
        self.closed_reason = "released"
        failure: Optional[str] = None
        if self.conn is not None:
            try:
                self.conn.send("Browser.close", timeout=2)
            except Exception:
                pass
            self.conn.close()
            self.conn = None
        child = getattr(self, "proc", None)
        if child is not None and child.poll() is None:
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try:
                    child.terminate()
                    child.wait(timeout=2)
                except Exception:
                    try:
                        child.kill()
                        child.wait(timeout=2)
                    except Exception as exc:
                        failure = f"chromium-stop: {type(exc).__name__}"
        # Kill descendants by their private profile flag if a browser helper
        # escaped the process group. Never touch other previews' or user tabs.
        self._kill_profile_processes()
        for _ in range(12):
            try:
                _remove_path(self.profile)
                break
            except FileNotFoundError:
                break
            except OSError:
                time.sleep(0.08)
        if self.profile.exists():
            failure = failure or "profile-cleanup-failed"
        return {"released": failure is None, "alreadyReleased": False, "error": failure}
 
    def _kill_profile_processes(self) -> None:
        # Process-group kill handles the normal path on POSIX. Windows uses
        # taskkill below when the job can be identified by our profile path.
        if os.name != "nt" and getattr(self, "proc", None) is not None:
            try:
                os.killpg(self.proc.pid, 15)
            except ProcessLookupError:
                pass
            except Exception:
                pass
        elif os.name == "nt" and self.root_pid is not None:
            subprocess.run(
                ["taskkill", "/PID", str(self.root_pid), "/T", "/F"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=6, check=False,
            )
 
    def assert_alive(self) -> None:
        if self.closed or getattr(self, "proc", None) is None or self.proc.poll() is not None:
            raise PreviewError("RUNTIME_ERROR", "The preview Chromium process is no longer running.")
 
    def harness_health(self) -> Dict[str, Any]:
        self.assert_alive()
        return self.evaluate("""(() => {
          const s = window.__MCL_PREVIEW_STATE__;
          return s ? {ready:s.ready, firstRender:s.firstRendered, initDone:s.initDone, pendingRpc:s.pendingRpc, error:s.error, route:s.route, query:s.query, mutationAt:s.lastMutation, epoch:s.epoch} : null;
        })()""") or {}
