# Local MCL preview (developer environment)

This release adds a **local-first preview loop** to the cloud authoring skill. It compiles a draft with the real Python `mcl_sdk`, mounts the compiled IR in the real `BrowserRenderSDK` DOM renderer inside a private Chromium profile, and lets an Agent consume PNGs, computed styles and real browser action outcomes. It never opens a production Space page, calls a hosting API, or writes a Space.

> **Status:** local preview is now integrated into the Mesocosm cloud Space plugin/package staging (`@mcl-space/dsh-cloud-plugin` 0.16.0, client cloud bundle 0.3.0). The public npm package/installer were **not published** by this work. The Mesocosm desktop resource bundle is the intended zero-configuration host: reuse its Python/Pydantic and provide Google Chrome or Chromium locally. There is still no browser downloader or bundled Chromium/pip installer. The six hosted tools and their behavior are unchanged; four preview lifecycle tools and the preview branch of `cloud_space_invoke` are added.

## 1. Requirements and configuration

- **Mesocosm client, normal path:** the packaged Python under `Resources/backend/python` (Pydantic 2.13), the plugin's `preview/runtime/sdk/mcl_sdk` Python payload (SDK `0.7.0`, contract `2.2.0`), `preview/runtime/vendor/websockets` (pure Python `17.4`, BSD-3-Clause, no compiled platform extension), and the already-compiled `preview/host/preview-app.js` UI harness (production `BrowserRenderSDK` renderer `1.3.0`). Resource lookup is relative to the installed plugin and works from another cwd; config/environment can override it. Nothing is fetched from npm/PyPI or a git checkout to start preview.
- **Developer source checkout:** Python 3.13 (tested 3.13.16) with Pydantic and `websockets` available, plus the full `mesocosm` checkout; the original configurable `previewSdkRoot`/`previewPython` still works. Build `<sdk>/mcl_sdk/browser/dist/index.js` first if updating the UI harness.
- Google Chrome or Chromium on the local host. Acceptance runs used Chrome `159.0.8154.113`; set `previewChromePath` for a non-standard location. This is a local browser engine, not a cloud worker dependency.
- Node.js is needed only to rebuild the checked-in harness/vendor payload. Regenerate the pure-Python SDK+transport with `npm run vendor:preview -- --sdk-root /path/to/mesocosm --site-packages /path/to/site-packages` (or `node preview/scripts/vendor-python.mjs …`); the generated hashes are in `preview/runtime/vendor-python.build.json`. Do not dump an entire virtualenv into the plugin.

Optional fields on the `mcl-cloud` (`@mesocosm/cloud-space`) row; empty preview fields are the intended Mesocosm client defaults:

```yaml
- id: mcl-cloud
  config:
    previewSdkRoot: ''                                  # empty = client-bundled SDK or developer discovery
    previewPython: ''                                   # empty = client's Resources/backend/python
    previewWorkspaceRoot: ''                            # empty uses host cwd; set drafts directory to restrict workspace input
    previewChromePath: ''                               # optional; explicit browser executable
    previewStateDir: ''                                 # default: ~/.mcl-preview
    previewDataDir: ''                                  # default: <stateDir>/data, must stay private
    previewIdleTimeoutSec: 1800                         # 60–3600, default 30 min
    previewMaxActive: 1                                 # 1–8 live sessions per Runner
    previewToolTimeoutMs: 15000                        # 500–120000
```

The same SDK/Python paths can be supplied to the runner by `MCL_PREVIEW_SDK_ROOT`, `MCL_PREVIEW_PYTHON`, `MCL_PREVIEW_CHROME`, `MCL_PREVIEW_WORKSPACE_ROOT`, `MCL_PREVIEW_STATE_DIR` and `MCL_PREVIEW_DATA_DIR`; `MESOCOSM_PREVIEW_PYTHON_DIR` can point to an app-owned Python. An explicit config choice wins. For the packaged macOS client the default Python search resolves `Resources/backend/python/bin/python3`; the code also searches conventional Windows `.exe` / Scripts layouts but those packaging paths are not verified here. The SDK/transport resolves relative to the staged cloud plugin package. A bare/public plugin install without the Mesocosm client runtime can still supply its own Python + SDK; otherwise preview tools return `PREVIEW_RUNTIME_UNAVAILABLE` while hosted tools remain available. Python’s own Pydantic/typing dependencies are the host runtime’s (checked in the Mac client build); installing separately may need those available for its Python version.

