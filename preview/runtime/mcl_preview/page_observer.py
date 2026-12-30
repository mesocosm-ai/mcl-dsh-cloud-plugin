"""Observation and semantic references over the real, mounted DOM.

Nothing here dispatches input.  Only page_observer.model() is called at an
observation boundary; pointers and keys go through Chromium in engine.py.
"""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, List, Optional, Tuple

from .errors import PreviewError


def clip_text(value: Any, limit: int = 170) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[: max(1, limit - 1)] + ("…" if len(text) > limit else "")


def page_state(session: Any) -> Dict[str, Any]:
    return session.harness_health()


def browser_observation(session: Any) -> Dict[str, Any]:
    """Loopback health shape, not model-facing evidence."""
    try:
        state = session.harness_health()
        return {"ready": bool(state.get("ready")), "route": state.get("route"), "firstRender": bool(state.get("firstRender"))}
    except Exception as exc:
        return {"ready": False, "error": type(exc).__name__}


class RefBook:
    """Opaque refs minted per observation. A new observation retires old refs."""
    def __init__(self) -> None:
        self.observation_id = ""
        self.by_ref: Dict[str, Dict[str, Any]] = {}
        self.by_key: Dict[str, str] = {}

    def begin(self, observation_id: str) -> None:
        self.observation_id = observation_id
        self.by_ref = {}
        self.by_key = {}

    def mint(self, key: str, identity: str, node: Optional[Dict[str, Any]] = None) -> str:
        if key in self.by_key:
            return self.by_key[key]
        ref = "ref_" + hashlib.sha256(f"{self.observation_id}\0{identity}\0{key}".encode("utf-8")).hexdigest()[:12]
        self.by_ref[ref] = {"ref": ref, "key": key, "identity": identity, "role": (node or {}).get("role", "generic"),
                            "name": (node or {}).get("name", ""), "component_id": (node or {}).get("component_id", "")}
        self.by_key[key] = ref
        return ref

raw_nodes_cache: Dict[str, List[Dict[str, Any]]] = {}


def _round_rect(raw: Any) -> Any:
    if not isinstance(raw, dict):
        return raw
    return {k: round(float(v), 2) for k, v in raw.items() if k in {"x", "y", "width", "height"} and isinstance(v, (int, float))}


def raw_dom(session: Any) -> Dict[str, Any]:
    result = session.js("""(() => {
      const root = document.getElementById('mcl-preview-host');
      if (!root) return {nodes:[], text:''};
      const interactiveTags = new Set(['BUTTON','A','INPUT','TEXTAREA','SELECT','SUMMARY','OPTION']);
      const nodes = Array.from(root.querySelectorAll('[data-mcl-instance-key]'));
      const box = (r) => ({x:Math.round(r.x*100)/100,y:Math.round(r.y*100)/100,width:Math.round(r.width*100)/100,height:Math.round(r.height*100)/100});
      const all = [];
      for (const el of nodes) {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const visible = cs.display !== 'none' && cs.visibility === 'visible' && Number(cs.opacity) > 0 && r.width > 0 && r.height > 0;
        const key = el.getAttribute('data-mcl-instance-key');
        const component = el.getAttribute('data-mcl-component') || '';
        const role = el.getAttribute('role') || ({BUTTON:'button',A:'link',INPUT:el.type==='checkbox'?'checkbox':el.type==='radio'?'radio':'textbox',TEXTAREA:'textbox',SELECT:'combobox',DIALOG:'dialog',H1:'heading',H2:'heading',H3:'heading',IMG:'img'}[el.tagName] || (el.isContentEditable?'textbox':el.tagName==='DIV'?'generic':el.tagName.toLowerCase()));
        const name = (el.getAttribute('aria-label') || el.getAttribute('title') || (['INPUT','TEXTAREA','SELECT'].includes(el.tagName) ? el.value : '') || el.innerText || '').trim().slice(0,220);
        all.push({key, identity:component+'|'+(el.id||'')+'|'+el.tagName,
          role,name,mcl_component:component,component_id:el.id||'',tag:el.tagName,
          interactive:interactiveTags.has(el.tagName) || el.hasAttribute('tabindex') || el.isContentEditable || ['button','link','textbox','checkbox','radio','combobox','menuitem','tab','option','summary'].includes(role),
          disabled:Boolean(el.disabled)||el.getAttribute('aria-disabled')==='true',
          readonly:Boolean(el.readOnly)||el.getAttribute('aria-readonly')==='true',
          visible,focused:document.activeElement===el,
          value:['INPUT','TEXTAREA','SELECT'].includes(el.tagName)?el.value:undefined,
          bounds:box(r),
          children:nodes.filter(other => other.parentElement===el).map(other=>({key:other.getAttribute('data-mcl-instance-key'),identity:(other.getAttribute('data-mcl-component')||'')+'|'+(other.id||'')+'|'+other.tagName}))
        });
      }
      const text = (root.innerText || '').replace(/[\\t ]+/g,' ').trim();
      const active = document.activeElement;
      return {nodes:all,text,scroll:{x:document.scrollingElement?.scrollLeft||0,y:document.scrollingElement?.scrollTop||0},
        focused:active?{tag:active.tagName,id:active.id,key:active.getAttribute('data-mcl-instance-key')}:null};
    })()""")
    if not isinstance(result, dict):
        raise PreviewError("RUNTIME_ERROR", "The browser did not return its visible structure.")
    return result


