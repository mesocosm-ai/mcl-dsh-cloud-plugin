# Plugin index and Discover

DSH 0.3.0-rc.4 ships **no** plugin index. Discover appears only after the
experimental **Custom plugin indexes** bundle is switched on, and it lists only
the sources a user adds. This repository therefore publishes its own format-1
index and treats Discover as one channel among the install paths below.

## Published index

| Item | Value |
| :--- | :--- |
| Index URL | `https://mesocosm-ai.github.io/mcl-dsh-cloud-plugin/index.json` |
| Icon | `https://mesocosm-ai.github.io/mcl-dsh-cloud-plugin/icons/cloud-space.svg` (898 B) |
| Hosting | GitHub Pages, project site, `market-index` branch at `/` |
| HTTP behavior | `200`, `application/json; charset=utf-8`, no redirect, HTTPS enforced |
| Source of truth | [`index.json`](../index.json) + [`icons/cloud-space.svg`](../icons/cloud-space.svg) |

`https://market.mesocosm.im/dsh/index.json` does not resolve yet: the
`mesocosm.im` zone is at Aliyun DNS and has no `market` record (checked
2026-12-23, `dig` returns nothing). GitHub Pages is the publishing target the
task allows as an alternative. Moving to the `market.` host later is a DNS
change plus a Pages custom domain, not an index edit:

1. Add `A market.mesocosm.im → 134.209.108.132` (or a CNAME to
   `mesocosm-ai.github.io`) in Aliyun DNS.
2. In the GitHub repository settings, set the Pages custom domain to
   `market.mesocosm.im` and enforce HTTPS.
3. Change `DEFAULT_INDEX_URL` in [`scripts/lib/market-index.mjs`](../scripts/lib/market-index.mjs)
   and the two user-facing URLs (README, website guide) together.

The index and the `icons/` directory must stay side by side: the icon is a
relative reference resolved against the index URL.

## Index content decisions

- `format: 1`; every `LocalizedText` contains `en` and `zh`.
- Root `metadata.categories` declares `cloud`; `labels` declares `official`,
  `hosted`, `agent-tools`, `sidebar`; `sortKeys` declares `github_stars` and
  `npm_weekly_downloads` with `order: desc`.
- The single plugin entry is `name: "@mcl-space/dsh-cloud-plugin"`, with localized
  title/description, `icon: icons/cloud-space.svg`, `author: Mesocosm`,
  `homepage` (the website integration page) and `repository`.
- `metadata.github_stars` is the real repository value (`0`); a real zero is a
  value, not missing data. `npm_weekly_downloads` is `null` until the package is
  on npm, which the format defines as unavailable.
- Four npm versions, newest first: `0.16.0` (`publishTimestamp` `1798611391`,
  2026-12-30T06:16:14Z), `0.13.2`, `0.13.1` (`1798009651`,
  2026-12-23T07:07:19Z) and `0.13.0` (`1798001720`, 2026-12-23T04:55:20Z).
  Before the first publish the 0.13.0 entry was a Git record pinned to
  `3f81b23…`; each tag workflow appends the npm record for its version and
  never rewrites an older one.
- `engines.dsh` matches the package: `>=0.4.0-rc.1`.
- **Scope rename (2026-12-23):** `@mcl` and `@mesocosm` are taken on npm, so the
  package lives under the organization `mcl-space` as
  `@mcl-space/dsh-cloud-plugin`. The old `@mcl` entries (0.12.0 / 0.11.0) are
  retired from the index: those commits still contain the old package name and
  cannot be installed under the new entry. 0.11.1 was a tarball-only interim
  build whose fix is already in 0.12.2. The website tarball remains the
  fallback for the 0.12.x line.
- The release workflow replaces the Git record with the npm record for the same
  version when the tag publishes.

## Validation

```sh
npm install --ignore-scripts --no-audit --no-fund
npm run market:verify
```

`market:verify` loads `@deepseek-ai/dsh-plugin-market-index` (**0.3.0-rc.4**,
the version bundled with the running DSH, including its `null` sort-value
handling), parses the index at the published URL, and then checks:

- every localized field has `en` and `zh`; author, homepage and repository match
  `package.json`;
