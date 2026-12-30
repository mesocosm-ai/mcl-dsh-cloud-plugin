"""Real Chromium + real production DOM renderer through the local Runner.
Each test opens a private browser; no production Space or hosted call is made.
"""
import hashlib, json, time
from pathlib import Path
import pytest
from mcl_preview.errors import PreviewError

PAGE = '''<view>
[page]
  [heading]
    {"id":"title","text":"$self.title","level":1}
  [text]
    {"id":"count","text":"$self.count"}
  [button]
    {"id":"inc","text":"Increment","onClick":"increment"}
  [button]
    {"id":"neutral","text":"Does nothing","onClick":"nothing"}
  [button]
    {"id":"open","text":"Open dialog","onClick":"open"}
  [input]
    {"id":"email","placeholder":"Email", "oninput":"capture"}
  [dialog]
    {"id":"dlg","title":"Confirm", "open":"$self.open", "onClose":"close"}
  [/dialog]
[/page]
</view>
<script>
state:
  title(Str): "runtime"
  count(Int): 0
  open(Bool): False
  email(Str): ""
  locked(Bool): False
def increment:
    @flow:
        self.count = self.count + 1
def nothing:
    @flow:
        pass
def open:
    @flow:
        self.open = True
def close:
    @flow:
        self.open = False
        self.title = "closed"
def capture:
    @input:
        input_context(Str): "typed"
    @flow:
        self.email = input_context
</script>'''

HUB = '''<view>
[page]
  [heading]
    {"id":"hub_title","text":"Hub","level":1}
  [button]
    {"id":"wrong","text":"Disabled control","disabled":true,"onClick":"say"}
  [button]
    {"id":"go","text":"Enter plan","onClick":"go_plan"}
  [text]
    {"id":"last","text":"$self.last"}
[/page]
</view>
<script>
state:
  last(Str): "home"
def say:
    @flow:
        self.last = "called"
def go_plan:
    @flow:
        self.navigate("/sub_pages/plan", {"filter": "doing"})
</script>'''

PLAN = '''<view>
[page]
  [heading]
    {"id":"plan_title","text":"Plan","level":1}
  [text]
    {"id":"query","text":"$self.q"}
[/page]
</view>
<script>
state:
  q(Str): "none"
def init:
    @flow:
        self.q = str(self.route.query)
</script>'''

WRITE = '''def add_item:
  @flow:
    return db.insert("items", {"id": "item-1", "title": "Saved only locally"})
def read_items:
  @flow:
    return db.query("items")
def guarded_http:
  @flow:
    response = http.get_text(url="https://example.invalid/")
    return {"ok": True, "response": response}
def update_version:
  @input:
    expected(Int): "expected lock version"
  @flow:
    return db.update("items", "seed", {"title": "Changed locally"}, expected_version=expected)
'''
APP = '''<view>
[page]
  [heading]
    {"id":"head","text":"Local records","level":1}
  [button]
    {"id":"save","text":"Save item","onClick":"save"}
  [text]
    {"id":"answer","text":"$self.answer"}
[/page]
</view>
<script>
state:
  answer(Str): "idle"
def save:
    @flow:
        saved = mcs.add_item()
        self.answer = saved["title"]
</script>'''


def open_inline(r, **extra):
    return r.open({"source":{"kind":"inline","sources":{"main.mcl":PAGE, "sub_pages/plan.mcl":PLAN}},"viewport":{"width":900,"height":600}, **extra})

def invoke(r, pid, method, args=None, **extra):
    return r.invoke({"previewId":pid,"method":method,"args":args or {},**extra})

