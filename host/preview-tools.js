/**
 * The cloud_space_preview_* and unified cloud_space_invoke preview branch.
 * These are versioned tool contracts; the actual SDK/browser work is done by
 * the local Runner in preview/runtime, not by a production Space client.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PreviewRunnerClient, discoverPreviewSdk, safeMessage } from './preview-client.js'

const RESULT_SCHEMA = { type: 'object', additionalProperties: true }
const IDLE_MIN = 60
const IDLE_MAX = 3600

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

function textRender(value) {
  return [{ type: 'text', text: JSON.stringify(value, undefined, 2) }]
}

function toolFailure(code, message, details) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

function failureResult(error) {
  return {
    ok: false,
    execution: 'local-preview',
    error: {
      code: String(error?.code || 'PREVIEW_RUNNER_ERROR'),
      message: safeMessage(error?.message || 'Local preview operation failed.'),
      ...(error?.retryable !== undefined ? { retryable: error.retryable } : {}),
      ...(error?.details !== undefined ? { details: error.details } : {}),
    },
  }
}

function normalizePreviewId(value) {
  return asText(value).trim()
}

function previewSource(args, runner) {
  const raw = args.source
  if (!isRecord(raw)) throw toolFailure('INVALID_ARGS', 'source must be an object.')
  const kind = asText(raw.kind)
  if (kind === 'workspace' || kind === 'snapshot') {
    let root = asText(raw.root).trim()
    if (!root) root = runner.effectiveWorkspace()
    else root = runner.effectiveWorkspace(root)
    return { kind, root }
  }
  if (kind === 'seed') return { kind, name: asText(raw.name).trim() }
  if (kind !== 'inline') throw toolFailure('INVALID_ARGS', 'source.kind must be inline, workspace, snapshot or seed.')
  if (!isRecord(raw.sources)) throw toolFailure('INVALID_ARGS', 'inline source needs sources: a path-to-MCL-text object.')
  const result = { kind, sources: {} }
  for (const [path, content] of Object.entries(raw.sources)) {
    if (typeof content !== 'string') throw toolFailure('INVALID_ARGS', `Source ${path} must be a string.`)
    result.sources[path] = content
  }
  if (raw.data !== undefined) {
    if (!isRecord(raw.data)) throw toolFailure('INVALID_ARGS', 'source.data must be an object.')
    result.data = raw.data
  }
  if (raw.collections !== undefined) {
    if (!isRecord(raw.collections)) throw toolFailure('INVALID_ARGS', 'source.collections must be an object.')
    result.collections = raw.collections
  }
  return result
}

function summarizeObservation(value) {
  const o = isRecord(value) ? value : {}
  const shot = o.screenshot && isRecord(o.screenshot)
    ? { artifactId: o.screenshot.artifactId, path: o.screenshot.path, mime: 'image/png', bytes: o.screenshot.bytes, sha256: o.screenshot.sha256, viewport: o.screenshot.viewport, pixels: o.screenshot.pixels, stable: o.screenshot.stable, expiresAt: o.screenshot.expiresAt, ...(o.screenshotError ? { unavailable: o.screenshotError } : {}) }
    : undefined
  return {
    observationId: o.observationId, seq: o.seq, revision: o.revision, revisionDigest: o.revisionDigest, route: o.route, query: o.query,
    stable: o.stable, timedOut: o.timedOut, state: o.state, capturedAt: o.capturedAt,
    execution: o.execution || 'local-preview', surface: o.surface || 'browser', generation: o.generation,
    structure: o.structure, text: typeof o.text === 'string' ? o.text.slice(0, 900) : o.text,
    screenshot: shot, environment: o.environment, runtime: o.runtime, checks: o.checks, focused: o.focused, history: o.history, polling: o.polling,
    evidence: o.evidence,
    ...(o.observationArtifact ? { observationArtifact: o.observationArtifact } : {}),
    ...(o.target ? { target: o.target } : {}),
    ...(o.screenshotError ? { visualUnavailable: o.screenshotError } : {}),
  }
}

// Screenshot delivery is deliberately text + absolute artifact path in this
// release. The installed DSH tool pipeline finalizes synchronously; an async
// attachment finalizer is not a supported contract here. Hosts/models that
// can read PNG files can use the host read_image tool on that path. The JSON
// result never claims the model already received/reviewed pixels.
export function createPreviewTools({ config = {} } = {}) {
  const explicitSdk = config.previewSdkRoot || config.sdkRoot || ''
  const sdkRoot = discoverPreviewSdk(explicitSdk, config.sdkCandidates || [])
  const injectedRunner = config.previewRunner && typeof config.previewRunner.request === 'function' && typeof config.previewRunner.stop === 'function' ? config.previewRunner : null
  // The client's bundled runtime works without plugin config; explicit env
  // overrides stay supported. The resource locations can also be injected by
  // the app shell when embedding Mesocosm outside the standard resource layout.
  const bundledRoots = typeof config.previewBundledSdkRoot === 'function' ? [config.previewBundledSdkRoot()] : []
  const bundledPython = typeof config.previewBundledPython === 'function' ? config.previewBundledPython() : []
  const runner = injectedRunner || new PreviewRunnerClient({
    python: config.previewPython || (bundledPython.length ? bundledPython[0] : undefined),
    sdkRoot: sdkRoot || bundledRoots.find(Boolean) || undefined,
    workspaceRoot: config.previewWorkspaceRoot || config.workspaceRoot || process.cwd(),
    chromePath: config.previewChromePath, idleTimeoutSec: config.previewIdleTimeoutSec || 1800,
    maxActive: config.previewMaxActive || 1, toolTimeoutMs: config.previewToolTimeoutMs || 15000,
    stateDir: config.previewStateDir || undefined, dataDir: config.previewDataDir || undefined,
  })

  async function call(action, args, options) {
    try { return await runner.request(action, args, options) } catch (error) {
      if (error?.payload && isRecord(error.payload)) return error.payload
      return failureResult(error)
    }
  }

  const openTool = {
    name: 'cloud_space_preview_open',
    description: 'Open an isolated local preview of MCL draft sources. Default execution is local-preview: workspace or inline draft → local SDK compile → private Chromium context with the production DOM renderer. Pass source:{kind:"workspace",root?} for the configured local draft, {kind:"inline",sources:{ "main.mcl": "..." }} for ephemeral test sources, {kind:"seed",name:"devspace"} for the bundled named fixture, or {kind:"snapshot",root} for an explicitly authorized portable logical snapshot. Defaults: route "/", viewport 1440×900, appearance "website" (also "desktop", "neutral"), idleTimeoutSec 1800 (60–3600). Returns previewId, fixed revision, provenance, and a first screenshot artifact plus compact visible refs. Run @ui actions or direct page/MCS methods only through cloud_space_invoke with this previewId. No production source, data, files, credentials or external services are touched. Optional cloud comparison and real integrations are not enabled.',
    parameters: {
      source: { type: 'json', required: true, description: 'Draft source: {kind:"workspace",root?} | {kind:"inline",sources:{path:text},data?,collections?} | {kind:"seed",name} | {kind:"snapshot",root}.' },
      route: { type: 'string', description: 'Initial compiled route; default "/". Do not put query in route.' },
      query: { type: 'json', description: 'Optional flat object of string query parameters.' },
      viewport: { type: 'json', description: 'Optional {width,height} in CSS pixels; defaults {width:1440,height:900}.' },
      appearance: { type: 'string', enum: ['website', 'desktop', 'neutral'], description: 'Versioned host appearance: website (default), desktop sidebar, or neutral.' },
      idleTimeoutSec: { type: 'integer', description: 'Idle expiry in seconds, 60–3600, default 1800; based on local wall clock.' },
      scene: { type: 'string', description: 'Optional bounded scene label for observation metadata.' },
      pollPolling: { type: 'boolean', description: 'Automatic polling is not supported. Omit or pass false. Manifests always register paused; explicit @ui.runPoll advances once.' },
    },
    output: { schema: RESULT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args) {
      const input = { ...args }
      try { input.source = previewSource(args, runner) } catch (error) { return failureResult(error) }
      if (input.route !== undefined && asText(input.route).includes('?')) return failureResult(toolFailure('INVALID_ARGS', 'Pass route and query separately.'))
      const result = await call('preview_open', input)
      if (result?.observation && isRecord(result.observation)) result.observation = summarizeObservation(result.observation)
      return result
    },
  }

  const getTool = {
    name: 'cloud_space_preview_get',
    description: 'Read an existing local preview observation, without performing an action or rebuilding a browser. With previewId and no seq returns a compact view of the current observation; pass styles:true for actual computed CSS/layout, interactiveOnly/offset/limit for pageable visible refs, ref/target for one element’s computed style, or seq for a retained historical observation. With seq or artifactId, reads retained stable evidence even after idle expiry; historical refs are never executable. Opening or reading does not refresh human-only artifacts. If expired and no seq/artifactId is supplied, returns PREVIEW_EXPIRED; call cloud_space_preview_open to recover as a new clean preview.',
    parameters: {
      previewId: { type: 'string', required: true, description: 'Preview ID returned by cloud_space_preview_open.' },
      seq: { type: 'integer', description: 'Optional positive observation sequence to read from retained history.' },
      artifactId: { type: 'string', description: 'Optional retained artifact ID (PNG or observation JSON), read-only.' },
      styles: { type: 'boolean', description: 'Include computed styles mapped by ref.' },
      ref: { type: 'string', description: 'Optional current ref for target computed styles.' },
      interactiveOnly: { type: 'boolean', description: 'Filter structure to interactive/landmark nodes.' },
      offset: { type: 'integer', description: 'Structure pagination offset.' },
      limit: { type: 'integer', description: 'Structure page size, 1–120.' },
    },
    output: { schema: RESULT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args) {
      const input = { ...args }
      const result = await call('preview_get', input)
      if (result?.observation && isRecord(result.observation)) {
        const o = result.observation
        // Keep explicit get output bounded; unfiltered pages and full style
        // maps are opt-in. Screenshot metadata stays useful for opening PNGs.
        if (!args.styles && o.styles !== undefined) delete o.styles
        if (!args.ref && !args.styles && o.target !== undefined) delete o.target
        if (!args.seq && !args.artifactId) result.observation = summarizeObservation(o)
      }
      return result
    },
  }

  const resetTool = {
    name: 'cloud_space_preview_reset',
    description: 'Discard all preview-local data/files/UI state and create a new clean preview instance from the SAME fixed revision and original source, route and viewport. Returns a new previewId with a fresh sequence and fresh refs. The old previewId cannot execute, late old responses cannot alter the new instance, and no prior click/save is replayed. Does not reset or publish any production object.',
    parameters: { previewId: { type: 'string', required: true, description: 'Active preview ID to replace.' } },
    output: { schema: RESULT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args) {
      const result = await call('preview_reset', { previewId: normalizePreviewId(args.previewId) })
      if (result?.observation && isRecord(result.observation)) result.observation = summarizeObservation(result.observation)
      return result
    },
  }

  const closeTool = {
    name: 'cloud_space_preview_close',
    description: 'End one local preview and release its Chromium context/process, SDK runtime, private data/files and execution refs. Idempotent: closing an already closed/expired preview reports alreadyClosed without a failure. Stable evidence remains privately readable until its independent retention period. Closing one preview never affects another preview or any production object.',
    parameters: { previewId: { type: 'string', required: true, description: 'Preview ID to release.' } },
    output: { schema: RESULT_SCHEMA, render: (_args, value) => textRender(value) },
    async execute(args) { return await call('preview_close', { previewId: normalizePreviewId(args.previewId) }) },
  }

  const invokePreview = async (args) => {
    const previewId = normalizePreviewId(args.previewId)
    let method = asText(args.method).trim()
    if (!method) return failureResult(toolFailure('INVALID_ARGS', 'method is required; for UI use an @ui.* selector.'))
    let kind = asText(args.kind).trim().toLowerCase() || 'auto'
    if (!['auto', 'mcs', 'page', 'ui'].includes(kind)) return failureResult(toolFailure('INVALID_ARGS', 'kind must be auto, mcs, page or ui.'))
    if (args.args !== undefined && !isRecord(args.args)) return failureResult(toolFailure('INVALID_ARGS', 'args must be an object.'))
    if (args.state !== undefined && !isRecord(args.state)) return failureResult(toolFailure('INVALID_ARGS', 'state must be an object.'))
    if (method.startsWith('@ui.')) {
      kind = 'ui'
    } else if (kind === 'ui') {
      return failureResult(toolFailure('INVALID_ARGS', 'kind "ui" needs method "@ui.<action>".'))
    } else if (method.startsWith('@')) {
      return failureResult(toolFailure('INVALID_ARGS', 'Unsupported action selector. Use @ui.click, @ui.type, @ui.select, @ui.press, @ui.hover, @ui.focus, @ui.scroll, @ui.navigate, @ui.setViewport, @ui.back, @ui.forward, @ui.reload, @ui.closeDialog or @ui.runPoll.'))
    }
    // The backend returns the actual canonical method/route and any business
    // error in one envelope. This adapter never retries a delivered operation.
    const result = await call('invoke', {
      previewId, method, kind, route: args.route, args: args.args || {}, state: args.state || {},
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }, { timeoutMs: runner.toolTimeoutMs + 35_000 })
    if (result?.observation && isRecord(result.observation)) result.observation = summarizeObservation(result.observation)
    if (result?.effect && isRecord(result.effect)) {
      if (result.effect.runtime && isRecord(result.effect.runtime)) {
        result.effect.runtime = { localExecution: result.effect.runtime.localExecution, errors: result.effect.runtime.errors, calls: result.effect.runtime.calls }
      }
      delete result.effect.structure
    }
    return result
  }

  async function close() { await runner.stop() }
  return { tools: [openTool, getTool, resetTool, closeTool], invokePreview, runner, close }
}

export { textRender }
