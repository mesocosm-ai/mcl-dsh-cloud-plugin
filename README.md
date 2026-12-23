# @mcl-space/dsh-cloud-plugin

A DeepSeek Harness bundle that adds a **Cloud Space** tab to the right sidebar.
It signs in to the user's Mesocosm account, lists hosted Spaces, renders their
real MCL pages with the bundled `@mcl/browser-renderer`, and forwards page
actions through the DSH Host to the cloud runtime.

- Host + Client halves, package `@mcl-space/dsh-cloud-plugin` `0.13.2`
- DSH engine range: `>=0.3.0-rc.2 <0.4.0-0` (verified on 0.3.0-rc.2 and 0.3.0-rc.4)
- Cloud credentials live **only** in the Host, stored through `ctx.credentials`
- No local-only features (tasks, terminal, local skills, MCP, file packages) are shown

## Demo

![Cloud Space in the DSH right sidebar: the Space list, a rendered MCL page and an Agent editing a block](https://www.mesocosm.im/hero/dsh-space-hero-en.gif)

The animation shows the **Cloud Space** tab in the right sidebar: pick a hosted
Space, render its real MCL page, and let Agent edit the page while the Host
keeps the Mesocosm session.

## Install

```sh
# npm registry (recommended; updates through `dsh plugin update`)
dsh plugin --profile desktop add @mcl-space/dsh-cloud-plugin@0.13.2

# GitHub, pinned to the 40-hex commit of a tag (no registry needed)
git ls-remote --tags https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin | grep 'v0.13.2$'
dsh plugin --profile desktop add "git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#<40-hex-commit>"

# fallback: the tarball attached to each GitHub release (the website mirror follows)
dsh plugin --profile desktop add https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin/releases/download/v0.13.2/mcl-space-dsh-cloud-plugin-0.13.2.tgz
```

Then open the right sidebar and pick **Cloud Space**. Signing in once is enough:
the session is stored in the Host. Upgrading and removing differ per channel, and
the same package is listed in the plugin index that Discover reads:

- [Install, upgrade and rollback per channel](docs/install.md)
- [Plugin index and Discover](docs/market.md)
- Index URL: `https://mesocosm-ai.github.io/mcl-dsh-cloud-plugin/index.json`

## Changelog

### 0.13.2

- **One request per click in the panel**: the bundled `@mcl/browser-renderer`
  now checks page-state ownership *before* it starts a local method. A method
  that may only write a `server`-owned root is no longer run in the browser
  first: previously it forwarded its `mcs.*` call, had the resulting patch
  refused, and the Host then re-ran the whole method in the cloud — two
  `/runtime/invoke` requests for one card click. The gate reports
  `LOCAL_WRITE_NOT_ALLOWED:<root>` and the click takes the single cloud path.
  The post-execution `LOCAL_PATCH_FORBIDDEN` guard still catches writes the
  compile-time analysis missed.
- Runtime behaviour, the tool surface and the bundle patch are otherwise
  unchanged from 0.13.1.

### 0.13.1

- **README demo**: the GitHub and npm introductions now show the Cloud Space
  panel in action, served from `https://www.mesocosm.im/hero/dsh-space-hero-en.gif`.
  Runtime code is unchanged from 0.13.0.

### 0.13.0

Release engineering only; the runtime behaviour is the 0.12.2 line.

- **Publishable identity**: `repository`, `homepage`, `bugs`, `keywords`,
  `author` and `publishConfig.access` are set, so the package can be read back
  from a registry and shown in a market listing.
- **Narrower `engines.dsh`**: `>=0.3.0-rc.2 <0.4.0-0`, matching the versions the
  plugin was actually run on. Unverified DSH releases are now refused at install
  time instead of failing later.
- **Detail page**: `locale/*.json` declares `meta.detail`
  (`docs/DETAIL.md` / `docs/DETAIL.zh.md`) with one featured image
  (`docs/preview.svg`), so Plugin Manager shows the delivered panel instead of
  falling back to this README.
- **Plugin index**: `index.json` (format 1) and `icons/cloud-space.svg` are in
  the repository and validated with the official
  `@deepseek-ai/dsh-plugin-market-index` (including its negative cases).
- **Release gates**: `npm run check:pack` asserts the packed file list, identity
  fields, locale detail wiring, size budgets and the absence of local paths or
  credential-shaped strings; `.github/workflows/` runs the gates on every push
  and publishes only from a `v*` tag.
- **Docs**: `docs/install.md` covers the three channels plus upgrade and removal
  semantics and states six tools (not eight); new
  `docs/release-verification.md`, `docs/rollback.md` and `docs/market.md`.

### 0.12.2

- **A trigger from the panel lands in the caller's workspace again**: every
  Space invoke now carries the initiating DSH session id. The page bridge and
  the local-execution (`mcs`) bridge share one request builder
  (`runtimeInvoke`), and every Host-side invoke goes through
  `invokeSpaceMethod`, so `trigger_agent_session` creates its Agent session in
  the workspace the user triggered from instead of the Host default directory.
  `cloud_space_invoke` / `render` pass the dispatching Agent's session id the
  same way. The transport now refuses an invoke that does not state its
  initiator, the Host logs a warning when a page/service trigger still falls
  back to another workspace source, and `test/invoke-contract.test.mjs` +
  `test/agent-workspace.test.mjs` pin the contract.
- **Workspace attach is membership-first**: a new session attaches to the
  initiator's own Workspace even when the header `cwd` and the registered path
  differ in spelling (symlink / `/private` prefix); the path lookup remains the
  fallback.

### 0.12.0

- **Create-Space dialog redesign**: the create flow now uses a compact
  segmented start-point control, a quota line in the footer instead of a second
  entitlement card, DSH radius/shadow tokens, a 20 px spacing rhythm, and
  hairline dividers. Open, hover, focus, disabled, loading, error and empty
  states are all styled; reduced-motion disables the entrance animations.
- **Template picker with previews**: the native `<select>` is replaced by a
  listbox whose trigger and options show the template preview image, name and
  description. Arrow/Home/End/Escape navigation, outside-click dismissal and a
  focus return to the trigger are supported; missing or broken previews fall
  back to a monogram tile.
- `GET /api/cloud-space/space-templates` now also returns `previewUrl` (the
  first absolute http(s) screenshot URL from the published card, else `""`).
  Relative paths, data URLs, control characters and oversized values are
  dropped before the value reaches the browser.

### 0.11.1

- **Blank Space state**: a newly seeded Space no longer renders the cloud
  scaffold ("This Space runs on Mesocosm Cloud. Edit main.mcl…"). The panel
  shows `The current space is empty.` / `You can ask Agent to develop or modify
  this space.` instead, and does not mount or initialise the scaffold page.
- **No false init error**: a valid static page without an `init` method no
  longer produces `操作失败: …没有方法 init`; `init` is requested only when the
  page declares it, and a missing-init response never raises the action banner.

### 0.11.0

- **Panel performance (T1–T6)**: `self.get_view_component(id)` reads are answered
  by the rendered tree, invokes upload only host-visible (`server` + `shared`)
  state plus the minimal `component_context_map`, and `eventArguments: 'scope'`
  stops a click from re-uploading the board. `runtime/start?route=` returns the
  requested page (LRU per `spaceId:route:treeEtag`), routes are retained across
  switches with their drafts, and `GET /api/cloud-space/metrics` reports
  per-invoke bytes / duration plus page-open request counts.
- **Rebuildable client**: `client-src/client.js` and `scripts/build-client.mjs`
  are back in the tree, so `client/client.js` is generated again instead of
  hand-edited. Build with `MCL_RENDERER_ENTRY=<mesocosm>/mcl_sdk/browser/dist/index.js node scripts/build-client.mjs`.
- Includes the Space creation / template / legal-consent work from the 0.10.x line.
- **Entitlement-aware upgrade entry**: the “开通增值服务” link beside the Space
  entitlement summary is hidden while the account already holds a paid Space
  plan (client plan or Space subscription) and still has quota left. It returns
  only for accounts without a paid plan, or when the Space quota is full.

## Routes (same-origin, under `/api/cloud-space`)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/cloud-space/auth/status` | Safe session view: user, expiry, `apiBase`, `webOrigin`, `pendingOAuth` |
| POST | `/api/cloud-space/auth/login` | `{email, password}` → store session, return safe status |
| POST | `/api/cloud-space/auth/send-code` | `{email, purpose, language}` → send a `register` / `reset_password` code |
| POST | `/api/cloud-space/auth/register` | `{email, code, password}` → register and store session |
| POST | `/api/cloud-space/auth/reset-password` | `{email, code, newPassword}` → reset the password |
| POST | `/api/cloud-space/auth/token` | `{accessToken}` advanced path; validates `/auth/me` first |
| POST | `/api/cloud-space/auth/logout` | Delete local record, best-effort cloud logout |
| GET | `/api/cloud-space/spaces` | List hosted Spaces and current `limits` / `entitlement_notice` |
| POST | `/api/cloud-space/spaces` | `{name, description?, templateId?}` → create a blank or published-template Space; forwards an `Idempotency-Key`, never auto-retries an uncertain write |
| GET | `/api/cloud-space/space-templates?locale=en-US|zh-CN` | Read published public-market cards (`id`, `name`, `description`, `previewUrl`); card `id` is the published template id accepted by Space creation |
| GET | `/api/cloud-space/spaces/{id}` | Space detail |
| POST | `/api/cloud-space/context/space` | `{space}` (id / name / slug) → `{ok, block, etag, exists, space}`; the same trusted SPACE.md block used by `/` references |
| GET | `/api/cloud-space/spaces/{id}/runtime/start?route=/` | Runtime settings + entry page |
| GET | `/api/cloud-space/spaces/{id}/runtime/page?route=/x` | Page artifact |
| POST | `/api/cloud-space/spaces/{id}/runtime/state` | `{route, state}` |
| POST | `/api/cloud-space/spaces/{id}/runtime/invoke` | `{method,args,route,state,initiator_session_id?}`; forwards `Idempotency-Key` and the Host's plugin-level client proof headers |
| GET | `/api/cloud-space/agent/status` | Local plugin-level DSH client state: online, accepting, workspace, preset, permissions (never the client secret) |
| POST | `/api/cloud-space/agent/presence` | One immediate presence/ping when the Cloud Space UI opens or regains focus |

The route is registered with `auth: 'required'`: it speaks for the signed-in
DSH browser and must not be an anonymous LAN surface while it holds an account
session. No route accepts a URL or a host name. Space ids must match
`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`; routes are validated path strings; the
upstream base is fixed by configuration.


## Plugin-level DSH Agent client (0.8.0)

One signed-in DSH Cloud Space plugin instance is one cloud **client**, not one
per Space or tab. On login/startup the Host registers a stable random
`agent_client_id` plus a one-time per-client secret (both in `ctx.credentials`);
the cloud stores only the secret's SHA-256. A single heartbeat timer (30 s
lease class) plus one claim long-poll loop receive turns for this client. The
list is account-private and contains no local path, OS user name, token or
secret.

