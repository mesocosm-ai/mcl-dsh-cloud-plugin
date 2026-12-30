# Install and integration

The release workflow publishes the same package to npm and attaches the same
tarball to the GitHub release. The recommended path is the DSH plugin page
itself: **Add plugin → paste the release tarball URL**. See
[market.md](market.md) for the published plugin index and its install matrix.

## Channels

| Channel | Command / entry | Notes |
| :--- | :--- | :--- |
| DSH plugin page (recommended) | Plugins → **Add plugin** → paste `https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin/releases/download/v0.16.0/mcl-space-dsh-cloud-plugin-0.16.0.tgz` | No terminal; confirm and choose Enable now. |
| Package name | Add plugin → `@mcl-space/dsh-cloud-plugin@0.16.0` | Published on npm; omit the version to take `latest`. |
| Git commit | Add plugin → `git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#<40-hex>` | No registry involved; the spec is printed by `npm run market:verify`. |
| Discover | Plugins → **Custom plugin indexes** → Add index source → `https://mesocosm-ai.github.io/mcl-dsh-cloud-plugin/index.json` | Experimental bundle; installs the recommended version after a confirmation. |

Any channel installs the same package: the Host half, the client bundle, the
patch row and the skill are identical, so capabilities do not differ by channel.
After installing, choose **Enable now** when prompted; the bundle is listed in
`dsh.profile.bundles` by the plugin manager.

## Upgrade, removal and rollback

| Installed by | Upgrade | Remove |
| :--- | :--- | :--- |
| npm | `dsh plugin --profile desktop add @mcl-space/dsh-cloud-plugin@<new>`; the registry keeps older versions installable | `dsh plugin --profile desktop remove @mcl-space/dsh-cloud-plugin` |
| Git commit | change the 40-hex commit in the spec; branch, tag and range specs are not recognized as updatable by DSH 0.3.0-rc.4 | same remove command, then remove the bundle entry if it remains |
| Tarball | install the new tarball URL (DSH does not treat tarball installs as updatable) | same remove command |

Removing the bundle deletes the tab, the hosted and preview tools and the skill from that
profile; Spaces and their data stay in Mesocosm. A bad published version is
deprecated and superseded by a patch release, never deleted — see
[rollback.md](rollback.md).

## Package shape

- Host entry: `host/index.js` (plain ESM, exports `name`, `Config`, `apply`;
  `apply(ctx, config)` is the DSH Loader contract).
- Client entry: `client/client.js`, declared by `package.json` `dsh.client`
  and `exports["./client"]`.
- Bundle patch: `cordis.patch.yml` inserts the row `id: mcl-cloud`,
  `name: '@mcl-space/dsh-cloud-plugin'`.
- Skill: `skills/cloud-space-mcl-code-editor/SKILL.md`, published to
  `ctx.skills` by `host/skills.js` on load (no separate skill package).
- Metadata: `icon.svg`, `locale/zh.json`, `locale/en.json`,
  `client/THIRD_PARTY_NOTICES.md`.

## Integration steps for the profile owner

1. Make the package resolvable to the profile, for example by `npm pack` in
   this directory and installing the tarball as a profile dependency, or by a
   `file:`/`link:` dependency for local development.
2. `dsh plugin add` and the Plugins page add `@mcl-space/dsh-cloud-plugin` to the
   profile's `dsh.profile.bundles` list automatically. Only a `link:`/`file:`
   development install needs the entry added by hand (the bundle's
   `dsh.bundle.patch` adds the Host row and its client half).
3. Rebuild/reload the DSH client bundle for that profile. The Host half loads on
   the next DSH start.
4. Open the right sidebar and pick **Cloud Space**; sign in with a Mesocosm
   account.
5. The Host also registers ten `cloud_space_*` Agent tools and the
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
    clientVersion: 'dsh-cloud-plugin/0.16.0'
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
