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
import { createTurnRelay } from './turn-relay.js'

export const AGENT_CLIENT_RECORD_KEY = 'mcl-cloud-space/agent-client'
const RECORD_VERSION = 1
const CLIENT_ID_PREFIX = 'agc_'
const DEFAULT_CLAIM_WAIT_MS = 15_000
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 15_000
/** How often a stopped presence retries itself without any UI interaction. */
const WATCHDOG_MS = 30_000

/**
 * How many cloud turns this Host may execute at the same time.
 *
 * The cloud already serialises one session's turns (`session_busy`) and the
 * claim contract allows a client to hold more than one claimed turn, so the
 * cap only bounds local resource use. It must be greater than one: the cloud
 * gives a pending turn a five-minute TTL, and a worker that awaits a whole
 * turn before claiming again drops every dispatch made while that turn runs
 * (turn_expired, no DSH session). One active turn per *session* is still
 * guaranteed by the cloud, not by this number.
 */
export const DEFAULT_MAX_CONCURRENT_TURNS = 3

/**
 * Bounded fire-and-forget pool for claimed cloud turns.
 *
 * `start()` never rejects: a failed turn is reported through `onError` so the
 * claim loop keeps running. `waitForSlot()` resolves as soon as one active
 * turn finishes, which is what lets the loop claim again without ever
 * exceeding the cap.
 */
export class TurnPool {
  constructor({ run, limit = DEFAULT_MAX_CONCURRENT_TURNS, onError } = {}) {
    this.run = run
    this.limit = Math.max(1, Math.floor(Number(limit) || DEFAULT_MAX_CONCURRENT_TURNS))
    this.onError = onError
    this.active = new Set()
  }

  get size() {
    return this.active.size
  }

  get full() {
    return this.active.size >= this.limit
  }

  start(task) {
    const promise = Promise.resolve()
      .then(() => this.run(task))
      .catch(error => {
        if (typeof this.onError === 'function') this.onError(error)
      })
      .finally(() => {
        this.active.delete(promise)
      })
    this.active.add(promise)
    return promise
  }

  /** Resolve when at least one active turn has finished. */
  async waitForSlot() {
    if (this.active.size === 0) return
    await Promise.race(this.active)
  }

  /** Wait until every in-flight turn settles (tests and orderly shutdown). */
  async drain() {
    while (this.active.size > 0) await Promise.race(this.active)
  }
}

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

