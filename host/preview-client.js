/**
 * Private DSH Host adapter for the local MCL Preview Runner.
 *
 * The Python Runner owns the SDK instances and Chromium contexts. This module
 * only serialises requests to its stdin/stdout protocol and creates a per-user
 * private state directory. It never forwards hosted Space credentials.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, chmodSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { createHash } from 'node:crypto'

const HOST_ROOT = dirname(fileURLToPath(import.meta.url))
const PREVIEW_ROOT = resolve(HOST_ROOT, '..', 'preview')

function isExecutable(path) {
  try { return !!path && existsSync(path) && realpathSync(path) !== '' } catch { return false }
}

/** Locate the client-owned Python using the actual packaged resource layout.
 *  `Resources/mesocosm-client/mcl-dsh-cloud-plugin/preview` resolves to its
 *  sibling `Resources/backend/python`; dev checkouts do not. Explicit env
 *  hooks or an explicitly passed host path still take precedence in callers.
 */
function bundledPythonCandidates(env = process.env, execPath = process.execPath, previewRoot = PREVIEW_ROOT) {
  const roots = [
    // Packaged layout, including when Electron/Dsh runs a standalone Node binary.
    resolve(previewRoot, '..', '..', '..', 'backend', 'python'),
    // Optional explicit resource root (useful for app shells/tests with a
    // non-standard placement), or Electron's resources directory when set.
    env.MESOCOSM_RESOURCES_PATH ? join(env.MESOCOSM_RESOURCES_PATH, 'backend', 'python') : '',
    env.MESOCOSM_PREVIEW_PYTHON_DIR || '',
    // Original client convention for a self-contained sibling Python payload.
    join(dirname(execPath), '..', 'mesocosm-client', 'python'),
    join(dirname(execPath), '..', 'Resources', 'mesocosm-client', 'python'),
  ].filter(Boolean)
  return [...new Set(roots)].flatMap(root => [join(root, 'bin', 'python3'), join(root, 'bin', 'python'), join(root, 'python.exe'), join(root, 'Scripts', 'python.exe')])
    .filter(candidate => existsSync(candidate))
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  try { chmodSync(path, 0o700) } catch {}
}