- category, labels and sort keys are declared by the index;
- the icon stays inside the index directory, is an SVG and is ≤ 32 KiB;
- versions are unique, every Git commit is 40-hex, and — when the commit is in
  this checkout — the `package.json` at that commit reports the same version and
  the `v<version>` tag points at it;
- the install spec of every version, printed as
  `git+https://…#<commit>`;
- negative cases: missing `versions`, short commit, non-SemVer `engines`,
  unknown `format`, duplicate version. Each must fail with a JSON path.

The validator dependency moved from `0.2.1-alpha.4` to `0.3.0-rc.4`. The older
release rejects `metadata.sortKeys.npm_weekly_downloads: null`, which the current
format documentation and the running DSH validator explicitly allow, so keeping
it would have made local validation disagree with Discover. `0.3.0-rc.4`
declares a peer dependency on `@deepseek-ai/cordis ~4.2.1`; it is installed as a
dev dependency so the documented `npm install` command resolves without flags.

The CI workflow runs the same gate on every push to `main` and before a release.

## Release flow

`v*` tag → `.github/workflows/release-dsh-plugin.yml`:

1. tag must equal `package.json.version`; tests, pack check and `market:verify`
   run first;
2. `npm publish` (refused if that version already exists);
3. wait up to 6 minutes for the registry to expose the version;
4. the registry tarball must be byte-identical to the packed one;
5. GitHub release with the same tarball and `SHA256SUMS`;
6. `scripts/build-market-index.mjs --source=npm` clones the `market-index`
   branch, appends the version (history is never rewritten), re-sorts with the
   validator's SemVer order, validates again and pushes.

### npm staged publishing (2026)

npm stages package publishes and requires a maintainer to approve the version
with 2FA before it becomes public. CI publishes with a token; a new package also
gets a public `0.0.0-stage` placeholder. Two consequences:

- The version can return `404` for several minutes after `npm publish` says it
  succeeded. The workflow polls the registry; 0.13.0 took about three minutes.
- If the version is still hidden after the poll, it is waiting in the stage
  queue. Approve it with `npm stage list <package>` / `npm stage approve <id>`
  (npm ≥ 11.15) or on the package page, then run the `finalize` workflow with
  the version. `finalize` never publishes; it verifies the public version,
  attaches the exact registry tarball to the GitHub release and appends the npm
  index entry.

The `release` workflow stops after the polling timeout instead of pretending the
release finished; nothing is attached and no index entry is written until the
version is public.

The branch push makes GitHub Pages rebuild; the default cache TTL in Discover is
**10 minutes**, so a version that is already published can take up to that long
to appear. Old versions stay installable from the Versions list.

Do not hand-edit a historical `commit` or `publishTimestamp`, and do not append
an npm entry before `npm publish` succeeds — the badge and the install target
would point at a 404.

## Install paths

Four input paths must produce the same 0.16.0 package, plus the website tarball
as a fallback. The table below is the **0.13.1 record (2026-12-23)** kept for
history; re-run every row for 0.16.0 after the `v0.16.0` tag:

| # | Path | Resolution | Status |
| :- | :--- | :--- | :--- |
| 1 | Discover → npm entry | `@mcl-space/dsh-cloud-plugin@0.13.1` | **Verified**: clean profile installed the public npm version |
| 2 | Discover → Git entry | `git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#3f81b23…` | Index and spec resolve; install blocked on this host (see below) |
| 3 | Add plugin → package name | `@mcl-space/dsh-cloud-plugin` / `@0.13.1` | **Verified** with and without the version suffix |
| 4 | Add plugin → `git+https://…#<40-hex>` | same commit-pinned spec as #2 | Same GitHub network block |
| 5 | Website tarball (fallback) | `https://www.mesocosm.im/downloads/mcl-space-dsh-cloud-plugin-0.13.0.tgz` | 0.13.0 tarball is staged in the website source; the site deploy is still pending |

### What was verified

- The live index parses with the running validator and yields
  `@mcl-space/dsh-cloud-plugin@0.16.0`; `0.16.0` is the recommended version for
  DSH `0.4.0-rc.1` and newer (`>=0.4.0-rc.1`). The 0.13.x line stays
  installable for DSH `>=0.3.0-rc.2 <0.4.0-0`.
- A clean profile installed `@mcl-space/dsh-cloud-plugin@0.13.1` from the
  public registry; `--dump-config` shows the `mcl-cloud` row and
  `clientVersion: dsh-cloud-plugin/0.13.1`.
