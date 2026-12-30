/**
 * OAuth 2.1 + PKCE S256 + Dynamic Client Registration (DCR) for remote MCP
 * providers (Kling, Midjourney). Runs entirely on the local Host:
 *  - Loopback listener on 127.0.0.1 (ephemeral port) receives /callback.
 *  - Client registration, code verifier/challenge, tokens are stored ONLY in
 *    SecretVault (Keychain-protected AES-GCM), never in .credentials.yaml.
 *  - Access tokens are refreshed automatically via refresh_token grant.
 */

import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const b64url = buf => Buffer.from(buf).toString('base64url')
const sha256 = text => createHash('sha256').update(text).digest()

function htmlPage(title, message, ok) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
  <style>body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#f3efe7;color:#1f211d;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{background:#fffdf8;border:1px solid #ddd4c5;border-radius:16px;padding:32px 40px;max-width:520px;box-shadow:0 8px 32px rgba(0,0,0,.06)}h2{margin:0 0 12px;color:${ok ? '#166534' : '#b91c1c'}}p{color:#57534e;line-height:1.6}</style></head>
  <body><div class="card"><h2>${title}</h2><p>${message}</p><p>现在可以关闭此窗口并回到 Mesocosm 客户端。</p></div></body></html>`
}

async function discoverOAuth(serverUrl, scopes) {
  const url = new URL(serverUrl)
  // 1. Protected resource metadata (RFC 9728) tells us the authorization server.
  const candidates = []
  // Probe unauthenticated to get WWW-Authenticate resource_metadata
  try {
    const probe = await fetch(serverUrl, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Mesocosm', version: '1.0.0' } } }), signal: AbortSignal.timeout(10000) })
    const www = probe.headers.get('www-authenticate') || ''
    const m = /resource_metadata="?([^",\s]+)"?/i.exec(www)
    if (m) candidates.push(m[1])
  } catch {}
  candidates.push(`${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')}`)
  candidates.push(`${url.origin}/.well-known/oauth-protected-resource`)

  let authServer = `${url.origin}`
  let resource = serverUrl
  for (const c of candidates) {
    try {
      const r = await fetch(c, { signal: AbortSignal.timeout(8000) })
      if (r.ok) {
        const j = await r.json()
        if (Array.isArray(j.authorization_servers) && j.authorization_servers[0]) authServer = j.authorization_servers[0]
        if (j.resource) resource = j.resource
        break
      }
    } catch {}
  }
  const baseIssuer = authServer.replace(/\/+$/, '')
  // OAuth AS metadata discovery (RFC 8414 with path-aware variants, plus OIDC fallback).
  const issuerUrl = new URL(baseIssuer)
  const pathPart = issuerUrl.pathname.replace(/\/+$/, '')
  const metaUrls = [
    `${issuerUrl.origin}/.well-known/oauth-authorization-server${pathPart}`,
    `${issuerUrl.origin}${pathPart}/.well-known/oauth-authorization-server`,
    `${issuerUrl.origin}/.well-known/openid-configuration${pathPart}`,
    `${issuerUrl.origin}${pathPart}/.well-known/openid-configuration`,
  ]
  for (const mUrl of metaUrls) {
    try {
      const r = await fetch(mUrl, { signal: AbortSignal.timeout(8000) })
      if (!r.ok) continue
      const j = await r.json()
      if (j.authorization_endpoint && j.token_endpoint) {
        return {
          issuer: j.issuer || baseIssuer,
          authorizationEndpoint: j.authorization_endpoint,
          tokenEndpoint: j.token_endpoint,
          registrationEndpoint: j.registration_endpoint || '',
          revocationEndpoint: j.revocation_endpoint || '',
          scopes: scopes?.length ? scopes : (Array.isArray(j.scopes_supported) ? j.scopes_supported.slice(0, 4) : []),
          resource,
        }
      }
    } catch {}
  }
  throw Object.assign(new Error(`未能从 ${baseIssuer} 发现 OAuth 授权服务元数据`), { code: 'OAUTH_DISCOVERY_FAILED' })
}

