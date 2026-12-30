# Architecture

## Halves

```
browser (right sidebar tab)        DSH Host                    Mesocosm cloud
---------------------------         --------                    --------------
CloudPanel                          apply(ctx, config)          /api/cloud/v1
  /api/cloud-space/auth/*  ───────> routes.js ──> CloudClient ──> /auth/*
  /api/cloud-space/spaces  ───────>   │             │            /spaces
  /api/cloud-space/runtime/* ─────>   │             │            /spaces/{id}/runtime/*
  BrowserRenderSDK (bundled)          │             │
  serviceBridgeAdapter.call ────────> │             └─ bearer from
                                      └─ TokenStore ── ctx.credentials (grant record)
```

Only the Host imports Node modules or sees a bearer token. The browser bundle
talks to same-origin routes only; `client/client.js` contains no cloud API base,
no `Bearer` header, and no `access_token`/`refresh_token` field.

## Host modules

| File | Role |
| --- | --- |
| `host/index.js` | `apply(ctx, config)`, `name`, `Config`; registers the prefix route after `ctx.inject(['webServer', 'credentials'])` |
| `host/config.js` | Defaults, validation, optional schemastery `Config` (dynamic import with defaults-only fallback) |
| `host/routes.js` | `/api/cloud-space/*` dispatch, body limits, ID/route/payload validation, error redaction, legacy `connection.requestRejection` fence |
| `host/cloud-client.js` | Fixed-base fetch, bearer injection, timeout, refresh-on-401, GET-only transient retry, idempotency pass-through |
| `host/token-store.js` | Credential record shape, expiry, serialized refresh via `ctx.credentials.modifyRecord`, logout clear |
| `host/errors.js` | Error envelope, cloud `detail` normalization, token scrubbing |
| `host/tools.js` | Agent-facing `cloud_space_*` tools; resolves cloud Space ids/names, shapes runtime responses, and implements numbered reads, anchored edits and source search |
| `host/space-context.js` | Shared `/` reference module: `resolveReference`, `loadSpaceContext`, `buildContextBlock` (8,192-char budget, truncation, missing-file and error blocks), `SpaceContextLedger`, `assembleSpaceContext`; no network or file I/O of its own |
| `host/space-reference.js` | DSH `agent/pre-step` waterfall listener: parses `/cloud-space-<id>` from the claimed user message, appends one durable `mcl-cloud-space` context message, binds the session |
| `host/source-text.js` | Pure text helpers behind those tools: line numbering, line-number stripping, unique-match edit application, localized previews, glob filters, diagnostics judgement |
| `host/plain-view.js` | Plain-text render preview for `cloud_space_inspect` `action: "render"`: boots `@mcl/browser-renderer` under jsdom, mounts the page artifact, runs `init` through the runtime bridge, projects the DOM to text without styles, describes charts from their virtual `chartSpec` |
| `host/tool-schema.js` | Fallback `defineTool` projection when DSH's helper is not resolvable (bare checkout only) |
| `host/skills.js` | Reads `skills/<name>/SKILL.md` and registers each bundled authoring skill into `ctx.skills`; malformed entries are reported and skipped |
| `host/agent-client.js` | One plugin-level DSH client: stable id/secret in `ctx.credentials`, presence/heartbeat timer, single claim long-poll worker, always-on Web-task acceptance (deployment config may opt out) and local status (`status()`), never returns the secret |
| `host/agent-runner.js` | Creates/resumes a real DSH Agent session with default model, preset, workspace inheritance/grouping; reports `dsh_session_id` before followup and resolves with the final assistant text |
| `host/session-bindings.js` | In-process DSH-session → cloud-Space binding so `cloud_space_*` tools default to the Space of a cloud-triggered session |

## Admission

Registration follows the active `@mcl/dsh-plugin`: the Host waits for
`webServer` and `credentials` with `ctx.inject`, registers a `kind: 'prefix'`
route through `scope.effect`, and keeps the pre-0.3
`connection.requestRejection(req)` fence when the Host exposes it. On DSH 0.3
the WebServer has already admitted the Peer before the handler runs. No route
is registered with an anonymous policy.

The bundled skill is registered before the credential and web-server scopes, so
the authoring instructions are available even before anyone signs in; the Skill
registry is an optional service, so a profile without `@deepseek-ai/dsh-skill`
skips registration and loads the rest of the bundle unchanged. Registration
goes through `scope.effect`, so disabling the plugin removes its skills with the
route and tools.

## Retry policy

| Request | 401 | other 5xx / timeout | transport error |
| --- | --- | --- | --- |
| GET (status, spaces, runtime start/page/inspect/diagnostics, files) | refresh once, replay | retry once | retry once |
| POST (state, invoke) | refresh once, replay with the same `Idempotency-Key` | **no retry** | **no retry** |
| POST (compile) | refresh once, replay | mapped (validation only) | mapped |
| POST (`spaces` create) | refresh once, replay with the same `Idempotency-Key` | **no retry** | **no retry** |
| PUT/DELETE (`files`) | refresh once, replay | **no retry** | **no retry** |
| Auth (login, refresh, logout) | mapped, never replayed as a session refresh | mapped | mapped |

