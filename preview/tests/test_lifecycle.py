"""Lifecycle lease, history-only reads, revoke and cleanup (no waits for 30m)."""
import hashlib, json, os
from pathlib import Path
import pytest
from mcl_preview.errors import PreviewError
from mcl_preview.engine import PreviewRunner

BASE = '<view>\n[page]\n  [text]\n    {"id":"label","text":"$self.n"}\n[/page]\n</view>\n<script>\nstate:\n  n(Str): "first"\ndef init:\n    @flow:\n        self.n = "changed"\n</script>'

def test_fake_clock_activity_idle_expiry_history_and_clean_recovery(mk):
    now = [1_000_000.0]
    r = mk(max_active=1, idle_timeout=60, evidence_ttl=180, clock=lambda: now[0])
    o = r.open({"source":{"kind":"inline","sources":{"main.mcl":BASE}}}); pid = o["previewId"]; inst = r._instances[pid]
    original = inst.deadline; assert original == now[0] + 60
    initial_artifact = o["observation"]["screenshot"]["artifactId"]
    initial_seq = o["observation"]["seq"]; inst_dom_pid = inst.browser.proc.pid
    root = inst.root
    # valid current get is activity; history-only get must not extend the lease
    now[0] += 20; current = r.get({"previewId":pid}); assert inst.deadline == now[0] + 60
    # Reading the current observation explicitly (even by seq) is activity.
    now[0] += 10; old = r.get({"previewId":pid,"seq":initial_seq}); assert inst.deadline == now[0] + 60 and old["historyOnly"] is False
    assert old["observation"]["text"].strip() == "changed"
    now[0] += 10; v = r.invoke({"previewId":pid,"method":"@ui.setViewport","args":{"width":390,"height":720}}); assert v["ok"] and inst.deadline == now[0] + 60
    now[0] += 10; before_read = inst.deadline; old = r.get({"previewId":pid,"seq":initial_seq}); assert inst.deadline == before_read
    assert old["historyOnly"] is True and old["observation"]["text"].strip() == "changed"
    # An accepted action extends the lease and returns a new observation.
    # Past deadline, with no calls: status evaluates the wall clock, not a timer.
    now[0] += 60; st = r.status(); assert pid in st["expiredThisSweep"] and st["active"] == []
    assert inst.state == "expired" and inst.end_reason == "idle" and inst.sdk is None and inst.browser is None
    assert not root.exists() and inst.cleanup["browser"]["released"] is True and inst.cleanup["error"] is None
    with pytest.raises(ProcessLookupError): os.kill(inst_dom_pid, 0)
    # Old identity and tokens fail, no implicit residency/reopen
    with pytest.raises(PreviewError) as ex: r.invoke({"previewId":pid,"method":"@ui.setViewport","args":{"width":900,"height":720}})
    assert ex.value.code == "PREVIEW_EXPIRED" and ex.value.details["reason"] == "idle"
    with pytest.raises(PreviewError) as ex: r.get({"previewId":pid})
    assert ex.value.code == "PREVIEW_EXPIRED"
    hist_styles = r.get({"previewId":pid,"seq":initial_seq,"styles":True})
    assert hist_styles["historyOnly"] is True and hist_styles["observation"]["seq"] == initial_seq and inst.state == "expired"
    # exact old read-only observation and PNG still readable without a process or lease renewal
    h = r.get({"previewId":pid,"seq":initial_seq}); assert h["historyOnly"] and h["observation"]["text"].strip() == "changed"
    art = r.get({"previewId":pid,"artifactId":initial_artifact}); assert art["historyOnly"] and Path(art["artifact"]["path"]).is_file()
    raw = r.read_artifact(initial_artifact); assert raw[1][:8] == b"\x89PNG\r\n\x1a\n" and hashlib.sha256(raw[1]).hexdigest() == raw[0]["sha256"]
    assert inst.end_reason == "idle" and r.status()["active"] == []
    # clean recovery is a new ID, new seq/ref, initial content, and original data, never replay.
    recovered = r.open({"source":{"kind":"inline","sources":{"main.mcl":BASE}}}); assert recovered["previewId"] != pid
    assert recovered["observation"]["seq"] == 1 and recovered["observation"]["observationId"].startswith(recovered["previewId"])
    assert r.get({"previewId":recovered["previewId"]})["observation"]["text"].strip() == "changed"
    # evidence TTL is independent and expires even while no browser is live
    now[0] += 181
    with pytest.raises(PreviewError) as ex: r.get({"previewId":pid,"artifactId":initial_artifact})
    assert ex.value.code in {"ARTIFACT_EXPIRED", "PREVIEW_EXPIRED"}
    assert not list((r.state_dir / "evidence").glob(initial_artifact+"*"))
    assert r.evidence({"previewId":pid})["artifacts"] == []
    # retained evidence index was not a new live preview for the old ID
    # Small read-only history metadata may remain until runner shutdown; it
    # never creates a live browser or lease, and does not revive a closed ID.
    assert r._instances[pid].state in {"expired", "closed"} and r._instances[pid].browser is None

