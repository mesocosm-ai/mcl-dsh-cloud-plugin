/**
 * Same-origin HTTP bridge for the Cloud Space right-sidebar tab.
 *
 * The browser only talks to `/api/cloud-space/*`. The Host owns the account
 * session in `ctx.credentials`, attaches the bearer token upstream, and maps
 * cloud errors to a small stable envelope. No route accepts a caller-supplied
 * URL: path segments come from fixed templates and validated identifiers.
 *
 * Admission follows the running DSH pattern: on 0.3 the WebServer has already
 * admitted the Peer before a handler route runs; older hosts expose
 * `connection.requestRejection`, which we keep as a fence.
 */

import { CloudBridgeError } from './errors.js'
import { reasonForStatus, scrubText, scrubValue } from './errors.js'
import { invokeSpaceMethod } from './space-invoke.js'
import {
  buildContextBlock,
  contextError,
  loadSpaceContext,
  resolveReference,
} from './space-context.js'
import {
  cacheArtifact,
  createMetrics,
  metricsSnapshot,
  readArtifact,
  recordInvoke,
  recordPage,
} from './metrics.js'

const MAX_BODY_BYTES = 1_048_576
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const SPACE_PREFIX = '/api/cloud-space'
const VERIFICATION_PURPOSES = new Set(['register', 'reset_password'])
const LANGUAGES = new Set(['en-US', 'zh-CN'])
const MAX_COMPONENT_CONTEXT_BYTES = 65_536
const MAX_COMPONENT_CONTEXT_ENTRIES = 64

/** Mirrors the cloud's password rule: starts with a letter, at least 8
 * characters, and contains at least one letter and one digit. Keep it as a
 * function so a single-letter prefix satisfies the letter requirement. */
function isStrongPassword(value) {
  return (
    value.length >= 8
    && /^[A-Za-z]/.test(value)
    && /[A-Za-z]/.test(value)
    && /[0-9]/.test(value)
    && !/[\r\n]/.test(value)
  )
}

function sendJson(res, status, payload) {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethod(res, allowed) {
  res.setHeader('allow', allowed)
  sendJson(res, 405, {
    code: 'METHOD_NOT_ALLOWED',
    message: `Use ${allowed}.`,
    reason: 'METHOD_NOT_ALLOWED',
    status: 405,
    retryable: false,
  })
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const MAX_TEMPLATE_PREVIEW_URL = 2048

/** Public template cards carry screenshots; forward one absolute http(s) image
 * URL so the picker can show a preview, and drop anything else (relative
 * paths, data URLs, control characters, oversized values). */
function templatePreviewUrl(item) {
  const candidates = [
    ...(Array.isArray(item.screenshot_urls) ? item.screenshot_urls : []),
    item.preview_url,
    item.cover_url,
    item.image_url,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const value = candidate.trim()
    if (!value || value.length > MAX_TEMPLATE_PREVIEW_URL) continue
    if (!/^https?:\/\//i.test(value)) continue
    if (/[\u0000-\u0020\u007f]/.test(value)) continue
    return value
  }
  return ''
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      throw new CloudBridgeError('BODY_TOO_LARGE', 'The request body exceeds 1 MiB.', {
        status: 413,
        reason: 'BODY_TOO_LARGE',
      })
    }
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new CloudBridgeError('INVALID_JSON', 'The request body is not valid JSON.', {
      status: 400,
      reason: 'BAD_REQUEST',
    })
  }
}

function invalidBody(message) {
  return new CloudBridgeError('INVALID_BODY', message, {
    status: 400,
    reason: 'BAD_REQUEST',
    retryable: false,
  })
}

function emailOf(body) {
  const email = typeof body.email === 'string' ? body.email.trim() : ''
  if (!email || email.length > 320 || !email.includes('@')) {
    throw invalidBody('A valid email is required.')
  }
  return email
}

function codeOf(body) {
  const code = typeof body.code === 'string' ? body.code.trim() : ''
  if (!/^\d{6}$/.test(code)) throw invalidBody('A 6-digit email verification code is required.')
  return code
}

function newPasswordOf(body) {
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password || password.length > 512) throw invalidBody('A password is required.')
  if (!isStrongPassword(password)) {
    throw new CloudBridgeError(
      'WEAK_PASSWORD',
      'Use at least 8 characters, starting with a letter and containing both letters and numbers.',
      { status: 400, reason: 'BAD_REQUEST', retryable: false },
    )
  }
  return password
}

/**
 * T2 validation for the browser's minimal component context. The map is
 * untrusted input: only the fields the cloud executor reads are accepted, the
 * entry count is bounded and the serialized size is capped.
 */