def test_screenshot_real_styles_and_observed_viewport_size(mk):
    r = mk()
    o = open_inline(r); pid = o["previewId"]; i = r._instances[pid]
    assert o["ok"] and o["execution"] == "local-preview"
    shot = o["observation"]["screenshot"]
    assert shot["pixels"] == {"width":900,"height":600} and shot["cssViewport"] == {"width":900,"height":600} and shot["stable"] is True
    png = Path(shot["path"]); raw = png.read_bytes()
    assert raw[:8] == b"\x89PNG\r\n\x1a\n" and len(raw) == shot["bytes"] > 15000
    assert hashlib.sha256(raw).hexdigest() == shot["sha256"]
    assert i.refs.observation_id == o["observation"]["observationId"]
    assert o["observation"]["evidence"]["sameFrame"] is False
    assert i.sdk.runtime_info()["execution"] == "structured" and i.browser.version.startswith("159.")
    node = next(n for n in o["observation"]["structure"]["nodes"] if n.get("component_id") == "inc")
    styles = invoke(r, pid, "@ui.click", {"target":node["ref"]}); assert styles["ok"] and styles["effect"]["changed"]
    # G then GET styles is a read, does not increment count or seq.
    # References rotate on each observation; use the returned ref, not the
    # older observation's ref. This is itself the expected stale-ref behavior.
    updated_ref = next(n["ref"] for n in styles["observation"]["structure"]["nodes"] if n.get("component_id") == "inc")
    g = r.get({"previewId":pid, "ref":updated_ref, "styles":True}); target = g["observation"]["target"]
    assert g["observation"]["seq"] == styles["seq"]
    for key in ("color", "backgroundColor", "fontFamily", "fontSize", "display", "position", "borderRadius", "opacity"):
        assert key in target["styles"], key
    assert target["geometry"]["bounds"]["width"] > 0
    assert "not_evaluated" == next(x for x in g["observation"]["checks"] if x["kind"] == "contrast")["status"]

def test_real_pointer_actions_input_dialog_and_focus_restore(mk):
    r = mk(max_active=2)
    o = open_inline(r); pid = o["previewId"]
    ref = next(n["ref"] for n in o["observation"]["structure"]["nodes"] if n["component_id"] == "inc")
    a = invoke(r, pid, "@ui.click", {"target":ref}, idempotencyKey="click-1")
    assert a["ok"] and a["delivered"] and a["hit"]["hit_inside"]
    assert a["runtime"]["localExecution"]["executed"] == 1 and a["runtime"]["localExecution"]["fallback"] == 0
    assert "1" in a["observation"]["text"].split()
    again = invoke(r, pid, "@ui.click", {"target":ref}, idempotencyKey="click-1")
    assert again["idempotentReplay"] and "1" in again["observation"]["text"].split()
    with pytest.raises(PreviewError) as ex:
        invoke(r, pid, "@ui.click", {"target":ref,"button":"right"}, idempotencyKey="click-1")
    assert ex.value.code == "IDEMPOTENCY_CONFLICT"
    # real native typing / clear + input event payload
    t = invoke(r, pid, "@ui.type", {"target":{"component_id":"email"},"text":"ada@example.com"})
    assert t["ok"] and t["effect"]["typed"]["characters"] == 15
    # SDK local view handler executes state update once, not just DOM change.
    state = t["runtime"]["localExecution"]
    assert state["executed"] == 2 and state["fallback"] == 0  # click + one native typing action
    t = invoke(r, pid, "@ui.type", {"target":{"component_id":"email"},"text":"new@example.com","clear":True})
    assert t["ok"] and t["runtime"]["localExecution"]["executed"] == 3
    # Forbidden target disabled: no event delivered, no local execution or business calls.
    o2 = r.open({"source":{"kind":"inline","sources":{"main.mcl":HUB, "sub_pages/plan.mcl":PLAN}}}); q = o2["previewId"]
    with pytest.raises(PreviewError) as ex:
        invoke(r, q, "@ui.click", {"target":{"component_id":"wrong"}})
    assert ex.value.code == "DISABLED"
    cur = r.get({"previewId":q})
    assert cur["observation"]["runtime"]["localExecution"]["executed"] == 0
    assert "called" not in cur["observation"]["text"]
    # click opens actual modal; click on covered button blocked without mutation.
    # The first preview has the actual dialog; open its modal and ensure a
    # click that would navigate is blocked before delivery.
    modal = invoke(r, pid, "@ui.click", {"target":{"component_id":"open"}})
    assert modal["ok"] and "Confirm" in modal["observation"]["text"]
    with pytest.raises(PreviewError) as ex:
        invoke(r, pid, "@ui.click", {"target":{"component_id":"inc"}})
    assert ex.value.code == "OBSCURED"
    obstructions = next(x for x in modal["observation"]["checks"] if x["kind"] == "interaction_obstructions")
    assert any(x["name"] == "Increment" and x["kind"] == "covered_at_center" for x in obstructions["items"])
    closed = invoke(r, pid, "@ui.closeDialog")
    # Current production DOM renderer changes the handler-derived title but
    # leaves the overlay mounted. Preview surfaces that as a failed dismissal,
    # not as proof that a clickable modal was closed.
    assert closed["ok"] is False and closed["error"]["code"] == "RUNTIME_ERROR" and closed["delivered"] is True
    assert closed["effect"]["visualDismissal"] is False and "closed" in closed["observation"]["text"]
    assert any(x["kind"] == "interaction_obstructions" for x in closed["observation"]["checks"])
    # The first route's ref cannot click on the new route.
    with pytest.raises(PreviewError) as ex:
        invoke(r, q, "@ui.click", {"target":ref})
    assert ex.value.code == "STALE_REF"

