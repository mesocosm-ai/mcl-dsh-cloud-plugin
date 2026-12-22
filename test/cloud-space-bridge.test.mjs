import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'

import { CloudBridgeError } from '../host/errors.js'
import { createCloudHandler } from '../host/routes.js'

async function withBridge(client, run) {
  const handler = createCloudHandler({
    client,
    tokens: { read: async () => null },
    config: { apiBase: 'https://api.mesocosm.im/api/cloud/v1', clientVersion: 'test' },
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
        { id: 'tpl-1', name: 'Research', description: 'Start research.' },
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
      templates: [{ id: 'tpl-1', name: 'Research', description: 'Start research.' }],
    })
  })
})