When Chrome rejects its sandbox inside a nested developer sandbox, the documented launch uses `MCL_PREVIEW_BROWSER_NO_SANDBOX=1` (also set when `DSH_SANDBOX_MODE` is set). This disables Chromium's OS sandbox for the isolated local profile. **Do not preview untrusted/hostile drafts with that opt-in**; the capsule is not a security boundary. The Runner sends a closed environment to Python and Chromium, not DSH tokens or ambient service credentials.

Rebuild the harness after changing `preview/web/app.js` or updating the production renderer:

```sh
node preview/scripts/build-harness.mjs /absolute/path/to/mesocosm
```

The script expects `esbuild` in `<sdk>/web/node_modules`. `preview/host/build.json` records the input digest and bundle size/SHA-256.

## 2. Tool surface

| Name | Role |
| :--- | :--- |
| `cloud_space_preview_open` | Compile one fixed draft revision, start an isolated real browser, return `previewId`, provenance, first bounded observation/PNG/refs. |
| `cloud_space_preview_get` | Read a current or retained historical observation; request paged visible structure, actual computed CSS/geometry for a target ref, or read an immutable artifact. Does not dispatch a page action or rebuild a browser. |
| `cloud_space_preview_reset` | Close the current browser/SDK/data copy and return a clean new `previewId` for the same original input. Old IDs fail. |
| `cloud_space_preview_close` | Idempotently release a preview; stable private evidence remains under its own TTL. |
| `cloud_space_invoke` with `previewId` | The **only** operation entry. No `previewId` preserves the existing hosted call path. `@ui.*` (or `kind:"ui"`) is not a business method and is routed before any production lookup. |

No `mcl_preview_*`, `local_preview_*` or `cloud_space_ui_*` top-level tools are registered.

### Input sources

`source` is one of:

- `{kind:"inline", sources:{"main.mcl":"…","main.mcs":"…","sub_pages/plan.mcl":"…"}, data:{…}, collections:{items:[{id:"…"}]}}` — quickest isolated regression scenario.
- `{kind:"workspace", root:"draft-under-configured-workspace"}` — reads the actual draft files, without changing them. Root is confined with `realpath` to `previewWorkspaceRoot`; an ancestor path outside that root is refused. Reads `SPACE.md`, `main.mcl`, `main.mcs`, `sub_pages/**/*.mcl` and file hashes. `.mcs` indentation/grammar follows the real SDK parser; malformed drafts produce blocking diagnostics, not an old artifact.
- `{kind:"seed", name:"devspace"}` — **synthetic** self-contained workspace fixture shaped like an overview → iteration plan → task detail workflow. It includes a real local record with optimistic writes, a native form, a dialog and a paused poll. It is not a copy or export of a hosted Space's data. Fields live in `preview/fixtures/seeds/devspace.json`.
- `{kind:"snapshot", root:"portable-snapshot-directory"}` — portable read-only *input* copy: `snapshot.json` (`schemaVersion:1`, `sources:{path:"sha256hex"}`, optional `assets:{path:{sha256,mime}}`, optional provenance/redaction flags), `sources/…`, optional `data.json` (`data`, `collections`), optional `assets/…`. Source paths are strictly whitelisted and SHA-256 checked on every open; traversal/symlinks outside the snapshot, wrong schema, credential-marked input and mismatches fail. This is a **local file format**, not a cloud exporter; there is no hosted snapshot pull or authorization token exchange yet. Assets are private logical copies but external/upload asset loading is not implemented as a general feature.

