/**
 * Which workspace a cloud-triggered Agent session is created in.
 *
 * The regression this guards against: a page/service trigger that lost its
 * `initiator_session_id` still "worked", but the new session appeared in the
 * Host default directory instead of the workspace the user triggered from.
 * These tests pin the precedence (initiator → configured default → DSH default)
 * and the workspace attach for a new session.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { runCloudTurn } from '../host/agent-runner.js'

function fakeAgent({ id, cwd = '', reply = 'done' } = {}) {
  const messages = []
  return {
    id,
    status: 'idle',
    received: [],
    followup(message) {
      this.received.push(message)
      messages.push(message)
      messages.push({ role: 'assistant', content: [{ type: 'text', text: reply }] })
      this.status = 'idle'
    },
    session: {
      header: cwd === '' ? {} : { cwd },
      deriveMessages: () => messages.slice(),
    },
  }
}

function fakeWorkspace(path, sessionIds = []) {
  return {
    id: `ws-${path}`,
    path,
    sessionIds,
    attached: [],
    async attachSession(sessionId) {
      this.attached.push(sessionId)
    },
  }
}

function fakeContext({ initiator, workspaces = [], byPath = new Map(), defaultDirectory = '' } = {}) {
  const created = []
  const resumed = []
  return {
    created,
    resumed,
    agents: {
      get: id => (initiator !== undefined && id === initiator.id ? initiator.agent : undefined),
      create: async options => {
        created.push(options)
        return { agent: fakeAgent({ id: String(options.sessionId) }) }
      },
      resume: async options => {
        resumed.push(options)
        return { agent: fakeAgent({ id: String(options.resumeSessionId), cwd: '/work/resumed' }) }
      },
    },
    get: name => {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'test' }) }
      if (name === 'workspaceRegistry') {
        return { list: () => workspaces, resolveByPath: async path => byPath.get(path) }
      }
      if (name === 'workingDirectory') return defaultDirectory === '' ? undefined : { defaultDirectory }
      return undefined
    },
  }
}

const options = { createUserMessage: text => ({ text }) }

function mclTurn(extra = {}) {
  return {
    id: 'turn-1',
    origin: 'mcl_trigger',
    space_id: 'space-1',
    user_prompt: 'dispatch the tasks',
    mode: 'initiate_only',
    ...extra,
  }
}

test('a plugin trigger creates the new session in the initiator workspace', async () => {
  const workspace = fakeWorkspace('/work/alpha', ['session-caller'])
  const initiator = { id: 'session-caller', agent: fakeAgent({ id: 'session-caller', cwd: '/work/alpha' }) }
  const ctx = fakeContext({
    initiator,
    workspaces: [workspace],
    // The configured default must lose to the initiating session.
    byPath: new Map(),
  })

  const result = await runCloudTurn(ctx, mclTurn({ initiator_session_id: 'session-caller' }), {
    ...options,
    defaultWorkspace: '/work/beta',
  })

  assert.equal(result.ok, true)
  assert.equal(result.is_new_session, true)
  assert.equal(ctx.created.length, 1)
  assert.equal(ctx.created[0].meta.cwd, '/work/alpha')
  assert.deepEqual(workspace.attached, [result.dsh_session_id])
  assert.equal(result.assistant_message, 'done')
})

test('the configured defaultWorkspace applies only without a live initiator', async () => {
  const ctx = fakeContext({})
  const result = await runCloudTurn(ctx, mclTurn(), { ...options, defaultWorkspace: '/work/beta' })
  assert.equal(result.ok, true)
  assert.equal(ctx.created[0].meta.cwd, '/work/beta')

  const stale = fakeContext({})
  const staleResult = await runCloudTurn(
    stale,
    mclTurn({ initiator_session_id: 'session-closed' }),
    { ...options, defaultWorkspace: '/work/beta' },
  )
  assert.equal(staleResult.ok, true)
  assert.equal(stale.created[0].meta.cwd, '/work/beta')
})

test('workspace membership beats a path lookup that lands elsewhere', async () => {
  const member = fakeWorkspace('/work/alpha', ['session-caller'])
  const byPath = fakeWorkspace('/work/alpha-canonical', [])
  const initiator = { id: 'session-caller', agent: fakeAgent({ id: 'session-caller', cwd: '/work/alpha' }) }
  const ctx = fakeContext({ initiator, workspaces: [member], byPath: new Map([['/work/alpha', byPath]]) })

  await runCloudTurn(ctx, mclTurn({ initiator_session_id: 'session-caller' }), options)

  assert.equal(member.attached.length, 1)
  assert.deepEqual(byPath.attached, [])
})

test('a new session is created at the workspace canonical path, not the symlinked cwd', async () => {
  const workspace = fakeWorkspace('/work/alpha-real', ['session-caller'])
  const initiator = { id: 'session-caller', agent: fakeAgent({ id: 'session-caller', cwd: '/work/alpha-link' }) }
  const ctx = fakeContext({ initiator, workspaces: [workspace] })

  await runCloudTurn(ctx, mclTurn({ initiator_session_id: 'session-caller' }), options)

  assert.equal(ctx.created[0].meta.cwd, '/work/alpha-real')
  assert.deepEqual(workspace.attached.length, 1)
})

test('a session with no workspace source is created without a cwd', async () => {
  const ctx = fakeContext({})
  const result = await runCloudTurn(ctx, mclTurn(), options)
  assert.equal(result.ok, true)
  assert.equal(ctx.created[0].meta, undefined)
})

test('an invalid defaultWorkspace fails before creating a session', async () => {
  const ctx = fakeContext({})
  const result = await runCloudTurn(ctx, mclTurn(), { ...options, defaultWorkspace: 'relative/path' })
  assert.equal(result.ok, false)
  assert.equal(result.error_code, 'invalid_cwd')
  assert.equal(ctx.created.length, 0)
})

test('resuming keeps the existing session and never creates another', async () => {
  const initiator = { id: 'session-caller', agent: fakeAgent({ id: 'session-caller', cwd: '/work/alpha' }) }
  const live = fakeAgent({ id: 'session-live', cwd: '/work/alpha' })
  const workspace = fakeWorkspace('/work/alpha', ['session-caller'])
  const ctx = fakeContext({ initiator, workspaces: [workspace] })
  ctx.agents.get = id => (id === 'session-live' ? live : id === 'session-caller' ? initiator.agent : undefined)

  const result = await runCloudTurn(
    ctx,
    mclTurn({ initiator_session_id: 'session-caller', dsh_session_id: 'session-live' }),
    options,
  )

  assert.equal(result.ok, true)
  assert.equal(result.dsh_session_id, 'session-live')
  assert.equal(result.is_new_session, false)
  assert.equal(ctx.created.length, 0)
  assert.equal(ctx.resumed.length, 0)
  assert.deepEqual(workspace.attached, ['session-live'])
})
