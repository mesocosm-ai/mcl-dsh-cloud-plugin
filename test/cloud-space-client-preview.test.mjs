/**
 * Integration at the real Mesocosm client entrypoint: @mesocosm/cloud-space
 * re-exports the cloud Host, which must register the new preview tools without
 * changing the hosted tool names. The global office fake models DSH effects
 * the same way its real tools/skills service does; no cloud request is made.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createCloudTools } from '../host/tools.js'
import { createPreviewTools } from '../host/preview-tools.js'

const CLIENT_ENTRY = resolve('..', 'mesocosm', 'cloud-space-bundle', 'index.js')
// The Mesocosm client checkout is a sibling directory in the author's workspace
// and absent in CI; the registry assertions below still run there, the client
// integration ones only where the bundle exists.
const CLIENT_BUNDLE = resolve('..', 'mesocosm', 'cloud-space-bundle')

function officeFake() {
  const tools = []; const skills = []; const disposers = []; const events = []
  const services = { tools: [], skills: [] }
  const toolsFacade = { register(tool) { tools.push(tool); disposers.push(() => { const i = tools.indexOf(tool); if (i >= 0) tools.splice(i, 1) }) } }
  const skillsFacade = { register(skill) { skills.push(skill) } }
  const credentials = { readRecord: async () => null, modifyRecord: async () => { throw new Error('OFFLINE_TEST_NO_CREDENTIAL_WRITE') } }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(name, callback) { events.push({ name, callback }) }, get(name) { return name === 'tools' ? toolsFacade : name === 'skills' ? skillsFacade : undefined },
    inject(names, run) {
      const scope = {
        credentials, tools: toolsFacade, skills: skillsFacade, get(name) { return this[name] },
        on() {},
        effect(callback, label) {
          if (label && label.startsWith('mcl-cloud-space:')) {
            const undo = callback()
            disposers.push(typeof undo === 'function' ? undo : () => {})
          }
          return () => {}
        },
      }
      run(scope)
    },
  }
  return { ctx, tools, skills, disposers, events, services }
}

test('actual Mesocosm cloud-space bundle exports Host and registers ten cloud tools including four preview lifecycle tools', { skip: existsSync(CLIENT_ENTRY) ? false : 'mesocosm client checkout is not a sibling directory' }, async () => {
  const fake = officeFake(); const saved = []
  try {
    const entry = await import(pathToFileURL(CLIENT_ENTRY).href + `?office=${Date.now()}`)
    assert.equal(entry.name, 'mcl-cloud-space')
    assert.equal(typeof entry.apply, 'function')
    entry.apply(fake.ctx, {
      previewSdkRoot: join(resolve('.'), 'preview', 'runtime', 'sdk'), previewPython: join(tmpdir(), 'no-execution-in-registry-test'),
      previewIdleTimeoutSec: 60, previewToolTimeoutMs: 5000, previewStateDir: join(tmpdir(), 'never-launched-mesocosm-preview'),
    })
    await new Promise(resolve => setImmediate(resolve))
    const names = fake.tools.map(t => t.name)
    assert.equal(names.length, 10)
    assert.deepEqual(new Set(names), new Set(['cloud_space_list','cloud_space_inspect','cloud_space_create','cloud_space_write','cloud_space_invoke','cloud_space_compile','cloud_space_preview_open','cloud_space_preview_get','cloud_space_preview_reset','cloud_space_preview_close']))
    for (const name of names) assert.match(name, /^cloud_space_(?:preview_)?[a-z_]+$/, 'no parallel legacy UI or local tool names')
    assert(fake.tools.every(t => typeof t.execute === 'function' && t.finalizeContent === undefined))
    assert.deepEqual(fake.skills.map(s => s.name), ['cloud-space-mcl-code-editor'])
    assert(Array.isArray(fake.skills[0].content) || typeof fake.skills[0].content === 'string')
    const skill = fake.skills[0]
    // Loader loads bundled skill resourceBase as a directory; ref file must ship.
    assert(skill.content.includes('local-preview.md') || JSON.stringify(skill).includes('local-preview.md'))
    const invoke = fake.tools.find(t => t.name === 'cloud_space_invoke')
    assert.equal(invoke.parameters.properties.kind.enum.includes('ui'), true)
    assert.ok(invoke.parameters.properties.previewId)
    const close = fake.tools.find(t => t.name === 'cloud_space_preview_close')
    const closed = await close.execute({previewId:'pv_not_opened'})
    assert.equal(closed.ok, false)
    // Deliberately invalid test interpreter: fails at startup with a diagnostic,
    // before a browser spawn, and never falls back to the online cloud client.
    assert.equal(closed.error.code, 'PREVIEW_RUNTIME_UNAVAILABLE')
    const get = fake.tools.find(t => t.name === 'cloud_space_preview_get')
    const expired = await get.execute({previewId:'pv_not_opened'})
    assert.equal(expired.ok, false); assert.equal(expired.error.code, 'PREVIEW_RUNTIME_UNAVAILABLE')
    // teardown through registered effects (including Host service cleanup)
    for (const dispose of fake.disposers.reverse()) { try { await dispose() } catch { /* absent online worker */ } }
    assert.equal(fake.tools.length, 0)
  } finally { for (const dispose of fake.disposers) { try { await dispose() } catch {} } }
})

test('Mesocosm client build source pins 0.16.0 client edition and native bundled preview dependencies', async t => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  if (!existsSync(path.join(CLIENT_BUNDLE, 'package.json'))) {
    t.skip('mesocosm client checkout is not a sibling directory')
    return
  }
  const repo = resolve('..', 'mesocosm')
  const bundle = JSON.parse(fs.readFileSync(path.join(repo, 'cloud-space-bundle', 'package.json'), 'utf8'))
  assert.equal(bundle.version, '0.3.0')
  assert.equal(bundle.peerDependencies['@mcl-space/dsh-cloud-plugin'], '>=0.16.0')
  const plugin = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  assert.equal(plugin.version, '0.16.0')
  assert(plugin.files.includes('preview/runtime/sdk/**/*.py'))
  assert(plugin.files.includes('preview/runtime/vendor/websockets/LICENSE'))
  assert(plugin.files.includes('preview/runtime/vendor/**/*.py'))
  // Desktop staging is a fresh tarball of this plugin for a reproducible pinned version.
  const buildText = fs.readFileSync(path.join(repo, 'web', 'scripts', 'build-desktop.mjs'), 'utf8')
  assert.match(buildText, /const cloudPluginVersion = '0\.16\.0'/)
  const verifyText = fs.readFileSync(path.join(repo, 'web', 'scripts', 'verify-desktop-artifacts.mjs'), 'utf8')
  for (const required of ['preview/host/preview-app.js', 'preview/runtime/mcl_preview/runner.py', 'preview/runtime/sdk/mcl_sdk/application/compiler/page_compiler.py', 'preview/runtime/vendor/websockets/sync/client.py']) assert(verifyText.includes(required))
})
