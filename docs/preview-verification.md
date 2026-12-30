# Local preview · verification record (2026-12-30, Asia/Shanghai)

The preview work lives in `mcl-dsh-cloud-plugin` and is **not published by this change**. This record is engineering evidence for that checkout, not a production deployment or acceptance signature. Hosted Space `space-2` source/data were never invoked or written; the sole hosted write is moving the development task to **待验收** after this run with honest residual scope.

## Environment and reproducibility

- Host: macOS, Node v24.22.3/npm 11.19.1, real installed Google Chrome **159.0.8154.113**, Python **3.13** in the local Mesocosm virtualenv with `websockets 17.4`, Pydantic 2.13.2, pytest and Pillow.
- SDK checkout `mesocosm`: real `PageArtifactCompiler` / `MCSExecutionRuntime(engine="tree")` / `DbFacade` and compiled production renderer 1.3.0; no SDK source was edited for the preview. Contract 2.2.0. Renderer app bundle is produced from `preview/web/app.js` + production `BrowserRenderSDK` + state-sync helpers; harness build metadata records source hashes.
- Shell in a nested developer sandbox needs `MCL_PREVIEW_BROWSER_NO_SANDBOX=1` for Chromium to launch. No user's normal Chrome profile or tabs were opened. No preview network service is used by the implemented path.

```sh
cd mcl-dsh-cloud-plugin
# unit + real-browser suites
PYTHONPATH=preview/runtime MCL_PREVIEW_BROWSER_NO_SANDBOX=1 \
  ../.venv-mesocosm/bin/python -m pytest -q preview/tests
# DSH adapter + existing Node regression (optional real stdio round trip)
node --test test/*.test.mjs
MCL_PREVIEW_E2E=1 MCL_PREVIEW_BROWSER_NO_SANDBOX=1 \
  MCL_PREVIEW_PYTHON="$PWD/../.venv-mesocosm/bin/python" \
  MCL_PREVIEW_SDK_ROOT="$PWD/../mesocosm" \
  node --test --test-name-pattern='round trip' test/preview-adapter.test.mjs
node preview/scripts/build-harness.mjs "$PWD/../mesocosm"
# releasing a future tarball uses writable npm log/cache dirs in restricted shells
npm_config_logs_dir="$PWD/../.tmp/mcl-npm-logs" npm_config_cache="$PWD/../.tmp/mcl-npm-cache" npm run check:pack
```

## Automated checks

Results are transcribed from the actual run outputs, not inferred from the design doc.

| Suite | Observed result |
| :--- | :--- |
| `preview/tests/test_host.py` | **11 passed**. Real SDK structured CRUD, real `CONFLICT`, return shapes, `self.data` updates/reset; pre-execution capability refusal for HTTP/tasks/agent and deny-only boundary; in-memory page/cursor/optimistic versions/cache rollback; failed method rollback; blocking compile error; SHA-256 snapshot tamper/range checks; invalid routes/seeds/poll policy. |
| `preview/tests/test_runtime.py` | **6 passed** against real Chromium + compiled renderer. PNG header, byte/SHA size, viewport pixels and computed styles; real click increments only once and replays same key; invalid keys deliver no half action; actual focus/hover/wheel; native form input/event and exact clear; disabled/covered/no-match/ambiguous refusals; cross-page history/query/replace/reload/unknown routes; raw MCS/DB bridge save/isolation; paused timer and explicit poll; native select failure without mutation; real resource cap and cleanup. Suite took ~77 seconds. |
| `preview/tests/test_lifecycle.py` | **4 passed** with injectable wall clock plus real releases; current read/action renew, historical/read-only read does not; past deadline auto-expires without further calls; actual browser PID gone and live root removed; current get/old invoke rejected; old PNG/history accessible; next wake after a 24h sleep jump expires; reset returns new ID/fresh seq and closes old browser; stale orphan directory swept; retained artifact is readable after Runner restart without reviving preview. |
| `node --test test/*.test.mjs` | **109 tests, 108 passed, 0 failed, 1 skipped** (opt-in live stdio case). Existing hosted/tool/regression tests kept passing with the new tools installed. |
| Opt-in real stdio preview round trip | **1 passed** (~7.4s) using the actual Node DSH adapter → private Python Runner → Chrome: open, real click, replay, close, expired old ID, retained artifact. |
| `npm run check:pack` dry-run | see final verification below; no tarball published or installed into the live DSH profile. |

