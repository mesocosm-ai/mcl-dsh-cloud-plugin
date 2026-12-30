# Release verification matrix

Run these gates before and after a `v*` tag. A release is only green when every
row is checked; CI runs the same checks on `main` and in the release workflow.

## 1. Source gates (no network)

```sh
npm install --ignore-scripts --no-audit --no-fund
npm test                 # 100 Host/client tests
npm run check:pack       # file list, identity, size, no local paths/tokens
npm run market:verify    # format-1 index + negative cases
```

`check:pack` must report the file count recorded in the release notes and the
engine range
`>=0.4.0-rc.1`. A new file in the tarball is a release decision, not a
detail: compare `npm pack --dry-run` with the previous release and record each
addition.

## 2. Artifact gates

```sh
npm publish --dry-run --access public   # packs, verifies identity, no upload
npm pack --ignore-scripts               # produces mcl-space-dsh-cloud-plugin-0.16.0.tgz
sha256sum mcl-space-dsh-cloud-plugin-0.16.0.tgz
```

The packed size for 0.16.0 is ≈ 2.03 MB (9.31 MB unpacked, 207 files). The tarball must not
contain `.tgz`, `node_modules`, `.env`, local paths or credential-shaped strings;
`check:pack` enforces that list.

## 3. Registry gates (after `npm publish`)

```sh
npm view @mcl-space/dsh-cloud-plugin@0.16.0 version dist.tarball engines --json
npm view @mcl-space/dsh-cloud-plugin dist-tags
```

- `version` / `engines.dsh` / `repository` match the tagged `package.json`.
- Re-running `npm publish` for the same version must be refused by the registry.
- Re-download the registry tarball and compare its SHA-256 with the packed one;
  the release workflow fails when they differ.

## 4. Three install channels (clean profile)

Use a profile with no `link:` / `file:` / local tarball dependency and no
previously installed copy:

```sh
export DSH_HOME="$(mktemp -d)/dsh"
# 1) npm
dsh plugin --profile verify add @mcl-space/dsh-cloud-plugin@0.16.0
# 2) GitHub, 40-hex commit from the tag
dsh plugin --profile verify add "git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git#<40-hex>"
# 3) website tarball
dsh plugin --profile verify add https://www.mesocosm.im/downloads/mcl-space-dsh-cloud-plugin-0.16.0.tgz
```

For each channel:

1. `dsh --profile verify --dump-config` contains `id: mcl-cloud` with
   `clientVersion: dsh-cloud-plugin/0.16.0`.
2. The package version read from `node_modules/@mcl-space/dsh-cloud-plugin/package.json`
   is `0.16.0` and the bundle row is listed in `dsh.profile.bundles`.
3. Reset the profile between channels; the three installs must not share files.

Then in a new session: sign in from **Cloud Space**, list Spaces, open a page,
complete one write, call `cloud_space_list`, and confirm
`cloud-space-mcl-code-editor` appears in the skill catalog. A task started from a
cloud page must be claimed by this DSH (Agent client online).

## 5. Channel identity

| Artifact | Expected |
| :--- | :--- |
| npm tarball | `@mcl-space/dsh-cloud-plugin@0.16.0`, same SHA-256 as the packed tarball |
| GitHub release asset | same tarball + `SHA256SUMS` |
| Website `/downloads/…0.16.0.tgz` | same SHA-256; `DSH_PLUGIN_VERSION` / range updated |
| Market index entry | appended by the tag workflow, same version and commit |
| `plugin_market` install target | identical to the Discover card confirmation |

## 6. Upgrade / rollback semantics (DSH 0.4.0-rc.2)

| Installed by | Upgrade | Notes |
| :--- | :--- | :--- |
| npm | `dsh plugin add @mcl-space/dsh-cloud-plugin@<new>` | registry keeps older versions; `updateBundle` can move to the latest compatible |
| Git | change the 40-hex commit in the spec | branch / tag / range specs are not recognized as updatable |
| tarball | reinstall with the new tarball URL | DSH does not treat tarball installs as updatable |

A bad version is deprecated, not deleted:

```sh
npm deprecate @mcl-space/dsh-cloud-plugin@0.16.0 "reason"
# then publish 0.16.1 from a new tag
```

## 7. Release workflow contract

`.github/workflows/release-dsh-plugin.yml` must fail before publishing when:

- the tag does not equal `package.json.version`;
- any test, `check:pack` or `market:verify` step fails;
- the version already exists on the registry;
- the registry tarball differs from the packed one;
- `NPM_TOKEN` is missing (preflight step, before any publish or upload).

It must refuse to rewrite the market index history and only append the new
version. A failed run leaves the tag in place; fix forward with a patch version
instead of moving the tag.

npm stages CI publishes for a maintainer 2FA approval (a new package also gets a
public `0.0.0-stage` placeholder). The workflow polls the registry for six
minutes. If the version is still hidden, approve it (`npm stage list` /
`npm stage approve`, or the package page), then dispatch
`.github/workflows/finalize-dsh-plugin.yml` with that version. `finalize` never
publishes; it verifies the public version, creates the GitHub release from the
exact registry tarball and appends the npm index entry.