Opening computes source hashes, fixture digest, SDK/contract/renderer/appearance versions and instance digest and returns them as provenance. `maxActive` and wall-clock idle expiry are fixed on admission. The browser process is separate from the Python Runner; it does not reuse user tabs/profiles.

### Observations, refs and evidence

- A `previewId` names a single instance/generation. `seq` increases on each action observation. `cloud_space_preview_get({previewId,seq})` returns frozen structure/text/runtime for that seq; when it is no longer the current observation `historyOnly:true`. It never executes a ref.
- Current refs are opaque, observation-bound, and rotated by the next action. Locate an intent with `{component_id}` or `{role,name}`. No match → `TARGET_NOT_FOUND`; multiple matches → `AMBIGUOUS_TARGET` with bounded candidates; retired ref → `STALE_REF`.
- `get({previewId,ref,styles:true})` returns a bounded opt-in map of actual computed styles for one element, geometry and visibility. Keep styles/output paged; open returns a compact actionable list. `interactiveOnly`, `offset`, `limit` page a stored observation, never re-read the live DOM.
- Each stable observation stores a private raw viewport PNG, optionally element/full-page, with SHA-256, byte count, pixels/CSS viewport, DPR, environment and artifact ID. **PNG and DOM/style readings are same-observation evidence, not frame-atomic:** `evidence.sameFrame` is `false`. A screenshot is also labelled if settling timed out. Font loading/2-frame waiting is implemented in the harness but this is not a hard proof for every animation, image or font fallback.
- Tool results expose the screenshot's absolute private path, hash, bytes, dimensions and artifact ID. **DSH image attachment is not wired:** no async finalizer is registered, so the model must not claim it visually saw pixels unless its host can open that PNG through an image-reading tool. A text-only host can still consume measured geometry/styles, readable visible text and reported checks.
- Private root/files are owner-only (`0700` dirs, `0600` images/indexes where supported). Evidence lives in `<stateDir>/evidence`; `/tmp` is not used for durable evidence. Artifacts only read after expiry return `ARTIFACT_EXPIRED`/`ARTIFACT_NOT_FOUND`; a tampered file fails integrity check. After Runner restart retained artifacts remain readable by `previewId + artifactId` under their own TTL; this does not restore an executable preview or issue old tokens.

## 3. Operations and result semantics

```json
{"previewId":"pv_…","method":"@ui.click","args":{"target":{"role":"button","name":"Open iteration plan"}},"idempotencyKey":"open-plan-1"}
```

All actions accept the same `previewId`, optional `route`, `args`, optional `idempotencyKey`. Omit `previewId` only for the existing hosted Space call. A mistyped/blank/expired preview ID is an error and **never** falls back to production.