export class MediaOAuthManager {
  constructor({ vault, logger }) {
    this.vault = vault
    this.logger = logger
    this.attempts = new Map() // connectionId -> attempt
    this.listeners = new Set()
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  _notify() { for (const fn of this.listeners) { try { fn() } catch {} } }

  status(connectionId) {
    const a = this.attempts.get(connectionId)
    const stored = this.vault.getOAuth(connectionId)
    return {
      pending: Boolean(a && !a.closed),
      authorization_url: a && !a.closed ? a.authorizationUrl : '',
      expires_at: a && !a.closed ? a.expiresAt : 0,
      error: a?.error || '',
      last_result: a?.lastResult || null,
      has_tokens: Boolean(stored?.accessToken),
      has_refresh: Boolean(stored?.refreshToken),
      scope: stored?.scope || '',
      expires_in: stored?.expiresAt ? Math.max(0, Math.round((stored.expiresAt - Date.now()) / 1000)) : 0,
    }
  }

  cancel(connectionId) {
    const a = this.attempts.get(connectionId)
    if (a) this._closeAttempt(a)
    this.attempts.delete(connectionId)
    this._notify()
    return { cancelled: true }
  }

  _closeAttempt(a) {
    a.closed = true
    if (a.timer) clearTimeout(a.timer)
    try { a.server?.close() } catch {}
  }

  async start({ connectionId, serverUrl, scopes = [], openBrowser }) {
    if (!this.vault.loaded) await this.loadVault()
    this.cancel(connectionId)
    const meta = await discoverOAuth(serverUrl, scopes)

    // Bind loopback server first so redirect_uri is exact for DCR.
    let server = null
    await new Promise((resolve, reject) => {
      server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const port = server.address().port
    const redirectUri = `http://127.0.0.1:${port}/callback`
    const state = b64url(randomBytes(32))
    const verifier = b64url(randomBytes(32))
    const challenge = b64url(sha256(verifier))

    let clientId = ''
    let clientSecret = ''
    const scopeStr = meta.scopes.length ? meta.scopes.join(' ') : ''

    // Use cached DCR client registration if issuer matches
    const savedClient = this.vault.getOAuth(connectionId)
    if (savedClient?.clientId && savedClient?.issuer === meta.issuer && savedClient?.redirectUri === redirectUri) {
      clientId = savedClient.clientId
      clientSecret = savedClient.clientSecret || ''
    }

    if (!clientId) {
      if (!meta.registrationEndpoint) throw Object.assign(new Error('该服务不支持 OAuth 动态客户端注册（DCR）'), { code: 'DCR_UNSUPPORTED' })
      const regBody = {
        client_name: `Mesocosm Media Studio (${new URL(serverUrl).hostname})`,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }
      if (scopeStr) regBody.scope = scopeStr
      const regRes = await fetch(meta.registrationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(regBody),
        signal: AbortSignal.timeout(15000),
      })
      if (!regRes.ok) {
        const txt = await regRes.text().catch(() => '')
        try { server.close() } catch {}
        throw Object.assign(new Error(`OAuth 客户端注册失败（HTTP ${regRes.status}）：${txt.slice(0, 160)}`), { code: 'OAUTH_DCR_FAILED' })
      }
      const reg = await regRes.json()
      clientId = reg.client_id
      clientSecret = reg.client_secret || ''
    }

    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    if (scopeStr) params.set('scope', scopeStr)
    if (meta.resource) params.set('resource', meta.resource)
    const authorizationUrl = `${meta.authorizationEndpoint}?${params.toString()}`

    const attempt = {
      connectionId, server, state, verifier, clientId, clientSecret, meta, redirectUri, scopeStr,
      authorizationUrl, expiresAt: Date.now() + 5 * 60 * 1000, closed: false, error: '', lastResult: null,
    }
    attempt.timer = setTimeout(() => {
      if (!attempt.closed && !attempt.lastResult?.ok) {
        attempt.error = 'OAuth 授权超时（5 分钟未完成）'
        this._closeAttempt(attempt)
        this._notify()
      }
    }, 5 * 60 * 1000)
    attempt.timer.unref?.()

    const pendingCallback = new Promise(resolve => {
      server.on('request', (req, res) => {
        try {
          const u = new URL(req.url || '/', `http://127.0.0.1:${port}`)
          if (u.pathname !== '/callback') {
            res.writeHead(404); res.end('Not found'); return
          }
          const errParam = u.searchParams.get('error')
          if (errParam) {
            attempt.error = `授权被拒绝：${errParam} ${u.searchParams.get('error_description') || ''}`.trim()
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end(htmlPage('授权未完成', attempt.error, false))
            resolve({ error: attempt.error })
            return
          }
          const code = u.searchParams.get('code')
          const gotState = u.searchParams.get('state')
          if (!code || gotState !== state) {
            attempt.error = '回调 state 不匹配或缺少 code，已拒绝'
            res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
            res.end(htmlPage('授权校验失败', attempt.error, false))
            resolve({ error: attempt.error })
            return
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(htmlPage('授权成功', '正在完成令牌交换并连接模型服务…', true))
          resolve({ code })
        } catch (e) {
          resolve({ error: e?.message || String(e) })
        }
      })
    })

    this.attempts.set(connectionId, attempt)
    // Fire background exchange task
    void (async () => {
      try {
        const cb = await pendingCallback
        if (attempt.closed && !attempt.lastResult) return
        if (cb.error) {
          attempt.lastResult = { ok: false, error: cb.error }
          this._closeAttempt(attempt)
          this._notify()
          return
        }
        const token = await this.exchangeCode(attempt, cb.code)
        await this.vault.saveOAuth(connectionId, {
          accessToken: token.access_token,
          refreshToken: token.refresh_token || '',
          tokenType: token.token_type || 'Bearer',
          scope: token.scope || attempt.scopeStr,
          expiresAt: Date.now() + Number(token.expires_in || 3600) * 1000,
          issuer: attempt.meta.issuer,
          tokenEndpoint: attempt.meta.tokenEndpoint,
          clientId: attempt.clientId,
          clientSecret: attempt.clientSecret || '',
          redirectUri,
          resource: attempt.meta.resource,
        })
        attempt.lastResult = { ok: true, scope: token.scope || attempt.scopeStr }
        this._closeAttempt(attempt)
        this._notify()
      } catch (e) {
        attempt.error = this.vault.redact(e?.message || String(e))
        attempt.lastResult = { ok: false, error: attempt.error }
        this._closeAttempt(attempt)
        this._notify()
      }
    })()

    if (typeof openBrowser === 'function') {
      try { await openBrowser(authorizationUrl) } catch {}
    }
    this._notify()
    return { ok: true, authorization_url: authorizationUrl, expires_at: attempt.expiresAt }
  }

  async loadVault() { await this.vault.load() }

  async exchangeCode(attempt, code) {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: attempt.clientId,
      redirect_uri: attempt.redirectUri,
      code_verifier: attempt.verifier,
    })
    if (attempt.meta.resource) body.set('resource', attempt.meta.resource)
    if (attempt.clientSecret) body.set('client_secret', attempt.clientSecret)
    const res = await fetch(attempt.meta.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`OAuth 令牌交换失败（HTTP ${res.status}）：${txt.slice(0, 200)}`)
    }
    return res.json()
  }

  /** Get a valid access token, refreshing via refresh_token if expired. */
  async getValidAccessToken(connectionId) {
    if (!this.vault.loaded) await this.vault.load()
    const t = this.vault.getOAuth(connectionId)
    if (!t?.accessToken) return ''
    if (t.expiresAt && t.expiresAt > Date.now() + 15000) return t.accessToken
    if (!t.refreshToken || !t.tokenEndpoint) return t.accessToken
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: t.refreshToken,
      client_id: t.clientId || '',
    })
    if (t.clientSecret) body.set('client_secret', t.clientSecret)
    if (t.resource) body.set('resource', t.resource)
    try {
      const res = await fetch(t.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) return t.accessToken // try existing; adapter will surface 401 if truly expired
      const fresh = await res.json()
      await this.vault.saveOAuth(connectionId, {
        ...t,
        accessToken: fresh.access_token || t.accessToken,
        refreshToken: fresh.refresh_token || t.refreshToken,
        expiresAt: Date.now() + Number(fresh.expires_in || 3600) * 1000,
      })
      return fresh.access_token || t.accessToken
    } catch {
      return t.accessToken
    }
  }

  dispose() {
    for (const a of this.attempts.values()) this._closeAttempt(a)
    this.attempts.clear()
  }
}
