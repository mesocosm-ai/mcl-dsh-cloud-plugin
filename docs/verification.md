# Verification record

> Historical record of the 0.5.0 line. Current release gates, clean-profile
> installs and channel checks live in
> [release-verification.md](release-verification.md).

Date: 2026-12-19. Node `v22.23.3`. Running DSH: `0.3.0-rc.2` (desktop profile).
Cloud: local Cloud API at `http://127.0.0.1:8010/api/cloud/v1`, local website at
`http://127.0.0.1:3012`, SQLite database `/tmp/mesocosm-cloud-test.db`.
Renderer entry: `mesocosm/mcl_sdk/browser/dist/index.js`.

## Commands and results

```sh
cd mesocosm/mcl_sdk/dsh-cloud
node --test test/*.test.mjs   # 34 tests, 34 pass
npm run build                 # client/client.js, 3867 KiB
npm pack                      # mcl-dsh-cloud-plugin-0.5.0.tgz
```

The suite runs without DSH or a package `node_modules`; the real credential key
grammar is mirrored by the fake credentials adapter, so a malformed key fails
before it can reach a Host.

## DSH integration (real Host, Web GUI, real cloud)

A fresh `cloudtest2` DSH profile was composed from the shipped web profile plus
the packed bundle and a configuration-only bundle that points at the local
Cloud API. DSH was started with `dsh --profile cloudtest2 --port 63808`, its
token URL was opened in a browser, and the right sidebar **Cloud Space** tab was
driven through the real DOM.

| Check | Result |
| --- | --- |
| Anonymous request to `/api/cloud-space/auth/status` | `401 unauthorized` |
| Login through the GUI form (`card-demo@example.com`) | session stored, list loaded |
| Login through the Host route | `{ authenticated: true, ... }`, no token fields |
| Spaces list | `计算器` (real cloud Space) |
| Render | real `main.mcl` page in the sidebar; no console errors from the plugin |
| Read/write | `7 + 5 =` shows `12`; history row written and returned by `list_history` |
| Refresh (page reload) | tab, Space selection and history restored; page renders |
| Host restart | session still authenticated from `ctx.credentials`; no activation warnings |
| Logout | local record deleted, cloud logout called, spaces returns `401 AUTH_REQUIRED`, tab returns to login |
| Invalid Space id | `400 INVALID_SPACE_ID` |
| Deep link | `http://127.0.0.1:3012/spaces/18bdce17-fdd3-46db-af82-b929b00de835` |
| `localStorage` | only `mcl-cloud-space.tab-selections.v1`; no token values |

![Cloud Space tab rendering the calculator](verification-cloud-tab.png)

## Defects found by integration and fixed

1. **Route registration aborted by the optional `connection` fence.** Reading
   `scope.connection` on a Cordis scope that did not inject it throws
   (`cannot get property "connection" without inject`), so `apply` never
   reached `webServer.register` and every `/api/cloud-space` request fell
   through to the SPA fallback (404). Fixed by reading the optional fence only
   through a guarded `scope.get('connection')`; the fake harness now has a
   `strictScope` mode and a regression test.
2. **Credential key outside the DSH grammar.** `mcl.cloud-space.account` is not
   a valid `<scope>/<id>` key. The local credentials provider wrote it, then
   refused to parse the document on the next Host start, leaving
   `credentials`, `deepseek-account`, `authorization`, `mcp-manager`,
   `authentication-token` and `remote-connection` unactivated. Fixed to
   `mcl-cloud-space/account` (scope equals the plugin name); the local
   credentials document was repaired in place, and the harness now rejects
   invalid keys as a test invariant.
3. **Restored tab stayed on “loading”.** After a page reload the remembered
   Space id is restored before the Spaces list arrives; the render effect had
   no dependency on the list state, ran once while the host element was still
   unmounted, and never ran again. Added `spacesState` to the effect
   dependencies; the reload check above now passes.

## Desktop profile install

- `@mcl-space/dsh-cloud-plugin` `0.5.0` installed from the tarball into the `desktop`
  profile.
- `@local/dsh-cloud-space-dev-config` (configuration-only bundle) installed
  after it, pointing `apiBase` at the local Cloud API and `webOrigin` at the
  local website. Remove that bundle to fall back to the production defaults.
- The live client registration is present: the right-sidebar slot
  `sidebar.right.pane.tab` lists `@mcl-space/dsh-cloud-plugin/space`, active.
- The running desktop Host was not restarted; host-side route verification
  after the last reinstall, and the tarball's `Config` schema projection,
  require a DSH restart.

## Not verified