Two origins share the same cloud `agent_turns` inbox:

* **MCL `trigger_agent_session`** — when a hosted page/service method is invoked
  through this plugin, `CloudClient` attaches `X-Mesocosm-Agent-Client` and
  `X-Mesocosm-Agent-Secret` to `runtime/invoke`. The cloud validates that the
  client belongs to the same account and is online, creates/resumes the cloud
  session, stores one pending turn and returns immediately with `session_id`
  (`model_id` and `assistant_message` are empty). The page polls
  `agent_session_state(session_id)` as before. A direct website proxy or OAuth
  MCP call has no such proof and still receives `CAPABILITY_NOT_AVAILABLE`.
* **Mesocosm Web "Send to DSH"** — the user selects one of their own online
  clients, submits a prompt and receives a stored task id. Tasks are persisted
  and readable after a page refresh. The plugin accepts Web tasks by default
  and exposes no switch to turn that off in the panel.

The Host's `host/agent-runner.js` creates/resumes a real DSH Agent session with
the Host **default model** (a cloud model id is never used), the configured
`agentPreset` (default `standard`) and a workspace: a page-triggered turn
inherits the initiating DSH session's workspace; a Web task uses
`defaultWorkspace` or the DSH default directory. It reports the real
`dsh_session_id` to the cloud before `followup`, waits for the Agent to become
idle, and writes back `idle` + `assistant_message` or `failed` + error. The
prompt receives a small trusted runtime context (Space id + route + tool hint,
no credentials), and `cloud_space_*` tools default to the bound Space when
`space` is omitted. Leases are refreshed by heartbeats while a turn runs;
expired leases become a terminal failure and are never auto-replayed.