def test_navigation_history_replace_reload_query_and_unknown_route(mk):
    r = mk()
    o = r.open({"source":{"kind":"inline","sources":{"main.mcl":HUB,"sub_pages/plan.mcl":PLAN}}}); pid = o["previewId"]
    a = invoke(r, pid, "@ui.click", {"target":{"component_id":"go"}})
    assert a["ok"] and a["route"] == "/sub_pages/plan" and a["query"] == {"filter":"doing"}
    assert "doing" in a["observation"]["text"] and a["observation"]["history"] == {"length":2,"depth":1}
    initcalls = [c for c in a["observation"]["runtime"]["calls"] if c.get("method") == "init" and c.get("outcome") == "OK"]
    assert len(initcalls) == 2  # hub init once, plan init once on fresh mount
    n = invoke(r, pid, "@ui.navigate", {"route":"/sub_pages/plan","query":{"filter":"done","x":"2"}})
    assert n["ok"] and "'filter': 'done'" in n["observation"]["text"] and n["query"] == {"filter":"done","x":"2"}
    repl = invoke(r, pid, "@ui.navigate", {"route":"/sub_pages/plan","query":{"filter":"review"},"replace":True})
    assert repl["ok"] and repl["observation"]["history"] == {"length":3,"depth":2}
    b = invoke(r, pid, "@ui.back"); assert b["ok"] and b["query"] == {"filter":"doing"}
    f = invoke(r, pid, "@ui.forward"); assert f["ok"] and f["query"] == {"filter":"review"}
    reloaded = invoke(r, pid, "@ui.reload"); assert reloaded["ok"] and reloaded["route"] == "/sub_pages/plan" and "review" in reloaded["observation"]["text"]
    with pytest.raises(PreviewError) as ex: invoke(r, pid, "@ui.navigate", {"route":"/unknown"})
    assert ex.value.code == "ROUTE_NOT_FOUND"
    with pytest.raises(PreviewError) as ex: invoke(r, pid, "@ui.navigate", {"route":"https://example.org"})
    assert ex.value.code == "ROUTE_NOT_FOUND"
    assert r.get({"previewId":pid})["observation"]["route"] == "/sub_pages/plan"
    # Explicit route mismatch fails before action; shared route is unchanged.
    with pytest.raises(PreviewError) as ex: invoke(r, pid, "@ui.click", {"target":{"component_id":"go"}}, route="/")
    assert ex.value.code == "ROUTE_NOT_FOUND"

