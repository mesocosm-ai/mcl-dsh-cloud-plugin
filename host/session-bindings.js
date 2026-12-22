/**
 * In-process default-Space binding for DSH sessions started from a cloud turn.
 *
 * The cloud space tools accept an explicit `space` selector; when it is omitted
 * and the calling DSH session was bound here, the tool resolves the bound cloud
 * Space instead. The binding is also repeated in the trusted prompt prefix so
 * a later manual resume (where this process memory may be gone) still carries
 * the Space id without exposing any credential.
 */

export class SessionSpaceBindings {
  constructor() {
    this.bySession = new Map()
  }

  bind(sessionId, spaceId) {
    const session = String(sessionId || '').trim()
    const space = String(spaceId || '').trim()
    if (!session || !space) return
    this.bySession.set(session, space)
    // Bound the map; a long-running Host processes many ephemeral sessions.
    if (this.bySession.size > 500) {
      const oldest = this.bySession.keys().next().value
      if (oldest !== undefined) this.bySession.delete(oldest)
    }
  }

  resolve(sessionId) {
    const key = String(sessionId || '').trim()
    return key ? (this.bySession.get(key) || '') : ''
  }

  clear() {
    this.bySession.clear()
  }
}
