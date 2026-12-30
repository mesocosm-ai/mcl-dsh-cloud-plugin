/**
 * Fixed local HTTP routes for Media Studio.
 *
 * - `/api/cloud-space/media/*` : local bridge endpoints for the Cloud Space
 *   page bridge (mcp_media_* methods). Never forwards anything to cloud MCP,
 *   never persists model keys on cloud. Key inputs are accepted only over the
 *   loopback authenticated Host bridge and written directly to SecretVault.
 * - `/api/cloud-space-media/stream/<token>` : Range-capable local media stream
 *   for videos (and local-only images) stored under <stateRoot>/artifacts/.
 */

import { createReadStream, existsSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'

const MAX_JSON_BYTES = 8 * 1024 * 1024

export const MEDIA_BRIDGE_ACTIONS = new Set([
  'ping', 'capabilities', 'list_connections', 'save_connection', 'delete_connection',
  'test_connection', 'oauth_start', 'oauth_status', 'oauth_cancel',
  'submit', 'list_jobs', 'job_detail', 'cancel_job', 'set_settings', 'upsert_model_registry',
])

function sendJson(res, status, data) {
  if (res.writableEnded || res.headersSent) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(data))
}

async function readJson(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_JSON_BYTES) {
      throw Object.assign(new Error('请求体过大'), { status: 413, code: 'BODY_TOO_LARGE' })
    }
    chunks.push(buf)
  }
  if (!chunks.length) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'INVALID_JSON' })
  }
}

/** Build stable media bridge response so SDK `await mcs.<m>()` gets payload object. */
export function wrapBridgeMethodReturn(result, argsList = []) {
  const obj = Array.isArray(argsList) ? (argsList[0] || {}) : (argsList || {})
  return result
}

