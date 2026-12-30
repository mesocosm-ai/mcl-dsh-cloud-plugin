/**
 * Local preview tool surface + protocol adapter contracts. No cloud token is
 * needed; the fake production client throws to prove preview routing never
 * calls it on bad/expired IDs.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createCloudTools } from '../host/tools.js'
import { createPreviewTools } from '../host/preview-tools.js'
import { normalizeConfig } from '../host/config.js'
import { PreviewRunnerClient, safeMessage, bundledPythonCandidates, discoverPreviewSdk } from '../host/preview-client.js'

const SOURCE = '<view>\n[page]\n [button]\n  {"id":"ok","text":"Click me","onClick":"clicked"}\n [text]\n  {"id":"n","text":"$self.n"}\n[/page]\n</view>\n<script>\nstate:\n n(Int): 0\ndef clicked:\n @flow:\n  self.n = self.n + 1\n</script>'

const fakeRunner = (respond) => {
  const calls = []
  return { calls, effectiveWorkspace: value => value, request: async (action, args) => { calls.push({ action, args }); return respond(action, args) }, stop: async () => {} }
}

test('four preview lifecycle tools keep cloud_space names and no parallel UI/mcl/local tool aliases', async () => {
  const runner = fakeRunner(() => ({ ok: true }))
  const bridge = createPreviewTools({ config: { previewRunner: runner } })
  assert.deepEqual(bridge.tools.map(t => t.name), ['cloud_space_preview_open','cloud_space_preview_get','cloud_space_preview_reset','cloud_space_preview_close'])
  const invoked = []
  const client = { accountId: 'unused', cloud: 'unused' }
  const all = createCloudTools({ client, preview: { previewRunner: runner }, previewBridge: bridge })
  assert.equal(all.length, 10)
  assert.deepEqual(all.map(x => x.name), ['cloud_space_list','cloud_space_inspect','cloud_space_create','cloud_space_write','cloud_space_invoke','cloud_space_compile','cloud_space_preview_open','cloud_space_preview_get','cloud_space_preview_reset','cloud_space_preview_close'])
  assert(all.every(t => /^cloud_space_/.test(t.name) && typeof t.execute === 'function'))
  const invoke = all.find(x=>x.name==='cloud_space_invoke')
  assert(invoke.parameters.previewId && invoke.parameters.kind.enum.includes('ui'))
  assert.equal(invoke.finalizeContent, undefined)
  assert(bridge.tools.every(t => t.finalizeContent === undefined), 'finalizers are intentionally not registered until host attachment path is verified')
  for (const tool of bridge.tools.slice(1)) assert.equal(tool.parameters.previewId.required, true)
  assert.equal(bridge.tools[0].parameters.source.required, true)
  assert.deepEqual(Object.keys(bridge.tools[0].parameters).sort(), ['appearance','idleTimeoutSec','pollPolling','query','route','scene','source','viewport'])
})

test('open tool validates normal string routes and refuses embedded query before Runner call', async () => {
  const calls = []
  const runner = { effectiveWorkspace: v => v, request: async (action,args) => { calls.push({action,args}); return {ok:true,observation:{seq:1}} }, stop: async () => {} }
  const open = createPreviewTools({config:{previewRunner:runner}}).tools[0]
  const normal = await open.execute({source:{kind:'inline',sources:{'main.mcl':'<view />'}},route:'/',viewport:{width:900,height:600}})
  assert.equal(normal.ok,true)
  assert.equal(calls.length,1)
  assert.equal(calls[0].arguments,undefined)
  assert.equal(calls[0].args.route,'/')
  const bad = await open.execute({source:{kind:'inline',sources:{'main.mcl':'<view />'}},route:'/plan?x=1'})
  assert.equal(bad.ok,false)
  assert.equal(bad.error.code,'INVALID_ARGS')
  assert.equal(calls.length,1)
})
test('invalid/expired preview ID never falls back to production or submits half an action', async () => {
  const calls = []
  const runner = fakeRunner((action,args) => { throw Object.assign(new Error('Preview expired; no production fallback'), { code:'PREVIEW_EXPIRED' }) })
  const bridge = createPreviewTools({ config: { previewRunner: runner } })
  const invoke = createCloudTools({ client: {}, preview: { previewRunner: runner }, previewBridge: bridge }).find(x=>x.name==='cloud_space_invoke')
  for (const args of [
    { previewId: 'pv_missing', method: '@ui.click', args: { target: 'ref_x' } },
    { previewId: 'pv_missing', method: 'save_task', args: {} },
  ]) {
    const r = await invoke.execute(args, {})
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'PREVIEW_EXPIRED')
    assert.equal(r.execution, 'local-preview')
    assert.equal(r.returnData, undefined)
  }
  assert.equal(runner.calls.length, 2) // preview runner only, never a cloud client call
  for (const args of [{previewId:' ',method:'save_task'},{previewId:'pv_ok',method:'mcs.save_task',kind:'ui'},{previewId:'pv_ok',method:'@click'},{previewId:'pv_ok',method:'@ui.click',args:'ref'},{previewId:'pv_ok',method:'@ui.click',kind:'magic'}]) {
    const before = runner.calls.length
    const r = await invoke.execute(args,{})
    assert.equal(r.ok, false) // local validation; no call issued
    assert.equal(runner.calls.length, before)
  }
})

test('@ui prefix decides local path even with auto/missing kind and forwards exact operation contract', async () => {
  const runner = fakeRunner((action,args) => ({ ok: true, previewId:args.previewId, method:args.method, kind:args.kind, delivered:true, execution:'local-preview', observation:{seq:2,text:'hi',screenshot:{artifactId:'ev_test',path:'/tmp/test.png',bytes:1,sha256:'0'.repeat(64),pixels:{width:390,height:720},viewport:{width:390,height:720},stable:true},runtime:{calls:[],localExecution:{executed:1,fallback:0}},structure:{nodes:[]}} }))
  const bridge = createPreviewTools({ config: { previewRunner: runner } })
  const r = await bridge.invokePreview({ previewId:'pv_1', method:'@ui.click', args:{target:'ref_a'}, idempotencyKey:'same' })
  assert.equal(r.ok,true)
  assert.deepEqual(runner.calls[0],{action:'invoke',args:{previewId:'pv_1',method:'@ui.click',kind:'ui',route:undefined,args:{target:'ref_a'},state:{},idempotencyKey:'same'}})
  assert.equal(r.observation.screenshot.path,'/tmp/test.png')
  assert.equal(r.exception,undefined)
  // Explicit mcs/page methods keep their namespace and are forwarded as direct runtime requests.
  await bridge.invokePreview({previewId:'pv_1',method:'save_task',args:{title:'A'},route:'/sub_pages/plan'})
  assert.equal(runner.calls[1].args.kind,'auto')
  // No automatic retry even if transport throws after dispatch.
  const noRetry = fakeRunner(() => { throw Object.assign(new Error('timed out'),{code:'SETTLE_TIMEOUT'}) })
  const tools = createPreviewTools({config:{previewRunner:noRetry}})
  const rr = await tools.invokePreview({previewId:'pv_1',method:'@ui.click',args:{target:'ref_a'},idempotencyKey:'once'})
  assert.equal(rr.ok,false); assert.equal(rr.error.code,'SETTLE_TIMEOUT'); assert.equal(noRetry.calls.length,1)
})

test('preview config defaults and bounds keep lease, quota and timeout checked', () => {
  const base = normalizeConfig({})
  assert.equal(base.previewIdleTimeoutSec, 1800)
  assert.equal(base.previewMaxActive, 1)
  assert.equal(base.previewToolTimeoutMs, 15000)
  assert.equal(base.previewSdkRoot, '')
  for (const bad of [{previewIdleTimeoutSec:59},{previewIdleTimeoutSec:3601},{previewMaxActive:0},{previewMaxActive:9},{previewToolTimeoutMs:100}]) assert.throws(()=>normalizeConfig(bad))
  const custom = normalizeConfig({previewIdleTimeoutSec:60,previewMaxActive:8,previewToolTimeoutMs:120000})
  assert.equal(custom.previewIdleTimeoutSec,60);assert.equal(custom.previewMaxActive,8);assert.equal(custom.previewToolTimeoutMs,120000)
})

test('workspace confinement rejects source outside configured root and safeMessage strips secrets/paths', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'mcl-preview-boundary-')))
  try {
    const child = join(root,'draft'); const r = new PreviewRunnerClient({python:'/bin/false',sdkRoot:'/fake',workspaceRoot:child})
    assert.equal(r.effectiveWorkspace(), child)
    assert.equal(r.effectiveWorkspace(child), child)
    // Existing dirs resolve to their real path, so check via normalized prefix.
    assert.throws(()=>r.effectiveWorkspace(join(root,'..')), err=>err.code==='INVALID_SOURCE')
    const msg = safeMessage('Error token=ghp_'+ 'a'.repeat(36) +' Authorization: Bearer secret_token_value /Users/Somebody/secret.txt https://user:pass@example.test/hook')
    assert(!msg.includes('ghp_') && !msg.includes('secret_token_value') && !msg.includes('/Users/') && !msg.includes('user:pass'))
    assert(msg.includes('[private-path]') && msg.includes('[redacted]'))
  } finally { rmSync(root,{recursive:true,force:true}) }
})

test('real preview tools round trip via stdio Runner is opt-in with local SDK/Python/Chromium', { skip: process.env.MCL_PREVIEW_E2E !== '1', timeout: 60000 }, async () => {
  // Run this optional contract test on a developer checkout:
  // MCL_PREVIEW_E2E=1 MCL_PREVIEW_BROWSER_NO_SANDBOX=1 MCL_PREVIEW_PYTHON=... MCL_PREVIEW_SDK_ROOT=... npm test
  const python=process.env.MCL_PREVIEW_PYTHON, sdk=process.env.MCL_PREVIEW_SDK_ROOT
  assert(python&&sdk,'set MCL_PREVIEW_PYTHON + MCL_PREVIEW_SDK_ROOT for the real tool round trip')
  const state=mkdtempSync(join(tmpdir(),'mcl-preview-node-'))
  const tools=createPreviewTools({config:{previewPython:python,previewSdkRoot:sdk,previewStateDir:join(state,'s'),previewDataDir:join(state,'d'),previewMaxActive:1,previewIdleTimeoutSec:60}})
  try {
    const op=await tools.tools.find(t=>t.name==='cloud_space_preview_open').execute({source:{kind:'inline',sources:{'main.mcl':SOURCE}},viewport:{width:900,height:600}})
    assert.equal(op.ok,true);assert.match(op.previewId,/^pv_[0-9a-f]+$/);assert.equal(op.execution,'local-preview')
    const {artifactId:shot,bytes,sha256}=op.observation.screenshot;assert.equal(shot.startsWith('ev_'),true)
    const args={previewId:op.previewId,method:'@ui.click',args:{target:{role:'button',name:'Click me'}},idempotencyKey:'node-once'}
    const first=await tools.invokePreview(args);assert.equal(first.ok,true);assert.equal(first.effect.changed,true);assert.match(first.observation.text,/1/);assert.equal(first.runtime.localExecution.executed,1)
    const again=await tools.invokePreview(args);assert.equal(again.idempotentReplay,true)
    const direct=await tools.invokePreview({previewId:op.previewId,method:'@ui.click',args:{target:{role:'button',name:'Click me'}}});assert.match(direct.observation.text,/2/)
    const g=await tools.tools.find(t=>t.name==='cloud_space_preview_get').execute({previewId:op.previewId,seq:first.seq});assert.equal(g.observation.seq,first.seq)
    const closed=await tools.tools.find(t=>t.name==='cloud_space_preview_close').execute({previewId:op.previewId});assert.equal(closed.ok,true);assert.equal(closed.alreadyClosed,false)
    const old=await tools.invokePreview({previewId:op.previewId,method:'@ui.click',args:{target:{role:'button',name:'Click me'}}});assert.equal(old.ok,false);assert.equal(old.error.code,'PREVIEW_EXPIRED')
    const retained=await tools.tools.find(t=>t.name==='cloud_space_preview_get').execute({previewId:op.previewId,artifactId:shot});assert.equal(retained.historyOnly,true);assert.equal(retained.artifact.sha256,sha256);assert.equal(retained.artifact.bytes,bytes)
  } finally { await tools.close();rmSync(state,{recursive:true,force:true}) }
})

test('bundled preview SDK is discoverable without cwd/monorepo env and uses its real SDK package', () => {
  const prevEnv = process.env.MCL_PREVIEW_SDK_ROOT
  delete process.env.MCL_PREVIEW_SDK_ROOT
  try {
    const root = discoverPreviewSdk()
    assert.equal(root, join(resolve('.'), 'preview', 'runtime', 'sdk'))
    assert.ok(existsSync(join(root, 'mcl_sdk', 'application', 'compiler', 'page_compiler.py')))
    assert.ok(existsSync(join(root, 'mcl_sdk', 'application', 'runtime', 'executor.py')))
    assert.ok(existsSync(join(resolve('.'), 'preview', 'runtime', 'vendor', 'websockets', 'sync', 'client.py')))
    assert.ok(existsSync(join(resolve('.'), 'preview', 'runtime', 'vendor', 'websockets', 'LICENSE')))
    assert.equal(discoverPreviewSdk(join(resolve('.'), 'preview', 'runtime', 'sdk')), join(resolve('.'), 'preview', 'runtime', 'sdk'))
  } finally { if (prevEnv !== undefined) process.env.MCL_PREVIEW_SDK_ROOT = prevEnv }
})
test('Python discovery prefers client-owned interpreter beside plugin resources, never a repo venv', () => {
  const root = join(resolve('.'), 'preview')
  const got = bundledPythonCandidates({}, '/nonexistent/node/bin/node', root)
  const owned = resolve(root, '..', '..', '..', 'backend', 'python', 'bin', 'python3')
  if (existsSync(owned)) assert.equal(got[0], owned)
  assert.ok(got.every(p => !p.includes('.venv-mesocosm')))
  // Developer override wins when a non-standard layout was explicitly chosen.
  const dev = new PreviewRunnerClient({ python: '/custom/python', sdkRoot: join(root, 'runtime', 'sdk') })
  assert.equal(dev.python, '/custom/python')
  assert.equal(dev.sdkRoot, join(root, 'runtime', 'sdk'))
})
