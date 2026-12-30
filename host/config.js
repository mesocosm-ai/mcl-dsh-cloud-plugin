/**
 * Bundle configuration: defaults, validation, and the optional schemastery
 * schema DSH reads for its settings surfaces.
 *
 * The Host half is plain ESM and never imports a runtime DSH package. The
 * schema is created only when `@deepseek-ai/schemastery` resolves:
 *
 *   - inside DSH the package is installed from `dependencies` and the loader
 *     sees a real schema (settings UI, validation, defaults);
 *   - in `node --test` on a bare checkout the import fails, `Config` stays
 *     `undefined`, and `normalizeConfig` still applies exactly the same
 *     defaults. No DSH installation is needed to test the Host.
 */

export const DEFAULTS = Object.freeze({
  apiBase: 'https://api.mesocosm.im/api/cloud/v1',
  webOrigin: 'https://www.mesocosm.im',
  clientVersion: 'dsh-cloud-plugin/0.15.0',
  timeoutMs: 30_000,
  allowInsecureHttp: false,
  // Plugin-level DSH Agent worker (one connection per plugin instance).
  agentDisplayName: 'DeepSeek Harness',
  // Web-origin tasks are accepted by default. The Cloud Space panel has no
  // switch; this remains a deployment-level opt-out only.
  acceptWebTasks: true,
  agentPreset: 'standard',
  defaultWorkspace: '',
  // Optional path to a local mesocosm/mcl_sdk checkout. When set, the
  // read-only `render` action can load browser/dist + its jsdom dependency
  // instead of answering render.available=false.
  renderSdkDir: '',
  // Local MCL Preview (separate from hosted Space tools). The SDK checkout
  // embeds mcl_sdk + its Python dependencies; Chromium is discovered locally.
  // Empty means discover the client-bundled runtime beside the plugin;
  // a developer checkout / venv or explicit app resource path can override.
  previewSdkRoot: '',
  previewPython: '',
  previewChromePath: '',
  previewWorkspaceRoot: '',
  previewStateDir: '',
  previewDataDir: '',
  previewIdleTimeoutSec: 1800,
  previewMaxActive: 1,
  previewToolTimeoutMs: 15_000,
  // File uploads ride the Space file library. A deployment can disable them
  // without removing the route, which is also the rollback switch.
  fileUpload: true,
  heartbeatSeconds: 25,
  leaseSeconds: 90,
  claimWaitSeconds: 15,
  // Cloud turns across *different* sessions may run at the same time. One
  // session still runs one turn at a time (the cloud answers session_busy).
  // Keeping this above 1 is what stops a dispatch made while another Agent
  // session is working from expiring in the five-minute pending queue.
  maxConcurrentTurns: 3,
  turnTimeoutMs: 1_800_000,
})

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function trimEndSlash(value) {
  return value.replace(/\/+$/, '')
}

/**
 * Validate and fill in defaults. Throws a plain Error on a bad configuration;
 * the plugin loader reports that before any route is registered.
 * @param {Record<string, unknown> | undefined} input
 */
