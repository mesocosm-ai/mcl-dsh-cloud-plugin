/**
 * Plugin-level DSH client presence and turn worker.
 *
 * One DSH Host process (one Cloud Space plugin instance) keeps:
 *   - one stable random client id + one per-client secret in ctx.credentials;
 *   - one heartbeat timer and one claim long-poll loop (never per Space/tab);
 *   - Web tasks accepted by default; the panel exposes no off switch. The
 *     deployment config may still opt out for a restricted environment.
 *
 * The cloud only stores the SHA-256 of the per-client secret. The account
 * access token stays in TokenStore; secrets are never logged or returned by the
 * normal account status route.
 */

import { randomUUID } from 'node:crypto'
import { runCloudTurn } from './agent-runner.js'

export const AGENT_CLIENT_RECORD_KEY = 'mcl-cloud-space/agent-client'
const RECORD_VERSION = 1
const CLIENT_ID_PREFIX = 'agc_'
const DEFAULT_CLAIM_WAIT_MS = 15_000
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 15_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorCode(error) {
  return String(error?.code || error?.name || 'AGENT_CLIENT_ERROR')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || 'Unknown error')
}

function isAuthError(error) {
  return errorCode(error) === 'AUTH_REQUIRED' || Number(error?.status) === 401
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

export class AgentClientPresence {
  /**
   * @param {{ client: any, tokens: any, config: any, bindings?: any, logger?: any }} options
   */
  constructor({ client, tokens, config, bindings, logger }) {
    this.client = client
    this.tokens = tokens
    this.config = config
    this.bindings = bindings
    this.logger = logger
    this.agentContext = null
    this.agentsAvailable = false
    this.clientId = ''
    this.secret = ''
    this.accepting = config.acceptWebTasks !== false
    this.online = false
    this.running = false
    this.starting = null
    this.loopPromise = null
    this.heartbeatTimer = null
    this.loaded = false
    this.lastHeartbeatAt = ''
    this.lastError = ''
    this.heartbeatMs = Math.max(5, Math.min(60, Number(config.heartbeatSeconds) || 25)) * 1000
    this.leaseSeconds = Math.max(30, Math.min(600, Number(config.leaseSeconds) || 90))
    this.claimWaitMs = Math.max(0, Math.min(25_000, Number(config.claimWaitSeconds) || DEFAULT_CLAIM_WAIT_MS / 1000) * 1000)
  }

  /**
   * Called from an `ctx.inject(['agents'], ...)` scope. Service lookup for the
   * optional Agent helpers stays on the plugin's root context; the injected
   * Agents service itself is passed explicitly to the runner.
   */
  attachAgentContext(agentScope, baseContext) {
    let agents
    try {
      agents = agentScope?.agents ?? (typeof agentScope?.get === 'function' ? agentScope.get('agents') : undefined)
    } catch {
      agents = undefined
    }
    const lookupContext = baseContext ?? agentScope
    this.agentContext = {
      agents,
      get: typeof lookupContext?.get === 'function'
        ? name => lookupContext.get(name)
        : () => undefined,
    }
    this.agentsAvailable = Boolean(agents && typeof agents.create === 'function' && typeof agents.resume === 'function')
    if (this.running) void this.heartbeat()
  }

  capabilities() {
    return this.agentsAvailable ? ['agent_session', 'web_tasks'] : []
  }

  clientInfo() {
    const dshVersion = String(process.env.DSH_VERSION || process.env.DSH_RUNTIME_VERSION || '').trim()
    return {
      client_id: this.clientId || undefined,
      display_name: this.config.agentDisplayName,
      platform: process.platform,
      dsh_version: dshVersion,
      plugin_version: this.config.clientVersion,
      capabilities: this.capabilities(),
      accepting_web_tasks: this.accepting,
    }
  }

  async readRecord() {
    const credentials = this.tokens?.credentials
    if (!credentials || typeof credentials.readRecord !== 'function') return null
    const record = await credentials.readRecord(AGENT_CLIENT_RECORD_KEY)
    if (!isRecord(record) || record.kind !== 'grant' || !isRecord(record.payload)) return null
    const payload = record.payload
    if (payload.apiBase && payload.apiBase !== this.config.apiBase) return null
    return payload
  }

  async persist() {
    const credentials = this.tokens?.credentials
    if (!credentials || typeof credentials.modifyRecord !== 'function') return
    const payload = {
      version: RECORD_VERSION,
      apiBase: this.config.apiBase,
      clientId: this.clientId,
      clientSecret: this.secret,
    }
    await credentials.modifyRecord(AGENT_CLIENT_RECORD_KEY, async () => ({ kind: 'grant', payload }))
  }

  async load() {
    if (this.loaded) return
    this.loaded = true
    let record = null
    try {
      record = await this.readRecord()
    } catch {
      record = null
    }
    if (!isRecord(record)) return
    if (typeof record.clientId === 'string' && record.clientId) this.clientId = record.clientId
    if (typeof record.clientSecret === 'string' && record.clientSecret) this.secret = record.clientSecret
  }

  applyHeartbeatSeconds(seconds) {
    const parsed = Number(seconds)
    if (!Number.isFinite(parsed)) return
    const next = Math.max(5, Math.min(30, parsed)) * 1000
    if (next === this.heartbeatMs) return
    this.heartbeatMs = next
    if (this.running) {
      this.restartHeartbeatTimer()
    }
  }

  restartHeartbeatTimer() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (!this.running) return
    this.heartbeatTimer = setInterval(() => { void this.heartbeat() }, this.heartbeatMs)
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref()
  }

  newClientId() {
    return CLIENT_ID_PREFIX + randomUUID().replace(/-/g, '')
  }

  async registerPresence() {
    await this.load()
    const info = this.clientInfo()
    // Existing identity: re-register with the one-time secret.
    if (this.clientId && this.secret) {
      try {
        const result = await this.client.agentRegister({ ...info, client_id: this.clientId }, this.secret)
        this.afterRegister(result)
        return true
      } catch (error) {
        if (isAuthError(error)) throw error
        const code = errorCode(error)
        if (!['AGENT_CLIENT_UNAUTHORIZED', 'AGENT_CLIENT_NOT_FOUND', 'AGENT_CLIENT_OFFLINE'].includes(code)) throw error
        // The cloud row expired/was removed (or belongs to a rotated secret):
        // register a fresh plugin-level client id.
        this.clientId = ''
        this.secret = ''
      }
    }
    this.clientId = this.newClientId()
    this.secret = ''
    const result = await this.client.agentRegister({ ...info, client_id: this.clientId })
    const secret = typeof result?.client_secret === 'string' ? result.client_secret : ''
    if (!secret) {
      this.clientId = ''
      throw new Error('The cloud returned no DSH client secret.')
    }
    this.secret = secret
    this.afterRegister(result)
    try {
      await this.persist()
    } catch (error) {
      // The presence itself is usable for this process; persistence failure is
      // surfaced in the local status instead of pretending all is well.
      this.lastError = `Could not persist DSH client identity: ${errorMessage(error)}`
    }
    return true
  }

  afterRegister(result) {
    this.online = true
    this.lastError = ''
    this.lastHeartbeatAt = new Date().toISOString()
    if (!isRecord(result)) return
    if (result.client && typeof result.client.client_id === 'string') this.clientId = result.client.client_id
    this.leaseSeconds = Number(result.lease_seconds) || this.leaseSeconds
    this.applyHeartbeatSeconds(result.heartbeat_seconds)
  }

  async ensureStarted() {
    if (this.running) return true
    if (this.starting) return this.starting
    this.starting = (async () => {
      try {
        await this.load()
        let session = null
        try {
          session = await this.tokens.read()
        } catch {
          session = null
        }
        if (!session) {
          this.online = false
          return false
        }
        await this.registerPresence()
        if (!this.secret || !this.clientId) return false
        this.running = true
        try {
          await this.persist()
        } catch (error) {
          this.lastError = `Could not persist DSH client identity: ${errorMessage(error)}`
        }
        this.restartHeartbeatTimer()
        this.startClaimLoop()
        return true
      } catch (error) {
        this.online = false
        this.running = false
        this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
        if (this.logger && typeof this.logger.warn === 'function') {
          this.logger.warn(`mcl-cloud-space: DSH client presence failed (${errorCode(error)})`)
        }
        return false
      } finally {
        this.starting = null
      }
    })()
    return this.starting
  }

  /** Called after login/register/token adoption and at plugin startup. */
  async onAuthChanged() {
    await this.load()
    let session = null
    try {
      session = await this.tokens.read()
    } catch {
      session = null
    }
    if (!session) {
      await this.stop()
      return
    }
    await this.ensureStarted()
  }

  /**
   * Stop the worker. With `disconnect`, best-effort mark the client offline in
   * the cloud before the local tokens are cleared (logout/plugin unload).
   */
  async stop({ disconnect = false } = {}) {
    this.running = false
    this.online = false
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (disconnect && this.clientId && this.secret) {
      try {
        await this.client.agentDisconnect(this.clientId, this.secret)
      } catch {
        // Offline cleanup is best effort; the lease expires on its own.
      }
    }
  }

  async heartbeat() {
    if (!this.running || !this.clientId || !this.secret) return
    try {
      const result = await this.client.agentHeartbeat(this.clientId, this.secret, {
        accepting_web_tasks: this.accepting,
        capabilities: this.capabilities(),
      })
      if (!this.running) return
      this.online = true
      this.lastError = ''
      this.lastHeartbeatAt = new Date().toISOString()
      if (isRecord(result)) {
        this.leaseSeconds = Number(result.lease_seconds) || this.leaseSeconds
        this.applyHeartbeatSeconds(result.heartbeat_seconds)
      }
    } catch (error) {
      if (!this.running) return
      if (isAuthError(error)) {
        this.online = false
        this.lastError = 'AUTH_REQUIRED: sign in again.'
        await this.stop()
        return
      }
      this.online = false
      this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
    }
  }

  startClaimLoop() {
    if (this.loopPromise) return
    this.loopPromise = this.claimLoop()
      .catch(error => {
        this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
      })
      .finally(() => { this.loopPromise = null })
  }

  async claimLoop() {
    let backoff = MIN_BACKOFF_MS
    while (this.running && this.clientId && this.secret) {
      try {
        const result = await this.client.agentClaim(this.clientId, this.secret, this.claimWaitMs)
        if (!this.running) break
        this.online = true
        this.lastError = ''
        this.lastHeartbeatAt = new Date().toISOString()
        backoff = MIN_BACKOFF_MS
        const turn = isRecord(result) ? result.turn : null
        if (isRecord(turn)) {
          await this.handleTurn(turn)
        }
      } catch (error) {
        if (!this.running) break
        if (isAuthError(error)) {
          this.online = false
          this.lastError = 'AUTH_REQUIRED: sign in again.'
          this.running = false
          break
        }
        this.online = false
        this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
        await sleep(backoff)
        backoff = Math.min(MAX_BACKOFF_MS, backoff * 2)
      }
    }
  }

  async handleTurn(turn) {
    if (!this.agentContext || !this.agentsAvailable) {
      await this.complete(turn.id, {
        status: 'failed',
        error_code: 'agent_unavailable',
        error_message: 'The DSH Agent service is not available in this Host.',
      })
      return
    }
    let started = false
    try {
      const outcome = await runCloudTurn(this.agentContext, turn, {
        agentPreset: this.config.agentPreset,
        defaultWorkspace: this.config.defaultWorkspace,
        turnTimeoutMs: this.config.turnTimeoutMs,
        onSession: async (dshSessionId) => {
          await this.client.agentStartTurn(this.clientId, this.secret, turn.id, dshSessionId)
          started = true
        },
        onSessionBound: (dshSessionId, spaceId) => {
          if (this.bindings && typeof this.bindings.bind === 'function') {
            this.bindings.bind(dshSessionId, spaceId)
          }
        },
      })
      if (outcome.ok) {
        await this.complete(turn.id, {
          status: 'idle',
          assistant_message: String(outcome.assistant_message || ''),
        })
      } else {
        await this.complete(turn.id, {
          status: 'failed',
          error_code: String(outcome.error_code || 'agent_run_failed'),
          error_message: String(outcome.error_message || 'The DSH Agent turn failed.'),
          assistant_message: String(outcome.assistant_message || ''),
        })
      }
    } catch (error) {
      // If start-turn was rejected (lease expired / cancelled) completion may
      // also be rejected; never claim success in that case.
      if (!started || !isAuthError(error)) {
        await this.complete(turn.id, {
          status: 'failed',
          error_code: errorCode(error),
          error_message: errorMessage(error),
        }).catch(() => undefined)
      }
      this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
    }
  }

  async complete(turnId, payload) {
    if (!turnId) return
    try {
      await this.client.agentCompleteTurn(this.clientId, this.secret, turnId, payload)
    } catch (error) {
      if (isAuthError(error)) {
        this.online = false
      }
      this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
    }
  }

  /** Background-safe nudge used when the Cloud Space UI opens or focuses. */
  async touch() {
    await this.load()
    let session = null
    try {
      session = await this.tokens.read()
    } catch {
      session = null
    }
    if (!session) {
      this.online = false
      return this.status()
    }
    if (!this.running) {
      await this.ensureStarted()
      return this.status()
    }
    await this.heartbeat()
    return this.status()
  }

  /** Local-only status for the DSH Cloud Space tab. Never includes the secret. */
  status() {
    return {
      client_id: this.clientId,
      online: Boolean(this.running && this.online),
      connected: Boolean(this.running),
      accepting_web_tasks: this.accepting,
      capabilities: this.capabilities(),
      last_heartbeat_at: this.lastHeartbeatAt,
      last_error: this.lastError,
      lease_seconds: this.leaseSeconds,
      heartbeat_seconds: Math.round(this.heartbeatMs / 1000),
      workspace: this.config.defaultWorkspace || '',
      preset: this.config.agentPreset,
      permissions: [
        'cloud_space_* tools (same signed-in account)',
        'DSH preset tools; local file/shell actions keep normal DSH approvals',
      ],
    }
  }

  /** Proof headers for the Host's own runtime/invoke request. */
  agentAuth() {
    if (!this.clientId || !this.secret) return null
    return { clientId: this.clientId, secret: this.secret }
  }
}

export function isAgentAuthError(error) {
  return isAuthError(error)
}