| UI action | `args` / behavior |
| :--- | :--- |
| `@ui.click` | `target`, optional `button:"left"/"right"/"middle"`. Validates real visible rect and center hit-test, then sends native pointer events. Hidden, disabled or covered-at-center targets fail before any click is delivered. |
| `@ui.type` | `target` native editable input/textarea, `text` string and/or `clear:true`. Focuses by real click, sends native text insertion; clear uses Chromium's native select-all editing command/selection and insertion replaces the value. A replacement that is not exact is reported as delivered with timeout/uncertain value, never silently treated as clean. The fixture reads its real input context in `oninput` handlers (`@input input_context(Str)`) and persists only when saving. |
| `@ui.select` | `target` native select and `value`. Attempts real keyboard selection. **In the exercised headless Chromium 159, keyboard navigation did not select options; it fails `TARGET_NOT_FOUND` without changing the select and is not advertised as working for automation.** |
| `@ui.hover`, `@ui.focus` | `target`; native mouse movement or click-to-focus. Covered focus is refused. |
| `@ui.press` | `key` named key or one ASCII letter/digit, optional `modifiers:["shift","ctrl"/"control","alt","meta"/"cmd"]`, optional `target`. Whole key spec validated **before** targeting or dispatch. |
| `@ui.scroll` | `direction:"up"/"down"/"left"/"right"`, `distance:1–2000`; optional `target`, or native wheel at viewport center when omitted. Reports wheel delivery, not proof that a page had scrollable content. |
| `@ui.navigate` | `route` or `path` (must be a compiled `/` or sub-page), flat string `query`, optional boolean `replace`. Never accepts external URLs. |
| `@ui.back`, `@ui.forward` | In-preview browser history relative to the private capsule; no earlier/next entry fails. At least one in-preview history entry is needed. |
| `@ui.reload` | Fresh mount at current route/query; history is preserved. |
| `@ui.setViewport` | `width:240–3840`, `height:240–2160` CSS pixels. Emulates a real viewport reflow; does not resize the user's window. PNG pixels reflect the changed viewport. |
| `@ui.closeDialog` | Prefers the visible real dialog close button, otherwise native Escape; native JS dialogs are always dismissed by protocol and reported separately. Returns `effect.visualDismissal` and is successful only if the handler **and** actual overlay removal both happen. See known upstream limitation below. |
| `@ui.runPoll` | `pollName` must be present in the current route's registered paused manifests. Advances one explicit tick only. Unknown name fails `TARGET_NOT_FOUND`. |

**Result layers.** Actions return `execution:"local-preview"`, `surface:"browser"`, `previewId`, `revision`, `route`, `query`, `seq`, `delivered`, `hit`, `effect`, `runtime.calls`, `runtime.localExecution` and a fresh `observation`. `ok` is true only when the action was delivered, observed stable, and the page/rendered runtime did not report a business error. A closed/disabled/obscured target raises a structured error without delivery. A delivered action that later reports a business error keeps `delivered:true` with the error code (including original MCS `CONFLICT`); visual timeout `SETTLE_TIMEOUT` is reported separately from business failure. `idempotencyKey` applies per running preview, remembers max 256 keys, and is checked before dispatch: same key + same method/args returns the old result with `idempotentReplay:true`; different operation → `IDEMPOTENCY_CONFLICT`; never auto-retried by the Host. After expiry/reset it is not restored or replayed against the new instance.

`self.<method>` / MCS direct calls with `previewId` execute the preview-local real SDK and return their `returnData`, `statePatch`, `dataPatch` and commit flags. They are `surface:"runtime"`, and explicitly `visualEffect:"not_checked"`: a runtime write does not prove a visible/clickable control changed. Use `@ui.*` and the next observation for that. `kind:"ui"` is valid only with an `@ui.*` selector. MCS bridge calls initiated by real controls run in that same local SDK; local view handlers and MCS handlers stay on their distinct real execution paths, not a fake success response.

**Native HTML form caveat.** When reading the typed field during save, use the production event payload or MCS/bridge form; a `getSyncState()` read of a server-owned input in the same render turn can be stale before redraw. The worked devspace fixture uses a declared `@input input_context` handler, then `self.data` and a real `db.update(...expected_version=…)` inside MCS. This is the tested form persistence path. Do not call DOM evaluate/state injection through the tool; only Runner-internal code holds CDP.

## 4. Storage, state and capability boundary

