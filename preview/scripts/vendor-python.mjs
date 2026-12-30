#!/usr/bin/env node
/**
 * Build the relocatable Python half of local preview, for the Mesocosm client.
 *
 * This is an authored dependency payload, not a wheel installer or a fork of
 * the SDK. It copies the compiler/runtime packages actually used by preview
 * and the pure-Python `websockets` client. Chromium and pydantic stay supplied
 * by the host's bundled runtime or the developer's Python environment.
 *
 * Usage: node preview/scripts/vendor-python.mjs [--sdk-root DIR] [--site-packages DIR]
 * Env: MCL_SDK_ROOT, MCL_PREVIEW_WEBSOCKETS_ROOT (directory containing websockets/)
 * Run after updating the pinned SDK or websocket dependency; commit the output
 * with the plugin. SPDX: BSD-3-Clause attribution stays in vendor/websockets/LICENSE.
 */
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PREVIEW_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ROOT = resolve(PREVIEW_ROOT, '..')
const WORKSPACE_ROOT = resolve(PLUGIN_ROOT, '..')
const args = process.argv.slice(2)
function arg(name) {
  const i = args.indexOf(name)
  if (i >= 0 && i + 1 < args.length) return resolve(args[i + 1])
  return ''
}
const sdkRoot = arg('--sdk-root') || process.env.MCL_SDK_ROOT || join(WORKSPACE_ROOT, 'mesocosm') || join(WORKSPACE_ROOT, 'mesocosm')
const siteArg = arg('--site-packages')
const websocketCandidates = [
  process.env.MCL_PREVIEW_WEBSOCKETS_ROOT,
  siteArg,
  join(WORKSPACE_ROOT, '.venv-mesocosm', 'lib', `python${process.versions.python || '3.13'}`, 'site-packages'),
  ...['3.13', '3.12', '3.11', '3.14'].map(v => join(WORKSPACE_ROOT, '.venv-mesocosm', 'lib', `python${v}`, 'site-packages')),
  join(WORKSPACE_ROOT, '.venv-mesocosm', 'Lib', 'site-packages'),
].filter(Boolean)
const sdkSource = join(sdkRoot, 'mcl_sdk')
if (!existsSync(join(sdkSource, 'application', 'compiler', 'page_compiler.py'))) {
  throw new Error('Set --sdk-root to a Mesocosm checkout whose mcl_sdk contains the real Python compiler.')
}
let websocketSource = ''
for (const base of websocketCandidates) {
  const direct = join(base, 'websockets')
  const nested = join(base, 'websockets', 'sync', 'client.py')
  if (existsSync(join(direct, 'sync', 'client.py'))) { websocketSource = direct; break }
  if (existsSync(nested)) { websocketSource = nested; break }
}
if (!websocketSource) throw new Error('Set --site-packages to a Python site-packages containing websockets>=13 (tested 17.4).')
const sdkDistInfo = dirname(websocketSource)
const distEntries = existsSync(sdkDistInfo) ? readdirSync(sdkDistInfo).filter(n => n.startsWith('websockets-') && n.endsWith('.dist-info')) : []
const websocketMeta = distEntries.length ? readFileSync(join(sdkDistInfo, distEntries[0], 'METADATA'), 'utf8') : ''
const wsVersion = /^Version:\s*(.+)$/m.exec(websocketMeta)?.[1] || 'unknown'
const wsLicense = existsSync(join(sdkDistInfo, distEntries[0] || '', 'licenses', 'LICENSE'))
  ? join(sdkDistInfo, distEntries[0], 'licenses', 'LICENSE')
  : join(sdkDistInfo, 'LICENSE')

const rerun = (normalized, rejects) => {
  const dest = join(PREVIEW_ROOT, 'runtime', normalized)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
}
// SDK code only. Browser TypeScript/dist stays with the already-bundled UI
// harness; no tests, fixtures, generated GUI bundles or developer checkouts.
const sdkDest = join(PREVIEW_ROOT, 'runtime', 'sdk', 'mcl_sdk')
rmSync(join(PREVIEW_ROOT, 'runtime', 'sdk'), { recursive: true, force: true })
mkdirSync(sdkDest, { recursive: true })
for (const name of ['__init__.py', 'model.py']) cpSync(join(sdkSource, name), join(sdkDest, name))
const sdkPackages = ['application', 'domain', 'infrastructure']
for (const name of sdkPackages) {
  cpSync(join(sdkSource, name), join(sdkDest, name), {
    recursive: true,
    filter(source) {
      const part = source.split(sep).pop()
      if (['__pycache__', 'test', 'tests', 'testing', '.pytest_cache'].includes(part)) return false
      if (part.endsWith('.pyc') || part.endsWith('.pyo') || /^test_.*\.py$/i.test(part)) return false
      return true
    },
  })
}
const wsDest = join(PREVIEW_ROOT, 'runtime', 'vendor', 'websockets')
rmSync(join(PREVIEW_ROOT, 'runtime', 'vendor'), { recursive: true, force: true })
mkdirSync(wsDest, { recursive: true })
cpSync(websocketSource, wsDest, {
  recursive: true,
  filter(source) {
    const part = source.split(sep).pop()
    if (part === '__pycache__') return false
    if (statSync(source).isDirectory()) return true
    return part.endsWith('.py') // deliberately no platform-specific speedups .so/.pyd
  },
})
if (!existsSync(wsLicense)) throw new Error('websockets license is required for redistribution')
cpSync(wsLicense, join(wsDest, 'LICENSE'))
writeFileSync(join(PREVIEW_ROOT, 'runtime', 'vendor', 'README.md'),
  '# Vendored preview transport dependency\n\n`websockets` — pure-Python client of the TLS-capable RFC 6455 library; see `websockets/LICENSE` (BSD-3-Clause).\n\nDo not move this directory into the hosted Cloud worker or expose it as a page capability. The preview Runner uses a loopback CDP client only. It is not a general network permission for MCL. Rebuild with `preview/scripts/vendor-python.mjs --site-packages …`; packaging never downloads at client startup.\n')
function listFiles(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? listFiles(path, base) : [relative(base, path).split(sep).join('/')]
  })
}
const sdkFiles = listFiles(sdkDest)
const wsFiles = listFiles(wsDest)
const hashFile = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const manifest = {
  schemaVersion: 1,
  purpose: 'Relocatable pure-Python preview compiler runtime vendored for Mesocosm client packaging',
  sdk: {
    version: '0.7.0', contractVersion: '2.2.0', package: 'mcl_sdk', license: 'same as Mesocosm project (see app license)',
    packages: sdkPackages, files: Object.fromEntries(sdkFiles.map(f => [f, hashFile(join(sdkDest, ...f.split('/')))]))
  },
  websockets: {
    version: wsVersion, license: 'BSD-3-Clause', source: 'websockets/LICENSE', files: Object.fromEntries(wsFiles.map(f => [f, hashFile(join(wsDest, ...f.split('/')))]))
  }
}
writeFileSync(join(PREVIEW_ROOT, 'runtime', 'vendor-python.build.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(`Vendored SDK ${sdkFiles.length} files and pure-Python websockets ${wsVersion} (${wsFiles.length} files) under preview/runtime.`)