- Real login and Spaces against the public production deployment: on
  2026-12-19 `https://api.mesocosm.im/api/cloud/v1/spaces` returned `404` while
  `/auth/login/password` was live, i.e. the cloud Spaces API is not deployed
  yet.
- 402/403/423/429 mapping, refresh-on-401 and revoked grants on the real cloud
  (covered by the Host tests and the fake cloud only).
- Multiple cloud Spaces and multiple sidebar tabs (the Free account holds one
  Space).
- Production DSH builds other than 0.3.0-rc.2.

## Account lifecycle + local debug codes (second pass)

Date: 2026-12-19 (later). The same cloned DSH profile and local Cloud API were
used after adding register / forgot-password support to the Cloud Space login
form.

- `node --test test/*.test.mjs`: 38 tests pass (4 new account/auth-route tests).
- `python -m pytest mesocosm/cloud/test_auth_debug_codes.py`: 2 pass.
- Local API started with `scripts/start-local-cloud-api.py start` (detached,
  SQLite `/tmp/mesocosm-cloud-test.db`, port 8010) and
  `MESOCOSM_DEBUG_VERIFICATION_CODES=1`.
- Direct API: `/auth/send-code` returned `debug_code`; `/auth/register` with
  the code and the SHA-256 hex password digest returned a session; the same
  digest logged in; a reset code changed the password and the old digest
  stopped working (pytest flow).
- Host bridge against the real local Cloud API: send-code → register → spaces
  (empty list) → logout → login all returned 200; the upstream received the
  SHA-256 digest, never the plaintext password. Register stored the session in
  `ctx.credentials`.
- The login / register / reset-password UI was verified inside a running DSH
  Web GUI (temporary `cloudtest` profile, same bundle + dev config): the
  first-level panel shows only 登录 / 注册 tabs; “忘记密码？” opens a
  second-level reset page with a 返回登录 link and no first-level tabs.
  Requesting a code shows the inline local debug code and fills the code input;
  register signs in automatically; logout then login with the same password
  works; reset-password shows the success notice and switching back to login
  accepts only the new password. The temporary profile, browser data and test
  accounts were removed afterwards.

![Auth tabs and register form in the Cloud Space panel](verification-auth-ui.png)

The cloud API contract confirmed during this pass is the same one used by the
website and both desktop frontends: the client sends the SHA-256 hex digest of
the password as `password` / `new_password`. The plugin Host now hashes the
plaintext before forwarding it. This also fixes plaintext logins that failed
with `PASSWORD_INCORRECT` against accounts registered by the website.

## `/` Space references and detail header (third pass)

Date: 2026-12-19 (later). Version 0.3.0, temporary DSH `cloudtest` profile with
the local Cloud API and a logged-in demo account.

- Typing `/` in the DSH input opens the trigger menu; the `cloud-space` group
  lists the cloud Spaces (`计算器`). Typing `/cloud` filters to that Space;
  Enter inserts a reference chip and opens a second Cloud Space sidebar tab
  rendering the Space.
- `conversation.user.text.node` is registered with key `mcl-cloud-space` so
  already-sent `/cloud-space-<id>` references render as chips.
- The rendered detail header shows the Space name + an external-link SVG whose
  href is the website `…/spaces/<id>`; `返回列表` and the old text link are
  absent. Screenshot: [verification-title-icon.png](verification-title-icon.png)

![Cloud Space detail header with the external-link icon](verification-title-icon.png)

### Mesocosm line-art badge

The `CLOUD` text badge was replaced by a line-art version of the Mesocosm logo
(the rotated diamond with its seam) in both the panel header and the sidebar
tab title. The badge contains the SVG only; no `CLOUD` text is rendered. The
same 0.3.1 temp-profile run checked `textContent === ""` and an SVG child in
`.mcl-cloud-badge` and `.mcl-cloud-tab-badge`.

![Cloud Space header and tab badge with the Mesocosm line-art mark](verification-auth-ui.png)

### More-actions menu

The header no longer exposes `退出登录` as a text button. Refresh stays an icon
button next to a vertical-ellipsis SVG (`moreActions`); opening it shows one
menu item, `退出登录`. The temp-profile check found no visible logout button
before opening the menu, the menu item list `["退出登录"]`, and clicking the
item returned the panel to the login screen and removed the credential record.

![Cloud Space more-actions menu with sign-out](verification-more-menu.png)

### Local session persistence

The local Cloud API was moved from `/tmp` state to
`~/.dsh/mcl-cloud-dev/{cloud.db,jwt-secret}` (the old files are copied once by
the launcher when the stable files are absent).

- Logged in once through a temp DSH profile; `~/.dsh/.credentials.yaml` gained
  `mcl-cloud-space/account`.
