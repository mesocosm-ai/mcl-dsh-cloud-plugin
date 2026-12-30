import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'

import { CloudBridgeError } from '../host/errors.js'
import { createCloudHandler } from '../host/routes.js'
import { createSpaceContextPreStep } from '../host/space-reference.js'
import { SessionSpaceBindings } from '../host/session-bindings.js'
import {
  SPACE_CONTEXT_CLOSE,
  SPACE_CONTEXT_MAX_CHARS,
  SPACE_CONTEXT_OPEN,
  SpaceContextLedger,
  assembleSpaceContext,
  buildContextBlock,
  contextError,
  extractReferencesFromMessages,
  extractSpaceReferences,
  loadSpaceContext,
  resolveReference,
} from '../host/space-context.js'
import { createCloudTools } from '../host/tools.js'

const NOW = Date.UTC(2026, 11, 22, 1, 30)

function space(overrides = {}) {
  return { id: 'space-1', slug: 'alpha', name: 'Alpha cloud Space', description: 'A hosted Space.', status: 'active', role: 'owner', ...overrides }
}

function fakeClient({ spaces = [space()], files = new Map([['SPACE.md', '# Alpha\n\nAlpha body.\n']]) } = {}) {
  const manifestFiles = []
  const etags = new Map()
  let seq = 0
  for (const [path, content] of files) {
    seq += 1
    etags.set(path, `etag-${seq}`)
    manifestFiles.push({ path, size_bytes: Buffer.byteLength(content), content_type: 'text/markdown', is_binary: false, etag: `etag-${seq}`, updated_at: '2026-12-21T12:00:00Z' })
  }
  return {
    listSpaces: async () => ({ spaces }),
    listFiles: async () => ({ tree_etag: 'tree-1', files: manifestFiles }),
    readFileText: async (_id, path) => {
      if (!files.has(path)) throw Object.assign(new Error('No such file.'), { code: 'FILE_NOT_FOUND', status: 404 })
      return files.get(path)
    },
  }
}

test('extractSpaceReferences mirrors the composer userText rule', () => {
  const refs = extractSpaceReferences('look /cloud-space-space-1 and /cloud-space-abc_def-2')
  assert.deepEqual(refs.map(item => item.ref), ['space-1', 'abc_def-2'])
  assert.deepEqual(extractSpaceReferences('/cloud-space-'), [])
  assert.deepEqual(extractSpaceReferences('x/cloud-space-space-1'), [])
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'what is /cloud-space-space-1?' }] },
    { role: 'user', source: { kind: 'mcl-cloud-space' }, content: [{ type: 'text', text: '/cloud-space-space-2' }] },
  ]
  assert.deepEqual(extractReferencesFromMessages(messages).map(item => item.ref), ['space-1'])
})

test('extractReferencesFromMessages also reads a scheduled delivery, never its own block', () => {
  const messages = [
    { role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: '每天汇总 /cloud-space-space-1 的变化' }] },
    { role: 'user', source: { kind: 'mcl-cloud-space' }, content: [{ type: 'text', text: '/cloud-space-space-2' }] },
    { role: 'assistant', source: { kind: 'schedule' }, content: [{ type: 'text', text: '/cloud-space-space-3' }] },
  ]
  assert.deepEqual(extractReferencesFromMessages(messages).map(item => item.ref), ['space-1'])
})

test('resolveReference uses the same id / name / slug rules as the tools', async () => {
  const client = fakeClient({ spaces: [space(), space({ id: 'space-2', slug: 'beta', name: 'Beta' })] })
  assert.equal((await resolveReference({ client }, 'space-1')).id, 'space-1')
  assert.equal((await resolveReference({ client }, 'ALPHA')).id, 'space-1')
  assert.equal((await resolveReference({ client }, 'beta')).id, 'space-2')
  await assert.rejects(() => resolveReference({ client }, 'missing'), error => error.code === 'SPACE_NOT_FOUND')
  const ambiguous = fakeClient({ spaces: [space({ id: 'a', name: 'Same' }), space({ id: 'b', name: 'same' })] })
  await assert.rejects(() => resolveReference({ client: ambiguous }, 'same'), error => error.code === 'SPACE_AMBIGUOUS')
})