export function createMediaBridgeHandler({ registry, runner, vault, oauth, pool, logger, openBrowser }) {
  return async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    // Strip the route prefix; support both direct route and browser bridge POST body {action,...}
    let sub = url.pathname
      .replace(/^\/api\/cloud-space\/media\/?/, '')
      .replace(/^\//, '')
    const method = (req.method || 'GET').toUpperCase()

    try {
      if (sub === '' || sub === 'ping') {
        return sendJson(res, 200, {
          ok: true, pong: true, local_bridge: true,
          environment: 'mesocosm_client_host',
          message: '本地媒体桥已连接（当前 Mesocosm 客户端 Host）',
          mcp_pool_connections: pool?.size?.() || 0,
          ts: Date.now(),
        })
      }

      if (sub === 'mcp_bridge' && method === 'POST') {
        // Unified dispatch used by browser `invoke` / `mcsBridge` interception.
        const body = await readJson(req)
        const bridgeMethod = String(body.method || '').trim()
        if (!bridgeMethod.startsWith('mcp_media_')) {
          return sendJson(res, 400, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅允许 mcp_media_* 本地白名单方法' })
        }
        const short = bridgeMethod.slice('mcp_media_'.length)
        const rawArgs = body.args || {}
        // Normalize SDK positional __mclPositional + keyword kwargs + cloud invoke args.
        const positional = Array.isArray(rawArgs.__mclPositional) ? rawArgs.__mclPositional : null
        let args
        if (positional) {
          const { __mclPositional, ...rest } = rawArgs
          // Named parameters passed after positional bind by name in MCL; prefer rest when non-empty.
          args = Object.keys(rest).length > 0 ? { ...rest } : (rest.data && typeof rest.data === 'object' ? rest.data : positional[0])
          if (typeof args !== 'object' || args === null || Array.isArray(args)) {
            // Positional call e.g. mcs.mcp_media_save_connection({...}) -> positional[0]
            const p0 = positional[0]
            args = (p0 && typeof p0 === 'object' && !Array.isArray(p0)) ? p0 : { value: p0 }
          }
        } else {
          args = rawArgs
        }
        return await dispatchAction(short, args, req, res)
      }

      let args = {}
      if (method === 'POST') args = await readJson(req)
      else for (const [k, v] of url.searchParams.entries()) args[k] = v

      return await dispatchAction(sub, args, req, res)
    } catch (error) {
      const safe = vault.redact(error?.message || String(error))
      logger?.warn?.('media-studio route error: %s', safe)
      return sendJson(res, error?.status || 500, { ok: false, code: error?.code || 'MEDIA_BRIDGE_ERROR', message: safe })
    }
  }

  async function dispatchAction(action, args, req, res) {
    switch (action) {
      case 'ping':
      case 'capabilities':
        return sendJson(res, 200, {
          ok: true, client_managed: true, environment: 'mesocosm_client_host',
          mcp_pool_connections: pool?.size?.() || 0,
          providers: ['banana', 'seedance', 'kling', 'midjourney'],
          message: '本地媒体执行器就绪（当前客户端 Host）',
        })
      case 'list_connections':
        return sendJson(res, 200, await registry.list({ includePresets: true }))
      case 'save_connection': {
        const input = args.connection && typeof args.connection === 'object' ? { ...args.connection } : { ...args }
        if (args.connection && typeof args.connection === 'object' && args.api_key) input.api_key = args.api_key
        const result = await registry.saveConnection(input)
        registry.refreshRunner(runner)
        return sendJson(res, 200, result)
      }
      case 'set_settings': {
        // Apply only global settings without disturbing saved connections.
        if (args.concurrency) {
          registry.concurrency.image = Math.max(1, Math.min(16, Number(args.concurrency.image || registry.concurrency.image)))
          registry.concurrency.video = Math.max(1, Math.min(8, Number(args.concurrency.video || registry.concurrency.video)))
        }
        if (args.image_storage_mode) registry.imageStorageMode = String(args.image_storage_mode)
        registry._save()
        registry.refreshRunner(runner)
        return sendJson(res, 200, { ok: true, concurrency: registry.concurrency, image_storage_mode: registry.imageStorageMode })
      }
      case 'delete_connection': {
        const connectionId = String(args.connection_id || '')
        const r = await registry.removeConnection(connectionId)
        return sendJson(res, 200, r)
      }
      case 'test_connection': {
        const r = await registry.testConnection(String(args.connection_id || ''))
        return sendJson(res, 200, r)
      }
      case 'oauth_start': {
        const connectionId = String(args.connection_id || '')
        const meta = registry.get(connectionId)
        if (!meta) return sendJson(res, 400, { ok: false, code: 'CONNECTION_NOT_FOUND', message: '请先保存连接配置再发起 OAuth' })
        const region = args.region || meta.region || 'cn'
        const provider = meta.provider
        let serverUrl = ''
        let scopes = []
        if (provider === 'kling') {
          serverUrl = region === 'intl' ? 'https://kling.ai/mcp' : 'https://klingai.com/mcp'
          scopes = ['generation.create', 'generation.read', 'account.credit.read']
        } else if (provider === 'midjourney') {
          serverUrl = 'https://mcp.midjourney.com/mcp'
          scopes = ['media:create', 'mcp:access']
        } else {
          return sendJson(res, 400, { ok: false, code: 'OAUTH_UNSUPPORTED', message: `${provider} 使用 API Key 凭证，不支持 OAuth` })
        }
        try {
          const r = await oauth.start({
            connectionId, serverUrl, scopes, openBrowser,
          })
          return sendJson(res, 200, { ...r, connection_id: connectionId })
        } catch (e) {
          return sendJson(res, 502, { ok: false, code: e?.code || 'OAUTH_START_FAILED', message: vault.redact(e?.message || String(e)) })
        }
      }
      case 'oauth_status':
        return sendJson(res, 200, { ok: true, connection_id: args.connection_id, ...oauth.status(String(args.connection_id || '')) })
      case 'oauth_cancel':
        return sendJson(res, 200, { ok: true, ...oauth.cancel(String(args.connection_id || '')) })
      case 'submit': {
        const connectionId = String(args.connection_id || '')
        const meta = registry.get(connectionId)
        if (!meta) return sendJson(res, 200, { ok: false, success: false, code: 'CONNECTION_NOT_FOUND', message: '连接不存在，请先配置并测试连接' })
        const provider = meta.provider
        const prompt = String(args.prompt || '').trim()
        if (!prompt) return sendJson(res, 200, { ok: false, success: false, code: 'PROMPT_REQUIRED', message: 'Prompt 不能为空' })
        const count = Math.max(1, Math.min(4, Number(args.count || 1) || 1))
        const baseInput = {
          space_id: String(args.space_id || ''),
          connection_id: connectionId,
          provider,
          model_name: args.model_name || meta.label || provider,
          model_id: String(args.model_id || args.models?.[0] || meta.models?.[0] || ''),
          access_mode: meta.access_mode,
          region: meta.region,
          capability: args.capability || (args.kind === 'video' ? 'video' : (args.mode?.includes('video') ? 'video' : (args.mode ? 'image' : 'image'))),
          kind: args.kind || 'image',
          mode: args.mode || 'text_to_image',
          prompt,
          negative_prompt: String(args.negative_prompt || ''),
          params: args.params && typeof args.params === 'object' ? args.params : {},
          references: Array.isArray(args.reference_storage_paths) ? args.reference_storage_paths.map(r => typeof r === 'string' ? { storage_path: r } : r) : (Array.isArray(args.references) ? args.references : []),
          project_id: String(args.project_id || ''),
          shot_id: String(args.shot_id || ''),
          step_key: String(args.step_key || ''),
          job_id: String(args.job_id || ''),
          composer_job_id: String(args.job_id || ''),
          asset_type: args.asset_type || (args.capability === 'video' || args.mode?.includes('video') ? '视频' : '图片'),
          asset_name: String(args.asset_name || ''),
          tags: args.tags || '',
          tags_list: Array.isArray(args.tags_list) ? args.tags_list : [],
          idempotency_key: String(args.idempotency_key || ''),
          model_preset_label: meta.label,
          billing_channel: meta.billing_channel,
        }
        baseInput.provider = provider
        // Enrich runner provider-specific field through payload:
        const jobs = []
        for (let i = 0; i < count; i += 1) {
          const idem = count > 1
            ? `${baseInput.idempotency_key || Date.now().toString(36)}:${i}`
            : (baseInput.idempotency_key || undefined)
          const r = runner.submit({ ...baseInput, idempotency_key: idem })
          jobs.push(r.job)
        }
        const first = jobs[0]
        return sendJson(res, 200, {
          ok: true, success: true,
          job_id: first.id,
          local_job_id: first.id,
          composer_job_id: first.composer_job_id || '',
          job_ids: jobs.map(j => j.id),
          status: first.status,
          billing_channel: meta.billing_channel || '',
          executor_info: `本机客户端 · ${provider}`,
          message: `已提交 ${jobs.length} 个任务到本机队列（扣费账户：${meta.billing_channel || '以供应商账户为准'}）`,
          jobs,
        })
      }
      case 'list_jobs':
        return sendJson(res, 200, { ok: true, ...runner.listJobs({ space_id: args.space_id }) })
      case 'job_detail': {
        const job = runner.getJob(String(args.job_id || ''))
        if (!job) return sendJson(res, 200, { ok: false, code: 'JOB_NOT_FOUND', message: '本地任务不存在' })
        return sendJson(res, 200, { ok: true, job })
      }
      case 'cancel_job': {
        const r = await runner.cancelJob(String(args.job_id || ''))
        return sendJson(res, 200, r)
      }
      default:
        return sendJson(res, 404, { ok: false, code: 'MEDIA_ROUTE_NOT_FOUND', message: `未知媒体本地路由：${action}` })
    }
  }
}

/** Create the Range-capable local media stream handler. */
export function createMediaStreamHandler({ runner, vault }) {
  return function streamHandler(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const m = url.pathname.match(/^\/api\/cloud-space-media\/stream\/([A-Za-z0-9_-]{16,128})$/)
    if (!m) {
      res.statusCode = 400; res.end('Bad request'); return
    }
    let filePath = runner.streamTokens.get(m[1])
    if (!filePath && typeof runner.resolveStreamToken === 'function') {
      filePath = runner.resolveStreamToken(m[1])
    }
    if (!filePath) { res.statusCode = 404; res.end('Media token not found on this client'); return }
    const resolved = resolve(filePath)
    if (!resolved.startsWith(runner.artifactRoot + sep)) {
      res.statusCode = 403; res.end('Forbidden'); return
    }
    if (!existsSync(resolved)) { res.statusCode = 404; res.end('File missing on local disk'); return }
    const stat = statSync(resolved)
    const rangeHeader = req.headers.range || ''
    let start = 0
    let end = stat.size - 1
    let status = 200
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (match) {
        if (match[1]) {
          start = parseInt(match[1], 10)
          if (match[2]) end = Math.min(end, parseInt(match[2], 10))
        } else if (match[2]) {
          const suffix = parseInt(match[2], 10)
          start = Math.max(0, stat.size - suffix)
        }
        if (start > end || start >= stat.size) {
          res.writeHead(416, { 'content-range': `bytes */${stat.size}` })
          res.end()
          return
        }
        status = 206
      }
    }
    const ext = resolved.split('.').pop().toLowerCase()
    const mime = ext === 'mp4' ? 'video/mp4' : ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'application/octet-stream'
    res.writeHead(status, {
      'content-type': mime,
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
      ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${stat.size}` } : {}),
    })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(resolved, { start, end }).pipe(res)
  }
}
