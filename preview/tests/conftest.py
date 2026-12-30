from pathlib import Path
import sys
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "runtime"))
SDK = Path(__file__).resolve().parents[3] / "mesocosm"

@pytest.fixture(scope="session")
def sdk_root():
    assert (SDK / "mcl_sdk").is_dir(), "Set up the editable mcl_sdk checkout alongside the plugin."
    return str(SDK)

@pytest.fixture
def mk(tmp_path, sdk_root):
    from mcl_preview.engine import PreviewRunner
    runners = []
    def make(**kw):
        defaults = dict(state_dir=str(tmp_path / "state"), data_root=str(tmp_path / "data"), sdk_root=sdk_root, tool_timeout_ms=8500, idle_timeout=60)
        defaults.update(kw)
        r = PreviewRunner(**defaults); runners.append(r); return r
    yield make
    for r in runners:
        out = r.shutdown(); assert not out.get("cleanupErrors"), out
