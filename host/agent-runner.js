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
 * The Workspace a new Session belongs to.
 *
 * Membership is checked before the path: the initiator's own Workspace is the
 * exact answer even when the header cwd and the registered path differ in
 * spelling (symlink, trailing slash, `/private` prefix). The path lookup then
 * covers a trigger whose Session is gone but whose directory is registered.
 *
 * @returns the owning Workspace, or `undefined` when the directory is unowned.
 */
async function workspaceFor(ctx, initiatorSessionId, cwd) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined) return undefined
  const id = String(initiatorSessionId || '').trim()
  if (id !== '' && typeof registry.list === 'function') {
    try {
      for (const workspace of registry.list()) {
        if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)) return workspace
      }
    } catch {
      // Membership is the precise answer, not the only one; fall through to the path.
    }
  }
  if (!cwd) return undefined
  try {
    return await registry.resolveByPath(cwd)
  } catch {
    return undefined
  }
}

/**
 * The main directory a Workspace's new Sessions start in.
 *
 * DSH 0.4 moved the directory off the Workspace record: `Workspace.path` is
 * gone and the workspace owns an environment whose first resource is the main
 * directory, read through `ctx.workspaceRegistry.environments.mainDirectory()`.
 * The 0.3 `path` field stays as a fallback so one build serves both releases.
 *
 * @returns the directory, or '' when neither form is available.
 */