test('loadSpaceContext reads the manifest etag and the exact text, or reports no SPACE.md', async () => {
  const client = fakeClient()
  const loaded = await loadSpaceContext({ client }, 'space-1')
  assert.equal(loaded.exists, true)
  assert.equal(loaded.content, '# Alpha\n\nAlpha body.\n')
  assert.equal(loaded.etag, 'etag-1')
  assert.equal(loaded.updatedAt, '2026-12-21T12:00:00Z')

  const missing = fakeClient({ files: new Map([['main.mcl', '<view />']]) })
  assert.equal((await loadSpaceContext({ client: missing }, 'space-1')).exists, false)
})

test('buildContextBlock keeps the contract header and the verbatim source when it fits', () => {
  const md = '# Alpha\n\nAlpha body.\n'
  const block = buildContextBlock(space(), md, { host: 'DSH', etag: 'etag-1', now: NOW })
  assert.ok(block.startsWith(`${SPACE_CONTEXT_OPEN}\nspace: Alpha cloud Space (slug alpha, id space-1)\n`))
  assert.match(block, /source: SPACE\.md @ etag etag-1 \(2026-12-22 01:30 UTC\)/)
  assert.match(block, /^host: DSH$/m)
  assert.match(block, /^bound: 本会话引用的是 Alpha cloud Space$/m)
  assert.ok(block.includes(`---\n${md}`), 'the original SPACE.md must be injected verbatim')
  assert.ok(block.includes('SPACE.md 完整，未截断'))
  assert.ok(block.endsWith(SPACE_CONTEXT_CLOSE))
})

test('buildContextBlock stays within 8k chars and keeps frontmatter, outline and leading paragraphs', () => {
  const paragraphs = Array.from({ length: 400 }, (_, index) => `Paragraph ${index} ${'x'.repeat(120)}`)
  const md = `---\nname: Big Space\ndescription: A big Space for the budget test\n---\n# Big Space\n\n## First section\n\n${paragraphs.join('\n\n')}\n\n## Last section\n\nTHE-END-MARKER`
  const block = buildContextBlock(space({ name: 'Big Space' }), md, { host: 'DSH', etag: 'etag-big', now: NOW })
  assert.ok(block.length <= SPACE_CONTEXT_MAX_CHARS, `block is ${block.length} chars`)
  assert.ok(block.includes('name: Big Space'))
  assert.ok(block.includes('【SPACE.md 标题骨架】'))
  assert.ok(block.includes('- ## First section'))
  assert.ok(block.includes('【SPACE.md 正文开头】'))
  assert.ok(block.includes('Paragraph 0'))
  assert.ok(block.includes('已截断：完整内容用 `cloud_space_inspect` 读 `SPACE.md`'))
  assert.equal(block.includes('THE-END-MARKER'), false)
  assert.ok(block.endsWith(SPACE_CONTEXT_CLOSE))
})

test('a missing SPACE.md is explicit and still bound', () => {
  const block = buildContextBlock(space(), null, { host: 'DSH', etag: '', now: NOW })
  assert.ok(block.includes('该 Space 没有 SPACE.md'))
  assert.match(block, /^source: SPACE\.md \(missing\)$/m)
  assert.match(block, /^bound: 本会话引用的是 Alpha cloud Space$/m)
})

test('contextError maps the four readable failure families without secrets', () => {
  assert.equal(contextError({ code: 'AUTH_REQUIRED', status: 401 }, 'alpha').code, 'AUTH_REQUIRED')
  assert.match(contextError({ code: 'SPACE_NOT_FOUND' }, 'alpha').message, /找不到云 Space/)
  assert.match(contextError({ code: 'SPACE_AMBIGUOUS' }, 'alpha').message, /多个云 Space/)
  assert.equal(contextError({ code: 'INSUFFICIENT_ROLE', status: 403 }, 'alpha').code, 'FORBIDDEN')
  assert.match(contextError({ status: 403 }, 'alpha').message, /没有权限/)
  const scrubbed = contextError({ code: 'BOOM', message: 'Bearer abcdefghijklmnop failed' }, 'alpha')
  assert.equal(scrubbed.message.includes('abcdefghijklmnop'), false)
})