function componentContextOf(body) {
  const raw = body.component_context_map
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) throw invalidBody('component_context_map must be an object.')
  const entries = Object.entries(raw)
  if (entries.length > MAX_COMPONENT_CONTEXT_ENTRIES) {
    throw invalidBody('component_context_map has too many entries.')
  }
  const next = {}
  for (const [componentId, value] of entries) {
    if (!componentId || !isRecord(value)) {
      throw invalidBody('component_context_map entries must be objects.')
    }
    const entry = {}
    if (value.input_context !== undefined) entry.input_context = value.input_context
    if (value.is_disabled === true) entry.is_disabled = true
    if (value.is_executing === true) entry.is_executing = true
    if (typeof value.last_request_id === 'string' && value.last_request_id) {
      entry.last_request_id = value.last_request_id.slice(0, 200)
    }
    if (Object.keys(entry).length > 0) next[componentId.slice(0, 200)] = entry
  }
  if (JSON.stringify(next).length > MAX_COMPONENT_CONTEXT_BYTES) {
    throw invalidBody('component_context_map is too large.')
  }
  return next
}

function currentComponentIdOf(body) {
  const raw = body.current_component_id
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw invalidBody('current_component_id must be a string.')
  const value = raw.trim()
  if (!value || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalidBody('current_component_id is not valid.')
  }
  return value
}

function routeOf(url) {
  return url.searchParams.get('route') ?? '/'
}

function idempotencyKeyOf(req) {
  const raw = req.headers['idempotency-key']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' || value === '') return undefined
  if (!IDEMPOTENCY_PATTERN.test(value)) {
    throw new CloudBridgeError('INVALID_IDEMPOTENCY_KEY', 'The Idempotency-Key header is not valid.', {
      status: 400,
      reason: 'BAD_REQUEST',
      retryable: false,
    })
  }
  return value
}

function spaceSummary(space) {
  const summary = {}
  for (const key of ['id', 'name', 'slug', 'description', 'status', 'role']) {
    if (typeof space?.[key] === 'string') summary[key] = space[key]
  }
  return summary
}

/**
 * Map the shared context error vocabulary onto the bridge envelope. The
 * human-readable sentence comes from space-context.js so the HTTP path and
 * the injected failure block say the same thing.
 */
function contextBridgeError(error, selector) {
  const normalized = contextError(error, selector)
  const fallbackStatus = normalized.code === 'AUTH_REQUIRED' ? 401
    : normalized.code === 'SPACE_NOT_FOUND' ? 404
      : normalized.code === 'SPACE_AMBIGUOUS' ? 409
        : normalized.code === 'FORBIDDEN' ? 403
          : normalized.code === 'SPACE_MD_UNREADABLE' ? 422
            : 502
  const status = error instanceof CloudBridgeError ? error.status : fallbackStatus
  return new CloudBridgeError(normalized.code, normalized.message, {
    status,
    reason: reasonForStatus(status),
    retryable: error?.retryable === true,
    retryAfter: error?.retryAfter ?? null,
    actions: Array.isArray(error?.actions) ? error.actions : [],
    requestId: typeof error?.requestId === 'string' ? error.requestId : '',
    details: error?.details,
    upstreamCode: typeof error?.upstreamCode === 'string' ? error.upstreamCode : '',
  })
}

/**
 * @param {{ client: any, tokens: any, config: any, resolveWebOrigin: () => string, connection?: any }} options
 */
