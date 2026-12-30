import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'

import { CloudBridgeError } from '../host/errors.js'
import { CloudClient } from '../host/cloud-client.js'
import { createCloudHandler } from '../host/routes.js'

async function withBridge(client, run, config = {}) {
  const handler = createCloudHandler({
    client,
    tokens: { read: async () => null },
    config: { apiBase: 'https://api.mesocosm.im/api/cloud/v1', clientVersion: 'test', ...config },
    resolveWebOrigin: () => 'https://www.mesocosm.im',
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

test('GET spaces preserves server entitlement limits and downgrade notice', async () => {
  const responsePayload = {
    spaces: [{ id: 'space-1', name: 'Alpha', storage_bytes: 10 }],
    limits: { tier: 'plus', tier_label: 'Plus', max_spaces: 10, max_storage_bytes: 1024 },
    entitlement_notice: { code: 'SPACE_PLAN_DOWNGRADE', message: 'One Space is read-only.' },
  }
  await withBridge({ listSpaces: async () => responsePayload }, async base => {
    const response = await fetch(`${base}/api/cloud-space/spaces`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), responsePayload)
  })
})

test('POST spaces validates input and forwards one idempotency key', async () => {
  let received
  const client = {
    createSpace: async (input, key) => {
      received = { input, key }
      return { id: 'space-new', name: input.name, status: 'active' }
    },
  }
  await withBridge(client, async base => {
    const response = await fetch(`${base}/api/cloud-space/spaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'create-1' },
      body: JSON.stringify({ name: '  Project  ', description: 'A cloud project', templateId: 'tpl-1' }),
    })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { id: 'space-new', name: 'Project', status: 'active' })
    assert.deepEqual(received, {
      input: { name: 'Project', description: 'A cloud project', templateId: 'tpl-1' },
      key: 'create-1',
    })

    const invalid = await fetch(`${base}/api/cloud-space/spaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', files: { 'main.mcl': '<view />' } }),
    })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).code, 'INVALID_BODY')
  })
})