- Stopped and restarted the local API with the same stable DB/JWT; the existing
  DSH Host still returned `authenticated: true` and listed `计算器`.
- Killed that DSH instance and started a fresh one from the same profile
  without logging in; `/auth/status` returned `authenticated: true` and
  `/spaces` returned the calculator Space.
- The final state keeps that credential record in place; future plugin
  reinstalls or page refreshes should not require another login.

## Cloud Space Agent tools (fourth pass)

Date: 2026-12-19 (latest). Version 0.4.0. Cloud API routes added and tested:

- `GET /spaces/{id}/runtime/inspect` → `runtime.inspect_meta`
- `POST /spaces/{id}/runtime/compile` → `runtime.compile_probe`
- `GET /spaces/{id}/runtime/diagnostics` → `runtime.diagnostics_probe`

Tests:

- `pytest mesocosm/cloud/test_cloud_space_api.py -q`: **11 passed**
- `node --test test/*.test.mjs` in the plugin: **43 passed** (5 new tool tests)
- Real local API with the calculator Space:
  - inspect: 1 page, service methods `calculate, clear_history, list_history`,
    25 page methods; tree etag `24e167…`
  - compile `main.mcl`: ok, 0 diagnostics
  - diagnostics: current etag accepted
  - invoke `list_history`: ok, returned 7 history rows
- Real DSH profile after installing 0.4.0: `Tool.listTools` lists
  `cloud_space_list`, `cloud_space_inspect`, `cloud_space_invoke`,
  `cloud_space_compile`, `cloud_space_diagnostics` with their schemas.
- An independent subagent exercised all five tools against the logged-in
  account. The first `cloud_space_list` call exposed an output-validation bug
  (`value is not lossless JSON` because an optional `notice` was `undefined`);
  the Host now recursively drops `undefined` before returning a tool result.
  After reinstalling 0.4.0, `cloud_space_list` returned
  `{ok, spaces, limits}` and inspect/diagnostics/compile/invoke all returned
  the expected calculator data.

## Create and edit tools (fifth pass)

Date: 2026-12-19 (latest). Version 0.5.0.

- Added `cloud_space_create`, `cloud_space_write_file` and
  `cloud_space_delete_file` alongside the existing tools (eight total).
- `node --test test/*.test.mjs`: **46 passed**. New coverage includes create
  idempotency, quota exhaustion, initial files, write/read-back and delete.
- Real local API through a fresh test account:
  - `cloud_space_create` → id `32aa4b2a-…`, then
  - `cloud_space_write_file` `sub_pages/tool-edit.mcl` → etag returned,
  - `cloud_space_inspect` `mode: DEVELOPMENT, path: …` returned the exact
    written source (76 bytes),
  - `cloud_space_delete_file` → `{deleted: true}`,
  - temporary Space subsequently deleted through the account API.
- Quota path against the logged-in `card-demo` account (1/1 Spaces):
  ```json
  {
    "ok": false,
    "error": {"code": "QUOTA_EXHAUSTED", "status": 409},
    "quota": {"limit": 1, "used": 1, "tier": "free", "tierLabel": "Free"},
    "hint": "Cloud Space quota exhausted: 1/1 Spaces are in use. Delete a Space or upgrade the plan."
  }
  ```
  The upstream details (upgrade action included) are preserved; the error is
  not converted into a successful create.
- Installed 0.5.0 into the desktop profile and verified through an independent
  Agent: `cloud_space_create` / `cloud_space_write_file` /
  `cloud_space_delete_file` are present in the live tool list; a real
  `cloud_space_create` call on the 1/1 account returned the same
  `QUOTA_EXHAUSTED` result above and created nothing. The existing calculator
  Space remained unchanged.

## Source read / edit / search tools (sixth pass)

Date: 2026-12-20. Version 0.6.0.

Added `cloud_space_read_file` (numbered, paged, `raw`, returns the file etag),
`cloud_space_grep` (RegExp over text sources with `include` glob, optional
context) and `cloud_space_edit_file` (anchored replacement, ordered `edits[]`
applied to one in-memory copy, one PUT, `expected_etag` guard, compile-on-save).
`cloud_space_write_file` gained the same `expected_etag`/`verify` options and
`cloud_space_inspect` now reports `source.etag` and `source.lines`.

Offline suite:

```sh
node --test test/*.test.mjs
# # tests 73 / # pass 73 / # fail 0  (~2.1s)
```

New coverage: `test/source-text.test.mjs` (numbering, line-number stripping,
unique/ambiguous/absent anchors, `replace_all`, ordered edits, globs, path and
diagnostic helpers) and seven `test/tools.test.mjs` cases (paging and `raw`
reads, binary/missing files, anchored edit + compile, ambiguity, ordered edits
with no partial write, `expected_etag` on edit and write, grep filters/context).

