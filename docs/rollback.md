# Rollback runbook

A published version is immutable. Roll back by moving users to a known-good
version, never by deleting or rewriting a release.

## 1. Decide the blast radius

| Symptom | Action |
| :--- | :--- |
| Bad code, package installs fine | publish a patch release from the previous tag; deprecate the bad version |
| Broken tarball / missing file | deprecate, rebuild from the tag with a new patch version |
| Bad market index entry | revert the `market-index` commit; Discover picks it up after the 10-minute cache TTL |
| Bad GitHub release only | edit the release notes / re-upload the asset; the tag and npm stay untouched |
| Bad website download | restore the previous tarball and `DSH_PLUGIN_VERSION`; redeploy the site |

## 2. Deprecate the bad npm version

```sh
npm deprecate @mcl-space/dsh-cloud-plugin@<bad> "Broken <reason>; install <good> instead"
npm view @mcl-space/dsh-cloud-plugin@<bad> deprecated
```

Do not unpublish: consumers with a lockfile must still resolve the version, and
unpublishing a version within 72 hours is blocked by npm policy anyway.

## 3. Publish the fix

```sh
git checkout v<good>
# bump the patch version (for example 0.13.1)
npm version patch --no-git-tag-version
npm test && npm run check:pack && npm run market:verify
git commit -am "fix: 0.13.1 — rollback of 0.13.0"
git tag v0.13.1
git push origin main v0.13.1
```

The tag workflow publishes npm, attaches the tarball to the GitHub release and
appends the version to the market index.

## 4. Pin users back

- **npm**: `dsh plugin --profile desktop add @mcl-space/dsh-cloud-plugin@<good>`.
- **Git**: use the 40-hex commit of `<good>`; moving a branch or tag does not
  change an installed spec.
- **tarball**: install the `<good>` tarball URL; the old version is replaced.

Older versions stay listed in Discover, so a user can pick `<good>` from the
Versions list without waiting for a new release.

## 5. Market index rollback

The index is append-only in normal operation. If a bad entry must be removed:

```sh
git clone --branch market-index https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git
cd mcl-dsh-cloud-plugin
# remove only the bad version object; never rewrite older commits or timestamps
node scripts/verify-market-index.mjs
git commit -am "market: remove <bad version>"
git push origin market-index
```

Confirm the live index with `curl` and re-parse it with
`@deepseek-ai/dsh-plugin-market-index` before announcing the rollback. GitHub
Pages serves the new file with `max-age=600`; Discover's default cache is also
10 minutes.

## 6. Website fallback

`mesocosm/website/lib/dsh-plugin.ts` derives the download name from
`DSH_PLUGIN_VERSION`. To roll back the public fallback:

1. restore the previous tarball under `public/downloads/`;
2. set `DSH_PLUGIN_VERSION` and `DSH_PLUGIN_DSH_RANGE` to the good release;
3. run `node --test lib/dsh-plugin-guide.test.ts` (it compares the website copy
   with the source tarball);
4. build and deploy the site, then verify the download SHA-256.

## 7. Verify recovery

- `npm view @mcl-space/dsh-cloud-plugin@<good> version engines repository`
- `curl -f https://www.mesocosm.im/downloads/mcl-dsh-cloud-plugin-<good>.tgz`
- the market index parses and lists `<good>` as the recommended version
- a clean profile installs `<good>` and `--dump-config` shows the expected
  `clientVersion`

Record the incident, the affected versions and the commands run in the release
notes of the fixing version.
