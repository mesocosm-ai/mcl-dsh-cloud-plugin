/**
 * Pure shaping for `cloud_space_inspect`.
 *
 * The tool used to return the full compile output: every page method with its
 * schema, every service method (including `_` internals), the whole root table
 * and all diagnostics. On a real Space that was ~184 KB and the Host truncated
 * it. These helpers keep the decision about *what to show* separate from the
 * transport, so the budget tests can measure exactly what the tool renders.
 *
 * No I/O here: everything is a pure function of the runtime payload.
 *
 * @module @mcl-space/dsh-cloud-plugin/host/inspect-shape
 */

/** `verbosity` levels, from cheapest to widest. */
export const VERBOSITIES = Object.freeze(['summary', 'schema', 'full'])
/** `diagnostics` views. */
export const DIAGNOSTIC_VIEWS = Object.freeze(['summary', 'full'])
/** `roots` views. */
export const ROOT_VIEWS = Object.freeze(['user', 'all'])

/**
 * A two-segment prefix (`devspace_task_`, `devspace_col_`) identifies a
 * namespaced root family. Only families with at least this many members are
 * treated as sharded internal storage; smaller families stay visible.
 */
const SHARD_PREFIX = /^([A-Za-z0-9]+[_-][A-Za-z0-9]+[_-])/
const MIN_SHARD_GROUP = 5

/** Pretty-print up to this many bytes; larger payloads render compact. */
export const PRETTY_LIMIT_BYTES = 4_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