Real local Cloud API round trip (`http://127.0.0.1:8010/api/cloud/v1`, the
signed-in `card-demo` session, the `计算器` Space), driving the new Host code
directly with the same `CloudClient`/tools the plugin registers:

| Step | Result |
| --- | --- |
| `cloud_space_list` | 1 Space (`计算器`), 11 tools registered |
| `cloud_space_write_file` `sub_pages/toolcheck.mcl` | `etag 22d0d66b…`, `verify.checked: true`, `verify.ok: true`, 0 diagnostics |
| `cloud_space_read_file` | `totalLines 7`, numbered lines (`   5→…`), same etag as the write |
| `cloud_space_read_file` `offset 4, limit 2, raw` | exact `"    [text]\n        {\"text\": \"Tool check\"}"`, `nextOffset 6` |
| `cloud_space_grep` `TOOL CHECK`, `include *.mcl`, `ignoreCase` | 1 hit at `sub_pages/toolcheck.mcl:5` |
| `cloud_space_edit_file` with `expected_etag` | `changed: true`, `replaced: 1`, new etag `b85a02b9…`, compile ok |
| duplicate anchor | `EDIT_AMBIGUOUS` with `lines: [4, 6]` |
| missing anchor | `EDIT_NOT_FOUND` with `totalLines: 8`, nothing written |
| `replace_all: true` | `replaced: 2`, one write |
| stale `expected_etag` | `FILE_CHANGED` with `current_etag` |
| ordered edits, second anchor missing | `EDIT_NOT_FOUND index: 1`; a re-read showed the file unchanged (no partial write) |
| `cloud_space_grep` with `contextLines: 1` | 2 hits, context rows included |
| `cloud_space_delete_file` | `{deleted: true}` |

After the run the Space was back to its original three files (`SPACE.md`,
`main.mcl`, `main.mcs`); the temporary page was removed and no existing source
was modified.

Installed live: `plugin_manager install_bundle` with the 0.6.0 tarball updated
the desktop profile dependency (`file:…/mcl-dsh-cloud-plugin-0.6.0.tgz`) and
answered `application: "applied"` (`version: 0.6.0`). The running Host's
`Tool.listTools` then listed `cloud_space_read_file`, `cloud_space_grep` and
`cloud_space_edit_file` with their new schemas, i.e. the Host half hot-reloaded
without a manual restart.

Not verified here: the public production deployment (the account API there was
still missing `/spaces` on 2026-12-19), and the new tools through a second
DSH/Agent conversation after the reload.

## Merged tool surface (seventh pass)

Date: 2026-12-20. Version 0.7.0.

The eleven tools above were collapsed to six by merging the overlapping
groups behind an optional `action` selector. Every capability is preserved:

| Before | After |
| --- | --- |
| `cloud_space_inspect`, `cloud_space_read_file`, `cloud_space_grep` | `cloud_space_inspect` with `action: "inspect"` (default) / `"read"` / `"grep"` |
| `cloud_space_edit_file`, `cloud_space_write_file`, `cloud_space_delete_file` | `cloud_space_write` with `action: "edit"` (default) / `"write"` / `"delete"` |
| `cloud_space_compile`, `cloud_space_diagnostics` | `cloud_space_compile` with `action: "compile"` (default) / `"diagnostics"` |
| `cloud_space_list`, `cloud_space_create`, `cloud_space_invoke` | unchanged |

Notes: a call without `action` keeps the v0.6 behaviour (overview, anchored
edit, file compile). `action: "delete"` also honours `expected_etag`; an
unknown action fails `INVALID_ACTION` with the allowed list. `cloud_space_compile`
infers `language` from a `.mcl`/`.mcs` `path` when `language` is omitted.

Offline suite: `node --test test/*.test.mjs` → **76 passed, 0 failed** (the
three merged-tool cases cover invalid actions, the edit default and language
inference).

Real local Cloud API round trip (0.7.0 Host code driven directly with the same
`CloudClient`/tools the plugin registers, against a throwaway local account and
a temporary Space cloned from the 计算器 sources, then removed):