def computed_styles(session: Any) -> Dict[str, Dict[str, Any]]:
    return session.js("""(() => {
      const names=['color','backgroundColor','backgroundImage','opacity','fontFamily','fontSize','fontWeight','fontStyle','lineHeight','letterSpacing','textAlign','textDecorationLine','whiteSpace','wordBreak','display','position','visibility','boxSizing','marginTop','marginRight','marginBottom','marginLeft','paddingTop','paddingRight','paddingBottom','paddingLeft','borderTopWidth','borderRightWidth','borderBottomWidth','borderLeftWidth','borderTopStyle','borderRightStyle','borderBottomStyle','borderLeftStyle','borderTopColor','borderRightColor','borderBottomColor','borderLeftColor','borderRadius','boxShadow','overflowX','overflowY','transform','zIndex','width','height','minWidth','maxWidth','minHeight','maxHeight','gap','flexDirection','justifyContent','alignItems','outlineColor','outlineWidth','outlineStyle','cursor','pointerEvents'];
      const map={};
      for (const el of document.querySelectorAll('#mcl-preview-host [data-mcl-instance-key]')) {
        const cs=getComputedStyle(el); const key=el.getAttribute('data-mcl-instance-key'); const out={};
        for (const name of names) out[name]=cs[name];
        out['borderTopLeftRadius']=cs.borderTopLeftRadius;
        map[key]=out;
      }
      return map;
    })()""") or {}