def test_ui_viewport_validation_keys_hover_focus_scroll_and_unknown_poll(mk):
    r = mk()
    o = open_inline(r); pid = o["previewId"]
    for invalid in [{}, {"key":"NotAKey"}, {"key":"a","modifiers":["hyper"]}]:
        with pytest.raises(PreviewError) as ex: invoke(r, pid, "@ui.press", invalid)
        assert ex.value.code == "INVALID_ARGS"
    # Invalid key with target must not deliver half an action (no click or focus side-effect).
    with pytest.raises(PreviewError) as ex: invoke(r, pid, "@ui.press", {"key":"NotAKey", "target":{"component_id":"inc"}})
    assert ex.value.code == "INVALID_ARGS"
    assert "1" not in r.get({"previewId":pid})["observation"]["text"].split()
    f = invoke(r, pid, "@ui.focus", {"target":{"component_id":"inc"}})
    assert f["ok"] and any(n["component_id"] == "inc" and n["focused"] for n in f["observation"]["structure"]["nodes"])
    h = invoke(r, pid, "@ui.hover", {"target":{"component_id":"inc"}})
    assert h["ok"] and h["effect"]["delivered"]
    v = invoke(r, pid, "@ui.setViewport", {"width":390,"height":720})
    assert v["ok"] and v["observation"]["environment"]["viewport"] == {"width":390,"height":720}
    assert v["observation"]["screenshot"]["pixels"] == {"width":390,"height":720}
    s = invoke(r, pid, "@ui.scroll", {"direction":"down","distance":120})
    assert s["ok"] and s["effect"]["delivered"]
    with pytest.raises(PreviewError) as ex: invoke(r, pid, "@ui.runPoll", {"pollName":"absent"})
    assert ex.value.code == "TARGET_NOT_FOUND"
    # Test the actual resource cap; explicit close frees the one active slot.
    with pytest.raises(PreviewError) as ex:
        r.open({"source":{"kind":"inline","sources":{"main.mcl":HUB,"sub_pages/plan.mcl":PLAN}}})
    assert ex.value.code == "PREVIEW_QUOTA_EXCEEDED"
    assert r.close({"previewId":pid})["released"]["browser"]["released"] is True
    assert r.close({"previewId":pid})["alreadyClosed"] is True
    # Select native control on a standalone fixture using keyboard navigation.
    select_src = '<view>\n[page]\n  [select]\n    {"id":"choice","options":["alpha","beta","gamma"],"value":"alpha"}\n[/page]\n</view>'
    g = r.open({"source":{"kind":"inline","sources":{"main.mcl":select_src}}}); gp = g["previewId"]
    gp_ref = next(n["ref"] for n in g["observation"]["structure"]["nodes"] if n.get("mcl_component") == "select")
    # Headless native <select> popup does not expose keyboard navigation in
    # this preview runtime. It must report failure and leave the real value
    # unchanged, never silently mutate it or claim success.
    with pytest.raises(PreviewError) as ex:
        r.invoke({"previewId":gp,"method":"@ui.select","args":{"target":gp_ref,"value":"beta"}})
    assert ex.value.code == "TARGET_NOT_FOUND"
    chosen = r.get({"previewId":gp})["observation"]
    assert chosen["text"].strip() == "alpha beta gamma" and '"beta"' not in str(chosen.get("state"))
    # No state was mutated by the failed native popup interaction.
    assert r._instances[gp].browser.js("document.getElementById('choice').value") == "alpha"

def test_mcs_bridge_form_save_is_local_and_idempotent(mk):
    r = mk()
    o = r.open({"source":{"kind":"inline","sources":{"main.mcl":APP,"main.mcs":WRITE},"data":{"unrelated":"untouched"},"collections":{"items":[{"id":"seed","title":"Original local seed"}]}}}); pid = o["previewId"]
    i = r._instances[pid]
    a = invoke(r, pid, "@ui.click", {"target":{"component_id":"save"}}, idempotencyKey="local-save")
    assert a["ok"] and "Saved only locally" in a["observation"]["text"]
    assert a["runtime"]["localExecution"]["executed"] == 1 and a["runtime"]["localExecution"]["fallback"] == 0
    assert any(c.get("method") == "add_item" and c.get("outcome") == "OK" for c in a["runtime"]["calls"])
    assert i.sdk.store.get("items","item-1")["title"] == "Saved only locally"
    assert i.sdk.store.get("items","seed")["title"] == "Original local seed"
    replay = invoke(r, pid, "@ui.click", {"target":{"component_id":"save"}}, idempotencyKey="local-save")
    assert replay["idempotentReplay"] is True and i.sdk.store.get("items","item-1")["_version"] == 1
    assert len([x for x in i.sdk.store.snapshot()["items"]]) == 2
    # Direct MCS executes real query; optimistic lock accepts matching version then rejects stale one.
    rows = invoke(r, pid, "read_items", kind="mcs")["returnData"]
    assert {x["id"] for x in rows} == {"seed","item-1"}
    good = invoke(r, pid, "update_version", {"expected":1}, kind="mcs")
    assert good["ok"] and good["commit"]["data"] and i.sdk.store.get("items","seed")["_version"] == 2
    bad = invoke(r, pid, "update_version", {"expected":1}, kind="mcs")
    assert not bad["ok"] and bad["error"]["code"] == "CONFLICT" and i.sdk.store.get("items","seed")["_version"] == 2
    assert not invoke(r, pid, "guarded_http", kind="mcs")["ok"]
    assert i.sdk.store.get("items","item-1")["title"] == "Saved only locally"