Configuration additions (all optional): `agentDisplayName`, `acceptWebTasks`
(default **true**; deployment-level opt-out only — the panel has no switch),
`agentPreset`, `defaultWorkspace`, `heartbeatSeconds`, `leaseSeconds`,
`claimWaitSeconds`, `turnTimeoutMs`. The full defaults and commentary are in
`cordis.patch.yml`.

## Agent tools

The Host also registers tools for the current DSH Agent. They use the same
`TokenStore` and `CloudClient` as the sidebar, so a session signed in through
the Cloud Space tab is immediately available to the Agent (and survives page
refreshes / plugin reinstall through `ctx.credentials`):

| Tool | Purpose |
| --- | --- |
| `cloud_space_list` | List accessible cloud Spaces by id, name, slug and status |
| `cloud_space_create` | Create a Space (optional initial files/data); a full plan returns `QUOTA_EXHAUSTED` with `limit`, `used` and `tier` |
| `cloud_space_inspect` | One read/search entry point; `action` is optional (`inspect` default). `inspect`: pages + page methods, MCS methods, diagnostics, files and (optionally) data; `mode: DEVELOPMENT` + `path` reads one text source file. `render`: what the page at `route` (default `/`) actually renders, as plain text — the page artifact mounted with the MCL renderer under jsdom, page `init` run, no stylesheet, style, class or colour; returns blocks, text, invoked methods and any `init` error. `read`: numbered (`N→`), paged source with `offset`/`limit`/`raw` and the file `etag`. `grep`: regex search over the Space's text sources with path/line/column, optional context and `include` glob |
| `cloud_space_write` | One mutation entry point; `action` is optional (`edit` default). `edit`: anchored replacement (`old_string`/`new_string` or ordered `edits[]`), unique-match rule, `expected_etag` guard, one PUT, compile-on-save. `write`: create or fully replace a source/asset from `content`, same guard and verify step. `delete`: remove one file, never the Space |
| `cloud_space_invoke` | Invoke an MCS service method or page script method (auto-prefixes `self.` on a matching page route) |
| `cloud_space_compile` | `action` is optional (`compile` default). `compile`: validate MCL/MCS source (inline `source` or stored `path`; `language` inferred from a `.mcl`/`.mcs` path) without writing the Space, returning diagnostics and the tree etag. `diagnostics`: whole-tree diagnostics; pass `snapshotId` to verify a tree etag (`SNAPSHOT_NOT_CURRENT` when stale) |