export function normalizeConfig(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const pick = (key, fallback) => (raw[key] === undefined || raw[key] === null ? fallback : raw[key])

  const apiBaseRaw = pick('apiBase', DEFAULTS.apiBase)
  if (typeof apiBaseRaw !== 'string' || apiBaseRaw.trim() === '') {
    throw new Error('mcl-cloud-space: apiBase must be a non-empty http(s) URL')
  }
  const apiBase = trimEndSlash(apiBaseRaw.trim())
  if (!isHttpUrl(apiBase)) throw new Error(`mcl-cloud-space: apiBase must be an http(s) URL: ${apiBaseRaw}`)
  const apiUrl = new URL(apiBase)
  if (apiUrl.username || apiUrl.password) {
    throw new Error('mcl-cloud-space: apiBase must not embed credentials')
  }
  if (apiUrl.search || apiUrl.hash) {
    throw new Error('mcl-cloud-space: apiBase must be a plain base URL without query or fragment')
  }
  if (apiUrl.protocol === 'http:') {
    const insecureAllowed = pick('allowInsecureHttp', DEFAULTS.allowInsecureHttp) === true
    if (!isLoopbackHostname(apiUrl.hostname) && !insecureAllowed) {
      throw new Error(
        `mcl-cloud-space: apiBase uses http for ${apiUrl.hostname}; use https, loopback, or set allowInsecureHttp: true`,
      )
    }
  }

  const webOriginRaw = pick('webOrigin', DEFAULTS.webOrigin)
  if (typeof webOriginRaw !== 'string') throw new Error('mcl-cloud-space: webOrigin must be a string')
  // Empty means the Mesocosm website default. This is the product site, not
  // the DSH listener: "Open in Mesocosm" must leave the harness for the Space.
  const webOrigin = trimEndSlash(webOriginRaw.trim()) || DEFAULTS.webOrigin
  if (webOrigin !== '' && !isHttpUrl(webOrigin)) {
    throw new Error(`mcl-cloud-space: webOrigin must be an http(s) URL: ${webOriginRaw}`)
  }

  const clientVersionRaw = pick('clientVersion', DEFAULTS.clientVersion)
  if (typeof clientVersionRaw !== 'string' || clientVersionRaw.trim() === '' || /[\r\n]/.test(clientVersionRaw)) {
    throw new Error('mcl-cloud-space: clientVersion must be a single-line string')
  }
  const clientVersion = clientVersionRaw.trim()

  const timeoutRaw = pick('timeoutMs', DEFAULTS.timeoutMs)
  const timeoutMs = Number(timeoutRaw)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000) {
    throw new Error('mcl-cloud-space: timeoutMs must be a number between 1000 and 300000')
  }

  const agentDisplayNameRaw = pick('agentDisplayName', DEFAULTS.agentDisplayName)
  if (typeof agentDisplayNameRaw !== 'string' || agentDisplayNameRaw.trim() === '' || agentDisplayNameRaw.trim().length > 80 || /[\r\n]/.test(agentDisplayNameRaw)) {
    throw new Error('mcl-cloud-space: agentDisplayName must be a single-line string of at most 80 characters')
  }
  const acceptWebTasks = pick('acceptWebTasks', DEFAULTS.acceptWebTasks) === true
  const agentPresetRaw = pick('agentPreset', DEFAULTS.agentPreset)
  if (typeof agentPresetRaw !== 'string' || agentPresetRaw.trim() === '' || agentPresetRaw.trim().length > 64 || /[\r\n]/.test(agentPresetRaw)) {
    throw new Error('mcl-cloud-space: agentPreset must be a single-line string of at most 64 characters')
  }
  const defaultWorkspaceRaw = pick('defaultWorkspace', DEFAULTS.defaultWorkspace)
  if (typeof defaultWorkspaceRaw !== 'string' || /[\u0000-\u001f\u007f]/.test(defaultWorkspaceRaw)) {
    throw new Error('mcl-cloud-space: defaultWorkspace must be a string without control characters')
  }
  const defaultWorkspace = defaultWorkspaceRaw.trim()
  if (defaultWorkspace !== '' && !(defaultWorkspace.startsWith('/') || /^[A-Za-z]:[\\/]/.test(defaultWorkspace))) {
    throw new Error('mcl-cloud-space: defaultWorkspace must be empty or an absolute path')
  }
  const renderSdkDirRaw = pick('renderSdkDir', DEFAULTS.renderSdkDir)
  if (typeof renderSdkDirRaw !== 'string' || /[\u0000-\u001f\u007f]/.test(renderSdkDirRaw)) {
    throw new Error('mcl-cloud-space: renderSdkDir must be a string without control characters')
  }
  const renderSdkDir = renderSdkDirRaw.trim()
  if (renderSdkDir !== '' && !(renderSdkDir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(renderSdkDir))) {
    throw new Error('mcl-cloud-space: renderSdkDir must be empty or an absolute path')
  }
  const optionalPath = (key) => {
    const raw = pick(key, DEFAULTS[key])
    if (typeof raw !== 'string' || /[\u0000-\u001f\u007f]/.test(raw)) {
      throw new Error(`mcl-cloud-space: ${key} must be a string without control characters`)
    }
    const value = raw.trim()
    if (value !== '' && !(value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))) {
      throw new Error(`mcl-cloud-space: ${key} must be empty or an absolute path`)
    }
    return value
  }
  const previewSdkRoot = optionalPath('previewSdkRoot')
  const previewPython = optionalPath('previewPython')
  const previewChromePath = optionalPath('previewChromePath')
  const previewWorkspaceRoot = optionalPath('previewWorkspaceRoot')
  const previewStateDir = optionalPath('previewStateDir')
  const previewDataDir = optionalPath('previewDataDir')
  const previewIdleRaw = pick('previewIdleTimeoutSec', DEFAULTS.previewIdleTimeoutSec)
  const previewIdleTimeoutSec = Number(previewIdleRaw)
  if (!Number.isInteger(previewIdleTimeoutSec) || previewIdleTimeoutSec < 60 || previewIdleTimeoutSec > 3600) {
    throw new Error('mcl-cloud-space: previewIdleTimeoutSec must be an integer between 60 and 3600')
  }
  const previewMaxActiveRaw = pick('previewMaxActive', DEFAULTS.previewMaxActive)
  const previewMaxActive = Number(previewMaxActiveRaw)
  if (!Number.isInteger(previewMaxActive) || previewMaxActive < 1 || previewMaxActive > 8) {
    throw new Error('mcl-cloud-space: previewMaxActive must be an integer between 1 and 8')
  }
  const previewTimeoutRaw = pick('previewToolTimeoutMs', DEFAULTS.previewToolTimeoutMs)
  const previewToolTimeoutMs = Number(previewTimeoutRaw)
  if (!Number.isInteger(previewToolTimeoutMs) || previewToolTimeoutMs < 500 || previewToolTimeoutMs > 120000) {
    throw new Error('mcl-cloud-space: previewToolTimeoutMs must be an integer between 500 and 120000')
  }
  const fileUploadRaw = pick('fileUpload', DEFAULTS.fileUpload)
  if (typeof fileUploadRaw !== 'boolean') {
    throw new Error('mcl-cloud-space: fileUpload must be a boolean')
  }
  const numberInRange = (key, min, max, integer = true) => {
    const value = Number(pick(key, DEFAULTS[key]))
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new Error(`mcl-cloud-space: ${key} must be ${integer ? 'an integer ' : ''}between ${min} and ${max}`)
    }
    return value
  }
  const heartbeatSeconds = numberInRange('heartbeatSeconds', 5, 60)
  const leaseSeconds = numberInRange('leaseSeconds', 30, 600)
  const claimWaitSeconds = numberInRange('claimWaitSeconds', 1, 25)
  if (leaseSeconds < heartbeatSeconds * 2) {
    throw new Error('mcl-cloud-space: leaseSeconds must be at least twice heartbeatSeconds')
  }
  const maxConcurrentTurns = numberInRange('maxConcurrentTurns', 1, 8)
  const turnTimeoutMs = numberInRange('turnTimeoutMs', 10_000, 3_600_000)

  return Object.freeze({
    apiBase,
    webOrigin,
    clientVersion,
    timeoutMs: Math.floor(timeoutMs),
    allowInsecureHttp: pick('allowInsecureHttp', DEFAULTS.allowInsecureHttp) === true,
    agentDisplayName: agentDisplayNameRaw.trim(),
    acceptWebTasks,
    agentPreset: agentPresetRaw.trim(),
    defaultWorkspace,
    renderSdkDir,
    previewSdkRoot,
    previewPython,
    previewChromePath,
    previewWorkspaceRoot,
    previewStateDir,
    previewDataDir,
    previewIdleTimeoutSec,
    previewMaxActive,
    previewToolTimeoutMs,
    fileUpload: fileUploadRaw,
    heartbeatSeconds,
    leaseSeconds,
    claimWaitSeconds,
    maxConcurrentTurns,
    turnTimeoutMs,
  })
}