Earlier targeted probes also exercised the **autonomous background reaper without a tool call for 63 seconds** on a short lease: Runner state expired with `reason:"idle"`, browser released, live directory removed, old click `PREVIEW_EXPIRED`, retained PNG bytes readable. An injected evidence TTL tested independent index/file deletion. These are manual probes; the durable clock tests cover the same boundaries deterministically. The packaged code includes the stricter capability refusal, synchronous/public tool error mapping and no async finalizer.

## Measured acceptance mapping (original §9)

| Original criterion | State | Evidence / gap |
| :--- | :---: | :--- |
| 1. Real visual: viewer/narrow viewport, long text/list/modal, font/image/diagnostic inspection | **Partial** | Real screenshots and computed styles verified with production renderer in a private Chromium at 900×600/1440×900 plus the fixture's 1180×760 and tested viewport changes to 390×720. `website` contains produced viewer CSS; `desktop`/`neutral` are explicit baseline CSS, not a full desktop skin. Font/image failures are diagnostics, not a full hostile-font/image audit; no full hard same-frame claim. Modal visual closing gap below. |
| 2. Real operations: entry → plan → task detail; input/hover/focus/key/scroll; covered/disabled/ambiguous fail without business action; no duplicate click | **Partial** | Actual CDP-native mouse/keyboard input turns local view handlers and one MCS bridge call; real typed input passes to MCS local save; overlay blocks underlying control; malformed key specs tested before click; local idempotency. **Dialog visual dismissal remains failed and is surfaced as such**; native select fails without mutation; scroll wheel delivery tested, not a full long-scroller proof. |
| 3. Navigation/state: same route different query, replace/back/forward/reload; unknown/external reject; stale prevention | **Mostly verified / Partial** | Back/forward/replace/reload and actual history/query in tests; fresh-mount model has no retained pages for old DOM/state. Unknown/external route rejected; stale refs and out-of-route backend responses rejected by harness. No dedicated real network-late-response harness or exhaustive duplicate-init audit. |
| 4. Unified tool/backward compatibility | **Pass for tested scope** | Actual registry has 6 hosted + 4 preview lifecycle tools, only `cloud_space_*`; `cloud_space_invoke` is sole entry; fake poisoned production client not called on missing/expired preview; old 108 Node tests pass; retries verified same key no repeat; runtime vs visual status separate. |
| 5. Real business + isolation | **Partial** | Real synthetic seed CRUD/conflict/self.data readback; per-instance logical stores, failed-method rollback, source without preview untouched (only read/copy), cloud untouched; reset/expiry new clean state. Not every write type/file upload or failure-injection sample is covered; original hosted cloud data not exported. |
| 6. Capability denial + environment/credential isolation | **Pass for tested scope / Partial overall** | HTTP/tasks/agent calls fail closed and audit capability; no real integration path exists; isolated env and fresh profile; no real secret hooks. Named HTTP/mail/payment simulations and per-capability allows are not implemented. Chromium has no-sandbox/disable-web-security dev opt-in; no claim of hardened hostile-code isolation. |
| 7. Auto reclaim/recovery | **Pass for tested lifecycle scope; caveat** | Clock, 63s real no-call reap, process/profile/SDK cleanup, independent evidence TTL, no old-ID resurrection, new clean seed, no implicit auto retry, restart orphan scan. Expiry while a synchronous action owns the Runner lock waits at the lock boundary, not a guaranteed hard mid-flight cancel; genuine SIGKILL of Runner leaves OS-level cleanup to scope/diagnosis. |
| 8. Timing/polling | **Partial** | Register paused verified from real production PollManager; >3s wait zero auto tick; one explicit tick and persisted `lastPollTime`; unknown poll refused; real `pollPolling:true` refused. Continuous animation timeout not formally tested with a clock-driven animated fixture; automatic polling intentionally disabled rather than claimed working. |
| 9. Usability/context | **Pass for tested local flows / Partial overall** | Worked tool schema/docs, bounded observations/read-only paging, screenshot path/hash and text fallback, target ambiguity candidates, safe errors sent to host. No integrated DSH model image attachment, no dedicated UI viewer. Redaction tests only cover wrapped transport messages, not a formal exhaustive privacy audit of SDK internals. |
| 10. Optional cloud comparison P2 | **Not implemented** | Correctly out of this local-first stage; no cloud sandbox or live integration compatibility claims. |

### Defects observed during the final pass — not hidden in acceptance

