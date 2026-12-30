/**
 * One cloud Agent client row belongs to one DSH home.
 *
 * A copied ~/.dsh (embedded runtime, restored backup, second machine with a
 * copied profile) used to share `client_id` + secret, so both processes polled
 * the same claim queue and either could run a turn. The plugin now persists an
 * `instanceId` per home, sends it on every worker call, and answers
 * AGENT_CLIENT_INSTANCE_CONFLICT by registering a fresh client id.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { AGENT_CLIENT_RECORD_KEY, AgentClientPresence } from '../host/agent-client.js'
import { CloudClient } from '../host/cloud-client.js'
import { normalizeConfig } from '../host/config.js'

function memoryCredentials(record = null) {
  const store = { record }
  return {
    store,
    async readRecord(key) {
      assert.equal(key, AGENT_CLIENT_RECORD_KEY)
      return store.record
    },
    async modifyRecord(key, updater) {
      assert.equal(key, AGENT_CLIENT_RECORD_KEY)
      store.record = await updater(store.record)
      return store.record
    },
  }
}

function presenceWith(credentials, client) {
  const presence = new AgentClientPresence({
    client,
    tokens: {
      credentials,
      read: async () => ({ accessToken: 'test-token' }),
      accessToken: async () => 'test-token',
    },
    config: normalizeConfig({}),
  })
  presence.agentContext = {}
  presence.agentsAvailable = true
  return presence
}

function conflictError() {
  const error = new Error('This DSH client id is already bound to another Host instance.')
  error.code = 'AGENT_CLIENT_INSTANCE_CONFLICT'
  error.status = 409
  return error
}

test('a new home persists an instance id and sends it on registration', async () => {
  const credentials = memoryCredentials(null)
  const calls = []
  const client = {
    async agentRegister(payload, secret, instanceId) {
      calls.push({ payload, secret, instanceId })
      return { client: { client_id: payload.client_id }, client_secret: 'secret-new' }
    },
  }
  const presence = presenceWith(credentials, client)

  await presence.registerPresence()

  assert.match(presence.instanceId, /^[0-9a-f-]{36}$/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].instanceId, presence.instanceId)
  assert.equal(credentials.store.record.payload.instanceId, presence.instanceId)
  assert.equal(credentials.store.record.payload.clientId, presence.clientId)
  assert.equal(presence.secret, 'secret-new')
})

test('a copied identity is rebound to a new client id instead of shared', async () => {
  const credentials = memoryCredentials({
    kind: 'grant',
    payload: {
      version: 1,
      clientId: 'agc_shared',
      clientSecret: 'secret-shared',
      instanceId: 'home-b',
    },
  })
  const calls = []
  const client = {
    async agentRegister(payload, secret, instanceId) {
      calls.push({ payload, secret, instanceId })
      if (calls.length === 1) throw conflictError()
      return { client: { client_id: payload.client_id }, client_secret: 'secret-b' }
    },
  }
  const presence = presenceWith(credentials, client)

  await presence.registerPresence()

  assert.equal(calls.length, 2)
  assert.equal(calls[0].payload.client_id, 'agc_shared')
  assert.equal(calls[0].instanceId, 'home-b')
  // The fresh registration keeps this home's instance id and drops the copied
  // client id.
  assert.equal(calls[1].instanceId, 'home-b')
  assert.notEqual(calls[1].payload.client_id, 'agc_shared')
  assert.equal(presence.clientId, calls[1].payload.client_id)
  assert.equal(presence.secret, 'secret-b')
  assert.equal(credentials.store.record.payload.instanceId, 'home-b')
  assert.equal(credentials.store.record.payload.clientId, calls[1].payload.client_id)
})

test('worker calls carry the instance header', async () => {
  const requests = []
  const client = new CloudClient({
    apiBase: 'https://api.example.test/api/cloud/v1',
    clientVersion: 'test/0',
    timeoutMs: 5_000,
    tokens: {
      read: async () => ({ accessToken: 'test-token' }),
      accessToken: async () => 'test-token',
      forceRefresh: async () => ({ accessToken: 'test-token' }),
      clear: async () => {},
    },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: init.headers })
      return new Response(JSON.stringify({ turn: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  await client.agentClaim('agc_test', 'secret', 0, 'home-1')

  assert.equal(requests.length, 1)
  assert.equal(requests[0].headers['x-mesocosm-agent-secret'], 'secret')
  assert.equal(requests[0].headers['x-mesocosm-agent-instance'], 'home-1')
})

test('worker calls carry the runtime header so two live processes never share a queue', async () => {
  const requests = []
  const client = new CloudClient({
    apiBase: 'https://api.example.test/api/cloud/v1',
    clientVersion: 'test/0',
    timeoutMs: 5_000,
    tokens: {
      read: async () => ({ accessToken: 'test-token' }),
      accessToken: async () => 'test-token',
      forceRefresh: async () => ({ accessToken: 'test-token' }),
      clear: async () => {},
    },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: init.headers })
      return new Response(JSON.stringify({ turn: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  await client.agentClaim('agc_test', 'secret', 0, 'home-1', 'runtime-1')

  assert.equal(requests[0].headers['x-mesocosm-agent-runtime'], 'runtime-1')
})

test('a bridge invoke always says it came from a DSH client', async () => {
  const requests = []
  const client = new CloudClient({
    apiBase: 'https://api.example.test/api/cloud/v1',
    clientVersion: 'test/0',
    timeoutMs: 5_000,
    tokens: {
      read: async () => ({ accessToken: 'test-token' }),
      accessToken: async () => 'test-token',
      forceRefresh: async () => ({ accessToken: 'test-token' }),
      clear: async () => {},
    },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: init.headers })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  client.agentAuthProvider = () => ({
    clientId: 'agc_test',
    secret: 'secret',
    instanceId: 'home-1',
    runtimeId: 'runtime-1',
  })

  await client.runtimeInvoke('space-1', { method: 'dispatch_tasks', initiator_session_id: '' })

  assert.equal(requests[0].headers['x-mesocosm-client-bridge'], '1')
  assert.equal(requests[0].headers['x-mesocosm-agent-client'], 'agc_test')
  assert.equal(requests[0].headers['x-mesocosm-agent-runtime'], 'runtime-1')
})

test('a presence that failed its first start retries instead of staying invisible', async () => {
  const credentials = memoryCredentials(null)
  let attempts = 0
  const client = {
    async agentRegister(payload) {
      attempts += 1
      if (attempts === 1) throw new Error('network down')
      return { client: { client_id: payload.client_id }, client_secret: 'secret' }
    },
  }
  const presence = presenceWith(credentials, client)
  presence.running = false

  assert.equal(await presence.ensure(), false)
  // Backoff is a timer, not a permanent stop: the next window retries.
  presence.nextEnsureAt = 0
  assert.equal(await presence.ensure(), true)
  assert.equal(presence.running, true)
  assert.equal(attempts, 2)
  await presence.stop()
})