These are separate from the local `mcl_*` tools so both local and cloud Spaces
can be used in one session. Each tool fails with a stable code; in particular
`AUTH_REQUIRED` means the Cloud Space tab needs a Mesocosm login. Tools are
registered only when the Host exposes `ctx.tools`; a bare checkout still loads
the sidebar bridge. The Host calls the account runtime endpoints
`GET /runtime/inspect`, `POST /runtime/compile`, and
`GET /runtime/diagnostics` directly (not through the browser bridge).
Creation and file edits use the account APIs `POST /spaces` and
`PUT|DELETE /spaces/{id}/files/{path}`. A quota failure is preserved as a tool
error, not swallowed: `QUOTA_EXHAUSTED` includes `limit`, `used`, `tier` and an
upgrade/delete hint.

### Reading and editing hosted source

The Mesocosm client edits a Space in a workbench with a file tree and a code
editor. An Agent has no local checkout, so the six tools cover the same loop;
the three groups that overlap are merged behind an `action` selector so the
tool list stays short:

```text
cloud_space_inspect  action: inspect | render | read | grep
cloud_space_write    action: edit | write | delete
cloud_space_compile  action: compile | diagnostics
```

0. `cloud_space_inspect` `action: "render"` shows what the page actually shows
   — plain text with headings, buttons, inputs, conditions, loops and open
   dialogs, after the page `init` has run, with every style removed. It never
   reads source code for this; it mounts the same page artifact the sidebar
   renders.