def browser_audit(session: Any) -> Dict[str, Any]:
    result = session.js("""(() => {
      const root=document.getElementById('mcl-preview-host');
      const host=root;
      if (!root) return {checks:[]};
      const checks=[];
      const rect=(el)=>el.getBoundingClientRect();
      const de=document.documentElement;
      const docOverflow=Math.max(de.scrollWidth-de.clientWidth,document.body?document.body.scrollWidth-document.body.clientWidth:0);
      const hostOverflowX=Math.max(0,root.scrollWidth-root.clientWidth);
      const hostOverflowY=Math.max(0,root.scrollHeight-root.clientHeight);
      checks.push({kind:'layout_overflow',scope:'document',overflowX:docOverflow>1,overflowXPx:Math.max(0,docOverflow),scrollableContainer:hostOverflowX>1||hostOverflowY>1,
        containerOverflow:{x:hostOverflowX,y:hostOverflowY,overflowX:getComputedStyle(root).overflowX,overflowY:getComputedStyle(root).overflowY},
        note:'Scroll containers report overflow as measured, not an automatic defect.'});
      const zero=[],obscured=[],clipped=[];
      for (const el of root.querySelectorAll('button,a,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[data-mcl-instance-key]')) {
        const cs=getComputedStyle(el), r=rect(el);
        const displayVisible=cs.display!=='none'&&cs.visibility==='visible'&&Number(cs.opacity)>0;
        const interactive=el.matches('button,a,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem]')||el.hasAttribute('tabindex');
        if (!displayVisible) continue;
        const name=(el.getAttribute('aria-label')||el.getAttribute('title')||el.innerText||el.value||el.tagName).trim().slice(0,90);
        if (interactive && (r.width<=0||r.height<=0)) zero.push({name,width:r.width,height:r.height});
        if (interactive && !(r.width<=0||r.height<=0)) {
          const cx=r.left+r.width/2,cy=r.top+r.height/2;
          const hit=document.elementFromPoint(cx,cy);
          if (!hit) obscured.push({name,kind:'outside_viewport',bounds:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}});
          else if (!(hit===el||el.contains(hit))) {
            const bothInDialog=Boolean(el.closest('[data-mcl-dialog-open=true],[role=dialog]'))&&Boolean(hit.closest('[data-mcl-dialog-open=true],[role=dialog]'));
            if (!bothInDialog) obscured.push({name,kind:'covered_at_center',covering:(hit.getAttribute('data-mcl-component')||hit.tagName),disabled:Boolean(el.disabled)});
          }
        }
        if (el.children.length===0 && (el.textContent||'').trim() && r.width>0 && r.height>0) {
          for (let parent=el.parentElement; parent && parent!==document.documentElement; parent=parent.parentElement) {
            const pcs=getComputedStyle(parent),pr=rect(parent);
            if (pcs.display==='none'||pcs.visibility==='hidden') break;
            const clipX=pcs.overflowX==='hidden'||pcs.overflowX==='clip';
            const clipY=pcs.overflowY==='hidden'||pcs.overflowY==='clip';
            if ((clipX&&(r.right>pr.right+0.5||r.left<pr.left-0.5))||(clipY&&(r.bottom>pr.bottom+0.5||r.top<pr.top-0.5))) {
              clipped.push({name:(el.innerText||'').trim().slice(0,90),clippedBy:parent.getAttribute('data-mcl-component')||parent.tagName}); break;
            }
          }
        }
      }
      if (zero.length) checks.push({kind:'zero_size_controls',items:zero.slice(0,12),total:zero.length});
      if (obscured.length) checks.push({kind:'interaction_obstructions',items:obscured.slice(0,12),total:obscured.length,note:'Final elementFromPoint at control center; modal layering may be intentional.'});
      if (clipped.length) checks.push({kind:'clipped_text',items:clipped.slice(0,12),total:clipped.length});
      const images=Array.from(root.querySelectorAll('img')).map(img=>({src:String(img.currentSrc||img.src||'').slice(0,120),complete:img.complete,naturalWidth:img.naturalWidth,naturalHeight:img.naturalHeight}));
      const broken=images.filter(i=>i.complete&&i.naturalWidth===0);
      if (broken.length) checks.push({kind:'unloaded_images',items:broken.slice(0,8),total:broken.length});
      if (images.some(i=>!i.complete)) checks.push({kind:'images_still_loading',count:images.filter(i=>!i.complete).length});
      if (document.fonts.status!=='loaded') checks.push({kind:'fonts_not_ready',status:document.fonts.status});
      checks.push({kind:'resource_failures',blockedExternalRequests:0,note:'External request count comes from the network boundary, not page JavaScript.'});
      checks.push({kind:'contrast',status:'not_evaluated',reason:'Basic observation does not compute composited contrast over gradients or images.'});
      return {checks,images};
    })()""") or {}
    result.setdefault("checks", [])
    for check in result["checks"]:
        if check.get("kind") == "resource_failures":
            check["blockedExternalRequests"] = len(session.blocked_navigation)
            check["failures"] = (session.asset_failures or [])[:8]
        if check.get("kind") == "layout_overflow":
            check["blockedExternalRequests"] = len(session.blocked_navigation)
    return result


