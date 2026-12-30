"""Mesocosm client packaging contract: bundled SDK + pure-Python websocket payload."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]

def test_vendored_runtime_manifest_matches_files_only_python_and_no_private_cache():
    build = json.loads((ROOT / 'runtime/vendor-python.build.json').read_text(encoding='utf-8'))
    assert build['schemaVersion'] == 1 and build['sdk']['version'] == '0.7.0'
    assert build['websockets']['version'] == '17.4' and build['websockets']['license'] == 'BSD-3-Clause'
    for name, base in [('sdk', ROOT / 'runtime/sdk/mcl_sdk'), ('websockets', ROOT / 'runtime/vendor/websockets')]:
        rows = build[name]['files']
        actual = sorted(p.relative_to(base).as_posix() for p in base.rglob('*') if p.is_file())
        assert actual == sorted(rows), f'regenerate preview runtime after editing {name} ({len(actual)} vs {len(rows)} files)'
        for rel, digest in rows.items():
            assert hashlib.sha256((base / rel).read_bytes()).hexdigest() == digest, rel
            assert '__pycache__' not in rel and not rel.endswith(('.pyc', '.so', '.pyd'))
        assert 'LICENSE' in rows if name == 'websockets' else True
    sdk = build['sdk']['files']
    for rel in ['application/compiler/page_compiler.py','application/runtime/executor.py','application/runtime/datastore.py','domain/parser/flow_ir.py','infrastructure/repository/snapshot_repo.py']:
        assert rel in sdk
    assert not any(rel.startswith(('domain', 'application', 'infrastructure')) and '/test' in rel for rel in sdk)
    doc = (ROOT / 'runtime/vendor/README.md').read_text(encoding='utf-8')
    assert 'BSD-3-Clause' in doc and 'do not' in doc.lower()

def test_interpreter_loads_bundled_modules_without_pythonpath_cwd_or_checkout(tmp_path):
    # Isolated mode (-I) omits PYTHONPATH and implicit cwd; only the payload
    # copied to an independent location plus host-provided Pydantic is visible.
    # This catches accidental reliance on the workspace SDK, virtualenv or runner.
    copy = tmp_path / 'client-preview'
    shutil.copytree(ROOT / 'runtime/mcl_preview', copy / 'mcl_preview', ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    shutil.copytree(ROOT / 'runtime/sdk', copy / 'sdk')
    shutil.copytree(ROOT / 'runtime/vendor', copy / 'vendor')
    script = '''
import os,sys
sys.path[:0]=[sys.argv[1],sys.argv[2]]
import mcl_preview.runner as run
from websockets.sync.client import connect
from websockets.frames import apply_mask
from mcl_sdk.application.compiler.page_compiler import PageArtifactCompiler
from mcl_sdk.application.compiler.orchestrator import CompileOrchestrator, CompileRequest
from mcl_sdk.application.runtime.executor import MCSExecutionRuntime
from mcl_sdk.application.runtime.datastore import InMemoryDataStore
assert callable(apply_mask)
assert 'site-packages' not in __import__('mcl_sdk').__file__
assert str(__import__('websockets').__file__).startswith(sys.argv[2])
print('OK', sys.version.split()[0], __import__('pydantic').__version__, __import__('websockets').__version__)
'''
    completed = subprocess.run([sys.executable, '-I', '-B', '-c', script, str(copy), str(copy / 'vendor')], cwd=tmp_path, env={}, capture_output=True, text=True, timeout=15)
    assert completed.returncode == 0, completed.stderr[-1800:]
    assert completed.stdout.startswith('OK ')

def test_runner_fails_closed_for_missing_vendor_transport_without_leaking_to_system_packages(tmp_path):
    # On this developer host the interpreter may have a general websockets
    # package. Simulate a deployed broken payload by omitting the vendor dir
    # and verifying the runner's own bootstrap notices the missing dependency
    # through its isolated-run failure, not by attempting to contact a service.
    copy = tmp_path / 'preview-only'
    shutil.copytree(ROOT / 'runtime/mcl_preview', copy / 'mcl_preview', ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    script = '''
import sys
try:
 from mcl_preview.browser import ChromiumSession
 from websockets.sync.client import connect
except ImportError as e:
 print('IMPORT_REJECTED',e.name)
 raise SystemExit(3)
print('HOST_HAS_TRANSPORT')
'''
    # `-S` removes all site-packages. The runner bootstrap may only append
    # SDK/vendor beside itself, so without vendor the import must fail.
    completed = subprocess.run([sys.executable, '-I', '-S', '-B', '-c', script], cwd=copy, env={}, capture_output=True, text=True, timeout=15)
    assert completed.returncode == 3, completed.stdout + completed.stderr
    assert 'IMPORT_REJECTED' in completed.stdout