| Step | Result |
| --- | --- |
| `cloud_space_list` | six tools registered; only the temp Space listed for the temp account |
| `cloud_space_inspect` (no action) | `action: inspect`, pages `/`, 3 MCS methods |
| `cloud_space_write` `action: write` | `.mcl` compiled: `verify.checked/ok: true`, etag returned |
| `cloud_space_inspect` `action: read` | `totalLines 8`, numbered `   5→…`, etag equals the write's |
| `action: read` `offset 4, limit 2, raw` | exact range, `nextOffset 6` |
| `action: grep` | 2 hits at lines 4 and 6; with `contextLines: 1` context rows returned |
| `action: edit` ambiguous / missing anchor | `EDIT_AMBIGUOUS` with `lines: [4, 6]`; `EDIT_NOT_FOUND` `totalLines: 8` |
| `action: edit` `replace_all` + `expected_etag` | `replaced: 2`, one PUT, verify ok |
| `action: edit` stale `expected_etag` | `FILE_CHANGED` with `current_etag` |
| `action: edit` without `action` (default) | `action: edit`, `changed: true`, preview row shown |
| `edits[]` with a missing second anchor | `EDIT_NOT_FOUND index: 1`; re-read showed no partial write |
| `cloud_space_compile` `path: main.mcl` | `language: MCL` inferred, `ok: true`, 0 diagnostics |
| `cloud_space_compile` inline `[chart]` with an unsupported type | `ok: false`, diagnostics include `Error:MCL-CHART-TYPE-001` |
| `cloud_space_compile` `action: diagnostics` | current tree etag, 0 diagnostics |
| `action: diagnostics` `snapshotId: stale-etag` | `ok: false`, `error: SNAPSHOT_NOT_CURRENT` |
| `action: delete` stale etag, then fresh etag | `FILE_CHANGED`, then `deleted: true` |
| `cloud_space_invoke` `list_history` | `ok: true`, `kind: mcs` |

Installed live with `plugin_manager install_bundle` (0.6.0 → 0.7.0,
`application: "applied"`); the running Host's `Tool.listTools` then listed
exactly six `cloud_space_*` tools with the new `action` enums
(`inspect`/`read`/`grep`, `edit`/`write`/`delete`, `compile`/`diagnostics`).

The temporary account, its Space, rows and blob directory were removed
afterwards; the real `计算器` Space kept its original three files
(`SPACE.md` 712 B, `main.mcl` 24324 B, `main.mcs` 2986 B). The `card-demo`
Host session in the dev database was revoked by an external event at 14:26
(refresh token `REFRESH_TOKEN_REVOKED`), so the 0.7.0 round trip used the
temporary account instead.

## Plain-text render action (eighth pass)

Date: 2026-12-20. Version 0.7.1.

`cloud_space_inspect` gained `action: "render"`: it mounts the page artifact the
same way the sidebar does (entry from `runtime/start`, subpages from
`runtime/page`), hands it to `BrowserRenderSDK` under jsdom with an empty
stylesheet, runs the page `init` through `runtime/invoke`, and returns the
result as plain text — headings (`h1 …`), buttons, inputs with values or
placeholders, conditional blocks, loop items and open dialogs. No class,
inline style, layout or colour is read; hidden (`[hidden]`) subtrees and closed
dialogs are skipped; charts are described from the virtual `chartSpec`
(title, labels, values) because ECharts needs a canvas.

Host pieces: [host/plain-view.js](host/plain-view.js) (lazy jsdom + renderer
loading, state shadow, DOM walk, chart text projection) and the `render` branch
in [host/tools.js](host/tools.js). The renderer/jsdom are resolved from the
plugin's `node_modules`, the sibling SDK checkout, or the web workspace
(`MCL_RENDERER_ENTRY` / `MCL_SDK_DIR` override); when they are absent the tool
answers `render.available: false` with a reason instead of failing.

Tests: `node --test test/*.test.mjs` → **83 passed, 0 failed**, including
`test/plain-view.test.mjs` (style stripping, init + state re-render, loops,
conditions, open/closed dialogs, hidden popover content, chart text projection,
init failure reporting, and `action: "render"` through the Host harness).

Real local Cloud API round trip (temporary local account, a fresh Space cloned
from the 计算器 sources, real `runtime/start` + `runtime/invoke`):

| Check | Result |
| --- | --- |
| `cloud_space_inspect` `action: "render"` on the calculator page | `render.available: true`, `invoked: ["self.init"]`, `initError: null`, 1 block / 24 lines |
| plain text | `简易计算器`, `MCL × MCS`, `0`, `C`, `⌫`, `%`, `÷`, `7`…`=`, `历史记录`, `清空` — no `<`, `class=`, `style=` or hex colour in the text |
| edit `MCL × MCS` → render again | new label appears in the plain text (rendered from the stored artifact, not from a cached source read) |
| `inspect` + `route` (no action) | still returns the raw page artifact with `ir`, `style_text`, … unchanged |
| `render route: "/no-such-page"` | `PAGE_NOT_FOUND` |
| `action: "read"` | still numbered source (731 lines for the calculator) |