- The commit-pinned Git spec resolves to
  `git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#3f81b23…`, and
  `gh api` confirms that commit's `package.json` is the same
  `@mcl-space/dsh-cloud-plugin@0.13.0`. The real `git+https` install still
  fails on this Mac for the network reason below; a clean-profile mirror install
  of the same commit proved the checkout and bundle patch.
- The GitHub release asset, the registry tarball and the locally packed tarball
  all have sha256
  `097ad5b6f47cf7137e19dac474e90080255e69fd9a6752f04f31ef0cc62dc82e`
  (944955 B) for 0.13.1; `npm view` reports the same version, engines and
  repository. 0.13.0 remains available at
  `36aae5827bef3050bc11d8ac837badf406792888f07e22b3e9c79addea205e10`.
- GitHub Pages serves the index with `cache-control: max-age=600`, the same
  10-minute window as Discover's default `cacheTtlMs`.

### Host network limitation (not a product defect)

This Mac reaches `api.github.com` and `codeload.github.com`, but every
`git+https://github.com/...` operation fails during the TLS handshake
(`LibreSSL SSL_connect: SSL_ERROR_SYSCALL`) both directly and through the two
configured proxies (`127.0.0.1:7890/7893`). `git ls-remote` against the same URL
fails identically, while `curl` of
`https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git/info/refs?service=git-upload-pack`
returns `200`. Discover's install confirmation calls the same plugin manager
that runs pnpm → git, so paths #2 and #4 cannot complete on this host until that
link works. The commit-pinned mirror install above exercises the same code path
end to end.

### Failure paths

| Failure | Observed behavior |
| :--- | :--- |
| Wrong package name | `pnpm` reports `ERR_PNPM_PACKAGE_MANAGER_ADD_RESOLVE_LATEST` with the registry URL and `404`; the prompt input is preserved |
| Wrong commit | `git checkout` exits 128 with `unable to read tree (<sha>)`; no partial package is added to the profile |
| Bad index JSON | `market:verify` prints `$.path — reason`; Discover shows the same path under **Manage index sources…** |
| Missing / oversized / non-SVG icon | rejected by the validator or `market:verify` before publishing |
| `engines.dsh` outside the running range | rejected by DSH at install time; the index validator checks only that it is a SemVer range |
| GitHub timeout | install fails after the plugin manager's operation timeout; retry is safe, and no half-installed bundle is enabled |
| Index source offline | last successful read is cached for 10 minutes; the source row shows the fetch error and the other sources stay usable |
| Experimental bundle off | Discover tab and `plugin_market` tool disappear; saved sources and installed plugins are kept |

## Detail page

`locale/en.json` and `locale/zh.json` declare `meta.detail`
(`docs/DETAIL.md` / `docs/DETAIL.zh.md`). The current DSH plugin-detail contract
requires that document to contain **exactly one feature image**; capability
lists, permission boundaries and verification steps belong in
`meta.description`. Both requirements are satisfied:

- `meta.description` names the six `cloud_space_*` tools, the `/` SPACE.md
  reference, the authoring skill, the token boundary (Host only), what turning
  the bundle off removes, and the three verification steps (open the tab, sign
  in, run `cloud_space_list`).
- `docs/DETAIL.md` is one image line with localized alt text, backed by the
  text-free `docs/preview.svg` (640×300, no fonts, scripts, styles or remote
  resources).

Putting a capability document into `DETAIL.md` would violate the contract and
make Plugin Manager show a metadata diagnostic instead, so the task's "detail
page lists capabilities" is implemented in the description and the image stays
single.

## Remaining work (handoff)

- **T1**: publish `@mcl-space/dsh-cloud-plugin@0.13.0` to npm, then let the tag
  workflow append the npm entry (or run
  `node scripts/build-market-index.mjs --source=npm` against the `market-index`
  branch). After that, paths #1 and #3 can be tested and the `npm_weekly_downloads`
  value filled in.
- **T3**: fold this matrix into the release acceptance record, decide whether to
  keep the website tarball as a documented fallback or retire it, and own the
  `market.mesocosm.im` DNS decision.
- Run paths #2/#4 once on a host with a working `git+https` to GitHub (or in CI
  on `ubuntu-latest`) and attach the install log to the release.
