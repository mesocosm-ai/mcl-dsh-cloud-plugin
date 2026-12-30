#!/usr/bin/env node
/**
 * Release gate for the packed tarball and the package identity.
 *
 * `npm pack --dry-run` is the only source of truth for what a user installs, so
 * every assertion here reads that list instead of the checkout. Run with
 * `npm run check:pack`; the release workflow runs it before `npm publish`.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXPECTED_DSH_RANGE = '>=0.4.0-rc.1'
const MAX_PACKED_BYTES = 3 * 1024 * 1024
const MAX_UNPACKED_BYTES = 9 * 1024 * 1024
const REQUIRED_PATHS = [
  'package.json',
  'README.md',
  'LICENSE',
  'cordis.patch.yml',
  'icon.svg',
  'host/index.js',
  'client/client.js',
  'client/THIRD_PARTY_NOTICES.md',
  'locale/en.json',
  'locale/zh.json',
  'docs/install.md',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'docs/preview.svg',
  'skills/cloud-space-mcl-code-editor/SKILL.md',
  'docs/preview-local.md',
  'docs/preview-verification.md',
  'preview/runtime/mcl_preview/runner.py',
  'preview/host/preview-app.js',
  'preview/fixtures/seeds/devspace.json',
  'preview/scripts/build-harness.mjs',
  'preview/web/app.js',
]
const FORBIDDEN_SEGMENTS = new Set(['node_modules', '.git', 'dist', 'coverage'])
const LOCAL_PATH_PATTERNS = [
  /\/Users\/[A-Za-z]/,
  /\/home\/[a-z]/,
  /[A-Za-z]:\\\\?\\/,
]
const SECRET_PATTERNS = [/\bgh[pousr]_[A-Za-z0-9]{16,}/, /\bnpm_[A-Za-z0-9]{16,}/]

const failures = []
const fail = message => failures.push(message)
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

function packedList() {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const start = raw.indexOf('[')
  if (start < 0) throw new Error(`npm pack printed no JSON: ${raw.slice(0, 200)}`)
  return JSON.parse(raw.slice(start))[0]
}

// Identity: what a registry, a market index and a user read before installing.
if (pkg.name !== '@mcl-space/dsh-cloud-plugin') fail(`name: ${pkg.name}`)
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? '')) fail(`version: ${pkg.version}`)
if (pkg.private === true) fail('private: the package must be publishable')
if (pkg.publishConfig?.access !== 'public') fail('publishConfig.access must be public')
if (pkg.repository?.url !== 'git+https://github.com/mesocosm-ai/mcl-dsh-cloud-plugin.git') {
  fail(`repository.url: ${pkg.repository?.url}`)
}
if (!/^https:\/\//.test(pkg.homepage ?? '')) fail(`homepage: ${pkg.homepage}`)
if (pkg.license !== 'MIT') fail(`license: ${pkg.license}`)
if (pkg.engines?.dsh !== EXPECTED_DSH_RANGE) {
  fail(`engines.dsh: ${pkg.engines?.dsh} (documented range is ${EXPECTED_DSH_RANGE})`)
}
for (const keyword of ['dsh', 'dsh-plugin', 'deepseek-harness', 'mcl', 'cloud-space']) {
  if (!(pkg.keywords ?? []).includes(keyword)) fail(`keywords is missing ${keyword}`)
}
if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('dsh.bundle.patch must be ./cordis.patch.yml')
for (const exportKey of ['.', './client', './icon', './locale/*.json']) {
  if (!pkg.exports?.[exportKey]) fail(`exports is missing ${exportKey}`)
}

// Locale detail documents: DSH falls back to the README when the path is absent.
for (const locale of ['en', 'zh']) {
  const file = path.join(ROOT, 'locale', `${locale}.json`)
  const meta = JSON.parse(readFileSync(file, 'utf8')).meta ?? {}
  if (!meta.title || !meta.description) fail(`locale/${locale}.json meta.title/description`)
  if (typeof meta.detail !== 'string') fail(`locale/${locale}.json meta.detail`)
  else if (!existsSync(path.join(ROOT, meta.detail))) fail(`locale/${locale}.json meta.detail -> ${meta.detail} does not exist`)
}

const entry = packedList()
const paths = entry.files.map(file => file.path)
const packed = new Set(paths)

for (const required of REQUIRED_PATHS) {
  if (!packed.has(required)) fail(`packed file list is missing ${required}`)
}
for (const filePath of paths) {
  if (filePath.startsWith('/') || path.isAbsolute(filePath) || filePath.includes('..')) {
    fail(`packed path escapes the package: ${filePath}`)
  }
  if (/\.(tgz|tar\.gz|tar|zip)$/i.test(filePath)) fail(`packed archive: ${filePath}`)
  if (filePath.split('/').some(segment => FORBIDDEN_SEGMENTS.has(segment))) {
    fail(`packed build artifact: ${filePath}`)
  }
}
if (entry.size > MAX_PACKED_BYTES) fail(`packed size ${entry.size} B > ${MAX_PACKED_BYTES} B`)
if (entry.unpackedSize > MAX_UNPACKED_BYTES) fail(`unpacked size ${entry.unpackedSize} B > ${MAX_UNPACKED_BYTES} B`)

// Text files must not carry a developer's absolute path or a live credential.
for (const filePath of paths) {
  if (!/\.(js|mjs|cjs|json|md|yml|yaml|svg|txt|py|css)$/i.test(filePath)) continue
  const absolute = path.join(ROOT, filePath)
  if (!existsSync(absolute) || statSync(absolute).size > 1024 * 1024) continue
  const text = readFileSync(absolute, 'utf8')
  for (const pattern of LOCAL_PATH_PATTERNS) {
    if (pattern.test(text)) fail(`absolute local path in ${filePath}: ${pattern}`)
  }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) fail(`credential-shaped string in ${filePath}: ${pattern}`)
  }
}

if (failures.length > 0) {
  console.error(`check:pack failed with ${failures.length} problem(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log(
  `check:pack ok: ${pkg.name}@${pkg.version}, ${paths.length} files, ` +
    `${entry.size} B packed / ${entry.unpackedSize} B unpacked, engines.dsh ${pkg.engines.dsh}`,
)