1. **Open production DOM incremental renderer dialog cleanup.** Closing via real close button/Escape changes `title` to `closed` in the updated SDK, but the DOM still has a visible `.mcl-dialog-overlay`, the dialog marked open, and the focused close button. The preview returns a delivered-but-not-visually-dismissed error rather than success; a regression test locks that truth. The rest of acceptance stays partial until the shared renderer is fixed/verified. Underlying covered click is correctly blocked in the live pre-close observation.
2. **Native select popup on headless Chromium.** Real keyboard selection did not reach a new option; fail-clean no state change. No claim that select automation is done.
3. **SDK local view/state oddities mitigated in fixture.** Input cleared/saved uses native `@input input_context` handler and explicit MCS method; initial direct state must be supplied to SDK for backend calls; general SDK rendering/evaluator not patched. Preview only executes structured subset and refuses unsupported flows.

No final acceptance status for W1–W6 is fabricated: the implemented local-first path is materially runnable and tested, with the above gaps exposed for 待验收 evaluation.


## Follow-up · Mesocosm client packaging integration (2026-12-30)

The developer-only boundary above is superseded **for the staged client payload**, not for public distribution or installed-app mutation. `preview/scripts/vendor-python.mjs` snapshots exactly the SDK Python packages used by preview (75 .py files) and pure-Python `websockets` 17.4 (53 files plus BSD license) with SHA-256 in `preview/runtime/vendor-python.build.json`. The Runner appends these bundled paths to its own `/preview/runtime`; the real bundled Mesocosm interpreter at `/Applications/Mesocosm.app/Contents/Resources/backend/python/bin/python3` was used read-only to exercise it. Pydantic already exists in the app. No system-site package fallback is part of the client bootstrap. New test `test_client_vendoring.py` validates copied runtime imports under Python `-I` (ignoring checkout, cwd, PYTHONPATH) and fails closed if transport is absent under `-S`.

Follow-up run results:
- `node --test test/*.test.mjs`: **114 tests, 113 passed, 0 failed, 1 optional live case skipped**. The actual `@mesocosm/cloud-space` bundle entrypoint resolved the Host and registered the same ten tools (six hosted + `cloud_space_preview_open/get/reset/close`), no extra UI/local tools. The `cloud_space_invoke` schema includes previewId/ui. The three existing hosted tool names and contracts are unchanged; the plugin build version is now 0.16.0 (lock metadata aligned), client bundle 0.3.0 with peer >=0.16.0; the client `client.js` browser half did not need a UI rebuild for these Host/config changes.
- Mesocosm cloud-space-bundle tests: **27 passed**.
- Real no-config packaged-resource simulation (scratch `Resources/backend/python` pointing read-only to the app’s bundled Python + staged plugin and cloud-space-bundle): **registered 10 tools**, real `open` (600×400, stable PNG), click (`localExecution.executed=1/fallback=0`), close (browser released), history-only retained artifact. This is a production-entry plumbing check with a tiny synthetic page, not re-running the full plugin suite inside a signed app bundle. Earlier independent app-Python test on full devspace detail confirmed typing/saving with the relocated SDK and vendored transport; the workspace `.venv` was not used to start the preview.
- `preview/tests` fresh full rerun after vendoring: **19 passed** (11 SDK/storage, 6 real-browser, 4 lifecycle, 3 client vendoring), about 79 seconds. Packaged-tarball checksum SHA-256 `96d64d960e412d6773bc09cf97463c39d38d0788b8d70ee697547d5d75305d3c`, staged tarball size 2,029,465 B (earlier docs snapshot; final pack dry-run with the recorded results is 2,032,315 B); stage and tarball `host/preview-client.js` SHA-256 match. This is the local staging build artifact only, not a published package.

Actual edited Mesocosm packaging points: cloud-space-bundle/index `package.json` version/peer and `cordis.patch.yml` clientVersion/preview defaults; `mesocosm/web/scripts/build-desktop.mjs` pin 0.16.0; `mesocosm/web/electron-builder.config.cjs` staging check includes the runtime/SDK/transport/browser harness; `mesocosm/web/scripts/verify-desktop-artifacts.mjs` checks the new packaged payload and bundled Python presence/version. `.packaging/mcl-dsh-cloud-plugin` is rebuilt from `mcl-space-dsh-cloud-plugin-0.16.0.tgz` (206 files). This was packaging-level validation only: **no signed desktop artifact was rebuilt, nothing published, no `/Applications/Mesocosm.app` or live DSH profile was modified**. The known dialog visual-close and native select limitations above remain unchanged.