- One private `InMemoryDataStore` plus `self.data` and a shadow files directory per instance. It uses real SDK `DbFacade` operations (`insert`, `update`, `delete`, `query`, cursors, `_version`, optimistic `CONFLICT`). This is private reference storage, not the production DB: no production concurrency, query performance or durability claims. There is no disk persistence of preview changes.
- Data, records and private files are separate commit boundaries. On a failed SDK method preview restores its in-memory store/data/files (including cache/version consistency). No `self.data`/MCS/database write can reach a hosted Space or original workspace. `reset`/`open` builds fresh data/files; two sessions never share a store.
- Preview compiles only the **structured** interpreter subset with the tree engine. Unsupported methods/flows fail closed at compile/time rather than launching Python `exec` or calling a production worker. The preview CLI is a private local process over newline JSON on stdio. The Runner never exposes a browser-control HTTP/network API. The page gets only generated static files and opaque private per-run RPC outbox pumped by Python; generated page data contains no host credentials. Chromium networking is disabled by launch rules and CDP URL blocking, with a fresh temporary profile, no extensions and no copied cookies. Preview does not read DSH auth, MCP config, mail/payment/agent credentials or a real Space service.
- **Capability policy is deny-all non-preview runtime integrations**: `http`, `urls`, `files` (SDK sandbox), `documents`, `env`, `tasks`, `space_files`, real Agent session triggers, skills/MCP. Methods requiring them are rejected `CAPABILITY_DENIED` before any business action and are audited with capability names. A deny-only runtime remains at SDK port boundaries as defence in depth. No real HTTP request, task runner, agent session or paid/notification side effect was tested as positive. Compat imports/modules stay disabled. **Not implemented:** per-capability allow lists, named HTTP/mail/payment failure/success simulations, cloud comparison or real integration. A page cannot fabricate a completed integration via the preview tool; it can still render its own static text, so verify runtime outcomes rather than trusting arbitrary draft wording.
- Chromium is launched with `--disable-web-security` and `--allow-file-access-from-files` at its generated capsule origin for the production renderer. This deliberately is **not** claimed to be a hardened sandbox against hostile draft code. It is isolated from normal browser profiles and production stores, but Python/Chromium interpreter/sandbox escape resistance is not established. Do not load untrusted drafts or material with real secrets. The no-sandbox opt-in further reduces OS-level isolation. This is a developer preview, not a tenant boundary.

## 5. Leases, cleanup and recovery

- Every instance has a monotonic wall-clock deadline from admission; accepted current observations, real actions and explicit current get/reset/close refresh the lease. `idleTimeoutSec` default 1800, range 60–3600; current effective deadline is in `status`/observation. Lowering host config applies on restart/new admission, not retroactively to an existing instance (reported `instance.idleTimeoutSec` is fixed). Quota is checked before creating a replacement; full quota does not evict an active or expired instance for you. Call `close`, wait for real idle expiry, or use a larger `maxActive`; `reset` itself needs one slot only for its replacement and permits resetting an active instance at full quota.
- Background Runner reaper runs on actual wall clock even if DSH is not making tool calls. An in-process tool call arriving after the deadline first sees expiry. Fixed clock tests and a real no-call 63-second expiry run verified browser process release, private directory removal and old-token refusal. The synchronous engine may still finish a browser/CDP operation already in flight before the reaper gets the lock; the lease is not extended by completion, and strong cancellation of mid-method commits is **not** guaranteed. Treat a dispatched long method near expiry with its timeout/commit fact, not as rolled back.
- Stable PNG/readings survive release under `previewEvidenceTtlSec` (default 48h; test runner uses shorter/injected ranges). Evidence is swept independently; reading history, diagnostics/status, UI-only activity and background animations do not renew a business lease. No viewer application or auto-focus window is implemented; a human can open the raw file with ordinary local image software.
- On clean shutdown all live browser/profile/SDK copies release. On Runner restart it scans its `stateDir/live` records for owned orphan roots, terminates recorded orphan process groups and deletes their private dirs; a synthetic dead-runner record verified directory cleanup while evidence remains. If the OS/process dies abruptly the dead process cannot perform its own cleanup (no hidden daemon). Emergency OS cleanup may be required and is not equivalent to a proven crash-hard kill guarantee.

## Mesocosm client integration & release verification