The temporary account, its Space, rows and blob directory were removed after
the run; the 计算器 Space kept its three files (712 / 24324 / 2986 bytes).
Installed live with `plugin_manager install_bundle` (0.7.0 → 0.7.1,
`application: "applied"`); the running Host's `Tool.listTools` lists
`cloud_space_inspect` with `action` enum `inspect, render, read, grep`.

Known limits (also in `docs/limitations.md`): the view is a snapshot, not a
browser — CSS-only visibility is not evaluated, charts/images are text
descriptions, follow-up interactions and polling are not run.

## Skill restructure + schema-owned tool usage (ninth pass)

Date: 2026-12-20. Version 0.7.2.

`skills/cloud-space-mcl-code-editor/SKILL.md` was rewritten as a syntax framework
in the shape of the local Mesocosm skill (`.dsh/skills/mcl-mcs-code-editor`):
about 190 lines with *What you are editing*, a minimal page, a short
*Editing, searching, viewing* pointer table, hard rules, a **Reference Index**
with a **Read when** column, a **Component → Document** map, a **Verification
Loop** and **Guidelines**. The tool-reference table, the per-action usage text
and the cloud examples moved out of the skill:

| File | Sections |
| --- | --- |
| `references/pages.md` | Page file & routes · Navigation · View & layout (incl. layout keys, built-in, template control) · Events & dispatch · Style (selectors, tokens, unsupported at-rules) · Page script · First paint · Media & actions · Polling |
| `references/forms-and-actions.md` | Inputs & `input_context` · Form field & rules · Upload · Actions · Notice · Event payloads · Submit flow |
| `references/data-views.md` | Table · Lists · Pagination · Empty & loading · Charts · Dialog · Menu · Popover · Tooltip · Badge/avatar/progress · Events · Complete example |
| `references/services-and-data.md` | Service methods · Structured subset & budgets · Namespaces · `self.data` · `db` · Hosted boundaries · Capability ports · Errors & verification · Complete examples |
| `references/troubleshooting.md` | Where errors surface · Triage · Codes by family · Silent traps · Runtime limits · Reproduce |

Every reference opens with **Read when / Do not read when / In this file**,
matching the local skill. Cloud-only halves (`agent-sessions.md`,
`scheduled-tasks.md`) are absent on purpose and listed as unavailable.

Tool usage, arguments, return shapes and error codes now live in the
`cloud_space_*` tool descriptions and parameter `description` fields in
`host/tools.js` (schema-only change; no behaviour change).

Tests: `node --test test/*.test.mjs` → **83 passed, 0 failed**. The skill test
now checks the hierarchy (`references/*.md`, Read when, In this file, index
entries), forbids a tool-reference table in `SKILL.md`, and rejects the old
removed tool names in the skill tree.

## Plugin-level DSH Agent client, MCL trigger and Web tasks (tenth pass)

Date: 2026-12-20. Version 0.8.0.

One plugin-level DSH client per signed-in Host (stable random id + one-time
per-client secret in `ctx.credentials`; cloud stores only the SHA-256), one
heartbeat timer and one claim long-poll loop, never per Space/tab. A cloud
switch `accepting_web_tasks` defaults **off** and is toggled only from the DSH
Cloud Space panel. `trigger_agent_session` and Web tasks share the durable
`agent_turns` inbox; `agent_clients` has no `space_id`; sessions/turns are
account-private. The raw client secret is validated before the execution is
queued and is **not** persisted in the execution payload.

### Tests

- Cloud: `pytest cloud -q` → **345 passed, 2 skipped** (includes
  `cloud/test_agent_sessions.py`: presence lifecycle/secret redaction,
  immediate MCL trigger + state polling, shared session continuation,
  session_busy/unknown session, cross-account claim/complete refusal, Web task
  accept/online/own-client gates, idempotent create, cancel, expired-lease →
  failed + no late overwrite, and the queue payload never contains the secret).
- Plugin: `node --test test/*.test.mjs` → **92 passed, 0 failed**, including
  `test/agent-worker.test.mjs` (fake DSH Agent services: create/resume, Busy,
  preset/workspace inheritance, `dsh_session_id` reported before `followup`,
  the final text written back, default-Space tool binding, presence/client
  proof headers, accepting toggle, logout disconnect + stable id on re-login).
- Website: `npx tsc --noEmit` passed; `npm test` → **168 passed**; a temp copy
  built with `next build --webpack` (with `MESOCOSM_CLOUD_API_BASE_URL` on the
  local API) successfully.