1. `cloud_space_inspect` `action: "grep"` finds the file and line
   (`include: "*.mcl"` and so on).
2. `cloud_space_inspect` `action: "read"` returns numbered lines plus the file
   `etag`; long files are paged with `offset`/`limit` and `nextOffset`.
3. `cloud_space_write` `action: "edit"` replaces an exact `old_string` with
   `new_string`. A zero match fails `EDIT_NOT_FOUND` with nearby-line hints;
   more than one fails `EDIT_AMBIGUOUS` with the line numbers unless
   `replace_all` is set. Several edits in one call apply in order to one
   in-memory copy and are written with a single PUT, so a failing later edit
   leaves the cloud copy untouched. `action: "write"` creates or fully replaces
   a file; `action: "delete"` removes one file.

Rendering needs the renderer and jsdom: the plugin resolves
`@mcl/browser-renderer` and `jsdom` from its own `node_modules` first, then the
sibling SDK checkout or the Mesocosm web workspace (`MCL_RENDERER_ENTRY` /
`MCL_SDK_DIR` override). Without them `render` answers `available: false` with
a reason and the rest of the tool is unchanged.

`expected_etag` makes an edit, write or delete refuse a stale base
(`FILE_CHANGED` with `current_etag`). The cloud API has no conditional PUT, so
this is a read-then-write check that narrows, but does not close, the race
window. `.mcl`/`.mcs` edits and writes compile themselves by default
(`verify: false` to skip) and return `verify.diagnostics`, mirroring the
workbench's save-then-check loop.

## Bundled skill

The bundle ships one authoring skill and registers it into the Harness skill
registry from `host/skills.js` on load, so installing the plugin is the only
step:

| Skill | Purpose |
| --- | --- |
| `skills/cloud-space-mcl-code-editor/SKILL.md` | A short syntax framework for hosted MCL pages and MCS services: where code lives, a minimal page, which `cloud_space_*` tool to use for editing/searching/viewing, hard rules, reference index and verification loop. Detailed syntax contracts live in `references/` (`pages.md`, `forms-and-actions.md`, `data-views.md`, `services-and-data.md`, `troubleshooting.md`), each with a **Read when** line and an **In this file** section map — like the local `mcl-mcs-code-editor` skill. Tool arguments, return shapes and error codes belong to the tool schemas, not the skill. |

It is the cloud counterpart of `mcl-mcs-code-editor` from `@mcl/dsh-plugin`
(which targets local Spaces and `mcl_*`). Both can be installed at once; the
names differ, and each body names the tools it applies to. A profile without
`@deepseek-ai/dsh-skill` never exposes the skill and still loads the sidebar and
tools. Adding a skill means creating `skills/<kebab-name>/SKILL.md` (with
`name`, `description`, and a body) and relying on the existing `skills/**` entry
in `files`; `test/skills.test.mjs` checks the frontmatter, the directory name
and that the tool names in the body exist.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `apiBase` | `https://api.mesocosm.im/api/cloud/v1` | Account + Cloud Space API root. `http` is allowed only for loopback unless `allowInsecureHttp` is true. |
| `webOrigin` | `https://www.mesocosm.im` | Mesocosm website origin for "Open in Mesocosm" (`/spaces/{id}`). Empty also means this product site; it is never the DSH listener origin. |
| `clientVersion` | `dsh-cloud-plugin/0.13.0` | Sent as `X-Mesocosm-Client-Version`. |
| `timeoutMs` | `30000` | Per-attempt upstream timeout (1000..300000). |
| `allowInsecureHttp` | `false` | Permit a non-loopback plain-http `apiBase` (tests/trusted LAN only). |
| `renderSdkDir` | empty | Optional absolute path to a local `mesocosm/mcl_sdk` checkout. Enables `cloud_space_inspect action="render"` by locating `browser/dist/index.js` and its `jsdom` dependency. `MCL_SDK_DIR` overrides this at process level. |

`stateDir` does not exist: tokens are stored in the DSH credentials service, so
no plugin-owned state directory is needed. See [docs/auth.md](docs/auth.md).