function workspaceDirectory(ctx, workspace) {
  if (workspace === undefined || workspace === null) return ''
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const environmentId = workspace.defaultEnvironmentId
  if (registry !== undefined && typeof environmentId === 'string' && environmentId !== '') {
    try {
      const directory = registry.environments?.mainDirectory?.(environmentId)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // Unknown environment: fall through to the pre-0.4 field, never throw.
    }
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

/**
 * Attach a Session to a Workspace so the Harness sidebar groups it with its
 * siblings. Grouping is convenience and must never fail a cloud turn.
 */
async function attachToWorkspace(ctx, workspace, sessionId) {
  if (workspace === undefined) return
  try {
    await workspace.attachSession(sessionId)
  } catch (error) {
    const at = workspaceDirectory(ctx, workspace)
    console.warn(`mcl-cloud: session ${String(sessionId)} did not join workspace${at === '' ? '' : ` at ${at}`}: ${exportError(error)}`)
  }
}

async function joinWorkspace(ctx, sessionId, cwd, initiatorSessionId = '') {
  if (!cwd && !initiatorSessionId) return
  await attachToWorkspace(ctx, await workspaceFor(ctx, initiatorSessionId, cwd), sessionId)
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

/**
 * Pick the workspace for a new Session, and say which rule decided it.
 *
 * Precedence: the initiating DSH session (a page or service trigger must land
 * in the workspace the user triggered from), then the configured
 * `defaultWorkspace` (Web tasks and explicit deployments), then the DSH default
 * directory. `source` is reported so a regression that drops the initiator is
 * visible in the Host log instead of silently changing where sessions appear.
 *
 * @returns {{ cwd: string, source: 'initiator' | 'default_workspace' | 'dsh_default' | 'none' } | { error: { code: string, message: string } }}
 */
function resolveNewSessionCwd(ctx, turn, options) {
  const initiatorCwd = sessionCwd(ctx, turn?.initiator_session_id)
  if (initiatorCwd && isAbsolutePath(initiatorCwd)) return { cwd: initiatorCwd, source: 'initiator' }
  const configured = String(options.defaultWorkspace || '').trim()
  if (configured) {
    if (!isAbsolutePath(configured)) {
      return { error: { code: 'invalid_cwd', message: 'defaultWorkspace must be an absolute path.' } }
    }
    return { cwd: configured, source: 'default_workspace' }
  }
  const workingDirectory = serviceOf(ctx, 'workingDirectory')
  const fallback = workingDirectory?.defaultDirectory
  if (typeof fallback === 'string' && isAbsolutePath(fallback.trim())) return { cwd: fallback.trim(), source: 'dsh_default' }
  return { cwd: '', source: 'none' }
}

/**
 * Forward one running agent's live frames to the cloud relay.
 *
 * Two sources are joined: `agent/assistant-stream` carries the model deltas
 * (text and reasoning), and `session/event` carries the tool lifecycle. Both are
 * filtered to this agent, so a user's own foreground session in the same Host
 * never leaks into the cloud run.
 *
 * @param {object} ctx - Host context owning the event registrations.
 * @param {object} agent - the agent running this turn.
 * @param {{delta: Function, reasoning: Function, toolStart: Function, toolResult: Function}} relay
 * @returns {() => void} detaches both subscriptions.
 */
function attachTurnRelay(ctx, agent, relay) {
  if (typeof ctx?.on !== 'function') return () => {}
  const target = String(agent?.id ?? '')
  const disposers = []

  const onStream = payload => {
    try {
      const source = payload?.agent ?? payload?.subject
      if (source !== undefined && String(source?.id ?? source) !== target) return
      const frame = payload?.frame ?? payload
      if (frame?.type !== 'chunk') return
      const chunk = frame.chunk
      if (chunk === undefined || chunk === null) return
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') relay.delta(chunk.text)
      else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') relay.reasoning(chunk.text)
    } catch {
      // A malformed frame must never disturb the turn.
    }
  }

  const onSession = (session, event) => {
    try {
      if (session === undefined || String(session.id ?? '') !== target) return
      const data = event?.data ?? {}
      if (event?.type === 'tool/call') {
        const callId = String(data.callId ?? data.call_id ?? data.id ?? '')
        if (callId === '') return
        relay.toolStart({
          call_id: callId,
          name: String(data.name ?? ''),
          args: data.arguments ?? data.args ?? {},
        })
        return
      }
      if (event?.type === 'tool/result') {
        const callId = String(data.callId ?? data.call_id ?? data.id ?? '')
        if (callId === '') return
        relay.toolResult({
          call_id: callId,
          name: String(data.name ?? ''),
          ok: data.isError === true ? false : data.ok !== false,
          summary: toolResultSummary(data),
          duration_ms: Number(data.durationMs ?? data.duration_ms ?? 0) || 0,
        })
      }
    } catch {
      // Same rule as above: reporting is best effort.
    }
  }

  try {
    const off = ctx.on('agent/assistant-stream', onStream)
    if (typeof off === 'function') disposers.push(off)
  } catch {
    // Older Hosts without the live frame event simply get no deltas.
  }
  try {
    const off = ctx.on('session/event', onSession, { global: true })
    if (typeof off === 'function') disposers.push(off)
  } catch {
    // Tool cards then appear only after completion.
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Disposal must never throw into the turn.
      }
    }
  }
}

/** Best-effort text of a tool result, for the cloud tool card. */
function toolResultSummary(data) {
  if (typeof data.summary === 'string' && data.summary.trim() !== '') return data.summary
  const content = data.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const text = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('')
    if (text !== '') return text
  }
  if (typeof data.error === 'string') return data.error
  if (data.error !== undefined && data.error !== null) {
    try {
      return JSON.stringify(data.error)
    } catch {
      return ''
    }
  }
  return ''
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
    await joinWorkspace(ctx, agent.id, agent.session?.header?.cwd ?? '', turn?.initiator_session_id)
  } else {
    const resolvedCwd = resolveNewSessionCwd(ctx, turn, options)
    if (resolvedCwd.error) {
      return { ok: false, error_code: resolvedCwd.error.code, error_message: resolvedCwd.error.message }
    }
    // A page/service trigger owes its workspace to the initiating DSH session.
    // When some hop drops that id the turn still runs, but the new session lands
    // elsewhere; say so here so the regression is visible in the Host log.
    if (resolvedCwd.source !== 'initiator' && String(turn?.origin || '') === 'mcl_trigger') {
      console.warn(
        'mcl-cloud: a page/service trigger created its Agent session outside the caller workspace ' +
        `(workspace source: ${resolvedCwd.source}, initiator: ${String(turn?.initiator_session_id || '') || 'missing'})`,
      )
    }
    const workspace = await workspaceFor(ctx, turn?.initiator_session_id, resolvedCwd.cwd)
    const agentOptions = resolveModelOptions(ctx)
    if (agentOptions === null) {
      return { ok: false, error_code: 'model_unavailable', error_message: 'No default model is configured for a new DSH Agent session.' }
    }
    const preset = await selectPreset(ctx, options.agentPreset ?? DEFAULT_AGENT_PRESET)
    const meta = {}
    // A registered Workspace owns its canonical path. Using it (instead of the
    // initiator's possibly symlinked spelling) keeps the new Session grouped
    // with its siblings, which is what puts it in the Workspace.
    const workspaceDirectoryPath = workspaceDirectory(ctx, workspace)
    const cwd = workspaceDirectoryPath === '' ? resolvedCwd.cwd : workspaceDirectoryPath
    if (cwd) meta.cwd = cwd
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
    await attachToWorkspace(ctx, workspace, agent.id)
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

  const beforeMessages = typeof agent.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages()
    : []
  const beforeLastAssistant = lastAssistantText(beforeMessages)
  const relay = options.relay
  const detachRelay = relay === undefined ? () => {} : attachTurnRelay(ctx, agent, relay)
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
  let waited
  try {
    waited = await waitForTurn(agent, timeoutMs, followupState)
  } finally {
    detachRelay()
    // The tail of the stream must land before the turn is reported complete,
    // otherwise the final answer and the last delta race each other.
    if (relay !== undefined && typeof relay.flush === 'function') await relay.flush()
  }
  // DSH 0.4 compaction replaces answered history with a checkpoint, so a
  // message-count offset captured before the turn no longer addresses the
  // same messages afterwards. Compare the last assistant text instead: after
  // compaction the last assistant message is the turn's reply, and an
  // unchanged text means this turn produced no assistant text.
  const messages = typeof agent.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages()
    : []
  const afterLastAssistant = lastAssistantText(messages)
  const assistant = afterLastAssistant === beforeLastAssistant ? '' : afterLastAssistant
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
