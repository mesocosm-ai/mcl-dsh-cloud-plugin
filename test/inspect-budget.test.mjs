/**
 * Budget / read-shape regression guards for `cloud_space_inspect`.
 *
 * The fixture is the real 应用开发空间 payload: 5 pages, 124 page methods with
 * schemas, 76 service methods (33 `_` internals), 102 self.data roots and nine
 * `MCS-FLOW-002` diagnostics. A full inspect of it was ~184 KB and the Host
 * truncated the result, which is what these tests exist to prevent coming back.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createCloudTools } from '../host/tools.js'
import { renderInspectJson, utf8Bytes } from '../host/inspect-shape.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'inspect-space.json'), 'utf8'))
const TREE_ETAG = fixture.meta.tree_etag

function workspace() {
  return mkdtempSync(join(tmpdir(), 'cloud-space-inspect-'))
}

const execIn = cwd => ({ agent: { id: 'session-1', session: { header: { cwd } } } })

function fakeClient(overrides = {}) {
  return {
    listSpaces: async () => ({ spaces: [fixture.space] }),
    runtimeInspect: async () => fixture.meta,
    dataCollections: async () => fixture.collections,
    dataQuery: async (_id, query) => ({
      collection: query.collection,
      rows: [{ id: 'task-x', title: 'A task', content: 'x'.repeat(30_000) }],
      total: 1,
      returned: 1,
    }),
    listFiles: async () => ({ tree_etag: TREE_ETAG, files: fixture.files }),
    readFileText: async () => '',
    ...overrides,
  }
}

function inspectTool(client = fakeClient()) {
  const tools = createCloudTools({ client, defaultSpaceFor: async () => fixture.space.id })
  return tools.find(tool => tool.name === 'cloud_space_inspect')
}

test('the tool description teaches aggregate first, then narrow, and names the anti-pattern', () => {
  const tool = inspectTool()
  assert.match(tool.description, /aggregate first/i)
  assert.match(tool.description, /overview \/ board \/ digest/)
  assert.match(tool.description, /\["mcl","mcs","data","files"\]/)
  assert.match(tool.description, /184 KB/)
  assert.match(tool.description, /_meta\.bytes/)
  assert.match(tool.description, /\.dsh\/spill\//)
  assert.deepEqual(tool.parameters.verbosity.enum, ['summary', 'schema', 'full'])
})

test('default inspect of the real Space fixture stays under 8 KiB', async () => {
  const tool = inspectTool()
  const result = await tool.execute({}, {})
  const rendered = renderInspectJson(result)
  assert.equal(result.ok, true)
  assert.ok(utf8Bytes(rendered) <= 8192, `default inspect rendered ${utf8Bytes(rendered)} bytes`)
  assert.equal(result._meta.bytes, utf8Bytes(rendered), '_meta.bytes is the exact rendered size')
  assert.equal(result._meta.verbosity, undefined, 'summary is the default and is not repeated in _meta')

  assert.equal(result.result.mcl.pages.length, 5)
  assert.equal(result.result.mcl.method_count, 124)
  assert.ok(result.result.mcl.pages.every(page => page.methods === undefined), 'summary has no page method schemas')
  assert.ok(result.result.mcl.pages.every(page => Array.isArray(page.script_methods)))
  assert.equal(result.result.mcs.methods.length, 76 - 33)
  assert.ok(result.result.mcs.methods.every(method => !method.name.startsWith('_')))
  assert.ok(result.result.mcs.methods.every(method => method.input_schema === undefined && method.input === undefined))
  assert.ok(result.result.mcs.methods.every(method => typeof method.description === 'string' && method.access))
  assert.equal(result.result.mcs.internal_count, 33)
  assert.equal(result.result.data, undefined, 'data is not pulled unless asked for')
  assert.equal(result.result.files, undefined)
})

test('verbosity schema / full widen the shape and spill over the budget with a per-target summary', async () => {
  const dir = workspace()
  try {
    const tool = inspectTool()
    const full = await tool.execute({ verbosity: 'full' }, execIn(dir))
    assert.equal(full.ok, true)
    assert.equal(full.truncated, true)
    assert.equal(full._meta.truncated, true)
    assert.equal(full._meta.budgetBytes, 24_000)
    assert.ok(full._meta.bytes > 24_000, `full payload was ${full._meta.bytes} bytes`)
    assert.equal(full._meta.verbosity, 'full')
    assert.ok(full._meta.spill.path.startsWith(join(dir, '.dsh', 'spill')), 'spill lands in the session workspace')
    assert.equal(full._meta.spill.inWorkspace, true)
    assert.ok(existsSync(full._meta.spill.path), 'the spill path is readable with the ordinary read tool')

    const spilled = JSON.parse(readFileSync(full._meta.spill.path, 'utf8'))
    assert.equal(spilled.result.mcs.methods.length, 76 - 33, 'full + excludeInternal default skips 33 internals')
    assert.ok(spilled.result.mcs.methods.every(method => method.input_schema), 'the spill carries the full schemas')
    assert.ok(spilled.result.mcs.methods.every(method => method.execution_mode !== undefined))
    assert.equal(spilled.result.mcl.pages.length, 5)
    assert.equal(spilled.result.mcl.page_methods.length, 124)
    assert.equal(spilled.diagnostics.total, 9, 'the spill keeps the diagnostics block the response would have carried')

    assert.ok(full.summary.text.join('\n').includes('mcl: 5 pages / 124 page methods'))
    assert.ok(full.summary.text.join('\n').includes('mcs: 43 methods (schemas omitted, 33 internal)'))
    assert.equal(full.summary.mcl.pages, 5)
    assert.equal(full.summary.mcs.methods, 43)
    assert.match(full.hint, /truncated/i)
    assert.match(full.hint, /\.dsh\/spill/)
    // The response itself is small even though the spilled payload is large.
    assert.ok(utf8Bytes(renderInspectJson(full)) < 4_096)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verbosity schema adds input_schema/return and is still small enough to spill on this Space', async () => {
  const dir = workspace()
  try {
    const tool = inspectTool()
    const result = await tool.execute({ verbosity: 'schema' }, execIn(dir))
    assert.equal(result.truncated, true)
    const spilled = JSON.parse(readFileSync(result._meta.spill.path, 'utf8'))
    assert.ok(spilled.result.mcs.methods.every(method => method.input_schema !== undefined))
    assert.ok(spilled.result.mcs.methods.every(method => method.return !== undefined))
    assert.ok(spilled.result.mcl.pages.every(page => Array.isArray(page.methods)))
    assert.ok(spilled.result.mcl.page_methods[0].input_schema !== undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('method returns just that method with a full schema and nothing else', async () => {
  const tool = inspectTool()
  const result = await tool.execute({ method: 'save_task' }, {})
  assert.equal(result.ok, true)
  assert.equal(result.result.methods.length, 1)
  assert.equal(result.result.methods[0].name, 'save_task')
  assert.ok(result.result.methods[0].input_schema)
  assert.ok(result.result.methods[0].input)
  assert.equal(result.result.mcl, undefined, 'the method view replaces the mcl block')
  assert.equal(result.result.mcs, undefined)
  assert.ok(utf8Bytes(renderInspectJson(result)) < 8_192)

  const array = await tool.execute({ method: ['save_task', 'bootstrap'] }, {})
  assert.deepEqual(array.result.methods.map(method => method.name), ['save_task', 'bootstrap'])

  const missing = await tool.execute({ method: 'not_a_method' }, {})
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'METHOD_NOT_FOUND')
  assert.ok(Array.isArray(missing.error.details.available))
})

test('excludeInternal false restores the internal methods and diagnostics full restores the raw rows', async () => {
  const tool = inspectTool()
  const result = await tool.execute({ targets: ['mcs'], excludeInternal: false, diagnostics: 'full' }, {})
  assert.equal(result.result.mcs.methods.length, 76)
  assert.equal(result.result.mcs.internal_count, 33)
  assert.ok(result.result.mcs.methods.some(method => method.name.startsWith('_')))
  assert.ok(Array.isArray(result.diagnostics))
  assert.equal(result.diagnostics.length, 9)
  assert.equal(result.diagnostics[0].diagnostic_id !== undefined, true, 'full keeps diagnostic_id/source_range')
})

test('a single-record dataQuery keeps diagnostics + roots under 10% of the response', async () => {
  const tool = inspectTool()
  const result = await tool.execute({ targets: ['data'], dataQuery: { collection: 'dev_tasks', limit: 1 } }, {})
  assert.equal(result.ok, true)
  assert.ok(Array.isArray(result.result.data.query.rows))
  const total = utf8Bytes(renderInspectJson(result))
  const noise = utf8Bytes(JSON.stringify({ diagnostics: result.diagnostics, roots: result.result.data.roots }))
  assert.ok(noise / total < 0.1, `diagnostics+roots were ${noise} of ${total} bytes`)
  assert.ok(Array.isArray(result.result.data.roots.user))
  assert.ok(Array.isArray(result.result.data.roots.collapsed))
  assert.equal(result.result.data.roots.total, 102)
  assert.equal(result._meta.bytes, total)
})

test('a second inspect of the same treeEtag collapses diagnostics to unchanged', async () => {
  const tool = inspectTool()
  const first = await tool.execute({}, {})
  assert.equal(first.diagnostics.total, 9)
  assert.equal(first.diagnostics.codes.length, 1)
  assert.equal(first.diagnostics.codes[0].code, 'MCS-FLOW-002')
  assert.equal(first.diagnostics.codes[0].count, 9)
  assert.equal(first.diagnostics.codes[0].severity, 'Information')
  assert.ok(first.diagnostics.codes[0].first_message.length > 0)

  const second = await tool.execute({}, {})
  assert.deepEqual(second.diagnostics, { total: 9, unchanged: true })
  assert.ok(utf8Bytes(JSON.stringify(second.diagnostics)) < utf8Bytes(JSON.stringify(first.diagnostics)) / 3)
  assert.equal(second._meta.bytes, utf8Bytes(renderInspectJson(second)))

  // A moved treeEtag is a new snapshot: the codes must come back.
  const moved = fakeClient({
    runtimeInspect: async () => ({ ...fixture.meta, tree_etag: 'tree-moved' }),
  })
  const movedTool = createCloudTools({ client: moved, defaultSpaceFor: async () => fixture.space.id })
    .find(tool => tool.name === 'cloud_space_inspect')
  const changed = await movedTool.execute({}, {})
  assert.ok(Array.isArray(changed.diagnostics.codes), 'an unchanged tree is the only thing that collapses')
})

test('internal root shards collapse by prefix and roots all expands the raw list', async () => {
  const tool = inspectTool()
  const result = await tool.execute({ targets: ['data'] }, {})
  assert.equal(result.result.data.roots.total, 102)
  assert.deepEqual(result.result.data.roots.collapsed, [
    { prefix: 'devspace_task_', count: 85 },
    { prefix: 'devspace_col_', count: 8 },
  ])
  assert.equal(result.result.data.roots.user.length, 9)
  assert.equal(result.result.data.roots.user.includes('devspace_task_task-e60c22c00e'), false)
  assert.equal(result.result.data.collections.length, 8)
  assert.equal(result.result.data.collection_count, 8)
  assert.equal(result.result.data.roots_total, 102)

  const all = await tool.execute({ targets: ['data'], roots: 'all' }, {})
  assert.ok(Array.isArray(all.result.data.roots))
  assert.equal(all.result.data.roots.length, 102)
  assert.ok(all.result.data.roots.includes('devspace_task_task-e60c22c00e'))
})

test('grep honours path for files and directories, echoes searchedPaths, and refuses unknown paths', async () => {
  const files = [
    { path: 'SPACE.md', size_bytes: 40, is_binary: false, etag: 'e1' },
    { path: 'main.mcl', size_bytes: 60, is_binary: false, etag: 'e2' },
    { path: 'sub_pages/kb.mcl', size_bytes: 60, is_binary: false, etag: 'e3' },
    { path: 'sub_pages/list.mcl', size_bytes: 60, is_binary: false, etag: 'e4' },
  ]
  const contents = new Map([
    ['SPACE.md', '# needle title\nneedle body\nthird line\n'],
    ['main.mcl', '<view>\nneedle in main\n</view>\n'],
    ['sub_pages/kb.mcl', 'line one\nneedle in kb\nline three\n'],
    ['sub_pages/list.mcl', 'needle one\nneedle two\nneedle three\n'],
  ])
  const client = fakeClient({
    listFiles: async () => ({ tree_etag: 'tree-grep', files }),
    readFileText: async (_id, path) => {
      if (!contents.has(path)) throw Object.assign(new Error('missing'), { code: 'FILE_NOT_FOUND' })
      return contents.get(path)
    },
  })
  const tool = inspectTool(client)

  const oneFile = await tool.execute({ action: 'grep', pattern: 'needle', path: 'SPACE.md' }, {})
  assert.equal(oneFile.ok, true)
  assert.deepEqual(oneFile.searchedPaths, ['SPACE.md'])
  assert.equal(oneFile.filesScanned, 1)
  assert.ok(oneFile.matches.every(match => match.path === 'SPACE.md'))
  assert.equal(oneFile.path, 'SPACE.md')

  const directory = await tool.execute({ action: 'grep', pattern: 'needle', path: 'sub_pages' }, {})
  assert.deepEqual([...directory.searchedPaths].sort(), ['sub_pages/kb.mcl', 'sub_pages/list.mcl'])
  assert.ok(directory.matches.every(match => match.path.startsWith('sub_pages/')))

  const combined = await tool.execute({ action: 'grep', pattern: 'needle', path: 'sub_pages', include: 'list*' }, {})
  assert.deepEqual(combined.searchedPaths, ['sub_pages/list.mcl'])

  const includeOnly = await tool.execute({ action: 'grep', pattern: 'needle', include: '*.mcl' }, {})
  assert.deepEqual([...includeOnly.searchedPaths].sort(), ['main.mcl', 'sub_pages/kb.mcl', 'sub_pages/list.mcl'])

  const missing = await tool.execute({ action: 'grep', pattern: 'needle', path: 'missing.mcl' }, {})
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'GREP_PATH_NOT_FOUND')
  assert.ok(Array.isArray(missing.error.details.files))

  const context = await tool.execute({ action: 'grep', pattern: 'needle title', path: 'SPACE.md', contextLines: 1 }, {})
  assert.equal(context.matches.length, 1)
  assert.deepEqual(context.matches[0].context.map(row => row.line), [1, 2])
  assert.deepEqual(context.matches[0].context.map(row => row.match), [true, false])
  assert.equal(context.matches[0].line, 1)

  const limited = await tool.execute({ action: 'grep', pattern: 'needle', path: 'sub_pages/list.mcl', maxMatches: 1 }, {})
  assert.equal(limited.matchCount, 1)
  assert.equal(limited.maxMatches, 1)
  assert.equal(limited.truncated, true, 'hitting maxMatches must say so')
})

test('a dataQuery result over 64 KB is spilled instead of flooding the response', async () => {
  const dir = workspace()
  try {
    const big = 'y'.repeat(100_000)
    const client = fakeClient({
      dataQuery: async () => ({
        collection: 'dev_tasks',
        rows: [{ id: 'task-x', content: big }],
        total: 1,
        returned: 1,
      }),
    })
    const result = await inspectTool(client).execute(
      { targets: ['data'], dataQuery: { collection: 'dev_tasks', limit: 1 } },
      execIn(dir),
    )
    assert.equal(result.ok, true)
    assert.equal(result.result.data.query.truncated, true)
    assert.equal(result.result.data.query.returned, 1)
    assert.equal(result.result.data.query.bytes, utf8Bytes(JSON.stringify({
      collection: 'dev_tasks',
      rows: [{ id: 'task-x', content: big }],
      total: 1,
      returned: 1,
    })))
    assert.ok(result.result.data.query.spill.path.startsWith(join(dir, '.dsh', 'spill')))
    assert.ok(existsSync(result.result.data.query.spill.path))
    assert.ok(utf8Bytes(renderInspectJson(result)) < 4_000, 'the inline response stays small')
    assert.equal(JSON.stringify(result).includes(big), false, 'the 100 KB row is not inlined')
    const spilled = JSON.parse(readFileSync(result.result.data.query.spill.path, 'utf8'))
    assert.equal(spilled.rows[0].content.length, 100_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('without a session workspace the spill still happens and says it is outside the workspace', async () => {
  const tool = inspectTool()
  const result = await tool.execute({ verbosity: 'full' }, {})
  assert.equal(result.truncated, true)
  assert.equal(result._meta.spill.inWorkspace, false)
  assert.ok(existsSync(result._meta.spill.path))
  rmSync(dirname(result._meta.spill.path), { recursive: true, force: true })
})
