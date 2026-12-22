/**
 * DSH Agent session runner for cloud-triggered turns and Web tasks.
 *
 * The core create/resume/followup flow mirrors the local `@mcl/dsh-plugin`
 * agent gateway (default model, preset composition, workspace inheritance and
 * grouping).  Unlike the local gateway, the Host must finish the turn and write
 * the assistant text back to the cloud, so it waits for the Agent to become
 * idle after the follow-up and reports the final state.
 *
 * Only the Host sees the live Agent services. No model id comes from the cloud:
 * every new session uses the Host's own default model selection.
 */

import { randomUUID } from 'node:crypto'

const DEFAULT_AGENT_PRESET = 'standard'
const DEFAULT_TURN_TIMEOUT_MS = 30 * 60 * 1000
const POLL_INTERVAL_MS = 400

function exportError(error) {
  return error instanceof Error ? error.message : String(error)
}

function serviceOf(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  } catch {
    return undefined
  }
}

function asSessionId(value) {
  return value
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isAbsolutePath(value) {
  return typeof value === 'string' && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))
}

/** The default model selection; a cloud-provided model id is never used. */
function resolveModelOptions(ctx) {
  const service = serviceOf(ctx, 'agentDefaultModel')
  const defaults = service?.currentSelection?.() ?? null
  if (defaults?.provider === undefined || defaults?.model === undefined) return null
  const selection = { provider: defaults.provider, model: defaults.model }
  if (defaults.reasoningEffort !== undefined) selection.reasoningEffort = defaults.reasoningEffort
  return selection
}

function lastAssistantText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'assistant') continue
    const text = (message.content ?? [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text ?? '')
      .join('')
    if (text.trim() !== '') return text
  }
  return ''
}

async function defaultCreateUserMessage(text) {
  try {
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  } catch {
    // Bare-checkout test/fallback host: the shape the Agent contracts consume.
    return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
  }
}

/** The workspace path of a live Session, or '' when it is closed / has no cwd. */
function sessionCwd(ctx, sessionId) {
  const key = String(sessionId || '').trim()
  if (key === '') return ''
  const cwd = ctx.agents?.get(asSessionId(key))?.session?.header?.cwd
  return typeof cwd === 'string' ? cwd.trim() : ''
}

/**
 * Attach a Session to the Workspace registered at `cwd` so the Harness sidebar
 * groups it with its siblings. Grouping is convenience and must never fail a
 * cloud turn.
 */
async function joinWorkspace(ctx, sessionId, cwd) {
  if (!cwd) return
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined) return
  try {
    const workspace = await registry.resolveByPath(cwd)
    if (workspace !== undefined) await workspace.attachSession(sessionId)
  } catch (error) {
    console.warn(`mcl-cloud: session ${String(sessionId)} did not join workspace at ${cwd}: ${exportError(error)}`)
  }
}

/** Resolve the preset to compose: requested, else standard, else registry default. */
async function selectPreset(ctx, requested) {
  const presets = serviceOf(ctx, 'agentPresets')
  if (presets === undefined) return undefined
  const wanted = String(requested || '').trim() || DEFAULT_AGENT_PRESET
  for (const candidate of [wanted, undefined]) {
    try {
      const resolved = await presets.resolve(candidate)
      return { presets, id: resolved.id }
    } catch {
      // Try the registry default before giving up.
    }
  }
  return undefined
}

function recordedPreset(presets, session) {
  try {
    const projected = presets.presetForSession?.(session)
    if (typeof projected === 'string' && projected.trim() !== '') return projected.trim()
  } catch {
    // Projection state may not be reconstructed yet; fall back to the header.
  }
  const stored = session?.header?.agentPreset
  return typeof stored === 'string' ? stored.trim() : ''
}

/** Trusted runtime context for a cloud-origin session; no credentials or paths. */
export function promptWithSpaceContext(prompt, turn) {
  if (!turn?.space_id) return prompt
  const lines = [
    '[Mesocosm Cloud Space — trusted runtime context]',
    `space_id: ${String(turn.space_id)}`,
    `route: ${String(turn.route || '/')}`,
    'The cloud_space_* tools default to this Space in this session; pass space explicitly only to target another Space.',
    'Do not print tokens or credentials.',
    '[/Mesocosm Cloud Space — trusted runtime context]',
    '',
    prompt,
  ]
  return lines.join('\n')
}

/** Pick the workspace for a new session: initiator session, config, then DSH default. */
function resolveNewSessionCwd(ctx, turn, options) {
  const initiatorCwd = sessionCwd(ctx, turn?.initiator_session_id)
  if (initiatorCwd && isAbsolutePath(initiatorCwd)) return { cwd: initiatorCwd }
  const configured = String(options.defaultWorkspace || '').trim()
  if (configured) {
    if (!isAbsolutePath(configured)) {
      return { error: { code: 'invalid_cwd', message: 'defaultWorkspace must be an absolute path.' } }
    }
    return { cwd: configured }
  }
  const workingDirectory = serviceOf(ctx, 'workingDirectory')
  const fallback = workingDirectory?.defaultDirectory
  if (typeof fallback === 'string' && isAbsolutePath(fallback.trim())) return { cwd: fallback.trim() }
  return { cwd: '' }
}