def build_model(session: Any, refs: RefBook, observation_id: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    raw = raw_dom(session)
    refs.begin(observation_id)
    raw_nodes = raw.get("nodes") or []
    for item in raw_nodes:
        if item.get("key"):
            refs.mint(str(item["key"]), str(item.get("identity") or item["key"]), item)
    raw_nodes_cache[observation_id] = raw_nodes
    if len(raw_nodes_cache) > 8:
        for old in list(raw_nodes_cache)[:-8]:
            raw_nodes_cache.pop(old, None)
    styles = computed_styles(session)
    computed: Dict[str, Dict[str, Any]] = {}
    for key, report in styles.items():
        ref = refs.by_key.get(str(key))
        if ref:
            computed[ref] = report
    audit = browser_audit(session)
    text = str(raw.get("text") or "")
    return raw_nodes, {"styles": computed, "checks": audit.get("checks", []), "images": audit.get("images", []),
                       "text": text, "scroll": raw.get("scroll"), "focused": raw.get("focused")}


def public_structure(refs: RefBook, *, interactive_only: bool = False, offset: int = 0, limit: int = 48, visible_only: bool = True) -> Dict[str, Any]:
    nodes = raw_nodes_cache.get(refs.observation_id, [])
    selected: List[Dict[str, Any]] = []
    for item in nodes:
        if visible_only and not item.get("visible"):
            continue
        if interactive_only and not (item.get("interactive") or item.get("role") in {"heading", "dialog", "alert", "img"} or item.get("mcl_component") in {"heading", "page", "markdown", "notice", "badge", "progress", "table", "chart", "dialog", "form_field"}):
            continue
        key = str(item.get("key") or "")
        if key not in refs.by_key:
            continue
        ref = refs.by_key[key]
        children = [refs.by_key[c["key"]] for c in (item.get("children") or []) if c.get("key") in refs.by_key]
        selected.append({
            "ref": ref, "role": str(item.get("role") or "generic"), "name": clip_text(item.get("name"), 110 if interactive_only else 85),
            "mcl_component": str(item.get("mcl_component") or ""), "component_id": str(item.get("component_id") or ""),
            "interactive": bool(item.get("interactive")), "disabled": bool(item.get("disabled")), "readonly": bool(item.get("readonly")),
            "visible": bool(item.get("visible")), "focused": bool(item.get("focused")),
            **({"value": clip_text(item.get("value"), 70)} if item.get("value") is not None else {}),
            "bounds": _round_rect(item.get("bounds")), **({"children": children} if children else {}),
        })
    offset = max(0, min(int(offset), len(selected)))
    limit = max(1, min(int(limit), 120))
    page = selected[offset: offset + limit]
    return {"total": len(selected), "offset": offset, "returned": len(page), "next_offset": offset + len(page) if offset + len(page) < len(selected) else None,
            "truncated": offset + len(page) < len(selected), "nodes": page}


def public_structure_from_nodes(nodes: List[Dict[str, Any]], refs: RefBook, *, interactive_only: bool = False, offset: int = 0, limit: int = 48, visible_only: bool = True) -> Dict[str, Any]:
    """Same bounded projection as public_structure, from an immutable seq's nodes."""
    selected: List[Dict[str, Any]] = []
    for item in nodes:
        if visible_only and not item.get("visible"):
            continue
        if interactive_only and not (item.get("interactive") or item.get("role") in {"heading", "dialog", "alert", "img"} or item.get("mcl_component") in {"heading", "page", "markdown", "notice", "badge", "progress", "table", "chart", "dialog", "form_field"}):
            continue
        key = str(item.get("key") or "")
        if key not in refs.by_key:
            continue
        ref = refs.by_key[key]
        children = [refs.by_key[c["key"]] for c in (item.get("children") or []) if c.get("key") in refs.by_key]
        selected.append({
            "ref": ref, "role": str(item.get("role") or "generic"), "name": clip_text(item.get("name"), 110 if interactive_only else 85),
            "mcl_component": str(item.get("mcl_component") or ""), "component_id": str(item.get("component_id") or ""),
            "interactive": bool(item.get("interactive")), "disabled": bool(item.get("disabled")), "readonly": bool(item.get("readonly")),
            "visible": bool(item.get("visible")), "focused": bool(item.get("focused")),
            **({"value": clip_text(item.get("value"), 70)} if item.get("value") is not None else {}),
            "bounds": _round_rect(item.get("bounds")), **({"children": children} if children else {}),
        })
    offset = max(0, min(int(offset), len(selected)))
    limit = max(1, min(int(limit), 120))
    page = selected[offset: offset + limit]
    return {"total": len(selected), "offset": offset, "returned": len(page), "next_offset": offset + len(page) if offset + len(page) < len(selected) else None,
            "truncated": offset + len(page) < len(selected), "nodes": page}


def locator_matches(refs: RefBook, *, component_id: str = "", role: str = "", name: str = "", visible_only: bool = True) -> List[Dict[str, Any]]:
    nodes = raw_nodes_cache.get(refs.observation_id, [])
    role = role.strip().lower()
    name = name.strip().lower()
    comp = component_id.strip()
    matches: List[Dict[str, Any]] = []
    for item in nodes:
        if visible_only and not item.get("visible"):
            continue
        if comp and str(item.get("component_id") or "") != comp:
            continue
        if role and str(item.get("role") or "").lower() != role:
            continue
        if name:
            candidate = str(item.get("name") or "").lower()
            if candidate != name and name not in candidate:
                continue
        if not (comp or role or name):
            continue
        if refs.by_key.get(str(item.get("key") or "")):
            matches.append({**item, "ref": refs.by_key[str(item.get("key"))]})
    # Exact accessible-name matches take priority over substring matches.
    exact = [m for m in matches if str(m.get("name") or "").lower() == name] if name else matches
    return exact or matches


def resolve_live_target(session: Any, refs: RefBook, target: Any, *, allow_hidden: bool = False) -> Dict[str, Any]:
    kind = "ref"
    key = ""
    locator: Dict[str, str] = {}
    if isinstance(target, str) and target.startswith("ref_"):
        entry = refs.by_ref.get(target)
        if not entry:
            raise PreviewError("STALE_REF", "Reference is not bound to the current observation. Observe again before acting.", details={"target": target[:180]})
        key = str(entry["key"])
        expected_identity = str(entry.get("identity") or "")
    elif isinstance(target, dict) and ("role" in target or "component_id" in target or "componentId" in target or "name" in target):
        locator = {"component_id": str(target.get("component_id") or target.get("componentId") or ""),
                   "role": str(target.get("role") or ""), "name": str(target.get("name") or "")}
    elif isinstance(target, str) and target.startswith("{"):
        try:
            parsed = json.loads(target)
            return resolve_live_target(session, refs, parsed, allow_hidden=allow_hidden)
        except ValueError as exc:
            raise PreviewError("INVALID_ARGS", "target must be a preview ref or a role/name locator.") from exc
    else:
        raise PreviewError("INVALID_ARGS", "Provide args.target as a current ref or a locator {component_id | role, name}.")
    if not key:
        kind = "locator"
        matches = locator_matches(refs, visible_only=not allow_hidden, **locator)
        if not matches:
            # Re-observe the current DOM to see if a fresh element appeared.
            raw = raw_dom(session)["nodes"]
            for item in raw:
                if not item.get("key"):
                    continue
                if allow_hidden or item.get("visible"):
                    refs.mint(str(item["key"]), str(item.get("identity") or item["key"]), item)
            raw_nodes_cache[refs.observation_id] = raw
            matches = locator_matches(refs, visible_only=not allow_hidden, **locator)
        if not matches:
            raise PreviewError("TARGET_NOT_FOUND", "No element matched the requested locator.", details={"locator": locator})
        if len(matches) > 1:
            raise PreviewError("AMBIGUOUS_TARGET", "More than one element matched; choose a candidate ref and observe again after the action.", details={"locator": locator, "candidates": [
                {"ref": m["ref"], "role": m.get("role"), "name": clip_text(m.get("name"), 90), "component_id": m.get("component_id")} for m in matches[:12]
            ]})
        key = str(matches[0]["key"])
        expected_identity = str(matches[0].get("identity") or "")
    live = session.js("""((key) => {
      const el=document.querySelector('#mcl-preview-host [data-mcl-instance-key="'+CSS.escape(key)+'"]');
      if(!el) return {found:false};
      const cs=getComputedStyle(el),r=el.getBoundingClientRect(),tag=el.tagName;
      const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
      const describe=(n)=>n?{tag:n.tagName,id:n.id||'',component:n.getAttribute('data-mcl-component')||'',role:n.getAttribute('role')||'',name:(n.getAttribute('aria-label')||n.innerText||'').trim().slice(0,100)}:null;
      return {found:true,key,identity:(el.getAttribute('data-mcl-component')||'')+'|'+(el.id||'')+'|'+el.tagName,
        tag,rect:{x:r.x,y:r.y,width:r.width,height:r.height,top:r.top,left:r.left,right:r.right,bottom:r.bottom},
        visible:cs.display!=='none'&&cs.visibility==='visible'&&Number(cs.opacity)>0&&r.width>0&&r.height>0,
        disabled:Boolean(el.disabled)||el.getAttribute('aria-disabled')==='true',
        editable:(['INPUT','TEXTAREA'].includes(tag)&&!['checkbox','radio','button','submit','file','hidden'].includes(el.type||'')&&!el.readOnly&&!el.disabled)||(el.isContentEditable&&!el.readOnly),
        focusable:!el.disabled&&(el.tabIndex>=0||['INPUT','TEXTAREA','SELECT','BUTTON','A'].includes(tag)),
        hit:describe(hit),hitInside:Boolean(hit&&(hit===el||el.contains(hit))),
        center:{x:r.left+r.width/2,y:r.top+r.height/2},value:['INPUT','TEXTAREA','SELECT'].includes(tag)?el.value:undefined,
        selectedIndex:tag==='SELECT'?el.selectedIndex:undefined};
    })(%s)""" % json.dumps(key))
    if not live or not live.get("found"):
        raise PreviewError("STALE_REF", "The referenced element is no longer attached.", details={"ref": refs.by_key.get(key) or key})
    if expected_identity and live.get("identity") != expected_identity:
        raise PreviewError("STALE_REF", "The referenced element was replaced by another instance; observe again.")
    return {"kind": kind, "key": key, "ref": refs.by_key.get(key), "live": live}


def round_live_target(live: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tag": live.get("tag"), "visible": bool(live.get("visible")), "disabled": bool(live.get("disabled")),
        "editable": bool(live.get("editable")), "rect": _round_rect(live.get("rect")),
        "center": {k: round(float(v), 2) for k, v in (live.get("center") or {}).items()},
        "hit": live.get("hit"), "hit_inside": bool(live.get("hitInside")), "value": live.get("value"),
    }