function pythonCandidate(explicit) {
  if (explicit) return explicit
  if (process.env.MCL_PREVIEW_PYTHON) return process.env.MCL_PREVIEW_PYTHON
  // Mesocosm ships its Python as Resources/backend/python. Its interpreter
  // already carries Pydantic; preview/runtime supplies the relocatable SDK and
  // websockets payload. An explicit setting above can still choose a dev venv.
  const bundled = bundledPythonCandidates()
  if (bundled.length) return bundled[0]
  for (const candidate of [process.env.MESOCOSM_PYTHON_BIN, process.env.DSH_PYTHON]) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

function safeMessage(value) {
  return String(value || '')
    // Keep diagnostics actionable without echoing local home paths, raw
    // credential-shaped strings or URL userinfo into Agent-visible errors.
    .replace(/(?:file:\/\/)?(?:\/(?:Users|home|private\/var|private\/tmp|var\/folders|root|tmp)\/[^\s"'<>]+|[A-Za-z]:\\[^\s"'<>]+)/g, '[private-path]')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, 'https://[redacted]@')
    .replace(/(?:sk-|gh[pousr]_|npm_|Bearer\s+|(?:access[_-]?)?token[=:]\s*|api[_-]?key[=:]\s*)[^\s"']+/gi, '[redacted]')
    .slice(0, 300)
}

export class PreviewRunnerClient {
  constructor(options = {}) {
    this.python = pythonCandidate(options.python)
    this.sdkRoot = options.sdkRoot || process.env.MCL_PREVIEW_SDK_ROOT || ''
    this.workspaceRoot = options.workspaceRoot || process.cwd()
    this.chromePath = options.chromePath || process.env.MCL_PREVIEW_CHROME || ''
    this.idleTimeoutSec = Number(options.idleTimeoutSec || 1800)
    this.maxActive = Math.max(1, Math.min(8, Number(options.maxActive || 1)))
    this.toolTimeoutMs = Math.max(500, Math.min(120_000, Number(options.toolTimeoutMs || 15_000)))
    const base = options.stateDir || process.env.MCL_PREVIEW_STATE_DIR || join(homedir(), '.mcl-preview')
    this.stateDir = resolve(base)
    this.dataDir = resolve(options.dataDir || process.env.MCL_PREVIEW_DATA_DIR || join(this.stateDir, 'data'))
    this.child = null
    this.nextId = 0
    this.pending = new Map()
    this.ready = false
    this.starting = null
    this.lastError = null
    this.posix = process.platform !== 'win32'
  }

  effectiveWorkspace(requested) {
    const candidate = requested ? resolve(String(requested)) : this.workspaceRoot
    // The Host configuration fixes the workspace boundary. A model cannot
    // point a preview at an arbitrary directory through a tool argument.
    if (this.workspaceRoot) {
      let allowed, asked
      try { allowed = realpathSync(this.workspaceRoot); asked = realpathSync(candidate) } catch { allowed = resolve(this.workspaceRoot); asked = candidate }
      if (asked !== allowed && !asked.startsWith(allowed + '/') && !asked.startsWith(allowed + '\\')) {
        throw Object.assign(new Error('The preview source root is outside the configured workspace boundary.'), { code: 'INVALID_SOURCE' })
      }
    }
    return candidate
  }

  async start() {
    if (this.child && this.ready) return
    if (this.starting) return await this.starting
    if (!this.sdkRoot) {
      throw Object.assign(new Error('Local preview SDK is not configured. Set previewSdkRoot in plugin settings or install the Mesocosm client runtime.'), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' })
    }
    const bundledSdk = join(PREVIEW_ROOT, 'runtime', 'sdk')
    const bundledTransport = join(PREVIEW_ROOT, 'runtime', 'vendor', 'websockets')
    // A packaged client runs entirely from its bundled SDK + Python transport.
    // A source checkout without those files keeps the configurable SDK/venv
    // path; look for both rather than failing partway through a run.
    if (resolve(this.sdkRoot) === resolve(bundledSdk) && (!existsSync(join(bundledTransport, 'sync', 'client.py')) || !existsSync(join(bundledSdk, 'mcl_sdk', 'application', 'compiler', 'page_compiler.py')))) {
      throw Object.assign(new Error('The bundled local preview runtime is incomplete or does not match this client build.'), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' })
    }
    privateDirectory(this.stateDir)
    privateDirectory(this.dataDir)
    const runtime = join(PREVIEW_ROOT, 'runtime')
    this.starting = new Promise((resolveReady, rejectReady) => {
      let settled = false
      const fail = error => {
        if (!settled) { settled = true; rejectReady(error) }
      }
      const env = {
        PATH: process.env.PATH || '/usr/bin:/bin', // closed executable search path
        LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC',
        PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: runtime,
        MCL_PREVIEW_BROWSER_NO_SANDBOX: process.env.MCL_PREVIEW_BROWSER_NO_SANDBOX || (process.env.DSH_SANDBOX_MODE ? '1' : '0'),
      }
      // No provider/DSH credentials, MCP config, auth tokens, proxy credentials
      // or production DB URLs enter the preview process environment.
      try {
        this.child = spawn(this.python, ['-m', 'mcl_preview.runner', '--state-dir', this.stateDir, '--data-dir', this.dataDir,
          '--sdk-root', this.sdkRoot, '--workspace-root', this.workspaceRoot, '--idle-timeout', String(this.idleTimeoutSec),
          '--max-active', String(this.maxActive), '--tool-timeout-ms', String(this.toolTimeoutMs), '--chrome-path', this.chromePath],
        { cwd: this.stateDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      } catch (error) {
        fail(Object.assign(new Error(`Cannot start the local preview runtime: ${safeMessage(error.message)}`), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' }))
        return
      }
      const child = this.child
      let stderrTail = ''
      child.stderr?.on('data', chunk => { stderrTail = (stderrTail + String(chunk)).slice(-1200) })
      child.on('error', error => {
        this.lastError = safeMessage(error.message)
        for (const { reject } of this.pending.values()) reject(Object.assign(new Error(this.lastError), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' }))
        this.pending.clear()
        this.ready = false
        fail(Object.assign(new Error(`Cannot start local preview runtime (${this.python}): ${safeMessage(error.message)}`), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' }))
      })
      const lines = createInterface({ input: child.stdout })
      lines.on('line', line => {
        let message
        try { message = JSON.parse(line) } catch { return }
        if (message.ready === true) {
          this.ready = true
          settled = true
          resolveReady()
          return
        }
        const waiter = this.pending.get(message.id)
        if (!waiter) return
        this.pending.delete(message.id)
        if (message.ok === false) {
          const payload = message.result || {}
          const error = Object.assign(new Error(payload.error?.message || 'Preview Runner rejected the request'), { code: payload.error?.code || 'RUNTIME_ERROR', details: payload.error?.details, payload })
          waiter.reject(error)
        } else waiter.resolve(message.result)
      })
      const ended = () => {
        this.ready = false
        this.child = null
        this.starting = null
        for (const { reject } of this.pending.values()) reject(Object.assign(new Error('The local preview Runner stopped. Start it again; no delivered action will be replayed.'), { code: 'PREVIEW_EXPIRED' }))
        this.pending.clear()
        fail(Object.assign(new Error(`Local preview runtime exited before it was ready.${stderrTail ? ' Check previewPython / previewSdkRoot and Chromium installation.' : ''}`), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' }))
      }
      child.on('close', ended)
    })
    try { await this.starting } finally { this.starting = null }
  }

  async request(action, args = {}, { timeoutMs = this.toolTimeoutMs + 15_000 } = {}) {
    await this.start()
    if (!this.child || !this.ready) throw Object.assign(new Error('The local preview Runner is not running.'), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' })
    const child = this.child
    const id = ++this.nextId
    return await new Promise((resolveResponse, rejectResponse) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        // A timed-out action may already have been delivered. Do not retry.
        this.pending.delete(id)
        rejectResponse(Object.assign(new Error('The local preview Runner did not answer within its request budget. A delivered action will not be replayed.'), { code: 'SETTLE_TIMEOUT' }))
      }, timeoutMs)
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolveResponse(value) }, reject: error => { clearTimeout(timer); rejectResponse(error) } })
      try {
        child.stdin.write(JSON.stringify({ id, action, args }) + '\n')
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectResponse(Object.assign(new Error('Could not write to the local preview Runner.'), { code: 'PREVIEW_RUNTIME_UNAVAILABLE' }))
      }
    })
  }

  async stop() {
    if (!this.child) return
    try { await this.request('shutdown', {}, { timeoutMs: 7000 }) } catch {}
    this.child?.stdin?.end()
    this.ready = false
  }
}

/** Locate a default SDK checkout only for the documented developer setup.
 *  Configuration may always supply an explicit previewSdkRoot.
 */
export function discoverPreviewSdk(explicit = '', extra = []) {
  if (explicit) return resolve(explicit)
  const candidates = [
    ...(process.env.MCL_PREVIEW_SDK_ROOT ? [process.env.MCL_PREVIEW_SDK_ROOT] : []),
    // Client-owned minimal Python SDK. Its root directly contains mcl_sdk/,
    // unlike a full SDK workspace whose root is one level above mcl_sdk/.
    join(PREVIEW_ROOT, 'runtime', 'sdk'),
    ...extra,
    join(process.cwd(), 'mcl_sdk'),
    join(process.cwd(), '..', 'mesocosm', 'mcl_sdk'),
    join(process.cwd(), '..', 'mcl_sdk'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'mcl_sdk', 'application', 'compiler', 'page_compiler.py'))) return candidate
    // Backward-compatible SDK package path (…/mcl_sdk): normalize to the
    // parent expected by SdkPreviewHost instead of treating it as a workspace.
    if (existsSync(join(candidate, 'application', 'compiler', 'page_compiler.py'))) return resolve(candidate, '..')
  }
  return ''
}

export { HOST_ROOT, PREVIEW_ROOT, bundledPythonCandidates, safeMessage }
