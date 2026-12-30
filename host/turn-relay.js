/**
 * Batched live-frame relay for a delegated cloud turn.
 *
 * A delegated run executes inside the Host, so its text, reasoning and tool
 * calls exist only there. The cloud run log is what the Web dock streams, so the
 * Host reports its frames into it as they happen; without this the dock can only
 * show the finished answer.
 *
 * Rules:
 * - text and reasoning are coalesced (one HTTP call per ~120 ms / 1 KB), because
 *   one request per token would cost more than it shows;
 * - tool frames flush immediately — a tool card appearing late is a bug, and
 *   they are rare enough to afford one call each;
 * - the relay never throws: a failed report degrades the dock's live view, it
 *   must never fail the turn itself.
 */

/** Text coalescing window. */
export const RELAY_FLUSH_MS = 120

/** Characters that force an early flush. */
export const RELAY_MAX_CHARS = 1024

/**
 * @param {object} options
 * @param {(events: Array<{type: string, payload: object}>) => Promise<unknown>} options.post
 *   Sends one batch to the cloud; the caller owns auth and retries.
 * @param {number} [options.flushMs] - coalescing window.
 * @param {number} [options.maxChars] - characters that force a flush.
 * @param {() => void} [options.onError] - observes a failed send.
 * @returns {{delta: Function, reasoning: Function, toolStart: Function, toolResult: Function, flush: Function, dispose: Function, pending: Function}}
 */
export function createTurnRelay(options = {}) {
  const post = options.post
  const flushMs = Number.isFinite(options.flushMs) ? Number(options.flushMs) : RELAY_FLUSH_MS
  const maxChars = Number.isFinite(options.maxChars) ? Number(options.maxChars) : RELAY_MAX_CHARS
  const onError = typeof options.onError === 'function' ? options.onError : () => {}

  /** Queued frames, oldest first. */
  let queue = []
  /** Concatenated text waiting for the next flush. */
  let text = ''
  /** Concatenated reasoning waiting for the next flush. */
  let reasoning = ''
  let timer = null
  let disposed = false
  let inFlight = Promise.resolve()
  let sent = 0
  let failed = 0

  function schedule() {
    if (disposed || timer !== null) return
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, flushMs)
  }

  function takeBatch() {
    const batch = []
    if (reasoning !== '') {
      batch.push({ type: 'message.reasoning', payload: { delta: reasoning } })
      reasoning = ''
    }
    if (text !== '') {
      batch.push({ type: 'message.delta', payload: { delta: text } })
      text = ''
    }
    if (queue.length) {
      batch.push(...queue)
      queue = []
    }
    return batch
  }

  /**
   * Send everything queued, then resolve once the send settled.
   * @returns {Promise<void>}
   */
  function flush() {
    if (disposed && timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    const batch = takeBatch()
    if (!batch.length) return inFlight
    inFlight = inFlight.then(async () => {
      try {
        await post(batch)
        sent += batch.length
      } catch (error) {
        failed += batch.length
        onError(error)
      }
    })
    return inFlight
  }

  return {
    /** Append answer text. */
    delta(chunk) {
      if (disposed || typeof chunk !== 'string' || chunk === '') return
      text += chunk
      if (text.length >= maxChars) void flush()
      else schedule()
    },
    /** Append reasoning text. */
    reasoning(chunk) {
      if (disposed || typeof chunk !== 'string' || chunk === '') return
      reasoning += chunk
      if (reasoning.length >= maxChars) void flush()
      else schedule()
    },
    /** Report a started tool call immediately. */
    toolStart(payload) {
      if (disposed) return
      queue.push({ type: 'tool.start', payload })
      void flush()
    },
    /** Report a finished tool call immediately. */
    toolResult(payload) {
      if (disposed) return
      queue.push({ type: 'tool.result', payload })
      void flush()
    },
    flush,
    /**
     * Stop accepting frames and send the tail.
     * @returns {Promise<void>} settled when the last batch was attempted.
     */
    async dispose() {
      if (disposed) return inFlight
      disposed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      await flush()
      return inFlight
    },
    /** Diagnostics: frames sent, frames failed, frames still queued. */
    stats() {
      return { sent, failed, queued: queue.length, text: text.length, reasoning: reasoning.length }
    },
  }
}