export function createCloudHandler({ client, tokens, config, resolveWebOrigin, connection, presence }) {
  // Per-plugin-instance, bounded, memory-only perf counters (T6).
  const metrics = createMetrics()

  async function accountStatus() {
    const status = await client.status()
    return {
      ...status,
      apiBase: config.apiBase,
      webOrigin: resolveWebOrigin(),
      clientVersion: config.clientVersion,
      pendingOAuth: true,
      credentialStore: 'dsh.credentials',
      agent: presence ? presence.status() : null,
    }
  }

  async function handle(req, res) {
    const rejection = typeof connection?.requestRejection === 'function'
      ? connection.requestRejection(req)
      : undefined
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.setHeader('cache-control', 'no-store')
      res.end()
      return
    }

    const url = new URL(String(req.url ?? '/'), 'http://localhost')
    const pathname = url.pathname.replace(/\/$/, '') || '/'
    const method = req.method ?? 'GET'

    try {
      if (pathname === `${SPACE_PREFIX}/auth/status`) {
        if (method !== 'GET') return sendMethod(res, 'GET')
        return sendJson(res, 200, await accountStatus())
      }

      if (pathname === `${SPACE_PREFIX}/auth/login`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body)) throw invalidBody('A JSON object with email and password is required.')
        const email = emailOf(body)
        const password = typeof body.password === 'string' ? body.password : ''
        if (!password || password.length > 512) throw invalidBody('A password is required.')
        await client.login(email, password)
        if (presence) await presence.onAuthChanged()
        return sendJson(res, 200, await accountStatus())
      }

      if (pathname === `${SPACE_PREFIX}/auth/send-code`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body)) throw invalidBody('A JSON object with email and purpose is required.')
        const email = emailOf(body)
        const purpose = typeof body.purpose === 'string' ? body.purpose : ''
        if (!VERIFICATION_PURPOSES.has(purpose)) {
          throw invalidBody('purpose must be "register" or "reset_password".')
        }
        const language = body.language === undefined ? 'en-US' : body.language
        if (!LANGUAGES.has(language)) throw invalidBody('language must be "en-US" or "zh-CN".')
        const result = await client.sendCode(email, purpose, language)
        const payload = {
          ok: true,
          message: typeof result.message === 'string' ? result.message : 'Verification code sent.',
          expiresIn: Number.isFinite(Number(result.expires_in)) ? Number(result.expires_in) : 900,
        }
        // The local cloud API returns debug_code only when it is explicitly
        // started with MESOCOSM_DEBUG_VERIFICATION_CODES; production responses
        // never carry the field.
        if (typeof result.debug_code === 'string' && result.debug_code !== '') {
          payload.debugCode = result.debug_code
        }
        return sendJson(res, 200, payload)
      }

      if (pathname === `${SPACE_PREFIX}/auth/register`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body)) throw invalidBody('A JSON object with email, code and password is required.')
        const email = emailOf(body)
        const code = codeOf(body)
        const password = newPasswordOf(body)
        await client.register(email, code, password)
        if (presence) await presence.onAuthChanged()
        return sendJson(res, 200, await accountStatus())
      }

      if (pathname === `${SPACE_PREFIX}/auth/reset-password`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body)) throw invalidBody('A JSON object with email, code and newPassword is required.')
        const email = emailOf(body)
        const code = codeOf(body)
        const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
        if (!newPassword || newPassword.length > 512) throw invalidBody('A new password is required.')
        if (!isStrongPassword(newPassword)) {
          throw new CloudBridgeError(
            'WEAK_PASSWORD',
            'Use at least 8 characters, starting with a letter and containing both letters and numbers.',
            { status: 400, reason: 'BAD_REQUEST', retryable: false },
          )
        }
        const result = await client.resetPassword(email, code, newPassword)
        return sendJson(res, 200, {
          ok: true,
          message: typeof result.message === 'string' ? result.message : 'Password reset.',
        })
      }

      if (pathname === `${SPACE_PREFIX}/auth/token`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body) || typeof body.accessToken !== 'string') {
          throw invalidBody('A JSON object with accessToken is required.')
        }
        const accessToken = body.accessToken.trim()
        if (accessToken.length < 8 || accessToken.length > 8192 || /[\r\n\s]/.test(accessToken)) {
          throw invalidBody('The access token is not a valid token string.')
        }
        await client.loginWithToken(accessToken)
        if (presence) await presence.onAuthChanged()
        return sendJson(res, 200, await accountStatus())
      }

      if (pathname === `${SPACE_PREFIX}/auth/logout`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        if (presence) await presence.stop({ disconnect: true })
        const result = await client.logout()
        if (presence) await presence.onAuthChanged()
        return sendJson(res, 200, { ok: true, authenticated: false, ...result })
      }

      if (pathname === `${SPACE_PREFIX}/agent/status`) {
        if (method !== 'GET') return sendMethod(res, 'GET')
        if (!presence) {
          return sendJson(res, 503, {
            code: 'AGENT_PRESENCE_UNAVAILABLE',
            message: 'DSH Agent presence is not available in this Host.',
            status: 503,
            retryable: true,
          })
        }
        const status = await client.status()
        return sendJson(res, 200, { ...presence.status(), authenticated: status.authenticated })
      }

      if (pathname === `${SPACE_PREFIX}/agent/presence`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        if (!presence) {
          return sendJson(res, 503, {
            code: 'AGENT_PRESENCE_UNAVAILABLE',
            message: 'DSH Agent presence is not available in this Host.',
            status: 503,
            retryable: true,
          })
        }
        const status = await presence.touch()
        const auth = await client.status()
        return sendJson(res, 200, { ...status, authenticated: auth.authenticated })
      }

      if (pathname === `${SPACE_PREFIX}/spaces`) {
        if (method === 'GET') {
          const includeDeleted = url.searchParams.get('include_deleted') === 'true'
          return sendJson(res, 200, await client.listSpaces({ includeDeleted }))
        }
        if (method === 'POST') {
          const body = await readJson(req)
          if (!isRecord(body)) throw invalidBody('A JSON object with a Space name is required.')
          const allowedKeys = new Set(['name', 'description', 'templateId'])
          if (Object.keys(body).some(key => !allowedKeys.has(key))) {
            throw invalidBody('Only name, description and templateId are accepted.')
          }
          const name = typeof body.name === 'string' ? body.name.trim() : ''
          const description = body.description === undefined ? '' : body.description
          const templateId = body.templateId === undefined ? '' : body.templateId
          if (!name || name.length > 120) throw invalidBody('A Space name of 1–120 characters is required.')
          if (typeof description !== 'string' || description.length > 2000) {
            throw invalidBody('description must be a string of at most 2000 characters.')
          }
          if (typeof templateId !== 'string' || templateId.length > 160) {
            throw invalidBody('templateId must be a string of at most 160 characters.')
          }
          const created = await client.createSpace({ name, description, templateId }, idempotencyKeyOf(req))
          return sendJson(res, 201, created)
        }
        return sendMethod(res, 'GET, POST')
      }

      if (pathname === `${SPACE_PREFIX}/space-templates`) {
        if (method !== 'GET') return sendMethod(res, 'GET')
        const locale = url.searchParams.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US'
        const upstream = await client.listSpaceTemplates(locale)
        const templates = (Array.isArray(upstream) ? upstream : Array.isArray(upstream?.templates) ? upstream.templates : [])
          .filter(item => isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string')
          .map(item => ({
            id: item.id,
            name: item.name,
            description: typeof item.description === 'string' ? item.description : '',
            previewUrl: templatePreviewUrl(item),
          }))
        return sendJson(res, 200, { templates })
      }

      if (pathname === `${SPACE_PREFIX}/context/space`) {
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body)) throw invalidBody('A JSON object with a space selector is required.')
        const rawSelector = body.space ?? body.space_id ?? body.selector
        const selector = typeof rawSelector === 'string' ? rawSelector.trim() : ''
        if (!selector || selector.length > 200 || /[\u0000-\u001f\u007f]/.test(selector)) {
          throw invalidBody('space must be a non-empty id, name or slug.')
        }
        let space
        let loaded
        try {
          space = await resolveReference({ client }, selector)
          loaded = await loadSpaceContext({ client }, space.id)
        } catch (error) {
          throw contextBridgeError(error, selector)
        }
        const block = buildContextBlock(space, loaded.exists ? loaded.content : null, {
          host: 'DSH',
          etag: loaded.etag,
          updatedAt: loaded.updatedAt,
          now: Date.now(),
        })
        return sendJson(res, 200, {
          ok: true,
          block,
          etag: loaded.etag || null,
          exists: loaded.exists,
          space: spaceSummary(space),
        })
      }

      const detailMatch = pathname.match(/^\/api\/cloud-space\/spaces\/([^/]+)$/)
      if (detailMatch) {
        if (method !== 'GET') return sendMethod(res, 'GET')
        return sendJson(res, 200, await client.getSpace(decodeURIComponent(detailMatch[1])))
      }

      const runtimeMatch = pathname.match(/^\/api\/cloud-space\/spaces\/([^/]+)\/runtime\/(start|page|state|invoke)$/)
      if (runtimeMatch) {
        const spaceId = decodeURIComponent(runtimeMatch[1])
        const action = runtimeMatch[2]
        if (action === 'start') {
          if (method !== 'GET') return sendMethod(res, 'GET')
          const route = routeOf(url)
          const startedAt = Date.now()
          const start = await client.runtimeStart(spaceId, route)
          // T4: `runtime/start?route=/x` also hands back the requested page so
          // opening a sub-page costs one Host request instead of two. The page
          // artifact is cached per `spaceId:route:treeEtag`, so a re-open while
          // the tree is unchanged never asks the cloud again.
          if (route !== '/') {
            const key = `${spaceId}:${route}:${start?.tree_etag || ''}`
            let page = readArtifact(metrics, key)
            let pageMissing = false
            if (page === undefined) {
              try {
                page = await client.runtimePage(spaceId, route)
                cacheArtifact(metrics, key, page)
              } catch (error) {
                if (error?.status === 404 || error?.code === 'PAGE_NOT_FOUND') pageMissing = true
                else throw error
              }
            }
            const payload = { ...start, ...(page ? { page } : {}), page_missing: pageMissing }
            recordPage(metrics, {
              route,
              requests: page || pageMissing ? 2 : 1,
              ms: Date.now() - startedAt,
              bytesDown: JSON.stringify(payload).length,
              cached: false,
              at: Date.now(),
            })
            return sendJson(res, 200, payload)
          }
          recordPage(metrics, {
            route,
            requests: 1,
            ms: Date.now() - startedAt,
            bytesDown: JSON.stringify(start).length,
            cached: false,
            at: Date.now(),
          })
          return sendJson(res, 200, start)
        }
        if (action === 'page') {
          if (method !== 'GET') return sendMethod(res, 'GET')
          const route = routeOf(url)
          const startedAt = Date.now()
          const page = await client.runtimePage(spaceId, route)
          recordPage(metrics, {
            route,
            requests: 1,
            ms: Date.now() - startedAt,
            bytesDown: JSON.stringify(page).length,
            cached: false,
            at: Date.now(),
          })
          return sendJson(res, 200, page)
        }
        if (method !== 'POST') return sendMethod(res, 'POST')
        const body = await readJson(req)
        if (!isRecord(body)) throw invalidBody('A JSON object is required.')
        if (action === 'state') {
          if (body.state !== undefined && !isRecord(body.state)) throw invalidBody('state must be an object.')
          if (body.route !== undefined && typeof body.route !== 'string') throw invalidBody('route must be a string.')
          return sendJson(res, 200, await client.runtimeState(spaceId, {
            route: body.route,
            state: body.state,
          }))
        }
        if (body.args !== undefined && !isRecord(body.args)) throw invalidBody('args must be an object.')
        if (body.state !== undefined && !isRecord(body.state)) throw invalidBody('state must be an object.')
        if (body.route !== undefined && typeof body.route !== 'string') throw invalidBody('route must be a string.')
        const componentContext = componentContextOf(body)
        const currentComponentId = currentComponentIdOf(body)
        let initiatorSessionId = ''
        if (body.initiator_session_id !== undefined && body.initiator_session_id !== null) {
          if (typeof body.initiator_session_id !== 'string') throw invalidBody('initiator_session_id must be a string.')
          initiatorSessionId = body.initiator_session_id.trim()
          if (initiatorSessionId.length > 160 || /[\u0000-\u001f\u007f]/.test(initiatorSessionId)) {
            throw invalidBody('initiator_session_id is not valid.')
          }
        }
        const bytesUp = JSON.stringify(body).length
        const startedAt = Date.now()
        const result = await invokeSpaceMethod(client, {
          spaceId,
          initiator: initiatorSessionId,
          input: {
            method: body.method,
            args: body.args,
            route: body.route,
            state: body.state,
            component_context_map: componentContext,
            current_component_id: currentComponentId,
          },
          idempotencyKey: idempotencyKeyOf(req),
        })
        recordInvoke(metrics, {
          method: typeof body.method === 'string' ? body.method.slice(0, 200) : '',
          route: typeof body.route === 'string' ? body.route : '/',
          spaceId,
          bytesUp,
          bytesDown: JSON.stringify(result).length,
          ms: Date.now() - startedAt,
          componentIds: componentContext ? Object.keys(componentContext) : [],
          at: Date.now(),
        })
        return sendJson(res, 200, result)
      }

      if (pathname === `${SPACE_PREFIX}/metrics`) {
        if (method !== 'GET') return sendMethod(res, 'GET')
        // T6: development instrument. Same-origin, authenticated route; it
        // carries method names and byte counts, never a token or page content.
        return sendJson(res, 200, metricsSnapshot(metrics))
      }

      return sendJson(res, 404, {
        code: 'CLOUD_ROUTE_NOT_FOUND',
        message: 'No such cloud-space route.',
        reason: 'NOT_FOUND',
        status: 404,
        retryable: false,
      })
    } catch (error) {
      const secrets = []
      try {
        const session = await tokens.read()
        if (session) secrets.push(session.accessToken, session.refreshToken)
      } catch {
        // Reading the session is best-effort redaction; never mask the original error.
      }
      if (error instanceof CloudBridgeError) {
        const payload = error.toPayload()
        payload.message = scrubText(payload.message, secrets)
        if (payload.details !== undefined) payload.details = scrubValue(payload.details, secrets)
        return sendJson(res, error.status, payload)
      }
      // Unexpected Host failure: never reveal internals or secrets.
      return sendJson(res, 500, {
        code: 'CLOUD_BRIDGE_FAILED',
        message: 'The cloud-space bridge failed unexpectedly.',
        reason: 'INTERNAL_ERROR',
        status: 500,
        retryable: false,
      })
    }
  }

  return handle
}