- Real local Cloud API HTTP round trip (workspace temp account): register →
  create Space → register DSH client → direct trigger refused
  `CAPABILITY_NOT_AVAILABLE` → Host headers trigger accepted immediately
  `success/session_id` with empty `model_id`/`assistant_message` → poll state
  `running` → claim/start/complete (`session-dsh`) → state `idle` with text →
  heartbeat `accepting_web_tasks=true` → Web task pending → duplicate request
  returns the same task → claim/start/complete → task list/get show
  `idle` + text → disconnect → Web send refused `AGENT_CLIENT_OFFLINE`.
- Headless Chrome UI E2E against a temp Next dev server (:3013) and local API:
  register + create Space + register accepting client → open Space page → the
  new **Send to DSH** button opens the panel → the online client row shows
  “Headless DSH / Accepting tasks / last heartbeat” → send a task → panel shows
  “Waiting for DSH” → the same cloud API claim/start/complete path writes the
  reply → the panel updates to “Completed” + “Browser E2E reply” → reload the
  page, reopen the panel, the completed task and text are still there.
  Screenshots: `docs/verification-web-agent-panel.png` and
  `docs/verification-web-agent-refreshed.png` (1440×857).

### Notes / limits

- DSH Agent session capability is conditional: direct website or OAuth MCP
  `runtime/invoke` has no Host-injected client proof and still returns
  `CAPABILITY_NOT_AVAILABLE`; trigger works only for a signed-in online DSH
  Cloud Space plugin client of that account.
- The plugin's UI status bar (online / accepting switch / workspace / preset /
  permission hint) was verified through its built bundle markers and the Host
  routes it calls; the headless-browser pass above tested the Mesocosm Web
  panel, not a full DSH app tab render. No live DSH 0.3.0-rc.4 Agents
  `create/resume/followup` call was run in this pass — the runner was exercised
  with fake DSH Agent service contracts only. That real-host check remains to
  do before shipping.
- `heartbeatSeconds=25`, `leaseSeconds=90` defaults in the plugin are adjusted
  from the cloud response's `heartbeat_seconds` (30s for the 90s lease). A
  heartbeat refreshes the lease of the client's `claimed`/`running` turns while
  a long Agent run is still working.

## 2026-12-22 — `/` reference → SPACE.md context injection (0.10.0)

Environment: DSH **0.3.0-rc.4** (Electron/desktop install), Node `v22.23.3`.
The real production Mesocosm account (`mcl-cloud-space/account`) was used for
the Space `应用开发空间` (`914220b1-f90e-4918-9e23-2cc4efb85bf4`, etag
`cd17b74d541b6c1d5decb0d61c83f755`, 17,080 bytes / 10,376 chars).

### Precondition findings (before code)

| Question | Answer with evidence |
| --- | --- |
| Is DSH 0.3.x `/` only `ctx.skills`? | No. `dsh-client-ui-input-trigger` exposes `registerSource` for a `trigger: '/'` source; the existing `cloud-space` source (0.3.0+) is a non-skill entry. The chip is a reference inserted into the composer, serialized by `codec.serialize` as `/cloud-space-<id>`; `uiConversation.userText` renders it. |
| Is there a plugin-side context injection point? | Yes. `agent/pre-step` is a waterfall that receives the claimed `messages` before the loop appends them (`dsh-agent-loop` `preStep`). We append a durable `user/message` with a custom `source` (Chat renders non-`user` sources as collapsed context rows). `ctx.systemPrompt.context()` also exists but is a runtime-context snapshot; it would not carry the per-message block with the same source semantics. No DSH core change was made. |
| Is there a DSH route auth seam? | `webServer.register({kind:'prefix', path:'/api/cloud-space', auth:'required'})`; the new `POST /context/space` is behind the same prefix. |

### Automated checks

```sh
cd hosts/dsh-cloud
node --test test/space-context.test.mjs   # 18/18 pass
```

Covers: reference extraction (same regex as the composer rule), resolver
id/name/slug + `SPACE_NOT_FOUND` / `SPACE_AMBIGUOUS`, `loadSpaceContext`
manifest etag + missing file, block header/verbatim body, the 8,192-char
budget + frontmatter/outline/paragraph truncation tail, the missing-file
wording, error-code mapping, 3-reference cap + order, ledger dedupe + etag
change + removal/re-reference, pre-step injection and binding, the
`defaultSpaceFor('')` change, and both route paths (200 / 400 / 404 / 401 /
403 / 405).

### Real DSH headless run (temp DSH_HOME, real model)

A temp DSH_HOME was created under the workspace and a headless profile was
installed with the packed 0.10.0 bundle. The temp `.credentials.yaml` was a
local copy (never printed). The shipped `credentials` service was enabled via
a temp `--patch` (the headless profile disables it by default) and the model
was the desktop profile's `fluence / deepseek/deepseek-v4.1-flash-1214` route.

