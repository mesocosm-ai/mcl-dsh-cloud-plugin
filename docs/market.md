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
- The single plugin entry is `name: "@mesocosm/dsh-cloud-plugin"`, with localized
  title/description, `icon: icons/cloud-space.svg`, `author: Mesocosm`,
  `homepage` (the website integration page) and `repository`.
- `metadata.github_stars` is the real repository value (`0`); a real zero is a
  value, not missing data. `npm_weekly_downloads` is `null` until the package is
  on npm, which the format defines as unavailable.
- Versions are Git-only for now:
  `0.12.0 → b5dc0b4b1b87a0a3f34cfee2b0caa66d4a9c11e6` and
  `0.11.0 → 1df40b088d549c5ac85fbe642268184193a44159`, both 40-hex commits on
  the public repository. `publishTimestamp` is the tag commit time
  (1797953569 / 1797930276), not the script run time.
- `engines.dsh` matches the tagged package: `>=0.2.1-rc.5 <0.4.0-0`.
- **0.11.1 is not listed.** It was an interim tarball build with no public tag
  or commit; its blank-Space fix is already inside the 0.12.0 commit
  `b5dc0b4`. Listing it as Git would require inventing a commit, which the
  format check rejects on principle even when it is syntactically valid.
- 0.13.0 is intentionally absent until the release workflow appends it. The
  repository checkout may be ahead of the published index.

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
3. the registry tarball must be byte-identical to the packed one;
4. GitHub release with the same tarball and `SHA256SUMS`;
5. `scripts/build-market-index.mjs --source=npm` clones the `market-index`
   branch, appends the version (history is never rewritten), re-sorts with the
   validator's SemVer order, validates again and pushes.

The branch push makes GitHub Pages rebuild; the default cache TTL in Discover is
**10 minutes**, so a version that is already published can take up to that long
to appear. Old versions stay installable from the Versions list.

Do not hand-edit a historical `commit` or `publishTimestamp`, and do not append
an npm entry before `npm publish` succeeds — the badge and the install target
would point at a 404.

## Install paths

Four input paths must produce the same 0.12.0 package, plus the website tarball
as a fallback. Status on 2026-12-23:

| # | Path | Resolution | Status |
| :- | :--- | :--- | :--- |
| 1 | Discover → npm entry | `@mesocosm/dsh-cloud-plugin@0.12.0` | **Blocked by T1**: the npm package is still `404`, so no npm entry exists |
| 2 | Discover → Git entry | `git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#b5dc0b4…` | Index and spec resolve; install blocked on this host (see below) |
| 3 | Add plugin → package name | `@mesocosm/dsh-cloud-plugin` / `@0.12.0` | **Blocked by T1** (same `404`) |
| 4 | Add plugin → `git+https://…#<40-hex>` | same commit-pinned spec as #2 | Same GitHub network block |
| 5 | Website tarball (fallback) | `https://www.mesocosm.im/downloads/mcl-dsh-cloud-plugin-0.12.0.tgz` | **Verified end to end** |

### What was verified

- The live index parses with the running validator and yields exactly the two
  install specs above; `0.12.0` is the recommended version for DSH
  `0.3.0-rc.4` (highest compatible non-prerelease).
- A clean profile (`DSH_HOME` outside the desktop profile) installed the
  commit-pinned Git spec from a local mirror of the public repository:
  `@mesocosm/dsh-cloud-plugin@0.12.0`, and `dsh --profile … --dump-config` shows the
  `mcl-cloud` row with `clientVersion: dsh-cloud-plugin/0.12.0`. That proves the
  commit checkout, package identity and bundle patch, without the desktop
  profile's link/file dependencies.
- The same clean-profile method installed the older 0.11.0 commit
  (`1df40b0…`) and the resulting composition reports
  `clientVersion: dsh-cloud-plugin/0.11.0`, so an older version stays
  installable when a user picks it from the Versions list.
- A second clean profile installed the website tarball; the same `mcl-cloud` row
  appears with the same version.
- `npm view @mesocosm/dsh-cloud-plugin@0.12.0` returns `404`; `curl` of the tarball
  returns `200` (926007 B); `gh api` confirms commit `b5dc0b4` exists.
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

- **T1**: publish `@mesocosm/dsh-cloud-plugin@0.13.0` to npm, then let the tag
  workflow append the npm entry (or run
  `node scripts/build-market-index.mjs --source=npm` against the `market-index`
  branch). After that, paths #1 and #3 can be tested and the `npm_weekly_downloads`
  value filled in.
- **T3**: fold this matrix into the release acceptance record, decide whether to
  keep the website tarball as a documented fallback or retire it, and own the
  `market.mesocosm.im` DNS decision.
- Run paths #2/#4 once on a host with a working `git+https` to GitHub (or in CI
  on `ubuntu-latest`) and attach the install log to the release.
