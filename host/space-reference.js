/**
 * DSH pre-step wiring for `/cloud-space-<id>` references.
 *
 * The composer's reference codec serializes a chip as `/cloud-space-<id>`,
 * so the Host sees it in the claimed user message text. The waterfall runs
 * before that message is written; we append one durable user-role context
 * message (non-`user` source, rendered as a collapsed context row) right
 * after it. No DSH core change is involved.
 *
 * A delivered automation task carries the same token in its stored prompt and
 * arrives with `source.kind === 'schedule'`; `REFERENCE_MESSAGE_SOURCES` names
 * both kinds, so a task that references a Space gets the same context a typed
 * message gets. This plugin's own injected row is excluded by construction.
 */

import {
  REFERENCE_MESSAGE_SOURCES,
  SpaceContextLedger,
  assembleSpaceContext,
  extractReferencesFromMessages,
} from './space-context.js'

/**
 * @param {{
 *   client: any,
 *   bindings: { bind(sessionId: string, spaceId: string): void },
 *   ledger?: SpaceContextLedger,
 *   makeMessage: (text: string, meta: {spaceIds: string[]}) => any,
 *   host?: string,
 *   now?: () => number,
 *   logger?: any,
 * }} options
 */
export function createSpaceContextPreStep(options) {
  const {
    client,
    bindings,
    ledger = new SpaceContextLedger(),
    makeMessage,
    host = 'DSH',
    now = () => Date.now(),
    logger,
  } = options

  return async function spaceContextPreStep(payload, next) {
    const decision = await next()
    if (decision?.kind !== 'enter' || payload?.signal?.aborted) return decision
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    const sessionId = payload?.agent?.id === undefined ? '' : String(payload.agent.id)
    if (sessionId === '') return decision
    // A scheduled delivery is user-authored content too: the stored prompt is
    // what the user wrote when creating the task, and it may carry the same
    // `/cloud-space-<id>` chips. Excluding it was why a task referencing a
    // Space reached the model as plain text.
    const hasReferenceSource = messages.some(
      message => message?.role === 'user' && REFERENCE_MESSAGE_SOURCES.includes(message?.source?.kind),
    )
    if (!hasReferenceSource) return decision

    try {
      const references = extractReferencesFromMessages(messages)
      if (references.length === 0) {
        // The chip was removed: the reference is no longer active, so a
        // later re-reference starts a fresh injection.
        ledger.commit(sessionId, new Map())
        return decision
      }
      const selectors = []
      for (const reference of references) {
        if (!selectors.includes(reference.ref)) selectors.push(reference.ref)
      }
      const result = await assembleSpaceContext({
        client,
        selectors,
        previous: ledger.snapshot(sessionId),
        host,
        now: now(),
      })
      ledger.commit(sessionId, result.active)
      if (result.bindSpaceId !== '') bindings.bind(sessionId, result.bindSpaceId)
      if (result.text === '') return decision
      const message = makeMessage(result.text, { spaceIds: result.injected })
      return { ...decision, messages: [...messages, message] }
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`mcl-cloud-space: context injection failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return decision
    }
  }
}