```sh
DSH_HOME=<temp> dsh --profile headless --patch <model+credentials patch> --json \
  "/cloud-space-914220b1-f90e-4918-9e23-2cc4efb85bf4 请用中文简短回答：这个 Space 是什么？它有哪些页面？不要调用任何工具。"
```

Result: exit 0, session `session-1b1c2fe3-5eb1-4025-92c7-5b0a890c48bd`.
The decompressed session log contains exactly one
`user/message[mcl-cloud-space]` right after the user message; there is **no
tool_call event**. The injected block was truncated at 8,192 chars (frontmatter + heading outline + 33 leading paragraphs); the final answer still names `应用开发空间` and all five pages
(`/`, `/sub_pages/context`, `/sub_pages/research`, `/sub_pages/listen`,
`/sub_pages/plan`) — the answer came from the injected block, not a tool.
Evidence: [`verification-context-run.jsonl`](verification-context-run.jsonl).

Binding check (one headless run: the reference is injected, then the model
calls the tool inside the same turn/process):

```sh
... "/cloud-space-… 请直接调用 cloud_space_inspect 工具（不要传 space 参数）…"
```

The model called `cloud_space_inspect` with `{"action":"inspect","targets":
["files"]}` (no `space`) and got `ok: true` for the same Space, listing its 7
files. Evidence: [`verification-binding-run.jsonl`](verification-binding-run.jsonl).

### What is still only unit-tested

The ledger's cross-message dedupe and chip-removal path are covered by the
pre-step tests (a fake Agent payload), not by a multi-message live GUI session.
`SpaceContextLedger` is process-memory: a DSH restart forgets the active map
(see `docs/limitations.md`).

## Workspace inheritance for a panel trigger (2026-12-23, 0.12.1)

Symptom: a task dispatched from the Cloud Space panel ("派发给 AI") started its
Agent session in the Host default directory instead of the workspace the user
was in. Cause: the P1 local-execution path (`mcsBridge`) posted
`runtime/invoke` without `initiator_session_id`, so the Host could not inherit
the initiator session's workspace even though the page path sent it.

```sh
node --test test/*.test.mjs     # 53 tests, 53 pass
npm run build                   # client/client.js, 4109 KiB
```

New coverage:

- `test/agent-workspace.test.mjs` — `runCloudTurn` creates a new session with
  the initiator session's `cwd`; the configured `defaultWorkspace` applies only
  when the initiator is absent or not live; workspace membership beats a path
  lookup; an invalid `defaultWorkspace` fails before creation; resuming never
  creates a second session.
- `test/invoke-contract.test.mjs` — the panel has exactly one
  `runtime/invoke` builder; no host module calls `runtimeInvoke` outside the
  wrapper; `routes.js` / `tools.js` each pass an `initiator`; the transport
  rejects an invoke without the field; the wrapper trims and forwards the id and
  `initiatorOfToolExecution` reads `exec.agent.id`.

Live check (after reinstalling and restarting DSH): open a workspace, open the
Cloud Space panel there, run "派发给 AI", and confirm the new session appears
in that workspace instead of `default-workspace`. The Host log carries
`mcl-cloud: a page/service trigger created its Agent session outside the caller
workspace …` if any hop drops the id again.

## Concurrent cloud turns (2026-12-24, 0.13.3)

Symptom: with one cloud-triggered Agent session already running, a new dispatch
produced no DSH session. The trigger returned `success` with a cloud session id
and `agent_session_state` later answered `unknown` / `turn_expired` ("The DSH
client did not claim this turn before it expired"). Cause: `claimLoop` awaited
`handleTurn`, so while one cloud session worked the plugin issued no claim at
all; the next dispatch stayed `pending` and the cloud dropped it after the
five-minute pending TTL.

Fix: claimed turns run in a bounded `TurnPool` (`maxConcurrentTurns`, default
3, 1–8) and the claim loop keeps polling until the cap is reached. One turn per
*cloud session* is still the cloud's `session_busy` rule, and the Host
heartbeat keeps refreshing the leases of all in-flight turns.

```sh
node --test test/*.test.mjs
```

New coverage: `test/agent-claim.test.mjs` — a second claimed turn starts while
the first is still running; `maxConcurrentTurns: 1` restores the old serial
order; a failing turn is completed as `failed` without stopping the loop; the
config clamps to 1–8 and defaults above one.

Live check after reinstalling and restarting DSH: dispatch task A, then task B
while A's session is still running — B must appear as its own session within a
few seconds instead of expiring after five minutes.
