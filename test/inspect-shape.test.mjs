import assert from 'node:assert/strict'
import test from 'node:test'

import {
  aggregateDiagnostics,
  diagnosticsDigest,
  groupRoots,
  normalizeMethodFilter,
  normalizeVerbosity,
  renderInspectJson,
  summarizeInspect,
  utf8Bytes,
} from '../host/inspect-shape.js'

test('groupRoots collapses only large namespaced families', () => {
  const roots = [
    'devspace_task_task-aaa',
    'devspace_task_task-bbb',
    'devspace_task_task-ccc',
    'devspace_task_task-ddd',
    'devspace_task_task-eee',
    'user_setting_a',
    'user_setting_b',
    'user_setting_c',
    'listen_last_scan',
    'listen_agent_session_id',
    'plain',
  ]
  const grouped = groupRoots(roots)
  assert.deepEqual(grouped.collapsed, [{ prefix: 'devspace_task_', count: 5 }])
  assert.equal(grouped.total, 11)
  assert.equal(grouped.user.includes('user_setting_a'), true, 'three roots are not a shard family')
  assert.equal(grouped.user.includes('devspace_task_task-aaa'), false)
  assert.deepEqual(groupRoots([]), { user: [], collapsed: [], total: 0 })
})

test('aggregateDiagnostics groups by code and only reports triggers_fallback when set', () => {
  const summary = aggregateDiagnostics([
    { code: 'A', severity: 'Information', message: 'first', triggers_fallback: false },
    { code: 'A', severity: 'Information', message: 'second', triggers_fallback: false },
    { code: 'B', severity: 'Error', message: 'boom', triggers_fallback: true },
  ])
  assert.equal(summary.total, 3)
  assert.deepEqual(summary.codes, [
    { code: 'A', severity: 'Information', count: 2, first_message: 'first', triggers_fallback: undefined },
    { code: 'B', severity: 'Error', count: 1, first_message: 'boom', triggers_fallback: true },
  ])
  assert.equal(diagnosticsDigest(summary), diagnosticsDigest(aggregateDiagnostics([
    { code: 'A', severity: 'Information', message: 'changed words' },
    { code: 'A', severity: 'Information', message: 'second' },
    { code: 'B', severity: 'Error', message: 'boom' },
  ])))
  const full = aggregateDiagnostics([{ code: 'A' }], { full: true })
  assert.equal(full.items.length, 1)
})

test('renderInspectJson switches to compact past 4 KB and its choice is stable across _meta edits', () => {
  const small = { ok: true, result: { x: 1 } }
  assert.ok(renderInspectJson(small).includes('\n  '))

  const big = { ok: true, rows: Array.from({ length: 400 }, (_, index) => ({ index, text: 'y'.repeat(20) })) }
  const compact = renderInspectJson(big)
  assert.equal(compact.includes('\n'), false)
  assert.ok(utf8Bytes(compact) < utf8Bytes(JSON.stringify(big, undefined, 2)))

  const withMeta = { ...big, _meta: { bytes: 1 } }
  assert.equal(renderInspectJson(withMeta).includes('\n'), false, '_meta does not flip the mode')
})

test('normalizers reject unknown values and normalizeMethodFilter dedupes', () => {
  assert.equal(normalizeVerbosity(undefined), 'summary')
  assert.equal(normalizeVerbosity('SCHEMA'), 'schema')
  assert.throws(() => normalizeVerbosity('huge'), error => error.code === 'INVALID_VERBOSITY')
  assert.deepEqual(normalizeMethodFilter(' save_task '), ['save_task'])
  assert.deepEqual(normalizeMethodFilter(['save_task', 'save_task', 'bootstrap']), ['save_task', 'bootstrap'])
  assert.deepEqual(normalizeMethodFilter(undefined), [])
})

test('summarizeInspect reports counts and omitted fields without reading the payload', () => {
  const summary = summarizeInspect({
    mcl: { pages: [{ route: '/', method_count: 3 }, { route: '/kb', method_count: 2 }] },
    mcs: { methods: [{ name: 'a' }, { name: 'b' }], internal_count: 1 },
    data: { collections: ['x', 'y'], roots: { user: ['a'], collapsed: [], total: 10 }, roots_total: 10 },
    files: [{ path: 'main.mcl' }],
  })
  assert.equal(summary.mcl.pageMethods, 5)
  assert.equal(summary.mcs.methods, 2)
  assert.equal(summary.data.roots, 10)
  assert.equal(summary.data.collapsed, 9)
  assert.equal(summary.files.files, 1)
  assert.ok(summary.text.join('\n').includes('mcs: 2 methods (schemas omitted, 1 internal)'))
})
