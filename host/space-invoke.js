/**
 * The one entry point for a Space method invoke originated by this plugin.
 *
 * A Space page/service method may call `trigger_agent_session`. The Host then
 * creates a real DSH Agent session, and its workspace must be the workspace of
 * the DSH session that caused the call ("where the user pressed the button").
 * That inheritance travels as `initiator_session_id` on `runtime/invoke`, so an
 * invoke that forgets the field silently lands the triggered session in the
 * Host default directory.
 *
 * Threading the id through every call site by hand is what regressed once: the
 * panel's local-execution bridge was added later and omitted it. Callers now
 * have exactly one function to use and `initiator` is a required argument, so a
 * new call site either names its initiator or fails the invoke contract test.
 *
 * @module @mcl-space/dsh-cloud-plugin/host/space-invoke
 */

/** Warn at most once a minute: a missing id is a contract bug, not a user error. */
const MISSING_INITIATOR_WARN_MS = 60_000
let lastMissingInitiatorWarning = 0

/** The DSH session that dispatched a Tool call; `''` outside an Agent boundary. */
export function initiatorOfToolExecution(exec) {
  const id = exec?.agent?.id
  return id === undefined || id === null ? '' : String(id).trim()
}

/**
 * Invoke one Space method on behalf of a DSH session.
 *
 * @param {object} client - Host `CloudClient` instance.
 * @param {object} options - invoke request.
 * @param {string} options.spaceId - target Space id.
 * @param {string} options.initiator - DSH session id the call belongs to; `''`
 *   only when the caller genuinely has none (a direct HTTP caller).
 * @param {object} options.input - method, args, route, state, component fields.
 * @param {string} [options.idempotencyKey] - forwarded idempotency key.
 * @returns {Promise<object>} the cloud runtime invoke response.
 */
export async function invokeSpaceMethod(client, { spaceId, initiator, input, idempotencyKey }) {
  const initiatorSessionId = typeof initiator === 'string' ? initiator.trim() : ''
  if (initiatorSessionId === '') warnMissingInitiator()
  return client.runtimeInvoke(
    spaceId,
    { ...input, initiator_session_id: initiatorSessionId },
    idempotencyKey,
  )
}

function warnMissingInitiator() {
  const now = Date.now()
  if (now - lastMissingInitiatorWarning < MISSING_INITIATOR_WARN_MS) return
  lastMissingInitiatorWarning = now
  console.warn(
    'mcl-cloud-space: a runtime invoke carried no initiator_session_id; ' +
    'a triggered Agent session will not inherit the caller workspace',
  )
}