A rejected refresh token clears the record and surfaces `401 AUTH_REQUIRED`.
A transport failure during refresh keeps the record (temporary outage).

## Plugin-level DSH Agent flow

```
Web Space page ──login cookie──> cloud /agent-clients (list own online clients)
      │                          cloud /spaces/{id}/web-agent-tasks (create task)
      ▼
Mesocosm cloud: agent_clients (account-scoped) + agent_sessions + agent_turns
      ▲   ▲
      │   └─ MCL page trigger: Host runtime/invoke with X-Mesocosm-Agent-{Client,Secret}
      │        → trigger_agent_session creates/resumes session + pending turn, returns immediately
      │
DSH Cloud plugin Host: one heartbeat timer + one claim long-poll loop (NOT per Space/tab)
      → claim (atomic + lease) → agent-runner create/resume DSH Agent
      → report dsh_session_id → followup → wait idle → complete (idle + assistant_message / failed)
```

The MCL `agent_session_state` executor maps turns to the existing `running` /
`idle` / `unknown` polling contract. Heartbeats refresh active turn leases.
Both MCL triggers and Web tasks live in the same `agent_turns` rows; `origin`
records the source and the claim endpoint only returns turns targeted at the
calling client of the same account.

## Client modules

- Tab type `mcl-cloud-space`, id `@mcl-space/dsh-cloud-plugin/space`, `multiple: true`,
  `keepMounted: true`; body and title registered in `sidebar.right.pane.tab` and
  `sidebar.right.pane.tab.title`.
- Plugin-level DSH connection state (authenticated): an online/offline icon sits
  inline next to the Space name in the panel header; clicking it opens the
  connection-details card (workspace, preset, last heartbeat, local permission
  scope and the Web-task hint). Web tasks are accepted by default and the panel
  has no off switch. Presence is pinged once when the tab becomes visible and
  on focus (throttled); no per-Space state.
- `CloudPanel` states: auth check → login (email/password + advanced token) or
  Space chooser (loading/empty/error/ready) → rendered Space.
- `renderPage` fetches `runtime/start`, fetches `runtime/page` for subpages,
  builds `BrowserRenderSDK` with an iframe adapter (so `position: fixed`
  overlays and `vw/vh` dialogs stay scoped to the MCL panel), a service bridge,
  and a navigation adapter; calls the `init` action after mount.
- Bridge mapping: page methods (from `script_methods` or `init`) become
  `self.<name>`; other names are sent as-is (`mcs.*`). **Every** invoke — the
  page bridge and the local-execution `mcs` bridge alike — is built by one
  `runtimeInvoke` helper that attaches the opaque current tab `sessionId` as
  `initiator_session_id`, so a `trigger_agent_session` inherits the initiating
  DSH session's workspace. On the Host side every invoke goes through
  `invokeSpaceMethod` (`host/space-invoke.js`) for the same reason; the
  transport refuses a call that did not state an initiator.
  `state_patch` / `space_data_patch` merge into the shadow;
  `state_removed_keys` / `removed_roots` delete keys; `data_version` is tracked.
- Per-tab identity: selected Space id/name in `localStorage`
  (`mcl-cloud-space.tab-selections.v1`) keyed by session + tab; no credentials.
- `/` input source `cloud-space`: candidates come from `GET /spaces`, picking
  one calls `sidebarRight.openTab` with `{spaceId, spaceName}` and inserts
  `/cloud-space-<id>`; `uiConversation.userText` renders the same reference as
  a chip in user messages.
- `/` context injection (0.10.0): the Host's `agent/pre-step` listener reads
  the claimed user message, resolves each `/cloud-space-<id>` through the same
  resolver as the tools, loads `SPACE.md` with the existing file API and
  appends one durable context message (`source.kind: 'mcl-cloud-space'`) after
  the claimed messages. It also calls `SessionSpaceBindings.bind(sessionId,
  spaceId)` for the last resolved reference. Same session + Space + etag is
  injected once while the reference stays active; removing the chip or an etag
  change is handled by `SpaceContextLedger`. See
  [`space-context.md`](space-context.md). The same-origin
  `POST /api/cloud-space/context/space` route exposes the assembled
  `{block, etag, exists, space}` without letting the Client touch a bearer.
- The detail header carries the “Open in Mesocosm” SVG link next to the Space
  name; the old toolbar back/open buttons were removed.
- The header keeps refresh as an icon and moves sign-out behind the
  `moreActions` vertical-ellipsis menu, so sign-out is not a primary button.
