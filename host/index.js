/**
 * @mcl-space/dsh-cloud-plugin — Host half.
 *
 * Registers the same-origin `/api/cloud-space/*` bridge used by the right
 * sidebar tab. The Host is the only place Mesocosm account credentials live:
 * login form fields and pasted tokens are accepted here, stored through
 * `ctx.credentials`, and attached to outbound requests here.
 *
 * It also publishes the bundle's bundled authoring skill (`skills/`) to the
 * Harness skill registry and registers the `cloud_space_*` Agent tools, so
 * installing the package is the only setup step.
 *
 * Runtime dependencies: none beyond Node's built-ins. The `Config` schema is
 * built with `@deepseek-ai/schemastery` only when it resolves; `normalizeConfig`
 * applies the same defaults when it does not (bare-checkout tests).
 */

import { Config, DEFAULTS, normalizeConfig, resolveWebOrigin } from './config.js'
import { CloudClient } from './cloud-client.js'
import { TokenStore } from './token-store.js'
import { createCloudHandler } from './routes.js'
import { createCloudTools } from './tools.js'
import { defineToolFallback } from './tool-schema.js'
import { bundledSkills } from './skills.js'
import { AgentClientPresence } from './agent-client.js'
import { SessionSpaceBindings } from './session-bindings.js'
import { randomUUID } from 'node:crypto'
import { SpaceContextLedger, contextMessageSource } from './space-context.js'
import { createSpaceContextPreStep } from './space-reference.js'
import { createPreviewTools } from './preview-tools.js'

export const name = 'mcl-cloud-space'

// Prefer DSH's real helper (argument validation + schema projection). A bare
// checkout still loads the Host; it registers the same tools with the local
// fallback only when a `tools` service is present.
let defineTool = null
try {
  const loaded = await import('@deepseek-ai/dsh-tools')
  if (typeof loaded.defineTool === 'function') defineTool = loaded.defineTool
} catch {
  defineTool = null
}

// A durable user-role context message needs the same identity helper the
// Agent loop uses. When this bare checkout cannot resolve it, the fallback
// shape (role + content + source, fresh id) is what the Agent loop consumes.
let createUserMessage = null
try {
  const loaded = await import('@deepseek-ai/dsh-llm')
  if (typeof loaded.createUserMessage === 'function') createUserMessage = loaded.createUserMessage
} catch {
  createUserMessage = null
}

function makeContextMessage(text, meta) {
  const content = [{ type: 'text', text }]
  const source = contextMessageSource(text, meta)
  if (createUserMessage !== null) return createUserMessage({ content, source })
  return { id: randomUUID(), role: 'user', content, source }
}

// The bridge waits for webServer + credentials (same pattern as @mcl/dsh-plugin's
// route module) and keeps the pre-0.3 connection fence when the host exposes it.

