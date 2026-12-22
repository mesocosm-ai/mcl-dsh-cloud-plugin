import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'

import { createCloudHandler } from '../host/routes.js'

/**
 * T2 / T4 / T6 budget guards.
 *
 * The panel's invoke used to re-upload the whole shadow state and all component
 * props, and opening a sub-page cost three requests. These tests pin the Host
 * side of the contract: the minimal component context is forwarded and
 * validated, `runtime/start?route=` returns the page (and caches it per tree
 * etag), and the metrics route reports real bytes and request counts.
 */

function fakeRuntimeClient() {
  const calls = { start: 0, page: 0, invoke: 0 }
  const invoked = []
  return {
    calls,
    invoked,
    async status() {
      return { authenticated: true, user: { id: 'u1', email: 'a@b.c' } }
    },
    async listSpaces() {
      return { spaces: [] }
    },
    async runtimeStart(_spaceId, route) {
      calls.start += 1
      return {
        runtime: { contract_version: '2.1.0' },
        entry: '/',
        tree_etag: 'tree-1',
        data_version: 1,
        entry_page: { route: '/', ir: { id: 'root' }, data_version: 1 },
        start_route: route,
      }
    },
    async runtimePage(_spaceId, route) {
      calls.page += 1
      return { route, ir: { id: 'root' }, tree_etag: 'tree-1', data_version: 1 }
    },
    async runtimeInvoke(_spaceId, input) {
      calls.invoke += 1
      invoked.push(input)
      return {
        state_patch: { modal: 'task_detail' },
        method_return_data: { ok: true, record: { id: 't1' } },
        data_version: 2,
      }
    },
  }
}

async function withRoute(client, run) {
  const handler = createCloudHandler({
    client,
    tokens: { read: async () => null },
    config: { apiBase: 'http://127.0.0.1:1', clientVersion: 'test' },
    resolveWebOrigin: () => 'http://127.0.0.1:3012',
    connection: undefined,
    presence: null,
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

test('invoke forwards only the compact component context and the current component id', async () => {
  const client = fakeRuntimeClient()
  await withRoute(client, async (base) => {
    const response = await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'self.submit_task',
        route: '/sub_pages/plan',
        state: { columns: [{ title: 'a' }], board_search: '' },
        component_context_map: {
          task_title_input: { input_context: '设计评审', is_disabled: true, text: 'must not be forwarded' },
          save_btn: { is_executing: true, last_request_id: 'req-1' },
        },
        current_component_id: 'save_btn',
      }),
    })
    assert.equal(response.status, 200)
    const forwarded = client.invoked.at(-1)
    assert.equal(forwarded.component_context_map.task_title_input.input_context, '设计评审')
    assert.equal(forwarded.component_context_map.task_title_input.is_disabled, true)
    assert.equal(forwarded.current_component_id, 'save_btn')
    // `text` is visible content and must never be uploaded.
    assert.equal('text' in forwarded.component_context_map.task_title_input, false)
    assert.equal(forwarded.state.columns.length, 1)
  })
})

test('invoke rejects an oversized or malformed component context before it reaches the cloud', async () => {
  const client = fakeRuntimeClient()
  await withRoute(client, async (base) => {
    const post = (body) => fetch(`${base}/api/cloud-space/spaces/space-1/runtime/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const tooMany = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`c${index}`, { input_context: 'x' }]),
    )
    const rejected = await post({
      method: 'self.submit_task',
      route: '/',
      state: {},
      component_context_map: tooMany,
    })
    assert.equal(rejected.status, 400)
    assert.equal(client.calls.invoke, 0, 'an invalid context must not reach the cloud')

    const oversized = await post({
      method: 'self.submit_task',
      route: '/',
      state: {},
      component_context_map: { big: { input_context: 'x'.repeat(70_000) } },
    })
    assert.equal(oversized.status, 400)

    const malformed = await post({
      method: 'self.submit_task',
      route: '/',
      state: {},
      component_context_map: ['nope'],
    })
    assert.equal(malformed.status, 400)
  })
})

test('runtime/start?route= returns the target page once and caches it per tree etag', async () => {
  const client = fakeRuntimeClient()
  await withRoute(client, async (base) => {
    const first = await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/start?route=%2Fsub_pages%2Fplan`)
    assert.equal(first.status, 200)
    const firstPayload = await first.json()
    assert.equal(firstPayload.page.route, '/sub_pages/plan')
    assert.equal(firstPayload.tree_etag, 'tree-1')
    assert.equal(client.calls.start, 1)
    assert.equal(client.calls.page, 1)

    const second = await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/start?route=%2Fsub_pages%2Fplan`)
    const secondPayload = await second.json()
    assert.equal(secondPayload.page.route, '/sub_pages/plan')
    assert.equal(client.calls.page, 1, 'a cached artifact must not recompile the page')
  })
})

test('runtime/start reports a missing page instead of making the panel fetch and 404', async () => {
  const client = fakeRuntimeClient()
  client.runtimePage = async () => {
    client.calls.page += 1
    throw Object.assign(new Error('No page.'), { code: 'PAGE_NOT_FOUND', status: 404 })
  }
  await withRoute(client, async (base) => {
    const response = await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/start?route=%2Fmissing`)
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.page_missing, true)
    assert.equal(payload.page, undefined)
  })
})

test('metrics reports invoke bytes, page opens and the artifact cache', async () => {
  const client = fakeRuntimeClient()
  await withRoute(client, async (base) => {
    await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/start?route=%2Fsub_pages%2Fplan`)
    await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/start?route=%2Fsub_pages%2Fplan`)
    await fetch(`${base}/api/cloud-space/spaces/space-1/runtime/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'self.submit_task',
        route: '/sub_pages/plan',
        state: { columns: [] },
        component_context_map: { title: { input_context: 'x' } },
      }),
    })
    const response = await fetch(`${base}/api/cloud-space/metrics`)
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.counters.invoke, 1)
    assert.ok(payload.counters.bytesUp > 0)
    assert.ok(payload.counters.bytesDown > 0)
    assert.equal(payload.invokes.length, 1)
    assert.equal(payload.invokes[0].method, 'self.submit_task')
    assert.deepEqual(payload.invokes[0].componentIds, ['title'])
    assert.equal(payload.counters.page, 2)
    assert.equal(payload.artifact_cache.hits, 1)
    assert.equal(payload.artifact_cache.misses, 1)
  })
})