def test_idle_expiry_after_sleep_jump_does_not_resuscitate(mk):
    now=[2_000_000.0]; r=mk(idle_timeout=60,clock=lambda:now[0]); o=r.open({"source":{"kind":"inline","sources":{"main.mcl":BASE}}}); p=o["previewId"]; i=r._instances[p]
    png=o["observation"]["screenshot"]["path"]; seq=o["observation"]["seq"]
    now[0]+=86400 # sleep/host stall: one wake past multiple deadlines
    with pytest.raises(PreviewError) as ex: r.invoke({"previewId":p,"method":"@ui.setViewport","args":{"width":900,"height":720}})
    assert ex.value.code=="PREVIEW_EXPIRED" and i.end_reason=="idle"
    assert r.get({"previewId":p,"seq":seq})["historyOnly"] is True and Path(png).exists()

def test_reset_closes_old_browser_and_returns_new_identity(mk):
    r=mk(); o=r.open({"source":{"kind":"inline","sources":{"main.mcl":BASE}}}); p=o["previewId"]; i=r._instances[p]; oldpid=i.browser.proc.pid; oldroot=i.root
    n=r.reset({"previewId":p}); q=n["previewId"]; assert q!=p and n["previousPreviewId"]==p and n["observation"]["seq"]==1
    assert i.state=="closed" and i.end_reason=="reset" and i.browser is None and not oldroot.exists()
    with pytest.raises(ProcessLookupError): os.kill(oldpid,0)
    assert i in r._history.values()
    with pytest.raises(PreviewError) as ex: r.invoke({"previewId":p,"method":"@ui.setViewport","args":{"width":900,"height":720}})
    assert ex.value.code=="PREVIEW_EXPIRED"
    assert r.get({"previewId":q})["observation"]["seq"]==1

def test_runner_restart_sweeps_orphans_but_preserves_read_only_evidence(mk):
    # use explicit state dir outside each test's default runner; close first runner
    r=mk(); state=Path(r.state_dir); o=r.open({"source":{"kind":"inline","sources":{"main.mcl":BASE}}}); pid=o["previewId"]; art=o["observation"]["screenshot"]["artifactId"]; i=r._instances[pid]
    root=i.root; procpid=i.browser.proc.pid
    # Simulate a dead prior Runner: its private directory and metadata remain,
    # but its PID is gone. A restarted Runner sweeps that directory, preserving
    # the evidence store and never healing/restarting the old preview.
    import shutil, socket, time
    out_shutdown=r.shutdown(); assert not out_shutdown["cleanupErrors"]
    # shutdown already removes resources; an abrupt crash can leave live/<pid>.json.
    # Use our own runner directory with a synthetic stale record (no real PID).
    root.mkdir(parents=True,exist_ok=True); (root/"marker").write_text("orphan")
    dead=99999999
    (state/"live"/f"{pid}.json").write_text(json.dumps({"pid":dead,"runnerPid":dead,"previewId":pid,"root":str(root),"generation":i.generation}))
    r2=mk(state_dir=str(state),data_root=str(r.data_root)); out=r2.status()
    assert any(x.get("previewId")==pid and x.get("rootRemoved") is True for x in out["orphansCleaned"])
    assert not root.exists() and not (state/"live"/f"{pid}.json").exists()
    art2=r2.get({"previewId":pid,"artifactId":art}); assert art2["historyOnly"] and Path(art2["artifact"]["path"]).exists()
    with pytest.raises(PreviewError) as ex: r2.invoke({"previewId":pid,"method":"@ui.setViewport","args":{"width":900,"height":720}})
    assert ex.value.code in {"PREVIEW_EXPIRED", "PREVIEW_RUNTIME_UNAVAILABLE"}