/**
 * @param {any} ctx Cordis context
 * @param {Record<string, unknown> | undefined} config
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  // In-process default-Space binding for DSH sessions started from a cloud turn.
  const bindings = new SessionSpaceBindings()

  // The bundle ships `skills/<name>/SKILL.md`; publish each one to the Harness
  // skill registry so `dsh plugin add` (or a profile dependency) is enough to
  // make the cloud authoring instructions reachable by the model. A profile
  // without @deepseek-ai/dsh-skill simply never exposes them, and the rest of
  // the plugin still loads.
  ctx.inject(['skills'], skillScope => {
    const service = skillScope.skills
      ?? (typeof skillScope.get === 'function' ? skillScope.get('skills') : undefined)
    if (service === undefined || typeof service.register !== 'function') return
    const skills = bundledSkills()
    for (const skill of skills) {
      const register = () => service.register(skill)
      if (typeof skillScope.effect === 'function') {
        skillScope.effect(register, `mcl-cloud-space: skill ${skill.name}`)
      } else {
        register()
      }
    }
    if (skills.length > 0 && ctx.logger && typeof ctx.logger.info === 'function') {
      ctx.logger.info(
        `mcl-cloud-space: bundled skills registered (${skills.map(skill => skill.name).join(', ')})`,
      )
    }
  })

  ctx.inject(['credentials'], credScope => {
    const credentials = credScope.credentials
      ?? (typeof credScope.get === 'function' ? credScope.get('credentials') : undefined)
    if (credentials === undefined) return
    const tokens = new TokenStore({ credentials, apiBase: settings.apiBase })
    const client = new CloudClient({
      apiBase: settings.apiBase,
      clientVersion: settings.clientVersion,
      timeoutMs: settings.timeoutMs,
      tokens,
    })
    // One plugin-level DSH client per Host process: presence + turn worker.
    const presence = new AgentClientPresence({
      client,
      tokens,
      config: settings,
      bindings,
      logger: ctx.logger,
    })
    client.agentAuthProvider = () => presence.agentAuth()
    if (typeof credScope.effect === 'function') {
      credScope.effect(
        () => () => { void presence.stop({ disconnect: true }) },
        'mcl-cloud-space: dsh agent client presence',
      )
    }
    ctx.inject(['agents'], agentScope => {
      presence.attachAgentContext(agentScope, ctx)
      if (typeof agentScope.effect === 'function') {
        agentScope.effect(
          () => () => {
            presence.agentContext = null
            presence.agentsAvailable = false
          },
          'mcl-cloud-space: dsh agent runner',
        )
      }
    })

    ctx.inject(['webServer'], scope => {
      const webServer = scope.webServer
        ?? (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
      if (webServer === undefined || typeof webServer.register !== 'function') return
      // `connection` is an optional legacy fence, not one of the injected services:
      // reading `scope.connection` on a scope that did not inject it throws, which
      // would abort registration before the route exists.
      let connection
      try {
        connection = scope.get?.('connection')
      } catch {
        connection = undefined
      }

      const handler = createCloudHandler({
        client,
        tokens,
        config: settings,
        resolveWebOrigin: () => resolveWebOrigin(settings),
        connection,
        presence,
      })
      scope.effect(
        () => webServer.register({
          kind: 'prefix',
          path: '/api/cloud-space',
          // The bridge speaks for the signed-in DSH browser and holds a Mesocosm
          // account session, so it must never be an anonymous route on a Host
          // reachable from the LAN. DSH 0.3 admits the Peer before the handler and
          // applies this policy; older Hosts ignore the field and keep the
          // connection fence below.
          auth: 'required',
          handler,
        }),
        'mcl-cloud-space: /api/cloud-space routes',
      )

      if (ctx.logger && typeof ctx.logger.info === 'function') {
        ctx.logger.info(`mcl-cloud-space: bridge ready at /api/cloud-space (upstream ${settings.apiBase})`)
      }
    })

    ctx.inject(['tools'], toolScope => {
      const toolsService = toolScope.tools
        ?? (typeof toolScope.get === 'function' ? toolScope.get('tools') : undefined)
      if (toolsService === undefined || typeof toolsService.register !== 'function') return
      const makeTool = defineTool ?? defineToolFallback
      // Preview has its own private stdio Runner and never receives the
      // hosted Space credentials, tokens or client. All cloud tools remain.
      const previewOptions = {
        previewSdkRoot: settings.previewSdkRoot,
        previewPython: settings.previewPython,
        previewChromePath: settings.previewChromePath,
        previewWorkspaceRoot: settings.previewWorkspaceRoot,
        previewStateDir: settings.previewStateDir,
        previewDataDir: settings.previewDataDir,
        previewIdleTimeoutSec: settings.previewIdleTimeoutSec,
        previewMaxActive: settings.previewMaxActive,
        previewToolTimeoutMs: settings.previewToolTimeoutMs,
        ctx,
      }
      const previewLifecycle = createPreviewTools({ config: previewOptions })
      for (const options of createCloudTools({
        client,
        defaultSpaceFor: sessionId => bindings.resolve(sessionId),
        sdkDir: settings.renderSdkDir,
        previewBridge: previewLifecycle,
      })) {
        const tool = makeTool(options)
        toolScope.effect(
          () => toolsService.register(tool),
          `mcl-cloud-space: ${tool.name}`,
        )
      }
      if (ctx.logger && typeof ctx.logger.info === 'function') {
        ctx.logger.info('mcl-cloud-space: agent tools registered (cloud_space_*)')
      }
      toolScope.effect(
        () => () => { void previewLifecycle.close() },
        'mcl-cloud-space: local preview runner shutdown',
      )
    })

    // `/cloud-space-<id>` references are model text, not a structured field:
    // the composer's reference codec serializes the chip that way. The
    // pre-step waterfall runs before the claimed message is written, so we
    // append one durable context message after it. Same etag while the
    // reference stays in the message → no second injection; removing the
    // chip or changing the etag → the next reference injects again.
    const contextLedger = new SpaceContextLedger()
    credScope.on('agent/pre-step', createSpaceContextPreStep({
      client,
      bindings,
      ledger: contextLedger,
      makeMessage: makeContextMessage,
      logger: ctx.logger,
    }), { prepend: true })

    // Plugin startup: one immediate presence/auth check. No Space or tab is
    // involved here, and an unauthenticated Host stays idle with zero requests.
    queueMicrotask(() => { void presence.onAuthChanged() })
  })
}

export { Config, DEFAULTS }
export { CloudClient } from './cloud-client.js'
export { TokenStore, CREDENTIAL_KEY } from './token-store.js'
export { CloudBridgeError } from './errors.js'
export { createCloudHandler } from './routes.js'
export { bundledSkills, registerBundledSkills, parseSkillFile } from './skills.js'
export { createCloudTools } from './tools.js'
export { defineToolFallback } from './tool-schema.js'
export { normalizeConfig, resolveWebOrigin } from './config.js'
export { AgentClientPresence, AGENT_CLIENT_RECORD_KEY } from './agent-client.js'
export { SessionSpaceBindings } from './session-bindings.js'
export { createSpaceContextPreStep } from './space-reference.js'
export {
  SpaceContextLedger,
  assembleSpaceContext,
  buildContextBlock,
  buildContextErrorBlock,
  buildReferenceLimitBlock,
  contextError,
  contextMessageSource,
  describeSpace,
  extractReferencesFromMessages,
  extractSpaceReferences,
  loadSpaceContext,
  resolveReference,
} from './space-context.js'