function failure(code, message, details) {
  const error = new Error(message)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

/** Runtime methods whose name starts with `_` are implementation details. */
export function isInternalName(name) {
  return asText(name).startsWith('_')
}

/** @returns {'summary'|'schema'|'full'} */
export function normalizeVerbosity(value) {
  const text = asText(value).trim().toLowerCase()
  if (!text) return 'summary'
  if (!VERBOSITIES.includes(text)) {
    throw failure('INVALID_VERBOSITY', `verbosity must be one of ${VERBOSITIES.join(', ')}.`)
  }
  return text
}

/** @returns {'summary'|'full'} */
export function normalizeDiagnosticView(value) {
  const text = asText(value).trim().toLowerCase()
  if (!text) return 'summary'
  if (!DIAGNOSTIC_VIEWS.includes(text)) {
    throw failure('INVALID_DIAGNOSTICS_VIEW', `diagnostics must be one of ${DIAGNOSTIC_VIEWS.join(', ')}.`)
  }
  return text
}

/** @returns {'user'|'all'} */
export function normalizeRootsView(value) {
  const text = asText(value).trim().toLowerCase()
  if (!text) return 'user'
  if (!ROOT_VIEWS.includes(text)) {
    throw failure('INVALID_ROOTS_VIEW', `roots must be one of ${ROOT_VIEWS.join(', ')}.`)
  }
  return text
}

/**
 * Accept one method name or a list of names; blank entries are ignored and
 * duplicates collapse.
 * @returns {string[]}
 */
export function normalizeMethodFilter(value) {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  const names = []
  for (const item of list) {
    const name = asText(item).trim()
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

/** One page method at the requested level. */
export function shapePageMethod(row, verbosity) {
  if (verbosity === 'summary') return { name: row.name }
  const shaped = {
    name: row.name,
    key: row.key,
    route: row.route,
    namespace: row.namespace,
    description: row.description,
    access: row.access,
    input: row.input,
    input_schema: row.input_schema,
  }
  if (verbosity === 'full') {
    shaped.return = row.return
    shaped.execution_mode = row.execution_mode
  }
  return shaped
}

/** One service method at the requested level. */
export function shapeServiceMethod(row, verbosity) {
  if (verbosity === 'summary') {
    const shaped = { name: row.name, access: row.access }
    if (row.description) shaped.description = row.description
    return shaped
  }
  const shaped = {
    name: row.name,
    key: row.key,
    route: row.route,
    namespace: row.namespace,
    description: row.description,
    access: row.access,
    input: row.input,
    input_schema: row.input_schema,
    return: row.return,
  }
  if (verbosity === 'full') shaped.execution_mode = row.execution_mode
  return shaped
}

/**
 * Diagnostics grouped by code. `summary` is what a caller usually needs: the
 * nine identical `MCS-FLOW-002` rows collapse to one line with a count.
 *
 * @param {unknown} list runtime diagnostics
 * @param {{full?: boolean}} [options]
 * @returns {{total: number, codes?: object[], items?: object[]}}
 */
export function aggregateDiagnostics(list, { full = false } = {}) {
  const rows = (Array.isArray(list) ? list : []).filter(isRecord)
  if (full) return { total: rows.length, items: rows }
  const byCode = new Map()
  for (const row of rows) {
    const code = asText(row.code) || 'DIAGNOSTIC'
    const entry = byCode.get(code) ?? {
      code,
      severity: asText(row.severity),
      count: 0,
      first_message: '',
      triggers_fallback: false,
    }
    entry.count += 1
    if (!entry.first_message) entry.first_message = asText(row.message).slice(0, 140)
    if (row.triggers_fallback === true) entry.triggers_fallback = true
    byCode.set(code, entry)
  }
  const codes = [...byCode.values()]
    .map(entry => (entry.triggers_fallback ? entry : { ...entry, triggers_fallback: undefined }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
  return { total: rows.length, codes }
}

/** Stable digest of an aggregated diagnostics block, for `unchanged` detection. */
export function diagnosticsDigest(aggregated) {
  if (!isRecord(aggregated) || !Array.isArray(aggregated.codes)) return ''
  return JSON.stringify(aggregated.codes.map(entry => [entry.code, entry.severity, entry.count]))
}

/**
 * Split roots into user-visible names and collapsed internal families.
 *
 * A family is collapsed only when it has a two-segment prefix and at least
 * `MIN_SHARD_GROUP` members, so `devspace_task_task-*` (79) and
 * `devspace_col_*` (8) collapse while two or three unrelated roots keep their
 * names.
 *
 * @param {unknown} roots
 * @returns {{user: string[], collapsed: {prefix: string, count: number}[], total: number}}
 */
export function groupRoots(roots) {
  const names = (Array.isArray(roots) ? roots : []).map(asText).filter(Boolean)
  const families = new Map()
  const user = []
  for (const name of names) {
    const match = SHARD_PREFIX.exec(name)
    if (match === null) {
      user.push(name)
      continue
    }
    const prefix = match[1]
    const members = families.get(prefix) ?? []
    members.push(name)
    families.set(prefix, members)
  }
  const collapsed = []
  for (const [prefix, members] of families) {
    if (members.length >= MIN_SHARD_GROUP) collapsed.push({ prefix, count: members.length })
    else user.push(...members)
  }
  user.sort()
  collapsed.sort((a, b) => b.count - a.count || a.prefix.localeCompare(b.prefix))
  return { user, collapsed, total: names.length }
}

/**
 * Per-target counts and omitted fields for a payload that exceeded the budget.
 * The point is that a caller can decide what to do next without opening the
 * spilled file.
 *
 * @param {object} result inspect `result` block
 */
export function summarizeInspect(result) {
  const summary = {}
  const text = []
  if (isRecord(result?.mcl)) {
    const pages = Array.isArray(result.mcl.pages) ? result.mcl.pages : []
    const methods = Array.isArray(result.mcl.page_methods) ? result.mcl.page_methods : []
    const count = methods.length > 0
      ? methods.length
      : pages.reduce((total, page) => total + (Number(page?.method_count) || 0), 0)
    summary.mcl = {
      pages: pages.length,
      pageMethods: count,
      routes: pages.map(page => asText(page?.route)).filter(Boolean),
      omitted: ['pages[].methods', 'page_methods[].input_schema'],
    }
    text.push(`mcl: ${pages.length} pages / ${count} page methods (schemas omitted)`)
  }
  if (isRecord(result?.mcs)) {
    const methods = Array.isArray(result.mcs.methods) ? result.mcs.methods : []
    const internal = Number.isFinite(Number(result.mcs.internal_count))
      ? Number(result.mcs.internal_count)
      : methods.filter(method => isInternalName(method?.name)).length
    summary.mcs = { methods: methods.length, internal, omitted: ['methods[].input_schema', 'methods[].return'] }
    text.push(`mcs: ${methods.length} methods (schemas omitted, ${internal} internal)`)
  }
  if (isRecord(result?.data)) {
    const collections = Array.isArray(result.data.collections) ? result.data.collections : []
    const roots = result.data.roots
    const total = Number.isFinite(Number(result.data.roots_total))
      ? Number(result.data.roots_total)
      : Array.isArray(roots)
        ? roots.length
        : Number(roots?.total) || 0
    const visible = Array.isArray(roots)
      ? roots.length
      : (Array.isArray(roots?.user) ? roots.user.length : total)
    summary.data = {
      collections: collections.length,
      roots: total,
      visibleRoots: visible,
      collapsed: Math.max(0, total - visible),
      omitted: ['data.query.rows'],
    }
    text.push(`data: ${collections.length} collections, ${total} roots (${Math.max(0, total - visible)} collapsed)`)
  }
  if (Array.isArray(result?.files) || isRecord(result?.files)) {
    const files = Array.isArray(result.files) ? result.files : []
    summary.files = { files: files.length }
    text.push(`files: ${files.length} files`)
  }
  if (isRecord(result?.source)) {
    summary.source = { path: asText(result.source.path), lines: Number(result.source.lines) || 0 }
    text.push(`source: ${asText(result.source.path)} (${Number(result.source.lines) || 0} lines)`)
  }
  if (Array.isArray(result?.methods) || isRecord(result?.methods)) {
    summary.methods = { matched: Array.isArray(result.methods) ? result.methods.length : 0 }
  }
  if (Array.isArray(result?.methodMissing) && result.methodMissing.length > 0) {
    summary.methods = { ...(summary.methods ?? {}), missing: result.methodMissing }
  }
  summary.text = text
  return summary
}

/** UTF-8 byte length of one rendered result. */
export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/**
 * The one renderer for `cloud_space_inspect`: pretty JSON while it stays small,
 * compact JSON past `prettyLimit`, so indentation never doubles a big payload.
 * The budget check and `output.render` must call this same function.
 *
 * The mode is chosen from a probe without `_meta`, so writing `_meta.bytes`
 * (which changes the payload's own length) can never flip the mode and make
 * the reported size disagree with the rendered one.
 */
export function renderInspectJson(value, { prettyLimit = PRETTY_LIMIT_BYTES } = {}) {
  const probe = { ...value }
  delete probe._meta
  const compact = utf8Bytes(JSON.stringify(probe, undefined, 2)) > prettyLimit
  return compact ? JSON.stringify(value) : JSON.stringify(value, undefined, 2)
}