- Mesocosm's real desktop entry is `@mesocosm/cloud-space` (the cloud-space-bundle), not the DSH desktop profile's old `@mcl-space/dsh-cloud-plugin@0.15.x` copy. The client bundle Host `index.js` re-exports the shared plugin Host; the open-source package is its linked peer, not an extra visible tab. Updating the plugin on the DSH desktop profile alone does **not** change the packaged Mesocosm client.
- The client staging now targets plugin **0.16.0** and cloud-space-bundle **0.3.0**. `mesocosm/web/.packaging/mcl-dsh-cloud-plugin` was refreshed from the verified tarball (the old staging directory is backed up under workspace scratch only; that ignored directory is build output, not a release). The pin in `build-desktop.mjs`, staging check in `electron-builder.config.cjs`, artifact check in `verify-desktop-artifacts.mjs`, and bundle `cordis.patch.yml` are aligned. Client config declares empty/overridable preview fields; no credentials cross to the preview Runner.
- The self-contained runtime is imported by the Runner from `preview/runtime/sdk` and `preview/runtime/vendor` when invoked as the packaged plugin. It loads the SDK package directly (rather than requiring the developer checkout’s `mesocosm/mcl_sdk/browser/dist/index.js` at run time). The bundled JavaScript still embeds the production DOM renderer; only the SDK Python compiler/structured runtime and the pure-Python WebSocket client are vendored.
- **Measured:** isolated `Resources`-layout simulation with only staged plugin contents + read-only sibling Mesocosm app Python + actual compiled portable-snapshot fixture: real Mesocosm Host registered all ten tools; through those tool objects, open → real click increment → close → read retained artifact all succeeded, and closing freed the browser. An independent earlier source smoke with the app's bundled Python also completed type/save/MCS revision readback with only the vendored modules. `npm run check:pack` passed for 0.16.0 (see the final record for file/byte counts). Node suite: 114 tests (113 passed, 1 optional live case skipped); Mesocosm cloud-space bundle: 27 passed; Python adds three vendoring contract tests to the existing suites.
- **Not performed by this integration:** no npm publish, no code-signing/notary submission, no complete signed DMG/ZIP rebuild, and **no modification of `/Applications/Mesocosm.app`**. That installed app remains signed 1.0.6 with the old payload. The running DSH desktop profile also remains separate. To get this into an actual Mesocosm app, the normal desktop build must produce a new signed/notarized artifact from this source and be installed/restarted (or test with a suitable nonproduction dev profile). This integration covers the macOS client staging/runtime and Python discovery; Windows runtime/resource packaging and full installer validation were not performed. Chromium is still an external host prerequisite; if absent, preview reports unavailable instead of downloading it.

## 6. Known gaps and truthfulness

The following are intentionally not claimed as complete:
- **Dialog closing visual update:** the production `BrowserRenderSDK` incremental DOM renderer in this SDK revision executes the close handler and updates bound text, but leaves the `<dialog>` DOM element marked open with overlay/close controls present after real close-button/Escape input. Preview detects the residual visible overlay and returns `RUNTIME_ERROR` with `delivered:true`, `effect.visualDismissal:false`; it does not report successful modal dismissal. The fixture's direct local data and forms remain usable; modal visual, ARIA full baseline, focus-return guarantee and full 11-point acceptance are **open**. Fix belongs in the shared renderer or an SDK update, not bypassing it in preview.
- Native `<select>` keyboard automation is not working in this headless Chromium release and fails without mutation.
- Image attachment to the DSH model is not wired. Screenshot files are real, readable and integrity-checked; read them via an image-capable tool. Contrast is `not_evaluated` over gradients/images; no aesthetic scoring; accessibility semantics and complete clipping/overlap/active-animation detection are bounded hints, not WCAG/certification.
- Hosted cloud comparison, cloud export, explicit authorized real integrations, controlled simulation fixtures, general external assets/uploads, P2 GUI and other non-DSH hosts are not implemented. Production/web skin is copied baseline CSS from this host; `desktop` is a light baseline, not a complete desktop app skin. Source fonts/theme environment may differ from another machine; reported loaded fonts/locale/timezone/user-agent are actual values, not a claim of visual equivalence.
- Only the current structured SDK subset is supported, not every MCL feature or fallback engine. `RUNNER` background process lifetime is bounded to the preview lease, not a hosted persistent sandbox.

For the measured matrix and commands see [preview-verification.md](preview-verification.md).