test('assembleSpaceContext injects in order, caps at three, and keeps the last binding', async () => {
  const spaces = [1, 2, 3, 4].map(index => space({ id: `s${index}`, slug: `s${index}`, name: `Space ${index}` }))
  const client = fakeClient({
    spaces,
    files: new Map([['SPACE.md', '# Test\n']]),
  })
  const result = await assembleSpaceContext({
    client,
    selectors: ['s1', 's2', 's3', 's4'],
    previous: new Map(),
    host: 'DSH',
    now: NOW,
  })
  assert.equal(result.bindSpaceId, 's3')
  assert.deepEqual(result.injected, ['s1', 's2', 's3'])
  assert.equal(result.text.split(SPACE_CONTEXT_OPEN).length - 1, 4)
  assert.match(result.text, /SPACE_REFERENCE_LIMIT/)
  assert.equal(result.text.includes('id s4)'), false)
  assert.equal(result.errors.length, 0)
})

test('assembleSpaceContext dedupes while the reference stays active and re-injects on etag change or after removal', async () => {
  let content = '# Alpha\n\nv1\n'
  const client = fakeClient({ files: new Map([['SPACE.md', content]]) })
  // Fake listFiles is bound to the original map; rewrite the etag per version.
  let etag = 'etag-1'
  const dynamic = {
    listSpaces: client.listSpaces,
    listFiles: async () => ({ tree_etag: 't', files: [{ path: 'SPACE.md', is_binary: false, etag, updated_at: '2026-12-21T12:00:00Z' }] }),
    readFileText: async () => content,
  }

  const first = await assembleSpaceContext({ client: dynamic, selectors: ['alpha'], previous: new Map(), now: NOW })
  assert.equal(first.injected.length, 1)
  assert.equal(first.active.get('space-1'), 'etag-1')

  const second = await assembleSpaceContext({ client: dynamic, selectors: ['alpha'], previous: first.active, now: NOW })
  assert.equal(second.text, '')
  assert.equal(second.injected.length, 0)
  assert.equal(second.active.get('space-1'), 'etag-1')

  etag = 'etag-2'
  content = '# Alpha\n\nv2\n'
  const third = await assembleSpaceContext({ client: dynamic, selectors: ['alpha'], previous: second.active, now: NOW })
  assert.equal(third.injected.length, 1)
  assert.ok(third.text.includes('etag-2'))
  assert.equal(third.active.get('space-1'), 'etag-2')

  // Remove the chip: the host commits an empty active map (see pre-step test).
  const fourth = await assembleSpaceContext({ client: dynamic, selectors: ['alpha'], previous: new Map(), now: NOW })
  assert.equal(fourth.injected.length, 1, 'a re-reference after removal injects again')
})

test('assembleSpaceContext reports failures and does not inject partial content', async () => {
  const client = fakeClient({ spaces: [space({ id: 'ok', name: 'OK' })] })
  const result = await assembleSpaceContext({
    client,
    selectors: ['missing', 'ok'],
    previous: new Map(),
    host: 'DSH',
    now: NOW,
  })
  assert.match(result.text, /error: SPACE_NOT_FOUND/)
  const failedBlock = result.text.slice(0, result.text.indexOf(SPACE_CONTEXT_CLOSE))
  assert.equal(failedBlock.includes('Alpha body.'), false, 'the failed reference has no partial content')
  assert.equal(result.bindSpaceId, 'ok')
  assert.equal(result.errors[0].code, 'SPACE_NOT_FOUND')
  assert.ok(result.active.has('ok'))
})

test('assembleSpaceContext injects the missing SPACE.md explanation and still binds', async () => {
  const client = fakeClient({ files: new Map([['main.mcl', '<view />']]) })
  const result = await assembleSpaceContext({ client, selectors: ['alpha'], previous: new Map(), now: NOW })
  assert.ok(result.text.includes('该 Space 没有 SPACE.md'))
  assert.equal(result.bindSpaceId, 'space-1')
  assert.equal(result.active.get('space-1'), '')
})

test('SpaceContextLedger keeps one active map per session', () => {
  const ledger = new SpaceContextLedger()
  ledger.commit('s', new Map([['a', 'e1']]))
  assert.equal(ledger.snapshot('s').get('a'), 'e1')
  ledger.commit('s', new Map())
  assert.equal(ledger.snapshot('s').size, 0)
  assert.equal(ledger.snapshot('other').size, 0)
})