test('POST spaces preserves structured quota details for the UI', async () => {
  const client = {
    createSpace: async () => {
      throw new CloudBridgeError('QUOTA_EXHAUSTED', 'Quota reached.', {
        status: 409,
        details: {
          limit: 1,
          used: 1,
          tier: 'free',
          upgrade: { kind: 'space_subscription', action: 'purchase_space_subscription' },
        },
      })
    },
  }
  await withBridge(client, async base => {
    const response = await fetch(`${base}/api/cloud-space/spaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'create-at-limit' },
      body: JSON.stringify({ name: 'Second Space' }),
    })
    assert.equal(response.status, 409)
    const payload = await response.json()
    assert.equal(payload.code, 'QUOTA_EXHAUSTED')
    assert.deepEqual(payload.details, {
      limit: 1,
      used: 1,
      tier: 'free',
      upgrade: { kind: 'space_subscription', action: 'purchase_space_subscription' },
    })
  })
})

test('GET space templates selects locale and returns a safe compact catalog', async () => {
  let requestedLocale = ''
  const client = {
    listSpaceTemplates: async locale => {
      requestedLocale = locale
      return [
        {
          id: 'tpl-1',
          name: 'Research',
          description: 'Start research.',
          screenshot_urls: ['https://cdn.example.test/research.png', 'https://cdn.example.test/second.png'],
        },
        {
          id: 'tpl-2',
          name: 'Unsafe preview',
          screenshot_urls: ['javascript:alert(1)', '/relative/preview.png', 'https://cdn.example.test/safe.png'],
        },
        { id: 'tpl-3', name: 'No preview' },
        { id: 'malformed', description: 'Name missing.' },
        'not-a-template',
      ]
    },
  }
  await withBridge(client, async base => {
    const response = await fetch(`${base}/api/cloud-space/space-templates?locale=zh-CN`)
    assert.equal(response.status, 200)
    assert.equal(requestedLocale, 'zh-CN')
    assert.deepEqual(await response.json(), {
      templates: [
        {
          id: 'tpl-1',
          slug: '',
          name: 'Research',
          description: 'Start research.',
          overview: '',
          previewUrl: 'https://cdn.example.test/research.png',
          screenshots: [
            'https://cdn.example.test/research.png',
            'https://cdn.example.test/second.png',
          ],
          category: '',
          version: '',
          creator: '',
          updatedAt: '',
          skillCount: 0,
          mcpCount: 0,
          hasBackend: false,
        },
        {
          id: 'tpl-2',
          slug: '',
          name: 'Unsafe preview',
          description: '',
          overview: '',
          previewUrl: 'https://cdn.example.test/safe.png',
          screenshots: ['https://cdn.example.test/safe.png'],
          category: '',
          version: '',
          creator: '',
          updatedAt: '',
          skillCount: 0,
          mcpCount: 0,
          hasBackend: false,
        },
        {
          id: 'tpl-3',
          slug: '',
          name: 'No preview',
          description: '',
          overview: '',
          previewUrl: '',
          screenshots: [],
          category: '',
          version: '',
          creator: '',
          updatedAt: '',
          skillCount: 0,
          mcpCount: 0,
          hasBackend: false,
        },
      ],
    })
  })
})

test('GET space templates/:slug/detail forwards the public detail rows', async () => {
  let received
  const client = {
    getSpaceTemplate: async (slug, locale) => {
      received = { slug, locale }
      return {
        id: 'tpl-1',
        public_slug: 'dev-workspace',
        name: 'Dev Workspace',
        description: 'One page for the whole project.',
        overview: '## What it does\n\n- Project map',
        category: 'research',
        version: '1.2',
        creator_name: 'Mesocosm',
        screenshot_urls: ['https://cdn.example.test/dev.png'],
        skill_count: 2,
        mcp_count: 1,
        skills: [
          { name: 'project-map', description: 'Map the repo.', source: 'builtin' },
          { name: 'research', description: '', source: 'market' },
        ],
        mcps: [
          { server_name: 'search', purpose: 'Web search', required: true },
        ],
      }
    },
  }
  await withBridge(client, async base => {
    const response = await fetch(`${base}/api/cloud-space/space-templates/dev-workspace/detail?locale=zh-CN`)
    assert.equal(response.status, 200)
    assert.deepEqual(received, { slug: 'dev-workspace', locale: 'zh-CN' })
    const payload = await response.json()
    assert.equal(payload.template.name, 'Dev Workspace')
    assert.equal(payload.template.slug, 'dev-workspace')
    assert.equal(payload.template.skillCount, 2)
    assert.equal(payload.template.overview.startsWith('## What it does'), true)
    assert.deepEqual(payload.template.skills, [
      { name: 'project-map', description: 'Map the repo.', source: 'builtin' },
      { name: 'research', description: '', source: 'market' },
    ])
    assert.deepEqual(payload.template.mcps, [
      { serverName: 'search', purpose: 'Web search', required: true },
    ])

    const wrongMethod = await fetch(`${base}/api/cloud-space/space-templates/dev-workspace/detail`, {
      method: 'POST',
    })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'GET')
  })
})

test('CloudClient create uses Host credentials, forwards its idempotency key, and never retries uncertain writes', async () => {
  const calls = []
  const client = new CloudClient({
    apiBase: 'https://api.example.test/api/cloud/v1',
    clientVersion: 'test-client',
    timeoutMs: 1_000,
    tokens: {
      read: async () => ({ accessToken: 'unused-session-token' }),
      accessToken: async () => 'host-owned-token',
    },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ id: 'space-created', name: 'Research' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  const created = await client.createSpace({ name: 'Research', templateId: 'tpl-1' }, 'create-once')
  assert.equal(created.id, 'space-created')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.example.test/api/cloud/v1/spaces')
  assert.equal(calls[0].init.headers.authorization, 'Bearer host-owned-token')
  assert.equal(calls[0].init.headers['idempotency-key'], 'create-once')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    name: 'Research',
    description: '',
    slug: '',
    runtime_mode: 'compat',
    files: {},
    data: {},
    template_id: 'tpl-1',
  })

  let attempts = 0
  const uncertainClient = new CloudClient({
    apiBase: 'https://api.example.test/api/cloud/v1',
    clientVersion: 'test-client',
    timeoutMs: 1_000,
    tokens: {
      read: async () => ({ accessToken: 'unused-session-token' }),
      accessToken: async () => 'host-owned-token',
    },
    fetchImpl: async () => {
      attempts += 1
      const error = new Error('timed out')
      error.name = 'TimeoutError'
      throw error
    },
  })
  await assert.rejects(
    uncertainClient.createSpace({ name: 'Ambiguous' }, 'create-ambiguous'),
    error => error.code === 'UPSTREAM_TIMEOUT' && error.details?.outcome === 'unknown',
  )
  assert.equal(attempts, 1)
})

test('CloudClient loads the public published-template catalog without a template scope', async () => {
  let request
  const client = new CloudClient({
    apiBase: 'https://api.example.test/api/cloud/v1',
    clientVersion: 'test-client',
    timeoutMs: 1_000,
    tokens: {
      read: async () => ({ accessToken: 'host-token' }),
      accessToken: async () => 'host-token',
    },
    fetchImpl: async (url, init) => {
      request = { url: String(url), init }
      return new Response(JSON.stringify([
        { id: 'published-template-id', public_slug: 'research-starter', name: 'Research starter', description: 'Ready to research.' },
      ]), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })

  const templates = await client.listSpaceTemplates('zh-CN')
  assert.equal(request.url, 'https://api.example.test/api/cloud/v1/space-templates/public?locale=zh-CN')
  assert.equal(request.init.headers.authorization, undefined)
  assert.equal(templates[0].id, 'published-template-id')
  assert.equal(templates[0].public_slug, 'research-starter')
})

test('PATCH spaces/:id forwards a trimmed rename and never clears the description', async () => {
  let received
  const client = {
    updateSpace: async (spaceId, patch) => {
      received = { spaceId, patch }
      return { space: { id: spaceId, name: patch.name, description: 'kept' } }
    },
  }
  await withBridge(client, async base => {
    const response = await fetch(`${base}/api/cloud-space/spaces/space-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  Renamed  ' }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(received, { spaceId: 'space-1', patch: { name: 'Renamed' } })

    const empty = await fetch(`${base}/api/cloud-space/spaces/space-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(empty.status, 400)
    assert.equal((await empty.json()).code, 'INVALID_BODY')

    const extra = await fetch(`${base}/api/cloud-space/spaces/space-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', runtime_mode: 'strict' }),
    })
    assert.equal(extra.status, 400)

    const blank = await fetch(`${base}/api/cloud-space/spaces/space-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    })
    assert.equal(blank.status, 400)
  })
})

test('POST spaces/:id/save-as-template forwards the admin template metadata', async () => {
  let received
  const client = {
    saveSpaceAsTemplate: async (spaceId, body) => {
      received = { spaceId, body }
      return { template: { id: 'tpl-1', name: body.translations['en-US'].name } }
    },
  }
  await withBridge(client, async base => {
    const body = {
      translations: {
        'en-US': { name: 'Research starter', description: 'Start here' },
        'zh-CN': { name: '调研起步', description: '从这里开始' },
      },
      category: 'research',
      displayVersion: '1.0',
      publicSlug: 'research-starter',
      screenshotUrls: ['https://cdn.example.test/a.png'],
      mcpOverrides: [{ server_name: 'search', purpose: 'Web search' }],
      isEnabled: true,
      changeSummary: 'From the client',
      includeData: true,
    }
    const response = await fetch(`${base}/api/cloud-space/spaces/space-1/save-as-template`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { template: { id: 'tpl-1', name: 'Research starter' } })
    assert.deepEqual(received, { spaceId: 'space-1', body })

    const unsupported = await fetch(`${base}/api/cloud-space/spaces/space-1/save-as-template`)
    assert.equal(unsupported.status, 405)
    assert.match(unsupported.headers.get('allow') || '', /POST/)
  })
})

test('POST space-templates/images forwards a raw multipart upload', async () => {
  let received
  const client = {
    uploadTemplateImage: async (rawBody, contentType) => {
      received = { rawBody, contentType }
      return { url: 'https://cdn.example.test/template.png' }
    },
  }
  await withBridge(client, async base => {
    const form = new FormData()
    form.append('file', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'shot.png')
    const response = await fetch(`${base}/api/cloud-space/space-templates/images`, {
      method: 'POST',
      body: form,
    })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { url: 'https://cdn.example.test/template.png' })
    assert.ok(Buffer.isBuffer(received.rawBody))
    assert.match(received.contentType, /^multipart\/form-data;\s*boundary=/i)
    assert.ok(received.rawBody.includes(Buffer.from('name="file"')))

    const wrongType = await fetch(`${base}/api/cloud-space/space-templates/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(wrongType.status, 400)
    assert.equal((await wrongType.json()).code, 'INVALID_BODY')
  })
})

test('DELETE spaces/:id forwards a soft delete', async () => {
  let received
  const client = {
    deleteSpace: async (spaceId) => {
      received = spaceId
      return { space: { id: spaceId, status: 'deleted' }, purge_after: '2027-01-25T00:00:00Z' }
    },
  }
  await withBridge(client, async base => {
    const response = await fetch(`${base}/api/cloud-space/spaces/space-1`, { method: 'DELETE' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      space: { id: 'space-1', status: 'deleted' },
      purge_after: '2027-01-25T00:00:00Z',
    })
    assert.equal(received, 'space-1')

    const unsupported = await fetch(`${base}/api/cloud-space/spaces/space-1`, { method: 'PUT' })
    assert.equal(unsupported.status, 405)
    assert.match(unsupported.headers.get('allow') || '', /GET, PATCH, DELETE/)
  })
})

test('GET capabilities exposes the Host upload switch', async () => {
  await withBridge({}, async base => {
    const enabled = await fetch(`${base}/api/cloud-space/capabilities`)
    assert.equal(enabled.status, 200)
    assert.deepEqual(await enabled.json(), {
      file_upload: true,
      max_upload_bytes: 50 * 1024 * 1024,
    })
  })
  await withBridge({}, async base => {
    const disabled = await fetch(`${base}/api/cloud-space/capabilities`)
    assert.equal((await disabled.json()).file_upload, false)
  }, { fileUpload: false })
})

test('POST files/upload writes bytes and returns a durable descriptor', async () => {
  const writes = []
  const client = {
    apiBase: 'https://api.mesocosm.im/api/cloud/v1',
    writeBytes: async (spaceId, path, body, contentType) => {
      writes.push({ spaceId, path, body: Buffer.from(body), contentType })
      return { file: { path } }
    },
    signFile: async (spaceId, path, ttlSeconds) => ({
      path,
      url: null,
      token: 'tok-1',
      account_id: 'acct-1',
      expires_at: '2026-12-29T10:00:00',
      ttl_seconds: ttlSeconds,
    }),
  }
  await withBridge(client, async base => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const response = await fetch(
      `${base}/api/cloud-space/spaces/space-1/files/upload?filename=${encodeURIComponent('相册 01.png')}`,
      { method: 'POST', headers: { 'content-type': 'image/png' }, body: image },
    )
    assert.equal(response.status, 201)
    const payload = await response.json()
    assert.equal(payload.file.file_name, '相册 01.png')
    assert.equal(payload.file.file_size, image.length)
    assert.equal(payload.file.file_type, 'image/png')
    assert.match(payload.file.storage_path, /^assets\/uploads\/\d{6}\/[0-9a-f-]{36}\.png$/)
    assert.equal(payload.file.file_path, payload.file.storage_path)
    // Local blob stores have no presigned URL: the bridge composes the API one.
    assert.match(payload.file.url, /\/spaces\/space-1\/files\/download\?/)
    assert.match(payload.file.url, /token=tok-1/)
    assert.match(payload.file.url, /account_id=acct-1/)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].spaceId, 'space-1')
    assert.equal(writes[0].contentType, 'image/png')
    assert.deepEqual(writes[0].body, image)
  })
})

test('POST files/upload rejects non-images and disables cleanly', async () => {
  const client = { writeBytes: async () => { throw new Error('must not write') } }
  await withBridge(client, async base => {
    const svg = await fetch(
      `${base}/api/cloud-space/spaces/space-1/files/upload?filename=note.svg`,
      { method: 'POST', headers: { 'content-type': 'image/svg+xml' }, body: '<svg/>' },
    )
    assert.equal(svg.status, 415)
    assert.equal((await svg.json()).code, 'UNSUPPORTED_FILE_TYPE')

    const traversal = await fetch(
      `${base}/api/cloud-space/spaces/space-1/files/upload?filename=${encodeURIComponent('../../x.txt')}`,
      { method: 'POST', body: 'hello' },
    )
    assert.equal(traversal.status, 415)
  })
  await withBridge(client, async base => {
    const disabled = await fetch(
      `${base}/api/cloud-space/spaces/space-1/files/upload?filename=a.png`,
      { method: 'POST', body: 'x' },
    )
    assert.equal(disabled.status, 403)
    assert.equal((await disabled.json()).code, 'FILE_UPLOAD_DISABLED')
  }, { fileUpload: false })
})
