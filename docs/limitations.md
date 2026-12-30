# Limitations and non-goals

- **No browser OAuth / device flow**: the plugin supports email/password
  login, registration and password reset with an email verification code, plus
  a pasted access token. The device authorization endpoint does not exist
  upstream yet and the browser OAuth callback is pending; the UI documents
  this and does not pretend otherwise.
- **Pasted tokens cannot refresh**: a token adopted through the advanced path
  has no refresh token and expires.
- **No `stateDir`**: tokens live exclusively in `ctx.credentials`; a directory
  is not needed. On hosts without a credentials service the bridge returns
  `501 CREDENTIALS_UNAVAILABLE` rather than falling back to a plaintext file.
- **Agent tools, not MCP**: this bundle registers Host Agent tools
  (`cloud_space_*`) against the same account session; it does not configure an
  MCP server or mix OAuth grants.
- **No local-only features**: tasks, terminal, Space skill scripts, MCP
  servers, and Space file packages are intentionally absent from the panel and
  the Host bridge. The bundle does register one authoring *instruction* skill
  (`cloud-space-mcl-code-editor`) for the DSH Agent; that is documentation for
  the model, not the hosted runtime's `skill` capability, which stays
  unavailable to Space code.
- **`expected_etag` is advisory**: the cloud file API has no conditional `PUT`
  (`If-Match`), so a write is "read the manifest etag, compare, then PUT". Two
  writers in the same window can still interleave; the guard narrows the race
  and names the current etag, it does not make the write atomic.
- **Plain rendering is a snapshot, not a browser**: `cloud_space_inspect`
  `action: "render"` mounts the page under jsdom with an empty stylesheet, runs
  the page `init` once and returns text. It does not apply CSS (layout, sizes,
  colours, visibility set only by a stylesheet), does not paint charts (their
  virtual data is described as text lines) or images, does not run follow-up
  interactions, polling or timers, and cannot click buttons. A component hidden
  purely by CSS therefore still appears; a component hidden by a state binding
  or the `hidden` attribute does not.
- **Render needs the renderer and a DOM library**: without `@mcl/browser-renderer`
  or `jsdom` on the Host, the action answers `render.available: false` (with a
  reason) and the other actions are unaffected. `render` never writes Space
  files, but it does invoke the page `init`, which may change data like the
  page does when opened.
- **Edits are line-anchored, not AST-aware**: `cloud_space_write` `action: "edit"` matches
  literal text. It refuses an ambiguous anchor rather than guessing, and it does
  not reformat, reindent or validate MCL/MCS syntax beyond the compile that
  runs after the write.
- **No read/write classification of MCL methods**: the Host cannot tell a
  read-only invoke from a write. It therefore never retries invoke/state on
  5xx or timeout; client user-gesture calls carry an `Idempotency-Key`, and the
  only replay is the 401-refresh replay. A timeout after the cloud accepted the
  write is surfaced to the user, who decides whether to retry.
- **No in-page browser history**: the renderer's `back` navigation uses an
  in-tab route stack, not the browser/DSH history.
- **No state preservation across page switches**: matching the website
  runtime, each page mount seeds its state shadow from the page artifact's
  `initial_state`; in-flight local changes on a page are not carried to another
  page.
- **No diagnostics UI**: compile diagnostics from the runtime are not rendered;
  page load/init errors are shown with retry.
- **No offline/cache mode**: spaces and pages always come from the cloud.
- **Validation is against the running 0.4 API and the current cloud contract**;
  the 0.3 `Workspace.path` fallback is kept but is no longer exercised here.
- **Real-host coverage**: the plugin has been exercised inside a running DSH
  Web GUI against a local Cloud API (login, rendering, writes, refresh,
  logout, register and reset-password); see `docs/verification.md`. The public
  production deployment and DSH builds other than 0.4.0-rc.1 were not tested.
- **`/` context is a snapshot, not a live subscription**: `SPACE.md` is read
  once per referenced user message (manifest etag + text). Changes made while
  the model is answering do not update the block in place; the next referenced
  message sees a new etag and injects a fresh block. The dedupe ledger is in
  Host process memory, so a restart forgets it.
- **`/` injection only applies to a new user message**: a chip added after
  submitting has no effect; there is no host-side rewrite of an already
  appended message. A message with more than three references injects the
  first three in order and adds a readable limit notice.
- **Truncation is structural, not semantic**: over the 8,192-char budget the
  block keeps the frontmatter, heading outline and leading paragraphs — it
  does not summarize. If the important facts are not near the top of
  `SPACE.md`, the truncation note tells the model to read the full file with
  `cloud_space_inspect`.
- **Only DSH and Grok Build get the `/` entry**: Claude, ChatGPT and Hermes
  continue to use `cloud_space_open` and the tools. The block wording and
  budget are shared, but those hosts do not have a `beforeSubmitPrompt` /
  `agent/pre-step` equivalent wired in this version.

- **DSH Agent sessions are conditional, not a cloud runtime capability**:
  `trigger_agent_session` / `agent_session_state` work only when the call is
  made through a signed-in, online DSH Cloud Space plugin of the same account.
  A website proxy call or OAuth MCP call carries no Host-injected client proof
  and still answers `CAPABILITY_NOT_AVAILABLE`. Web tasks are accepted by
  default; the panel has no switch (a deployment may set `acceptWebTasks:
  false`). Tasks are sent only to a currently online client, with no offline
  long-term queue.
- **Bounded turn concurrency; one active turn per session**: the plugin runs
  up to `maxConcurrentTurns` (default 3) cloud turns at the same time, one per
  cloud session; a second trigger for the same cloud session while
  `pending`/`claimed`/`running` answers `session_busy`. The cap must stay above
  1: the cloud expires an unclaimed turn after five minutes (`turn_expired`),
  so a worker that awaited a whole turn before claiming again silently dropped
  every dispatch made while that turn ran — the Space reported "已启动 Agent
  会话" but no DSH session was created. Turns from different dispatches
  therefore may run in the same workspace at the same time. A turn whose
  claim/running lease expires is marked failed (`LEASE_EXPIRED`) and is not
  auto-replayed, to avoid duplicate local execution. `model_id` from the cloud
  is ignored; DSH uses its own default model. Results are stored as the final
  `assistant_message`; there is no token-by-token streaming (streaming is a
  separate task).
- **Local permission surface**: cloud-origin sessions run the configured DSH
  preset (default `standard`) in the configured/inherited workspace. The cloud
  cannot sandbox local tools; normal DSH approvals still apply. Use a restricted
  preset for tighter deployments. The DSH Cloud Space connection-details icon
  states the workspace, preset and local permission scope.
- **Presence is lease-based, not proof of liveness**: heartbeat 25 s / lease
  90 s by default; sleep, network loss or a killed process becomes offline
  after the lease. List queries happen only when the Web panel is opened (no
  background list scan), and the DSH plugin pings only on startup/login or when
  its Cloud Space UI is opened/focused.
- **Cloud `agent_clients` are account-scoped** (no `space_id`); sessions/turns
  are account-private even inside a shared Space. Another member of a shared
  Space cannot see or send to your DSH clients, and cross-account claim/
  complete calls are rejected. A member can use their own DSH client on a
  shared Space they can access.
