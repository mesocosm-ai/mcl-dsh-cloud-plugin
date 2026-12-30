"""Long-lived local Runner process used by the DSH adapter.

The process owns the preview SDK/browser instances and a wall-clock reaper. It
has no listening socket: requests arrive as newline-delimited JSON on stdin and
responses leave on stdout. Keep stdout clean for the protocol.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from typing import Any, Dict

from .engine import PreviewRunner
from .errors import PreviewError

def _install_relocatable_runtime() -> None:
    """Use shipped SDK/transport when invoked from a packaged Mesocosm client.

    Appending rather than prepending preserves an explicit developer SDK/venv;
    a real caller-supplied sdk_root is still verified by SdkPreviewHost. The
    payload has no site-packages installer or arbitrary third-party plugins.
    """
    from pathlib import Path
    runtime = Path(__file__).resolve().parents[1]
    for path in (runtime / "vendor", runtime / "sdk"):
        if path.is_dir():
            value = str(path)
            if value not in sys.path:
                sys.path.append(value)


_install_relocatable_runtime()


def _serve(args: argparse.Namespace) -> int:
    # Preserve a private protocol stream, then route accidental SDK/library
    # prints to stderr so they cannot corrupt a response line.
    protocol_fd = os.dup(1)
    os.dup2(2, 1)
    protocol = os.fdopen(protocol_fd, "w", encoding="utf-8", buffering=1)
    write_lock = threading.Lock()

    def send(value: Dict[str, Any]) -> None:
        with write_lock:
            protocol.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")
            protocol.flush()

    runner = PreviewRunner(
        state_dir=args.state_dir, sdk_root=args.sdk_root, data_root=args.data_dir,
        workspace_root=args.workspace_root, idle_timeout=args.idle_timeout,
        evidence_ttl=args.evidence_ttl, max_active=args.max_active,
        poll_polling=args.poll_polling, tool_timeout_ms=args.tool_timeout_ms,
        chrome_path=args.chrome_path,
    )
    stop = threading.Event()

    def reaper() -> None:
        # Uses the Runner's injected wall clock; never waits for a tool call.
        while not stop.wait(args.reap_interval):
            try:
                with runner._lock:
                    runner.sweep()
                    # Evidence retention is independent of a browser lease.
                    runner._evidence_sweep()
            except Exception as exc:
                with runner._lock:
                    runner._diagnostics.append({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "kind": "reaper", "error": type(exc).__name__})

    threading.Thread(target=reaper, daemon=True, name="mcl-preview-reaper").start()
    send({"ready": True, "execution": "local-preview", "pid": os.getpid(), "protocol": 1})
    try:
        for raw in sys.stdin:
            if not raw.strip():
                continue
            ident: Any = None
            try:
                request = json.loads(raw)
                if not isinstance(request, dict):
                    raise PreviewError("INVALID_ARGS", "Runner request must be an object.")
                ident = request.get("id")
                action = str(request.get("action") or "")
                payload = request.get("args") or {}
                if not isinstance(payload, dict):
                    raise PreviewError("INVALID_ARGS", "Runner args must be an object.")
                if action == "ping":
                    result = runner.status()
                elif action == "diagnostics":
                    result = runner.diagnostics()
                elif action == "status":
                    result = runner.status()
                elif action == "preview_open":
                    result = runner.open(payload)
                elif action == "preview_get":
                    result = runner.get(payload)
                elif action == "preview_reset":
                    result = runner.reset(payload)
                elif action == "preview_close":
                    result = runner.close(payload)
                elif action == "invoke":
                    result = runner.invoke(payload)
                elif action == "evidence":
                    result = runner.evidence(payload)
                elif action == "cleanup":
                    result = runner.cleanup_history()
                elif action == "shutdown":
                    result = runner.shutdown()
                    send({"id": ident, "ok": True, "result": result})
                    break
                else:
                    raise PreviewError("INVALID_ARGS", f"Unknown preview Runner action: {action}")
                send({"id": ident, "ok": True, "result": result})
            except PreviewError as exc:
                send({"id": ident, "ok": False, "result": exc.as_payload(execution="local-preview")})
            except Exception as exc:
                send({"id": ident, "ok": False, "result": {"ok": False, "execution": "local-preview", "error": {"code": "RUNTIME_ERROR", "message": f"Preview Runner failed: {type(exc).__name__}", "retryable": False}}})
    finally:
        stop.set()
        try:
            runner.shutdown()
        except Exception:
            pass
        try:
            protocol.close()
        except Exception:
            pass
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="MCL local preview Runner (private stdio protocol)")
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--sdk-root", required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--workspace-root", default="")
    parser.add_argument("--idle-timeout", type=int, default=1800)
    parser.add_argument("--evidence-ttl", type=int, default=48 * 3600)
    parser.add_argument("--max-active", type=int, default=1)
    parser.add_argument("--poll-polling", action="store_true")
    parser.add_argument("--tool-timeout-ms", type=int, default=15_000)
    parser.add_argument("--chrome-path", default="")
    parser.add_argument("--reap-interval", type=float, default=0.25)
    return _serve(parser.parse_args())


if __name__ == "__main__":
    raise SystemExit(main())