function isInstanceConflict(error) {
  const code = errorCode(error)
  return code === 'AGENT_CLIENT_INSTANCE_CONFLICT'
    || code === 'AGENT_CLIENT_INSTANCE_REQUIRED'
    // A second live process in the same home: this process must get its own
    // client id instead of sharing the row's claim queue.
    || code === 'AGENT_CLIENT_RUNTIME_CONFLICT'
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

export class AgentClientPresence {
  /**
   * @param {{ client: any, tokens: any, config: any, bindings?: any, logger?: any }} options
   */
  constructor({ client, tokens, config, bindings, logger, runTurn }) {
    this.client = client
    this.tokens = tokens
    this.config = config
    this.bindings = bindings
    this.logger = logger
    // Test seam: the real worker runs a DSH turn; tests inject a fake.
    this.runTurn = typeof runTurn === 'function' ? runTurn : runCloudTurn
    this.agentContext = null
    this.agentsAvailable = false
    this.clientId = ''
    this.secret = ''
    // Stable id of *this* DSH home. The client id/secret identify the account
    // device; the instance id identifies the home that owns it, so a copied
    // ~/.dsh cannot keep polling the same claim queue.
    this.instanceId = ''
    // Id of *this* process, one level below the home. It is deliberately not
    // persisted: a restart is a new runtime, and the cloud hands pending turns
    // over to it when the same home registers again.
    this.runtimeId = randomUUID()
    this.nextEnsureAt = 0
    this.ensureBackoffMs = MIN_BACKOFF_MS
    this.watchdogTimer = null
    this.accepting = config.acceptWebTasks !== false
    this.online = false
    this.running = false
    this.starting = null
    this.loopPromise = null
    this.heartbeatTimer = null
    this.rebindTimer = null
    this.loaded = false
    this.lastHeartbeatAt = ''
    this.lastError = ''
    this.heartbeatMs = Math.max(5, Math.min(60, Number(config.heartbeatSeconds) || 25)) * 1000
    this.leaseSeconds = Math.max(30, Math.min(600, Number(config.leaseSeconds) || 90))
    this.claimWaitMs = Math.max(0, Math.min(25_000, Number(config.claimWaitSeconds) || DEFAULT_CLAIM_WAIT_MS / 1000) * 1000)
    this.maxConcurrentTurns = Math.max(
      1,
      Math.min(8, Number(config.maxConcurrentTurns) || DEFAULT_MAX_CONCURRENT_TURNS),
    )
    this.turns = new TurnPool({
      run: turn => this.handleTurn(turn),
      limit: this.maxConcurrentTurns,
      onError: error => {
        this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
      },
    })
    this.startWatchdog()
  }

  /**
   * Restart presence if it is not running.
   *
   * Presence used to be started exactly once at plugin load. If that one
   * attempt hit a cold proxy or an access token that was being refreshed, the
   * client stayed invisible for the rest of the process lifetime: the Space
   * bridge still worked, so a dispatch was accepted without a client proof and
   * the cloud routed it to another online Host. A failed attempt now backs off
   * and retries instead of giving up forever.
   */
  async ensure() {
    if (this.running) return true
    const now = Date.now()
    if (now < this.nextEnsureAt) return false
    const started = await this.ensureStarted()
    if (started) {
      this.nextEnsureAt = 0
      this.ensureBackoffMs = MIN_BACKOFF_MS
      return true
    }
    this.nextEnsureAt = Date.now() + this.ensureBackoffMs
    this.ensureBackoffMs = Math.min(MAX_BACKOFF_MS, this.ensureBackoffMs * 2)
    return false
  }

  startWatchdog() {
    if (this.watchdogTimer !== null) return
    this.watchdogTimer = setInterval(() => { void this.ensure() }, WATCHDOG_MS)
    if (typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref()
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
      instanceId: this.instanceId,
    }
    await credentials.modifyRecord(AGENT_CLIENT_RECORD_KEY, async () => ({ kind: 'grant', payload }))
  }

  async load() {
    if (this.loaded) return
    this.loaded = true
    // Every DSH home gets its own instance id, including homes with no stored
    // identity yet and homes that inherited another home's credentials before
    // this field existed.
    if (!this.instanceId) this.instanceId = randomUUID()
    let record = null
    try {
      record = await this.readRecord()
    } catch {
      record = null
    }
    if (!isRecord(record)) return
    if (typeof record.clientId === 'string' && record.clientId) this.clientId = record.clientId
    if (typeof record.clientSecret === 'string' && record.clientSecret) this.secret = record.clientSecret
    if (typeof record.instanceId === 'string' && record.instanceId) {
      this.instanceId = record.instanceId
    }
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
        const result = await this.client.agentRegister(
          { ...info, client_id: this.clientId },
          this.secret,
          this.instanceId,
          this.runtimeId,
        )
        this.afterRegister(result)
        return true
      } catch (error) {
        if (isAuthError(error)) throw error
        const code = errorCode(error)
        if (![
          'AGENT_CLIENT_UNAUTHORIZED',
          'AGENT_CLIENT_NOT_FOUND',
          'AGENT_CLIENT_OFFLINE',
          // Another DSH home already owns this client id (copied ~/.dsh), or
          // this call is missing the instance header a bound row requires:
          // this home must get its own row.
          'AGENT_CLIENT_INSTANCE_CONFLICT',
          'AGENT_CLIENT_INSTANCE_REQUIRED',
          'AGENT_CLIENT_RUNTIME_CONFLICT',
        ].includes(code)) throw error
        if (code === 'AGENT_CLIENT_INSTANCE_CONFLICT'
          || code === 'AGENT_CLIENT_INSTANCE_REQUIRED'
          || code === 'AGENT_CLIENT_RUNTIME_CONFLICT') {
          this.lastError = 'This DSH home shared another home’s cloud identity; registering a new one.'
        }
        // The cloud row expired/was removed, belongs to a rotated secret, or is
        // bound to another DSH home: register a fresh client id.
        this.clientId = ''
        this.secret = ''
      }
    }
    this.clientId = this.newClientId()
    this.secret = ''
    const result = await this.client.agentRegister(
      { ...info, client_id: this.clientId },
      '',
      this.instanceId,
      this.runtimeId,
    )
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
    if (this.rebindTimer !== null) {
      clearTimeout(this.rebindTimer)
      this.rebindTimer = null
    }
    if (disconnect && this.clientId && this.secret) {
      try {
        await this.client.agentDisconnect(this.clientId, this.secret, this.instanceId, this.runtimeId)
      } catch {
        // Offline cleanup is best effort; the lease expires on its own.
      }
    }
  }

  /**
   * Drop an identity the cloud has bound to a different DSH home and register
   * this home as its own client. Called when a worker call answers
   * AGENT_CLIENT_INSTANCE_CONFLICT (a copied ~/.dsh).
   */
  async rebindIdentity() {
    this.online = false
    this.lastError = 'This DSH home shared another home’s cloud identity; registering a new one.'
    this.clientId = ''
    this.secret = ''
    try {
      await this.registerPresence()
      if (this.clientId && this.secret) {
        this.online = true
        this.lastError = ''
        return true
      }
    } catch (error) {
      this.lastError = `${errorCode(error)}: ${errorMessage(error)}`
    }
    return false
  }

  /** Retry the whole presence handshake after a failed rebind. */
  scheduleRebind() {
    if (this.rebindTimer !== null) return
    this.rebindTimer = setTimeout(() => {
      this.rebindTimer = null
      void this.onAuthChanged()
    }, 5_000)
    if (typeof this.rebindTimer.unref === 'function') this.rebindTimer.unref()
  }

  async heartbeat() {
    if (!this.running || !this.clientId || !this.secret) return
    try {
      const result = await this.client.agentHeartbeat(
        this.clientId,
        this.secret,
        {
          accepting_web_tasks: this.accepting,
          capabilities: this.capabilities(),
        },
        this.instanceId,
        this.runtimeId,
      )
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
      if (isInstanceConflict(error)) {
        const rebound = await this.rebindIdentity()
        if (!rebound) {
          this.running = false
          this.scheduleRebind()
        }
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
      // Hold the claim while the local cap is reached instead of awaiting the
      // turn: awaiting it left every later dispatch pending until the current
      // Agent turn finished, so it expired after five minutes without ever
      // creating a DSH session.
      if (this.turns.full) {
        await this.turns.waitForSlot()
        if (!this.running) break
      }
      try {
        const result = await this.client.agentClaim(
          this.clientId,
          this.secret,
          this.claimWaitMs,
          this.instanceId,
          this.runtimeId,
        )
        if (!this.running) break
        this.online = true
        this.lastError = ''
        this.lastHeartbeatAt = new Date().toISOString()
        backoff = MIN_BACKOFF_MS
        const turn = isRecord(result) ? result.turn : null
        if (isRecord(turn)) {
          this.turns.start(turn)
        }
      } catch (error) {
        if (!this.running) break
        if (isAuthError(error)) {
          this.online = false
          this.lastError = 'AUTH_REQUIRED: sign in again.'
          this.running = false
          break
        }
        if (isInstanceConflict(error)) {
          const rebound = await this.rebindIdentity()
          if (!rebound) {
            this.running = false
            this.scheduleRebind()
            break
          }
          backoff = MIN_BACKOFF_MS
          continue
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
    // A delegated run executes here, so its deltas, reasoning and tool frames
    // are reported into the cloud run log as they happen; the Web dock streams
    // that log for both executors.
    const relay = createTurnRelay({
      post: events => this.client.agentTurnEvents(
        this.clientId,
        this.secret,
        turn.id,
        events,
        this.instanceId,
        this.runtimeId,
      ),
      onError: error => {
        this.lastRelayError = `${errorCode(error)}: ${errorMessage(error)}`
      },
    })
    try {
      const outcome = await this.runTurn(this.agentContext, turn, {
        agentPreset: this.config.agentPreset,
        defaultWorkspace: this.config.defaultWorkspace,
        turnTimeoutMs: this.config.turnTimeoutMs,
        relay,
        onSession: async (dshSessionId) => {
          await this.client.agentStartTurn(
            this.clientId,
            this.secret,
            turn.id,
            dshSessionId,
            this.instanceId,
            this.runtimeId,
          )
          started = true
        },
        onSessionBound: (dshSessionId, spaceId) => {
          if (this.bindings && typeof this.bindings.bind === 'function') {
            this.bindings.bind(dshSessionId, spaceId)
          }
        },
      })
      await relay.dispose()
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
      await relay.dispose().catch(() => undefined)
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
      await this.client.agentCompleteTurn(
        this.clientId,
        this.secret,
        turnId,
        payload,
        this.instanceId,
        this.runtimeId,
      )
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
      await this.ensure()
      return this.status()
    }
    await this.heartbeat()
    return this.status()
  }

  /** Local-only status for the DSH Cloud Space tab. Never includes the secret. */
  status() {
    return {
      client_id: this.clientId,
      instance_id: this.instanceId,
      runtime_id: this.runtimeId,
      online: Boolean(this.running && this.online),
      connected: Boolean(this.running),
      accepting_web_tasks: this.accepting,
      capabilities: this.capabilities(),
      last_heartbeat_at: this.lastHeartbeatAt,
      last_error: this.lastError,
      active_turns: this.turns.size,
      max_concurrent_turns: this.maxConcurrentTurns,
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
    return {
      clientId: this.clientId,
      secret: this.secret,
      instanceId: this.instanceId,
      runtimeId: this.runtimeId,
    }
  }
}

export function isAgentAuthError(error) {
  return isAuthError(error)
}
