# Local preview workflow (explicit developer opt-in)

Local preview is optional and **separate from hosted Space execution**. Use hosted `cloud_space_inspect` / `cloud_space_write` / `cloud_space_compile` / `cloud_space_invoke` for actual cloud work. With local preview available in the plugin configuration, add `previewId` to the same `cloud_space_invoke` to operate only that private copy. Never assume local runtime success proves cloud permissions or cross-host fidelity.

## Tools and first call

- `cloud_space_preview_open`: choose a draft `source` (`workspace` under configured root, `inline` sources, named `seed:"devspace"`, or a hash-verified portable local `snapshot`) and optional `viewport:{width,height}`, `route`, `query`, `appearance`. Returns `previewId`, source/renderer revision, bounded text/structure, real computed references, and raw PNG path/ID/hash; record `seq`.
- `cloud_space_preview_get`: re-read current observation, request `styles:true,ref` for actual CSS/geometry, page structure via `interactiveOnly/offset/limit`, or retrieve an old immutable `seq`/`artifactId`. Read-only historical evidence survives idle expiry, but no old ref can execute.
- `cloud_space_preview_reset` creates a clean **new ID** for the same fixed draft/input; discard all old refs. `cloud_space_preview_close` releases it and is idempotent. A missing/expired/bad `previewId` never falls back to hosted methods; reopen a fresh clean preview after expiry.
- `cloud_space_invoke({previewId, method:"@ui.click"|"@ui.type"|…, args})`: real browser action. There are no parallel `cloud_space_ui_*`, `mcl_preview_*` top-level tools.

## Pick runtime vs UI honestly

| Need | Call | What proves it |
| :--- | :--- | :--- |
| Verify a service rule, real local DB optimistic lock or data write only | `cloud_space_invoke({previewId,method:"save_task",kind:"mcs",args:…})` | `returnData`, `statePatch`/`dataPatch`, `commit`, `CONFLICT`; surface `runtime`; `visualEffect:"not_checked"`. |
| Verify entry is visible/clickable, actual input lands and screen changes | `cloud_space_invoke({previewId,method:"@ui.click",args:{target:…}})` etc. | `delivered/hit`, actual new `route/query/history`, `seq`, real refs/geometry/PNG and `runtime.calls`. |
| Inspect one element's final color/border/font/spacing | `cloud_space_preview_get({previewId,ref,styles:true})` | actual computed CSS from same observation, not author declarations. |
| Inspect screenshot visually | Open PNG with an image-capable read tool using returned absolute path | Screenshot artifact is real PNG, immutable SHA-256 checked. Preview result is JSON without guaranteed model image attachment. If cannot view pixels, say so and rely only on explicit measured evidence. |

Observed refs, not CSS classes or remembered coordinates, are durable action targets. Use a returned **current** `ref`, or explicit `{role:"button",name:"Save"}`, `{component_id:"save_btn"}`. On `TARGET_NOT_FOUND`, `AMBIGUOUS_TARGET` (choose returned candidate), `STALE_REF` (fresh ref after action/route), `OBSCURED`, `DISABLED`, `NOT_EDITABLE` or `TARGET_NOT_VISIBLE`, inspect current observation and repair the actual page; don't bypass hit-testing or repeat a delivered click. One `@ui.*` call does one action. Add `idempotencyKey` per logical write; same key/same args is replay, conflicts error, timeout isn't automatic retry permission.

## Worked route

1. Open a **synthetic local fixture** rather than real data (see bundled fixture `devspace`): `cloud_space_preview_open({source:{kind:"seed",name:"devspace"},viewport:{width:1180,height:760}})`. The preview result states `execution:"local-preview"`, revision/environment and stable first shot.
2. Click the overview's current ref for **Open iteration plan**. Observe `/sub_pages/plan`, normalized query `filter:"doing"`, changed text and local stats, not just return `ok`.
3. Click **Review long draft card**. Page now mounts `/sub_pages/detail?id=task-4`; actual init calls local MCS; inspect text and current refs, then check `pollStates.progress.status:"paused"` (automatic polling isn't enabled). Only `@ui.runPoll` with the real name advances one tick; there is no auto background tick.
4. Native input: type into `note_input`; if you need a replacement use `clear:true` and check returned `effect.typed.completeValueVerified`/errors. In this SDK/headless environment, `@ui.select` native popup keyboard selection is unsupported and fails without changes; use a page-appropriate button/radio or explicit runtime test instead of claiming select works.
5. In devspace, clicking **Save review note** runs a real page method→MCS bridge→local `db.update(...expected_version=… )` and updates visible saved text. Verify with `cloud_space_preview_get` and an MCS read of task-1: only that instance's synthetic record and data note changed; another preview and hosted data remain unchanged. Same idempotency key doesn't save twice. Do not direct-edit state or HTML to get a green result.

## Dialogs and known renderer defect

Open devspace finish dialog on task detail and observe actual blocking; a covered `@ui.click` raises `OBSCURED` and does not commit. **Close caveat:** the production DOM incremental renderer version tested here executes `close` and updates its bound text but leaves a visible overlay mounted. Preview therefore returns delivered `RUNTIME_ERROR` with `effect.visualDismissal:false`; this is a real failure, not permission to mark closure successful. Closing may need a fixed SDK/re-render or a fresh preview. Focus following the click is verified; generic focus-restore guarantees are not.

## Boundaries

Default capability policy refuses real HTTP, mail/payments/notifications, SDK host files/documents/env/tasks, MCP, skills and real Agent sessions before execution (`CAPABILITY_DENIED`, no business effects or fake network success). Named mock responses, cloud-sandbox comparison and real integrations are not implemented here. Local storage is in-memory reference storage, not cloud DB durability. Private PNGs persist under their independent retention TTL but cannot resurrect an expired browser or lease. Reset/reopen is a clean seed/revision with no old state/refs or clicks replayed. Re-observe the fixed draft; edited source generates a new revision and evidence from the old revision cannot certify it. Do not use untrusted drafts or real secrets: this uses a development browser profile and is not a hardened tenant sandbox. Full config/error/safety detail: `mcl-dsh-cloud-plugin/docs/preview-local.md` in the developer workspace.