- Agent tools: `createCloudTools({client})` returns six definitions using the
  same Host client: `cloud_space_list`, `cloud_space_create`, `cloud_space_inspect`,
  `cloud_space_write`, `cloud_space_invoke`, `cloud_space_compile`. The read,
  write and compile groups are merged behind an optional `action` selector
  (`inspect`/`render`/`read`/`grep`, `edit`/`write`/`delete`, `compile`/`diagnostics`),
  defaulting to the overview, the anchored edit and the file compile so a call
  without `action` keeps the v0.6 behaviour. `cloud_space_inspect` composes
  `runtime/inspect`, optional `runtime/page`, files and data, or searches/reads
  sources; `cloud_space_invoke` resolves service vs page methods and forwards to
  `runtime/invoke`; create and the write tool use the account lifecycle/file
  APIs; compile uses the account runtime compile/diagnostics endpoints. Quota
  failures surface `QUOTA_EXHAUSTED` with limit/used details.
- `host/inspect-shape.js` shapes what `cloud_space_inspect` returns:
  `verbosity` (`summary` default → `schema` → `full`), a `method` filter that
  swaps the mcl/mcs blocks for one method's schema, `excludeInternal` (drops
  `_` helpers), diagnostics grouped by code (`unchanged` on a repeated
  `treeEtag`) and root families collapsed by two-segment prefix. It also owns
  the single renderer so `_meta.bytes` equals the rendered size. When the
  envelope exceeds 24 KB, `host/result-spill.js` writes the full JSON under
  `<session workspace>/.dsh/spill/` and the response carries a per-target
  summary; `dataQuery` rows over 64 KB get the same treatment. Inspect is meant
  to be called after an aggregate `cloud_space_invoke` (overview/board), not
  with all four targets at once.

### Source tools

`cloud_space_inspect` (`action: "read"` / `"grep"`) and `cloud_space_write`
(`action: "edit"`) give an Agent the same three moves the Mesocosm workbench
gives a person: find a line, read it with a stable reference, change it without
retyping the file.

- **Read**: `GET /files` supplies the descriptor (`etag`, `is_binary`,
  `size_bytes`) and the body is fetched as exact text (`readFileText`), never a
  parsed-and-reserialised JSON. Lines are prefixed `N→` for display only;
  `raw: true` returns the exact range. `offset`/`limit` page the file and
  `nextOffset` drives the loop.
- **Render**: `action: "render"` reuses the sidebar's path — `runtime/start`
  gives the entry page, `runtime/page` a subpage, then `renderPlainView` hands
  the artifact to `BrowserRenderSDK` under jsdom with an empty stylesheet,
  runs page `init` through `runtime/invoke` (page methods get `self.`, MCS
  names pass through; the shadow state is updated from each response), and
  walks the resulting DOM into plain-text blocks. The output never carries a
  class, style or colour; charts are described from the virtual tree because
  ECharts needs a canvas. The renderer and jsdom are loaded lazily from the
  plugin's `node_modules`, the sibling SDK checkout or the web workspace; when
  absent the action answers `render.available: false` with a reason. It is a
  snapshot: later interactions are not simulated.
- **Search**: the manifest is the whitelist. Only text extensions are read, the
  `include` glob filters paths (a pattern without `/` matches basenames), the
  scan stops at `maxMatches`, 120 files or 6 MiB, and the result says which
  limit stopped it.
- **Edit**: the file is read once, every edit is applied in order to that
  in-memory copy, and the result is written with one `PUT`. Nothing is written
  when any edit fails, so a bad second anchor cannot leave a half-edited page.
  `expected_etag` compares the manifest etag before the write and answers
  `FILE_CHANGED` on a mismatch; the cloud API has no conditional `PUT`, so this
  is a guard, not a transaction. `.mcl`/`.mcs` files are compiled after the
  write (`POST /runtime/compile` with `path`) and the diagnostics are returned
  in `verify`; a compile failure does not undo the write and is reported as
  `verify.ok: false` plus a `warning`.
- Styling uses `--dsw-alias-*` tokens only; loading, errors, empty state, and
  retry are aria-labelled; buttons are keyboard reachable.

## Error envelope

```json
{
  "code": "SPACE_FROZEN",
  "message": "The plan expired.",
  "reason": "PLAN_REQUIRED",
  "status": 402,
  "retryable": false,
  "retryAfter": null,
  "actions": ["upgrade"],
  "requestId": "req-402"
}
```

`reason` is derived from the HTTP status (401 `AUTH_REQUIRED`, 402
`PLAN_REQUIRED`, 403 `FORBIDDEN`, 409 `CONFLICT`, 423 `SPACE_LOCKED`, 429
`RATE_LIMITED`, 503 `UPSTREAM_UNAVAILABLE`, 504 `UPSTREAM_TIMEOUT`). Upstream
`details` are forwarded only after scrubbing strings and token-like keys.