## Behaviour

- **Auth**: email/password login (default), registration with an email
  verification code, password reset through an email code, or a pasted account
  access token (advanced). No fake OAuth: the browser OAuth callback is pending
  upstream. Passwords are sent to the cloud as the client-side SHA-256 hex
  digest (the same contract as the website and both desktop frontends); the
  plaintext never leaves the Host.
- **Local debug**: the DSH login form shows the verification code inline when
  the configured cloud API is started with
  `MESOCOSM_DEBUG_VERIFICATION_CODES=1`. The API only returns `debug_code`
  under that explicit flag; production responses omit it. See the workspace
  script `scripts/start-local-cloud-api.py` and the dev config bundle README.
- **Local persistence**: the session lives in `ctx.credentials`, not in the
  browser. Refresh tokens are renewed by the Host, and the local dev launcher
  keeps its SQLite DB/JWT under `~/.dsh/mcl-cloud-dev/`, so page refreshes,
  plugin reinstalls and DSH/API restarts do not require another login.
- **Rendering**: iframe adapter (fixed overlays and `vw/vh` stay inside the MCL
  panel), `@mcl/browser-renderer`; page init action; subpage navigation via
  `runtime/page`; service bridge calls mapped to
  `POST /runtime/invoke` with `self.*` for page methods and `mcs` names
  otherwise, plus a state shadow matching the website runtime.
- **`/` reference**: the DSH input source `cloud-space` lists cloud Spaces from
  the Host bridge; picking one opens another Cloud Space sidebar tab and inserts
  a `/cloud-space-<id>` reference chip. Typed references also render as chips
  through `conversation.user.text.node`.
- **`/` reference → SPACE.md context (0.10.0)**: on submit, the Host reads the
  claimed user message in the `agent/pre-step` waterfall. For every
  `/cloud-space-<id>` chip it resolves the Space, reads `SPACE.md` through the
  existing Space file API, and appends one durable `user/message` with
  `source.kind: 'mcl-cloud-space'` (the Chat view renders it as a collapsed
  context row). The block is ≤ 8,192 chars and carries the space / slug / id,
  SPACE.md etag + read time, the host, and “本会话引用的是 X”. Same session +
  Space + etag is injected once while the chip stays in the message; an etag
  change or a re-reference after removing the chip injects again. The same
  step calls `SessionSpaceBindings.bind(sessionId, spaceId)` so later
  `cloud_space_*` calls can omit `space`. See
  [docs/space-context.md](docs/space-context.md).
- **Detail header**: the rendered Space header shows the Space name with an
  external-link icon that opens the Mesocosm website; there is no
  “back to list” button in the detail view.
- **Header actions**: refresh is a direct icon button; sign-out is a
  de-emphasized item inside the “more actions” SVG menu instead of a text
  button.
- **Writes**: no automatic retries of invoke/state requests. A user-gesture
  invoke from the renderer gets a fresh `Idempotency-Key`; the Host replays only
  after a 401 refresh.
- **Isolation**: each sidebar tab owns its own renderer instance, route, and
  state shadow; selection is remembered per session+tab (id and name only).

## Build and test

```sh
# Renderer bundle (uses ../../browser/dist/index.js, or MCL_RENDERER_ENTRY)
node scripts/build-client.mjs
# or: npm run build:client

# Host + client tests, no DSH installation required
node --test test/*.test.mjs
# or: npm test
```

`client/client.js` is generated and committed. `esbuild` is the only dev
dependency; `MCL_RENDERER_ENTRY` and `ESBUILD_BIN` override discovery.

## Docs

- [Architecture](docs/architecture.md)
- [Install and integration](docs/install.md)
- [Authentication and token lifecycle](docs/auth.md)
- [Limitations and non-goals](docs/limitations.md)
- [Plugin index and Discover](docs/market.md)
- [Release verification matrix](docs/release-verification.md)
- [Rollback runbook](docs/rollback.md)
- [Verification record](docs/verification.md)

## License

MIT. The bundled renderer's third-party licences are listed in
[client/THIRD_PARTY_NOTICES.md](client/THIRD_PARTY_NOTICES.md).
