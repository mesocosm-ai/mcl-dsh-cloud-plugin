#!/usr/bin/env node
/**
 * Appends one version to `index.json` and rewrites the file in validated order.
 *
 * The release workflow calls this after `npm publish`, so a published version
 * and its index entry can never drift apart. History is additive: existing
 * entries are never rewritten, and the same version is replaced only when the
 * script is rerun for that version.
 *
 * Usage:
 *   node scripts/build-market-index.mjs --source=npm [--registry=<url>]
 *   node scripts/build-market-index.mjs --source=git --commit=<40-hex-sha>
 *
 * Options: --version=<v> (default: package.json), --published-at=<unix seconds>
 * (default: now), --index=<file> (default: ./index.json), --out=<file>
 * (default: --index).
 */
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_INDEX_URL, ROOT, loadValidator, readJson } from './lib/market-index.mjs'

const args = new Map()
for (const raw of process.argv.slice(2)) {
  const match = /^--([^=]+)=(.*)$/.exec(raw)
  if (!match) throw new Error(`unexpected argument: ${raw} (use --key=value)`)
  args.set(match[1], match[2])
}

const validator = await loadValidator()
const indexUrl = process.env.MARKET_INDEX_URL || DEFAULT_INDEX_URL
const indexFile = path.resolve(ROOT, args.get('index') ?? 'index.json')
const outFile = path.resolve(ROOT, args.get('out') ?? path.relative(ROOT, indexFile))
const pkg = readJson(path.join(ROOT, 'package.json'))
const version = args.get('version') ?? pkg.version
const sourceType = args.get('source')
const publishedAt = Number(args.get('published-at') ?? Math.floor(Date.now() / 1000))
const repoUrl = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '')

if (!['npm', 'git'].includes(sourceType)) throw new Error('--source must be npm or git')
if (!Number.isInteger(publishedAt) || publishedAt <= 0) throw new Error('--published-at must be Unix seconds')

const source = sourceType === 'npm'
  ? { type: 'npm', ...(args.get('registry') ? { registry: args.get('registry') } : {}) }
  : { type: 'git', url: repoUrl, commit: args.get('commit') ?? '' }

if (source.type === 'git' && !/^[0-9a-f]{40}$/.test(source.commit)) {
  throw new Error('--commit=<40 lowercase hex> is required for a git version')
}

const index = readJson(indexFile)
const plugin = index.plugins.find(entry => entry.name === pkg.name)
if (!plugin) throw new Error(`index.json has no plugin named ${pkg.name}`)

const entry = {
  version,
  publishTimestamp: publishedAt,
  source,
  engines: { dsh: pkg.engines.dsh },
}
plugin.versions = [...plugin.versions.filter(item => item.version !== version), entry]

// Let the validator sort with its own SemVer precedence, then keep the original
// records (a parsed record would carry an absolute icon URL).
const parsed = validator.parseMarketIndex(index, indexUrl)
const order = parsed.plugins.find(item => item.name === pkg.name).versions.map(item => item.version)
const byVersion = new Map(plugin.versions.map(item => [item.version, item]))
plugin.versions = order.map(item => byVersion.get(item))

validator.parseMarketIndex(index, indexUrl)
writeFileSync(outFile, `${JSON.stringify(index, null, 2)}\n`)
console.log(
  `market index: ${pkg.name}@${version} (${source.type}) -> ${path.relative(ROOT, outFile)} ` +
    `[${plugin.versions.map(item => item.version).join(', ')}]`,
)
