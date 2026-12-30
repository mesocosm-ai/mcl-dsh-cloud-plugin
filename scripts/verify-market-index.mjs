#!/usr/bin/env node
/**
 * Validates `index.json` with the real format-1 validator, cross-checks every
 * Git entry against the tag it claims to be, prints the install spec of each
 * version, and proves the validator still rejects the classic broken variants.
 *
 * Usage: npm run market:verify
 *   MARKET_INDEX_URL   resolution URL used for relative icons (default: Pages)
 *   MARKET_INDEX_FILE  index file to check (default: <repo>/index.json)
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_INDEX_URL, ROOT, loadValidator, readJson } from './lib/market-index.mjs'

const MAX_ICON_BYTES = 32 * 1024
const validator = await loadValidator()
const indexUrl = process.env.MARKET_INDEX_URL || DEFAULT_INDEX_URL
const indexFile = process.env.MARKET_INDEX_FILE || path.join(ROOT, 'index.json')
const pkg = readJson(path.join(ROOT, 'package.json'))
const raw = readJson(indexFile)

const failures = []
const fail = message => failures.push(message)
const notes = []

const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let index
try {
  index = validator.parseMarketIndex(raw, indexUrl)
} catch (error) {
  console.error(`index.json is not format 1: ${error.path ?? '(root)'} — ${error.reason ?? error.message}`)
  process.exit(1)
}

const rawPlugin = raw.plugins.find(entry => entry.name === pkg.name)
const plugin = index.plugins.find(entry => entry.name === pkg.name)
if (!plugin) fail(`index.json has no plugin named ${pkg.name}`)

if (plugin) {
  if (!plugin.title?.en || !plugin.title?.zh) fail('title needs en and zh')
  if (!plugin.description?.en || !plugin.description?.zh) fail('description needs en and zh')
  if (plugin.author !== 'Mesocosm') fail(`author: ${plugin.author}`)
  if (!/^https:\/\//.test(plugin.homepage ?? '')) fail(`homepage: ${plugin.homepage}`)
  const declaredRepo = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '')
  if (plugin.repository?.url !== declaredRepo) fail(`repository.url: ${plugin.repository?.url}`)
  if (plugin.metadata.category !== 'cloud') fail(`metadata.category: ${plugin.metadata.category}`)
  if (!index.metadata.categories[plugin.metadata.category]) fail('metadata.category is not declared by the index')
  for (const label of plugin.metadata.labels) {
    if (!index.metadata.labels[label]) fail(`metadata.labels references an undeclared label: ${label}`)
  }
  for (const key of Object.keys(plugin.metadata.sortKeys)) {
    if (!index.metadata.sortKeys[key]) fail(`metadata.sortKeys references an undeclared key: ${key}`)
  }

  // Relative icon, resolved against the index URL: it must exist in the index
  // directory and stay inside the documented 32 KiB budget.
  const iconRelative = String(rawPlugin?.icon ?? '')
  if (!iconRelative || path.isAbsolute(iconRelative) || iconRelative.split('/').includes('..')) {
    fail(`icon must be a relative path inside the index: ${iconRelative}`)
  } else {
    const iconFile = path.join(path.dirname(indexFile), iconRelative)
    if (!existsSync(iconFile)) fail(`icon does not exist: ${iconRelative}`)
    else {
      const bytes = statSync(iconFile).size
      if (bytes > MAX_ICON_BYTES) fail(`icon is ${bytes} B > ${MAX_ICON_BYTES} B`)
      if (!/^<svg[\s>]/.test(readFileSync(iconFile, 'utf8'))) fail(`icon is not an SVG document: ${iconRelative}`)
      notes.push(`icon ${iconRelative} ${bytes} B -> ${new URL(iconRelative, indexUrl).href}`)
    }
  }

  const versions = plugin.versions.map(entry => entry.version)
  if (new Set(versions).size !== versions.length) fail(`duplicate versions: ${versions.join(', ')}`)
  if (!versions.includes(pkg.version)) {
    notes.push(`${pkg.name}@${pkg.version} is not in index.json yet; the release workflow appends it`)
  }

  for (const version of plugin.versions) {
    // Only the version this checkout builds must agree with package.json.
    if (version.version === pkg.version && version.engines.dsh !== pkg.engines.dsh) {
      fail(`engines.dsh for ${version.version}: ${version.engines.dsh} != package.json ${pkg.engines.dsh}`)
    }
    if (version.source.type === 'git') {
      const commit = version.source.commit
      if (!/^[0-9a-f]{40}$/.test(commit)) {
        fail(`commit is not 40-hex: ${commit}`)
      } else {
        let commitKnown = false
        try {
          const pinned = JSON.parse(git(['show', `${commit}:package.json`])).version
          commitKnown = true
          if (pinned !== version.version) {
            fail(`commit ${commit} holds ${pinned}, index says ${version.version}`)
          }
        } catch {
          notes.push(`commit ${commit} is not in this checkout; manifest cross-check skipped`)
        }
        try {
          const tagged = git(['rev-parse', `v${version.version}^{commit}`])
          // A release tag points at the merge commit, while the index names the
          // package commit that was merged. Equality is only one valid shape:
          // the indexed commit must be the tag itself or an ancestor of it.
          if (tagged !== commit) {
            if (!commitKnown) {
              notes.push(`commit ${commit} is not in this checkout; tag ancestry check skipped`)
            } else {
              try {
                git(['merge-base', '--is-ancestor', commit, tagged])
              } catch {
                fail(`tag v${version.version} is ${tagged}, index says ${commit} (not an ancestor)`)
              }
            }
          }
        } catch {
          notes.push(`no tag v${version.version} in this checkout; tag cross-check skipped`)
        }
      }
    }
    console.log(`${version.version.padEnd(8)} ${version.source.type.padEnd(3)} ${validator.marketInstallTarget(pkg.name, version).spec}`)
  }
}

// Negative cases: each must be rejected with a JSON path, never accepted.
const negatives = [
  ['missing versions', copy => delete copy.plugins[0].versions],
  [
    'short commit',
    copy => {
      copy.plugins[0].versions[0].source = {
        type: 'git',
        url: 'https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin',
        commit: 'b5dc0b4',
      }
    },
  ],
  ['non-semver engines', copy => { copy.plugins[0].versions[0].engines.dsh = 'not-a-range' }],
  ['unknown format', copy => { copy.format = 2 }],
  ['duplicate version', copy => copy.plugins[0].versions.push(structuredClone(copy.plugins[0].versions[0]))],
]
for (const [name, mutate] of negatives) {
  const copy = structuredClone(raw)
  mutate(copy)
  try {
    validator.parseMarketIndex(copy, indexUrl)
    fail(`negative case "${name}" was accepted`)
  } catch (error) {
    if (!error.path || !error.reason) fail(`negative case "${name}" failed without a path/reason`)
    else console.log(`negative ok: ${name} -> ${error.path} (${error.reason})`)
  }
}

for (const note of notes) console.log(`note: ${note}`)
if (failures.length > 0) {
  console.error(`market:verify failed with ${failures.length} problem(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`market:verify ok: ${index.plugins.length} plugin(s), index URL ${indexUrl}`)
