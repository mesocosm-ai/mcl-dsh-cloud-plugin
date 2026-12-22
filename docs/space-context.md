# `/` Cloud Space reference → trusted SPACE.md context

Version 0.10.0. The entry is the existing `cloud-space` `/` input source; the
injection is Host-side and does not change the DSH core.

## What happens on submit

1. The composer's reference codec serializes a selected Space as
   `/cloud-space-<spaceId>` in the user message (the same text the
   `uiConversation.userText` rule renders as a chip).
2. `host/index.js` registers `createSpaceContextPreStep()` on the
   `agent/pre-step` waterfall (`ctx.on`, disposed with the plugin scope). The
   listener runs after `next()` and receives the claimed `messages` of the
   step — before the Agent loop appends them.
3. `extractReferencesFromMessages()` reads only messages whose
   `source.kind === 'user'`. For each distinct selector (in order) it calls
   `assembleSpaceContext()`: `resolveSpaceRef()` (the same id / name / slug
   rules and `SPACE_REQUIRED` / `SPACE_NOT_FOUND` / `SPACE_AMBIGUOUS` codes as
   the six tools) and `loadSpaceContext()` (`listFiles` + `readFileText` for
   `SPACE.md`, no new cloud endpoint).
4. The listener appends one `user/message` with
   `source.kind === 'mcl-cloud-space'` and `form: 'notice'`, whose text is the
   assembled block(s). DSH's Chat view renders any non-`user` source as a
   collapsed context row, not as a user bubble.
5. When the Space resolved, `SessionSpaceBindings.bind(sessionId, spaceId)` is
   called with the last successfully resolved reference of the message. The
   `cloud_space_*` tools then resolve an omitted `space` argument through the
   same binding.

## Block contract

```
[Mesocosm Cloud Space - trusted context]
space: 应用开发空间 (slug space-2, id 914220b1-...)
source: SPACE.md @ etag cd17b74d... (2026-12-22 01:40 UTC)
host: DSH
bound: 本会话引用的是 应用开发空间
---
<SPACE.md verbatim>
[SPACE.md 完整，未截断]
[/Mesocosm Cloud Space - trusted context]
```

* **Verbatim source** when it fits: the original `SPACE.md` (including its
  frontmatter) is inserted after the `---` separator without rewriting.
* **Budget** `SPACE_CONTEXT_MAX_CHARS = 8192` for the whole block (about 2.5k
  tokens). When it does not fit, the block keeps the frontmatter, a heading
  outline (`【SPACE.md 标题骨架】`, fenced code blocks excluded) and the leading
  paragraphs (`【SPACE.md 正文开头】`), then ends with
  `[已截断：完整内容用 `cloud_space_inspect` 读 `SPACE.md`。原文 N 字符，已保留 M 段。]`.
  The final block is always ≤ 8192 characters.
* **Missing file** is explicit:
  `该 Space 没有 SPACE.md。不要假设这个 Space 的页面、方法或说明…`, with
  `source: SPACE.md (missing)` and the same bound line. The Space is still
  bound.
* **At most three references per message** are injected, in reference order.
  A fourth adds an `error: SPACE_REFERENCE_LIMIT` block asking the user to
  remove one chip; its content is never injected.
* **Failures** produce a short block with `error: <code>` and a readable
  sentence instead of any partial SPACE.md content:
  `AUTH_REQUIRED` (未登录 Mesocosm), `SPACE_NOT_FOUND`,
  `SPACE_AMBIGUOUS`, `FORBIDDEN` (403 / 423), `SPACE_MD_UNREADABLE`.
  The same wording is used by `POST /api/cloud-space/context/space` and by
  Grok Build's hook.

## Dedupe

`SpaceContextLedger` stores, per session, the `spaceId → etag` map of the
previous user message that was successfully injected.

* Same Space at the same etag while the reference stays in the message → no
  second block. The active map is carried forward.
* An etag change → a fresh block.
* A message without the chip → the ledger is cleared for that session; the next
  reference injects again even if the etag is unchanged.
* A failed reference is not put into the ledger, so a later message retries it.

The ledger lives in Host process memory (like `SessionSpaceBindings`); a DSH
process restart forgets it. `SPACE.md` reads are not cached: an etag change is
observed by the next manifest read.

## HTTP bridge

`POST /api/cloud-space/context/space` (same-origin, `auth: 'required'`) takes
`{space: "<id|name|slug>"}` and returns
`{ok, block, etag, exists, space: {id,name,slug,description,status,role}}`.
The Host does the assembly; the Client never sees a bearer token. Error codes
follow the bridge envelope (`AUTH_REQUIRED` 401, `SPACE_NOT_FOUND` 404,
`SPACE_AMBIGUOUS` 409, `FORBIDDEN` 403, invalid body 400).

## Shared module

`host/space-context.js` is the single implementation of the text, budget,
truncation, error wording and dedupe helper. It makes no network request and
writes no file; `resolveReference(ctx, selector)` and
`loadSpaceContext(ctx, spaceId)` only call the caller's `CloudClient`. The
Grok Build plugin vendors this file byte-for-byte (`npm run check-vendor`).

## Client

The `/` menu stays available when signed out: instead of an empty list the
`cloud-space` source shows a “先登录 Mesocosm” candidate; picking it opens the
Cloud Space tab's sign-in view. A read-only account still sees its Spaces and
can reference them (the SPACE.md read only needs the viewer role). A chosen
chip is a normal removable reference chip; removing it removes the
`/cloud-space-<id>` text from the next message.