function userMessage(text) {
  return { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

test('pre-step injects one durable context message, binds the session and dedupes the next step', async () => {
  const client = fakeClient()
  const bindings = new SessionSpaceBindings()
  const ledger = new SpaceContextLedger()
  const handler = createSpaceContextPreStep({
    client,
    bindings,
    ledger,
    now: () => NOW,
    makeMessage: (text, meta) => ({ id: 'ctx-1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'mcl-cloud-space', form: 'notice', summary: 'Mesocosm Cloud Space context', ...meta } }),
  })
  const payload = { agent: { id: 'session-1' }, turn: 1, step: 1, signal: { aborted: false } }
  const first = await handler(payload, async () => ({ kind: 'enter', messages: [userMessage('what is /cloud-space-space-1?')] }))
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[1].source.kind, 'mcl-cloud-space')
  assert.ok(first.messages[1].content[0].text.includes('Alpha body.'))
  assert.equal(bindings.resolve('session-1'), 'space-1')

  // A tool step claims no new user message: nothing is re-injected.
  const step2 = await handler({ ...payload, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(step2.messages, [])

  // The same chip in the next user message: active + same etag → no block.
  const second = await handler(payload, async () => ({ kind: 'enter', messages: [userMessage('/cloud-space-space-1 again')] }))
  assert.equal(second.messages.length, 1)

  // Removing the chip clears the ledger; a later reference injects again.
  await handler(payload, async () => ({ kind: 'enter', messages: [userMessage('no chip now')] }))
  const third = await handler(payload, async () => ({ kind: 'enter', messages: [userMessage('/cloud-space-space-1 back')] }))
  assert.equal(third.messages.length, 2)
})

test('pre-step resolves /cloud-space by name and binds the most recently referenced Space', async () => {
  const client = fakeClient({ spaces: [space(), space({ id: 'space-2', slug: 'beta', name: 'Beta' })] })
  const bindings = new SessionSpaceBindings()
  const handler = createSpaceContextPreStep({
    client,
    bindings,
    now: () => NOW,
    makeMessage: (text, meta) => ({ id: 'ctx', role: 'user', content: [{ type: 'text', text }], source: { kind: 'mcl-cloud-space', ...meta } }),
  })
  const result = await handler({ agent: { id: 's' }, signal: { aborted: false } }, async () => ({
    kind: 'enter',
    messages: [userMessage('/cloud-space-alpha and /cloud-space-beta')],
  }))
  assert.equal(result.messages.length, 2)
  assert.ok(result.messages[1].content[0].text.includes('space: Alpha cloud Space'))
  assert.ok(result.messages[1].content[0].text.includes('space: Beta (slug beta, id space-2)'))
  assert.ok(result.messages[1].content[0].text.includes('bound: 本会话引用的是 Beta'))
  assert.equal(result.messages[1].content[0].text.includes('bound: 本会话引用的是 Alpha'), false)
  assert.equal(bindings.resolve('s'), 'space-2')
})

test('pre-step leaves a rejected decision untouched', async () => {
  const handler = createSpaceContextPreStep({
    client: fakeClient(),
    bindings: new SessionSpaceBindings(),
    makeMessage: () => { throw new Error('should not be called') },
  })
  const decision = { kind: 'reject' }
  assert.equal(await handler({ agent: { id: 's' }, signal: { aborted: false } }, async () => decision), decision)
})

test('tools.js defaultSpaceFor is called even when the host supplies no session id', async () => {
  const client = fakeClient()
  let calledWith
  const tools = createCloudTools({
    client,
    defaultSpaceFor: async (sessionId) => {
      calledWith = sessionId
      return 'space-1'
    },
  })
  const list = tools.find(tool => tool.name === 'cloud_space_inspect')
  const result = await list.execute({ action: 'read', path: 'SPACE.md' }, {})
  assert.equal(calledWith, '')
  assert.equal(result.ok, true)
  assert.match(result.content, /# Alpha/)
})

async function withRoute(client, run) {
  const handler = createCloudHandler({
    client,
    tokens: { read: async () => null },
    config: { apiBase: 'http://127.0.0.1:1', clientVersion: 'test' },
    resolveWebOrigin: () => 'http://localhost',
  })
  const server = createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

test('POST /api/cloud-space/context/space returns the assembled block and Space summary', async () => {
  const client = fakeClient()
  await withRoute(client, async (base) => {
    const response = await fetch(`${base}/api/cloud-space/context/space`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: 'alpha' }),
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.ok(payload.block.startsWith(SPACE_CONTEXT_OPEN))
    assert.equal(payload.etag, 'etag-1')
    assert.equal(payload.exists, true)
    assert.equal(payload.space.id, 'space-1')
    assert.equal(payload.space.slug, 'alpha')

    const noFile = await fetch(`${base}/api/cloud-space/context/space`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: 'space-1' }),
    })
    assert.equal(noFile.status, 200)
    assert.equal((await noFile.json()).exists, true)

    const missing = await fetch(`${base}/api/cloud-space/context/space`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: 'nope' }),
    })
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).code, 'SPACE_NOT_FOUND')

    const bad = await fetch(`${base}/api/cloud-space/context/space`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(bad.status, 400)

    const wrongMethod = await fetch(`${base}/api/cloud-space/context/space`)
    assert.equal(wrongMethod.status, 405)
  })
})