/** Mesocosm website origin for the "Open in Mesocosm" deep link. */
export function resolveWebOrigin(config) {
  return config.webOrigin || DEFAULTS.webOrigin
}

let Config
try {
  const loaded = await import('@deepseek-ai/schemastery')
  const z = loaded.default ?? loaded
  Config = z.object({
    apiBase: z.string().default(DEFAULTS.apiBase),
    webOrigin: z.string().default(DEFAULTS.webOrigin),
    clientVersion: z.string().default(DEFAULTS.clientVersion),
    timeoutMs: z.number().min(1_000).max(300_000).default(DEFAULTS.timeoutMs),
    allowInsecureHttp: z.boolean().default(DEFAULTS.allowInsecureHttp),
    agentDisplayName: z.string().default(DEFAULTS.agentDisplayName),
    acceptWebTasks: z.boolean().default(DEFAULTS.acceptWebTasks),
    agentPreset: z.string().default(DEFAULTS.agentPreset),
    defaultWorkspace: z.string().default(DEFAULTS.defaultWorkspace),
    renderSdkDir: z.string().default(DEFAULTS.renderSdkDir),
    previewSdkRoot: z.string().default(DEFAULTS.previewSdkRoot),
    previewPython: z.string().default(DEFAULTS.previewPython),
    previewChromePath: z.string().default(DEFAULTS.previewChromePath),
    previewWorkspaceRoot: z.string().default(DEFAULTS.previewWorkspaceRoot),
    previewStateDir: z.string().default(DEFAULTS.previewStateDir),
    previewDataDir: z.string().default(DEFAULTS.previewDataDir),
    previewIdleTimeoutSec: z.number().min(60).max(3600).default(DEFAULTS.previewIdleTimeoutSec),
    previewMaxActive: z.number().min(1).max(8).default(DEFAULTS.previewMaxActive),
    previewToolTimeoutMs: z.number().min(500).max(120000).default(DEFAULTS.previewToolTimeoutMs),
    fileUpload: z.boolean().default(DEFAULTS.fileUpload),
    heartbeatSeconds: z.number().min(5).max(60).default(DEFAULTS.heartbeatSeconds),
    leaseSeconds: z.number().min(30).max(600).default(DEFAULTS.leaseSeconds),
    claimWaitSeconds: z.number().min(1).max(25).default(DEFAULTS.claimWaitSeconds),
    maxConcurrentTurns: z.number().min(1).max(8).default(DEFAULTS.maxConcurrentTurns),
    turnTimeoutMs: z.number().min(10_000).max(3_600_000).default(DEFAULTS.turnTimeoutMs),
  })
} catch {
  Config = undefined
}

export { Config }
