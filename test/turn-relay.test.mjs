/**
 * Tests for the delegated-turn live relay.
 *
 * Run with: node --test test/turn-relay.test.mjs
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { RELAY_MAX_CHARS, createTurnRelay } from '../host/turn-relay.js';

/** A relay whose sends are recorded instead of posted. */
function harness(options = {}) {
  const batches = [];
  const errors = [];
  const relay = createTurnRelay({
    post: async events => {
      batches.push(events);
      if (options.fail) throw new Error('network down');
    },
    onError: error => errors.push(error),
    flushMs: options.flushMs ?? 10,
    maxChars: options.maxChars ?? RELAY_MAX_CHARS,
  });
  return { relay, batches, errors };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('text is coalesced into one delta frame per flush', async () => {
  const { relay, batches } = harness({ flushMs: 5 });
  relay.delta('你好');
  relay.delta('，世界');
  await wait(30);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [{ type: 'message.delta', payload: { delta: '你好，世界' } }]);
});

test('a long answer flushes early instead of buffering to the end', async () => {
  const { relay, batches } = harness({ flushMs: 5000, maxChars: 10 });
  relay.delta('x'.repeat(9));
  await wait(1);
  assert.equal(batches.length, 0, 'under the threshold nothing is sent');
  relay.delta('y');
  await wait(5);
  assert.equal(batches.length, 1, 'reaching the threshold flushes immediately');
  assert.equal(batches[0][0].payload.delta.length, 10);
});

test('reasoning and text travel as separate frames, reasoning first', async () => {
  const { relay, batches } = harness({ flushMs: 5 });
  relay.reasoning('先读文件');
  relay.delta('改好了');
  await wait(30);
  assert.deepEqual(batches[0].map(event => event.type), ['message.reasoning', 'message.delta']);
});

test('tool frames are sent immediately, not batched with text', async () => {
  const { relay, batches } = harness({ flushMs: 5000 });
  relay.toolStart({ call_id: 'c1', name: 'read', args: { path: 'main.mcl' } });
  await wait(5);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0][0], {
    type: 'tool.start',
    payload: { call_id: 'c1', name: 'read', args: { path: 'main.mcl' } },
  });
});

test('dispose sends the tail before it resolves', async () => {
  const { relay, batches } = harness({ flushMs: 5000 });
  relay.delta('最后一句话');
  await relay.dispose();
  assert.equal(batches.length, 1);
  assert.equal(batches[0][0].payload.delta, '最后一句话');
});

test('frames after dispose are ignored', async () => {
  const { relay, batches } = harness({ flushMs: 5 });
  await relay.dispose();
  relay.delta('太晚');
  await wait(20);
  assert.equal(batches.length, 0);
});

test('a failed send is reported, never thrown', async () => {
  const { relay, errors } = harness({ fail: true, flushMs: 5 });
  relay.delta('x');
  await wait(30);
  await relay.dispose();
  assert.ok(errors.length >= 1, 'the failure must be observable');
  const stats = relay.stats();
  assert.ok(stats.failed >= 1);
});

test('stats count what was sent', async () => {
  const { relay } = harness({ flushMs: 5 });
  relay.delta('a');
  await wait(30);
  const stats = relay.stats();
  assert.equal(stats.sent, 1);
  assert.equal(stats.text, 0);
});
