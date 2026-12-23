/**
 * Structural guards around the invoke contract.
 *
 * `initiator_session_id` decides which workspace a `trigger_agent_session`
 * creates its Agent session in. It used to be threaded by hand, and the panel's
 * local-execution bridge — a second invoke path added later — simply omitted it.
 * These tests make a new call site fail loudly instead of silently dropping the
 * caller workspace.
 */

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function read(...parts) {
  return readFileSync(join(root, ...parts), 'utf8')
}

test('the panel builds a Space invoke in exactly one place', () => {
  const source = read('client-src', 'client.js')
  const paths = source.match(/runtime\/invoke/g) ?? []
  assert.equal(paths.length, 1, 'both the page bridge and the mcs bridge must call runtimeInvoke()')
  assert.match(
    source,
    /initiator_session_id: typeof sessionId === 'string' \? sessionId : ''/,
    'the shared builder must send the initiating DSH session id',
  )
  const bridges = source.match(/runtimeInvoke\(\{/g) ?? []
  assert.ok(bridges.length >= 2, 'the page invoke and the local-execution bridge both use the builder')
})

test('host modules never bypass invokeSpaceMethod', () => {
  const offenders = []
  // cloud-client.js owns the transport; space-invoke.js is the wrapper itself.
  const allowed = new Set(['cloud-client.js', 'space-invoke.js'])
  for (const name of readdirSync(join(root, 'host'))) {
    if (!name.endsWith('.js') || allowed.has(name)) continue
    if (read('host', name).includes('.runtimeInvoke(')) offenders.push(name)
  }
  assert.deepEqual(offenders, [], 'call invokeSpaceMethod() so an invoke cannot forget its initiator')
})

test('every host invoke states its initiator', () => {
  for (const name of ['routes.js', 'tools.js']) {
    const calls = read('host', name).split('invokeSpaceMethod(client,').slice(1)
    assert.ok(calls.length > 0, `${name} must invoke through the shared wrapper`)
    for (const call of calls) {
      assert.match(call.slice(0, 500), /\binitiator:/, `${name} must pass the initiating DSH session`)
    }
  }
})

test('the transport refuses an invoke that did not state its initiator', () => {
  assert.match(read('host', 'cloud-client.js'), /runtimeInvoke requires input\.initiator_session_id/)
})

test('the wrapper forwards the initiating session and the tool helper reads it from exec.agent', async () => {
  const { initiatorOfToolExecution, invokeSpaceMethod } = await import('../host/space-invoke.js')
  let received
  const client = {
    runtimeInvoke: async (spaceId, input, idempotencyKey) => {
      received = { spaceId, input, idempotencyKey }
      return { ok: true }
    },
  }
  const result = await invokeSpaceMethod(client, {
    spaceId: 'space-1',
    initiator: ' session-caller ',
    input: { method: 'dispatch_tasks', args: { task_ids: ['t1'] } },
    idempotencyKey: 'k1',
  })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(received, {
    spaceId: 'space-1',
    input: { method: 'dispatch_tasks', args: { task_ids: ['t1'] }, initiator_session_id: 'session-caller' },
    idempotencyKey: 'k1',
  })
  assert.equal(initiatorOfToolExecution({ agent: { id: 'session-caller' } }), 'session-caller')
  assert.equal(initiatorOfToolExecution({}), '')
})

test('the Host bridge forwards the initiating session id to the cloud invoke', async () => {
  const { createCloudHandler } = await import('../host/routes.js')
  let received
  const client = {
    runtimeInvoke: async (spaceId, input) => {
      received = { spaceId, input }
      return { method_return_data: { ok: true } }
    },
  }
  const handler = createCloudHandler({
    client,
    tokens: { read: async () => null },
    config: { apiBase: 'https://api.mesocosm.im/api/cloud/v1', clientVersion: 'test' },
    resolveWebOrigin: () => 'https://www.mesocosm.im',
  })
  const server = createServer((request, response) => { void handler(request, response) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cloud-space/spaces/space-1/runtime/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'dispatch_tasks',
        args: { task_ids: ['t1'] },
        route: '/sub_pages/plan',
        state: {},
        initiator_session_id: 'session-caller',
      }),
    })
    assert.equal(response.status, 200)
    assert.equal(received.spaceId, 'space-1')
    assert.equal(received.input.method, 'dispatch_tasks')
    assert.equal(received.input.initiator_session_id, 'session-caller')
  } finally {
    server.close()
    await once(server, 'close')
  }
})