test('POST /api/cloud-space/context/space maps auth and permission failures to readable codes', async () => {
  const auth = { listSpaces: async () => { throw new CloudBridgeError('AUTH_REQUIRED', 'Sign in.', { status: 401 }) } }
  await withRoute(auth, async (base) => {
    const response = await fetch(`${base}/api/cloud-space/context/space`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: 'alpha' }),
    })
    assert.equal(response.status, 401)
    const payload = await response.json()
    assert.equal(payload.code, 'AUTH_REQUIRED')
    assert.match(payload.message, /未登录 Mesocosm/)
  })

  const forbidden = { listSpaces: async () => { throw new CloudBridgeError('INSUFFICIENT_ROLE', 'Nope.', { status: 403 }) } }
  await withRoute(forbidden, async (base) => {
    const response = await fetch(`${base}/api/cloud-space/context/space`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: 'alpha' }),
    })
    assert.equal(response.status, 403)
    const payload = await response.json()
    assert.equal(payload.code, 'FORBIDDEN')
    assert.match(payload.message, /没有权限/)
  })
})

test('space-context.js stays pure: no network client and no filesystem access', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../host/space-context.js', import.meta.url), 'utf8')
  assert.equal(/from 'node:/.test(source), false, 'the shared module must stay pure')
  assert.equal(/\bfetch\s*\(/.test(source), false, 'the shared module must not call fetch')
  assert.equal(/\bwriteFile|\breadFile\s*\(/.test(source), false, 'the shared module must not read/write files')
  assert.equal(/\b(abs|bearer|token)\b/i.test(source.split('*/')[1] ?? ''), false)
})

test('the built client bundle carries the signed-out / entry hint', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('先登录 Mesocosm'))
  assert.ok(source.includes("error?.status === 401 || error?.code === 'AUTH_REQUIRED'"))
  assert.ok(source.includes('openCloudSpaceTab(sidebarRight, null)'))
})

test('pre-step injects Space context for a scheduled delivery', async () => {
  const client = fakeClient()
  const bindings = new SessionSpaceBindings()
  const handler = createSpaceContextPreStep({
    client,
    bindings,
    now: () => NOW,
    makeMessage: (text, meta) => ({ id: 'ctx', role: 'user', content: [{ type: 'text', text }], source: { kind: 'mcl-cloud-space', ...meta } }),
  })
  const payload = { agent: { id: 'session-scheduled' }, signal: { aborted: false } }
  const scheduled = {
    id: 'm-schedule',
    role: 'user',
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: '每天汇总 /cloud-space-space-1 的变化' }],
  }
  const result = await handler(payload, async () => ({ kind: 'enter', messages: [scheduled] }))
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[1].source.kind, 'mcl-cloud-space')
  assert.ok(result.messages[1].content[0].text.includes('Alpha body.'))
  assert.equal(bindings.resolve('session-scheduled'), 'space-1')
})
