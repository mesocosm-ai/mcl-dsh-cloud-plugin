/**
 * How many cloud turns one Host may run at once.
 *
 * The regression this guards against: the claim loop awaited the whole Agent
 * turn, so a second dispatch made while the first Agent session was working
 * stayed `pending` in the cloud. The cloud gives a pending turn a five-minute
 * TTL, so that dispatch answered "success" with a session id, the Space showed
 * "已启动 Agent 会话", and no DSH session was ever created (`turn_expired`).
 *
 * These tests pin the fix: a claimed turn runs in the background, the loop
 * keeps claiming, and `maxConcurrentTurns` still bounds the local work.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { AgentClientPresence, DEFAULT_MAX_CONCURRENT_TURNS } from '../host/agent-client.js'
import { normalizeConfig } from '../host/config.js'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitUntil(predicate, { timeoutMs = 2_000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition was not met before the deadline')
    await sleep(stepMs)
  }
}

function fakeClient(turns) {
  const queue = turns.slice()
  return {
    claimed: [],
    completed: [],
    async agentClaim() {
      await sleep(1)
      const turn = queue.shift()
      if (turn === undefined) return { turn: null }
      this.claimed.push(turn.id)
      return { turn }
    },
    async agentStartTurn(_clientId, _secret, turnId) {
      return { ok: true, turn_id: turnId }
    },
    async agentCompleteTurn(_clientId, _secret, turnId, payload) {
      this.completed.push({ turnId, payload })
      return { ok: true }
    },
  }
}

function presenceWith({ turns, client, limit, runTurn }) {
  const config = normalizeConfig({ maxConcurrentTurns: limit })
  const presence = new AgentClientPresence({
    client,
    tokens: { read: async () => ({ accessToken: 'test-token' }) },
    config,
    runTurn,
  })
  presence.clientId = 'agc_test'
  presence.secret = 'test-secret'
  presence.agentContext = {}
  presence.agentsAvailable = true
  presence.running = true
  presence.startClaimLoop()
  return presence
}

async function stop(presence) {
  presence.running = false
  await presence.turns.drain()
  const deadline = Date.now() + 2_000
  while (presence.loopPromise && Date.now() < deadline) await sleep(5)
}

/** A runTurn that records start/end and can overlap. */
function trackingRunner() {
  const events = []
  let running = 0
  const runTurn = async (_ctx, turn) => {
    running += 1
    events.push({ turn: turn.id, phase: 'start', running })
    await sleep(30)
    running -= 1
    events.push({ turn: turn.id, phase: 'end', running })
    return { ok: true, assistant_message: `done ${turn.id}`, dsh_session_id: `session-${turn.id}` }
  }
  return { events, runTurn }
}

test('a second claimed turn starts while the first one is still running', async () => {
  const client = fakeClient([{ id: 't1' }, { id: 't2' }])
  const { events, runTurn } = trackingRunner()
  const presence = presenceWith({ client, limit: 3, runTurn })

  await waitUntil(() => events.filter(event => event.phase === 'end').length === 2)
  await stop(presence)

  assert.deepEqual(client.claimed, ['t1', 't2'])
  const firstEnd = events.findIndex(event => event.turn === 't1' && event.phase === 'end')
  const secondStart = events.findIndex(event => event.turn === 't2' && event.phase === 'start')
  assert.ok(secondStart >= 0 && secondStart < firstEnd, 't2 must start before t1 finishes')
  assert.equal(client.completed.length, 2)
  assert.equal(client.completed[0].payload.status, 'idle')
})

test('maxConcurrentTurns: 1 keeps the old serial behaviour', async () => {
  const client = fakeClient([{ id: 't1' }, { id: 't2' }])
  const { events, runTurn } = trackingRunner()
  const presence = presenceWith({ client, limit: 1, runTurn })

  await waitUntil(() => events.filter(event => event.phase === 'end').length === 2)
  await stop(presence)

  const firstEnd = events.findIndex(event => event.turn === 't1' && event.phase === 'end')
  const secondStart = events.findIndex(event => event.turn === 't2' && event.phase === 'start')
  assert.ok(secondStart > firstEnd, 'with a cap of 1 the second turn waits for the first')
  assert.equal(client.completed.length, 2)
})

test('a failing turn is reported without stopping the claim loop', async () => {
  const client = fakeClient([{ id: 'bad' }, { id: 'good' }])
  const seen = []
  const runTurn = async (_ctx, turn) => {
    seen.push(turn.id)
    if (turn.id === 'bad') throw new Error('boom')
    return { ok: true, assistant_message: 'ok', dsh_session_id: `session-${turn.id}` }
  }
  const presence = presenceWith({ client, limit: 2, runTurn })

  await waitUntil(() => seen.length === 2 && client.completed.length === 2)
  await stop(presence)

  const failure = client.completed.find(entry => entry.turnId === 'bad')
  assert.equal(failure.payload.status, 'failed')
  assert.match(failure.payload.error_message, /boom/)
  assert.equal(client.completed.find(entry => entry.turnId === 'good').payload.status, 'idle')
})

test('config bounds maxConcurrentTurns and defaults above one', () => {
  assert.ok(DEFAULT_MAX_CONCURRENT_TURNS > 1)
  assert.equal(normalizeConfig({}).maxConcurrentTurns, DEFAULT_MAX_CONCURRENT_TURNS)
  assert.equal(normalizeConfig({ maxConcurrentTurns: 1 }).maxConcurrentTurns, 1)
  assert.throws(() => normalizeConfig({ maxConcurrentTurns: 0 }), /maxConcurrentTurns/)
  assert.throws(() => normalizeConfig({ maxConcurrentTurns: 9 }), /maxConcurrentTurns/)
})
