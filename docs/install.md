# Install and integration

This checkout produces the bundle contents; it is **not** installed into the
running DSH profile by this work.

## Package shape

- Host entry: `host/index.js` (plain ESM, exports `name`, `Config`, `apply`;
  `apply(ctx, config)` is the DSH Loader contract).
- Client entry: `client/client.js`, declared by `package.json` `dsh.client`
  and `exports["./client"]`.
- Bundle patch: `cordis.patch.yml` inserts the row `id: mcl-cloud`,
  `name: '@mcl/dsh-cloud-plugin'`.
- Skill: `skills/cloud-space-mcl-code-editor/SKILL.md`, published to
  `ctx.skills` by `host/skills.js` on load (no separate skill package).
- Metadata: `icon.svg`, `locale/zh.json`, `locale/en.json`,
  `client/THIRD_PARTY_NOTICES.md`.

## Integration steps for the profile owner

1. Make the package resolvable to the profile, for example by `npm pack` in
   this directory and installing the tarball as a profile dependency, or by a
   `file:`/`link:` dependency for local development.
2. Add `@mcl/dsh-cloud-plugin` to the profile's `dsh.profile.bundles` list (the
   bundle's `dsh.bundle.patch` adds the Host row and its client half).
3. Rebuild/reload the DSH client bundle for that profile. The Host half loads on
   the next DSH start.
4. Open the right sidebar and pick **Cloud Space**; sign in with a Mesocosm
   account.
5. The Host also registers eight `cloud_space_*` Agent tools and the
   `cloud-space-mcl-code-editor` skill. The tools use the same stored session,
   so no separate login or token is needed; `cloud_space_list` is the discovery
   entry point. If they return `AUTH_REQUIRED`, sign in from the sidebar first.
   The skill is available to new sessions after the Host reloads; an already
   running session keeps the catalog it booted with.

No extra npm scripts fetch anything at install time. `@deepseek-ai/schemastery`
is the only runtime dependency; the client is already bundled.

## Config

Set overrides under the inserted row:

```yaml
- id: mcl-cloud
  config:
    apiBase: 'https://api.mesocosm.im/api/cloud/v1'
    webOrigin: 'https://www.mesocosm.im'
    clientVersion: 'dsh-cloud-plugin/0.12.2'
    timeoutMs: 30000
    allowInsecureHttp: false
```

`apiBase`, `webOrigin`, `clientVersion`, `timeoutMs`, `allowInsecureHttp` and the
DSH Agent worker fields documented in `cordis.patch.yml` (`agentDisplayName`,
`acceptWebTasks` default `true` (deployment opt-out only), `agentPreset`, `defaultWorkspace`,
`heartbeatSeconds`, `leaseSeconds`, `claimWaitSeconds`, `turnTimeoutMs`) are the
complete set, plus `renderSdkDir` to point the optional read-only `render`
action at a local `mesocosm/mcl_sdk` checkout. `stateDir` is intentionally
absent (see `docs/auth.md`).

## Rebuilding the client

```sh
MCL_RENDERER_ENTRY=/path/to/mesocosm/mcl_sdk/browser/dist/index.js \
  node scripts/build-client.mjs
```

The default entry is `../../browser/dist/index.js` relative to `scripts/`, i.e.
`mesocosm/mcl_sdk/browser/dist/index.js` in this checkout. `ESBUILD_BIN` and a
local `node_modules/.bin/esbuild` are both honored.

## Tests without DSH

`node --test test/*.test.mjs` imports the Host through its real
`apply(ctx, config)` entry using a fake Cordis context (webServer register, in-
memory credentials adapter) and a local fake cloud server. No DSH package and
no network access are required.