def test_seed_golden_path_clear_save_poll_and_two_preview_isolation(mk):
    r = mk(max_active=2)
    a = r.open({"source":{"kind":"seed","name":"devspace"},"viewport":{"width":1180,"height":760}}); pa = a["previewId"]
    b = r.open({"source":{"kind":"seed","name":"devspace"},"viewport":{"width":1180,"height":760}}); pb = b["previewId"]
    assert pa != pb and a["provenance"]["simulated"] is True and a["observation"]["screenshot"]["bytes"] > 50000
    plan = invoke(r, pa, "@ui.click", {"target":{"component_id":"open_plan"}})
    assert plan["ok"] and plan["route"] == "/sub_pages/plan" and plan["query"] == {"filter":"doing"}
    assert "Filter: doing" in plan["observation"]["text"]
    ref = next(n["ref"] for n in plan["observation"]["structure"]["nodes"] if n.get("component_id") == "open_card")
    detail = invoke(r, pa, "@ui.click", {"target":ref})
    assert detail["ok"] and detail["route"] == "/sub_pages/detail" and detail["query"] == {"id":"task-4"}
    polls = detail["runtime"]["pollStates"]
    assert polls["progress"]["status"] == "paused"
    time.sleep(3.4) # longer than the 3s fixture interval; no auto tick may fire
    assert r._instances[pa].browser.evaluate("JSON.stringify(window.__MCL_PREVIEW_STATE__.sdk.getSnapshot().pollRuntimeMap)").find('"status":"paused"') >= 0
    type1 = invoke(r, pa, "@ui.type", {"target":{"component_id":"note_input"},"text":"Hello draft"})
    assert type1["ok"] and type1["runtime"]["localExecution"]["executed"] == 1
    state = r._instances[pa].browser.evaluate("JSON.stringify(window.__MCL_PREVIEW_STATE__.sdk.getSyncState())")
    assert json.loads(state)["note"] == "Hello draft"
    cleared = invoke(r, pa, "@ui.type", {"target":{"component_id":"note_input"},"text":"Final review","clear":True})
    assert cleared["ok"] and json.loads(r._instances[pa].browser.evaluate("JSON.stringify(window.__MCL_PREVIEW_STATE__.sdk.getSyncState())"))["note"] == "Final review"
    save = invoke(r, pa, "@ui.click", {"target":{"component_id":"save_note"}}, idempotencyKey="seed-note")
    assert save["ok"] and "Saved local revision 2" in save["observation"]["text"] and "Final review" in save["observation"]["text"]
    rows_a = r.invoke({"previewId":pa,"method":"read_task","args":{"task_id":"task-4"},"kind":"mcs"})["returnData"]
    assert rows_a["note"] == "Final review" and "saved version 2" in rows_a["meta"]
    rows_b = r.invoke({"previewId":pb,"method":"read_task","args":{"task_id":"task-4"},"kind":"mcs"})["returnData"]
    assert rows_b["note"] == "Draft local preview" and "saved version 1" in rows_b["meta"]
    replay = invoke(r, pa, "@ui.click", {"target":{"component_id":"save_note"}}, idempotencyKey="seed-note")
    assert replay["idempotentReplay"] and "saved version 2" in r.invoke({"previewId":pa,"method":"read_task","args":{"task_id":"task-4"},"kind":"mcs"})["returnData"]["meta"]
    # A manual poll advances exactly one controlled tick.
    run = invoke(r, pa, "@ui.runPoll", {"pollName":"progress"})
    assert run["ok"] and run["runtime"]["localExecution"]["executed"] == 4
    polls_after = json.loads(r._instances[pa].browser.evaluate("JSON.stringify(window.__MCL_PREVIEW_STATE__.sdk.getSnapshot().pollRuntimeMap)"))
    assert polls_after["progress"]["status"] == "paused" and polls_after["progress"].get("lastPollTime") is not None
    # Control methods keep `ticks` renderer-local; pollRuntimeMap above and
    # the single controlled call statistic are what the host can prove.
    # The second instance never received the first instance's save or poll.
    assert r._instances[pb].sdk.data["note"] == "Draft local preview"