function waitForTurn(agent, timeoutMs, state) {
  return new Promise(resolve => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (state && state.error) {
        resolve({ ok: false, code: 'followup_failed', message: exportError(state.error) })
        return
      }
      const status = agent.status
      if (status !== 'running') {
        if (status && status !== 'idle') {
          resolve({ ok: false, code: 'agent_error', message: `The DSH Agent stopped with status: ${String(status)}` })
          return
        }
        resolve({ ok: true })
        return
      }
      if (Date.now() >= deadline) {
        resolve({ ok: false, code: 'agent_timeout', message: 'The DSH Agent did not finish the turn before the timeout.' })
        return
      }
      setTimeout(tick, POLL_INTERVAL_MS)
    }
    // Give followup a tick to flip the Agent to running before we sample it.
    setTimeout(tick, 25)
  })
}

/**
 * Execute one cloud turn.
 *
 * @returns {Promise<{ok: boolean, dsh_session_id?: string, assistant_message?: string, error_code?: string, error_message?: string}>}
 */
export async function runCloudTurn(ctx, turn, options = {}) {
  const prompt = String(turn?.user_prompt ?? '').trim()
  if (!prompt) {
    return { ok: false, error_code: 'empty_user_prompt', error_message: 'user_prompt must not be empty.' }
  }
  if (!ctx.agents || typeof ctx.agents.create !== 'function' || typeof ctx.agents.resume !== 'function') {
    return { ok: false, error_code: 'agent_unavailable', error_message: 'The DSH Agent service is not available in this Host.' }
  }

  const requestedDshSession = String(turn?.dsh_session_id ?? '').trim()
  let agent
  let isNew = false

  if (requestedDshSession !== '') {
    const live = ctx.agents.get(asSessionId(requestedDshSession))
    if (live !== undefined) {
      if (live.status === 'running') {
        return { ok: false, dsh_session_id: requestedDshSession, error_code: 'session_busy', error_message: 'The DSH session is running. Wait for it to finish before sending again.' }
      }
      agent = live
    } else {
      try {
        const presets = serviceOf(ctx, 'agentPresets')
        const resumeOptions = {
          resumeSessionId: asSessionId(requestedDshSession),
          ...(presets === undefined ? {} : {
            setup: async (agentCtx, resumed) => {
              const chosen = await selectPreset(ctx, recordedPreset(presets, resumed.session))
              if (chosen !== undefined) await chosen.presets.mount(agentCtx, chosen.id)
            },
          }),
        }
        const handle = await ctx.agents.resume(resumeOptions)
        agent = handle.agent
      } catch (error) {
        return { ok: false, dsh_session_id: requestedDshSession, error_code: 'session_not_found', error_message: `Unknown or closed agent session: ${exportError(error)}` }
      }
    }
    await joinWorkspace(ctx, agent.id, agent.session?.header?.cwd ?? '')
  } else {
    const resolvedCwd = resolveNewSessionCwd(ctx, turn, options)
    if (resolvedCwd.error) {
      return { ok: false, error_code: resolvedCwd.error.code, error_message: resolvedCwd.error.message }
    }
    const agentOptions = resolveModelOptions(ctx)
    if (agentOptions === null) {
      return { ok: false, error_code: 'model_unavailable', error_message: 'No default model is configured for a new DSH Agent session.' }
    }
    const preset = await selectPreset(ctx, options.agentPreset ?? DEFAULT_AGENT_PRESET)
    const meta = {}
    if (resolvedCwd.cwd) meta.cwd = resolvedCwd.cwd
    if (preset !== undefined) meta.agentPreset = preset.id
    try {
      const handle = await ctx.agents.create({
        sessionId: asSessionId(`session-${randomUUID()}`),
        ...(Object.keys(meta).length === 0 ? {} : { meta }),
        agentOptions,
        ...(preset === undefined ? {} : {
          setup: async (agentCtx) => { await preset.presets.mount(agentCtx, preset.id) },
        }),
      })
      agent = handle.agent
      isNew = true
    } catch (error) {
      return { ok: false, error_code: 'create_failed', error_message: exportError(error) }
    }
    await joinWorkspace(ctx, agent.id, resolvedCwd.cwd)
  }

  const dshSessionId = String(agent.id)
  // Report the real DSH session id before followup, so a crash after this point
  // resumes the same conversation instead of creating another one.
  if (typeof options.onSession === 'function') {
    await options.onSession(dshSessionId, { isNew })
  }
  if (typeof options.onSessionBound === 'function' && turn?.space_id) {
    options.onSessionBound(dshSessionId, turn.space_id)
  }

  const before = typeof agent.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages().length
    : 0
  const build = options.createUserMessage ?? defaultCreateUserMessage
  const fullPrompt = promptWithSpaceContext(prompt, turn)
  const followupState = { error: null }
  try {
    const message = await build(fullPrompt)
    const result = agent.followup(message)
    if (result && typeof result.then === 'function') {
      result.catch(error => { followupState.error = error })
    }
  } catch (error) {
    return { ok: false, dsh_session_id: dshSessionId, error_code: 'followup_failed', error_message: exportError(error) }
  }

  const timeoutMs = Number.isFinite(Number(options.turnTimeoutMs)) && Number(options.turnTimeoutMs) > 0
    ? Number(options.turnTimeoutMs)
    : DEFAULT_TURN_TIMEOUT_MS
  const waited = await waitForTurn(agent, timeoutMs, followupState)
  const messages = typeof agent.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages()
    : []
  const assistant = lastAssistantText(messages.slice(before))
  if (!waited.ok) {
    return {
      ok: false,
      dsh_session_id: dshSessionId,
      assistant_message: assistant,
      error_code: waited.code,
      error_message: waited.message,
    }
  }
  return {
    ok: true,
    dsh_session_id: dshSessionId,
    assistant_message: assistant,
    is_new_session: isNew,
  }
}
