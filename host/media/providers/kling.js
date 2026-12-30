/**
 * Kling (可灵) dual-channel adapter:
 *  - oauth_mcp: official GA remote MCP (`https://klingai.com/mcp` / `https://kling.ai/mcp`)
 *    using OAuth 2.1 PKCE token from Vault -> MCP Client pool. Charges 可灵灵感值.
 *  - api_key_rest: Kling open-platform REST API (`api-beijing.klingai.com` / `api-singapore.klingai.com`)
 *    using Bearer API Key from Vault. Charges API balance.
 * Region separation: domestic and international accounts/wallets are isolated.
 */

export const KLING_MODELS = [
  { id: 'kling-4.0', label: 'Kling 4.0（图像/视频）', default: true },
  { id: 'kling-4.0-flash', label: 'Kling 4.0 Flash（视频快速档）' },
  { id: 'kling-4.5-preview', label: 'Kling 4.5 Preview（新端点 · 3–45s）' },
]

function endpoints(region) {
  const intl = region === 'intl'
  return {
    mcp: intl ? 'https://kling.ai/mcp' : 'https://klingai.com/mcp',
    api: intl ? 'https://api-singapore.klingai.com' : 'https://api-beijing.klingai.com',
  }
}

/** Recursively search a JSON object for a value at specific candidate keys. */
export function findValueDeep(node, keys, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return undefined
  for (const k of keys) {
    if (node[k] !== undefined && node[k] !== null && node[k] !== '') return node[k]
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') {
      const found = findValueDeep(v, keys, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** Extract artifacts / generation id from an MCP CallToolResult. */
export function parseMcpMediaResult(result) {
  const out = { urls: [], base64Images: [], text: [], json: [], generationId: '', status: '' }
  const harvest = value => {
    if (value === undefined || value === null) return
    if (typeof value === 'string') {
      if (/^https?:\/\/[^\s]+$/i.test(value) && !out.urls.includes(value)) out.urls.push(value)
      return
    }
    if (Array.isArray(value)) { for (const item of value) harvest(item); return }
    if (typeof value !== 'object') return
    // Kling works[] entries: { url, ... } — also capture generationId
    for (const k of ['url', 'video_url', 'image_url', 'imageUrl', 'videoUrl', 'download_url', 'cdnUrl', 'cdn_url']) {
      if (typeof value[k] === 'string' && value[k].startsWith('http')) {
        if (!out.urls.includes(value[k])) out.urls.push(value[k])
      }
    }
    if (value.generationId && !out.generationId) out.generationId = String(value.generationId)
    if (value.task_id && !out.generationId) out.generationId = String(value.task_id)
    if (value.status && typeof value.status === 'string') out.status = value.status
    if (typeof value.data === 'string' && value.data.length > 512 && !value.data.startsWith('http')) {
      out.base64Images.push({ base64: value.data, mime: value.mimeType || 'image/png' })
    }
    for (const [k, v] of Object.entries(value)) {
      if (k === 'data' && typeof v === 'string') continue
      harvest(v)
    }
  }
  if (result?.structuredContent) {
    out.json.push(result.structuredContent)
    harvest(result.structuredContent)
  }
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (item?.type === 'image' && item.data) {
        out.base64Images.push({ base64: item.data, mime: item.mimeType || 'image/png' })
      } else if (item?.type === 'resource_link' && typeof item.uri === 'string') {
        if (item.uri.startsWith('http')) out.urls.push(item.uri)
      } else if (item?.type === 'text' && item.text) {
        out.text.push(item.text)
        try { const j = JSON.parse(item.text); out.json.push(j); harvest(j) } catch {
          const urls = item.text.match(/https?:\/\/[^\s"'<>\\)]+/g) || []
          for (const u of urls) if (!out.urls.includes(u)) out.urls.push(u)
          const idMatch = /generation[_ ]?id["':=\s]+([A-Za-z0-9_-]{4,64})/i.exec(item.text)
          if (idMatch && !out.generationId) out.generationId = idMatch[1]
        }
      }
    }
  }
  // Filter out non-artifact page URLs (e.g. account links)
  out.urls = out.urls.filter(u => !/\/(mcp|auth|oauth|api-key|terms|help|docs)\/?(\?|$)/i.test(u))
  return out
}

export class KlingAdapter {
  constructor({ vault, pool, oauth, logger }) {
    this.vault = vault
    this.pool = pool
    this.oauth = oauth
    this.logger = logger
  }

  _apiKey(connectionId) { return this.vault.getConnectionSecret(connectionId)?.apiKey || '' }

  async testConnection({ connectionId, accessMode = 'oauth_mcp', region = 'cn' }) {
    const ep = endpoints(region)
    if (accessMode === 'oauth_mcp') {
      try {
        const token = await this.oauth.getValidAccessToken(connectionId)
        if (!token) {
          return { ok: false, code: 'OAUTH_REQUIRED', error: '尚未登录可灵账号，请点击「OAuth 登录（扣灵感值）」完成授权。' }
        }
        const entry = await this.pool.getClient({
          connectionId, serverUrl: ep.mcp, tokenKind: 'kling-oauth',
          tokenProvider: async () => this.oauth.getValidAccessToken(connectionId),
        })
        const tools = await this.pool.listTools(entry, { refresh: true })
        // Free read-only calls: who_am_i + credits (no generation cost)
        let accountSummary = `Kling 官方 MCP 已连接（${region === 'intl' ? '国际区' : '国内区'}），可用工具 ${tools.length} 个`
        let credits = null
        let whoAmI = null
        const toolNames = tools.map(t => t.name)
        if (toolNames.includes('who_am_i')) {
          try {
            const r = await this.pool.callTool(entry, 'who_am_i', {})
            const parsed = parseMcpMediaResult(r)
            whoAmI = r?.structuredContent || parsed.json[0] || parsed.text[0] || null
          } catch (e) {
            this.logger?.info?.('kling who_am_i skipped: %s', this.vault.redact(e?.message))
          }
        }
        if (toolNames.includes('query_membership_and_credits')) {
          try {
            const r = await this.pool.callTool(entry, 'query_membership_and_credits', {})
            credits = r?.structuredContent || parseMcpMediaResult(r).json[0] || null
          } catch (e) {
            this.logger?.info?.('kling credits skipped: %s', this.vault.redact(e?.message))
          }
        }
        return {
          ok: true,
          models: KLING_MODELS.map(m => m.id),
          tools: toolNames,
          account_summary: accountSummary,
          account_info: whoAmI,
          credits,
          billing_channel: '可灵灵感值（OAuth 消费版账号）',
          no_charge: true,
          mcp_endpoint: ep.mcp,
        }
      } catch (error) {
        return { ok: false, code: error?.status === 401 ? 'AUTH_FAILED' : 'MCP_CONNECT_FAILED', error: `可灵官方 MCP 连接失败：${this.vault.redact(error?.message || String(error))}。若是 401 请重新 OAuth 登录；国内/国际区钱包不互通。` }
      }
    }
    // API Key channel: free list/read probe
    const key = this._apiKey(connectionId)
    if (!key) return { ok: false, code: 'KEY_MISSING', error: '尚未配置可灵开放平台 API Key。' }
    try {
      // Probe with minimal authenticated endpoint; open-platform has various versioned paths.
      // Query list endpoint is read-only & non-billing.
      const probeUrl = `${ep.api}/v1/videos/text2video?pageNum=1&pageSize=1`
      const res = await fetch(probeUrl, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal: AbortSignal.timeout(20000) })
      const text = await res.text().catch(() => '')
      let parsed = null
      try { parsed = JSON.parse(text) } catch {}
      // Kling sometimes returns business code inside 200
      const bizCode = parsed?.code
      if (res.status === 401 || bizCode === 1002 || bizCode === 1101 || bizCode === 401) {
        return { ok: false, code: 'AUTH_FAILED', error: `可灵开放平台 API Key 无效（HTTP ${res.status}）：${this.vault.redact(parsed?.message || text.slice(0, 120))}。请确认区域（国内/国际 Key 独立）与密钥未过期。` }
      }
      if (!res.ok && res.status !== 404 && bizCode !== 0 && bizCode !== undefined) {
        return { ok: false, code: `HTTP_${res.status}`, error: `可灵开放平台鉴权/查询异常（HTTP ${res.status}）：${this.vault.redact(parsed?.message || text.slice(0, 160))}` }
      }
      return {
        ok: true,
        models: KLING_MODELS.map(m => m.id),
        account_summary: `可灵开放平台 API 连通（${region === 'intl' ? '国际' : '国内'} · ${ep.api}）`,
        billing_channel: '可灵开放平台 API 余额',
        no_charge: true,
      }
    } catch (error) {
      return { ok: false, code: 'NETWORK_ERROR', error: `无法连接可灵开放平台：${this.vault.redact(error?.message || String(error))}` }
    }
  }

  async submit({ connectionId, accessMode = 'oauth_mcp', region = 'cn', modelId, mode = 'text_to_image', prompt, negativePrompt, params = {}, references = [] }) {
    const ep = endpoints(region)
    const model = modelId || 'kling-4.0'
    if (accessMode === 'oauth_mcp') {
      return this._submitMcp({ connectionId, ep, model, mode, prompt, negativePrompt, params, references })
    }
    return this._submitRest({ connectionId, ep, model, mode, prompt, negativePrompt, params, references })
  }

  _buildMcpArgs(tool, { prompt, negativePrompt, params, references, mode }) {
    const duration = params.duration ? String(params.duration) : undefined
    const args = []
    if (prompt) args.push({ name: 'prompt', value: prompt })
    if (negativePrompt) args.push({ name: 'negative_prompt', value: negativePrompt })
    if (params.aspect_ratio) args.push({ name: 'aspect_ratio', value: String(params.aspect_ratio) })
    if (duration) args.push({ name: 'duration', value: duration })
    const inputs = []
    for (const ref of references || []) {
      if (!ref?.url) continue
      inputs.push({ name: ref.role === 'first_frame' || mode.includes('image_to') ? 'image' : 'image', inputType: 'URL', url: ref.url })
    }
    return { arguments: args, inputs }
  }

  async _submitMcp({ connectionId, ep, model, mode, prompt, negativePrompt, params, references }) {
    const entry = await this.pool.getClient({
      connectionId, serverUrl: ep.mcp, tokenKind: 'kling-oauth',
      tokenProvider: async () => this.oauth.getValidAccessToken(connectionId),
    })
    const tools = await this.pool.listTools(entry)
    const isVideo = mode.includes('video') || params.asset_type === '视频'
    const isImageTo = mode !== 'text_to_image' && mode !== 'text_to_video'
    let preferred = isVideo
      ? (isImageTo ? 'image_to_video' : 'text_to_video')
      : (isImageTo ? 'image_to_image' : 'text_to_image')
    const toolNames = tools.map(t => t.name)
    if (!toolNames.includes(preferred)) {
      const fallback = isVideo ? toolNames.find(n => n.includes('video') && !n.includes('draft') && !n.includes('query')) : toolNames.find(n => n.includes('image') && !n.includes('query') && !n.includes('ref'))
      if (!fallback) throw Object.assign(new Error(`当前可灵官方 MCP 未暴露 ${preferred} 工具（实际工具：${toolNames.slice(0, 10).join(', ')}）`), { code: 'MCP_TOOL_UNAVAILABLE' })
      preferred = fallback
    }
    const { arguments: args, inputs } = this._buildMcpArgs(preferred, { prompt, negativePrompt, params, references, mode })
    const traceId = `ms-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const body = {
      model: model || undefined,
      arguments: args,
      ...(inputs.length ? { inputs } : {}),
      rationale: 'Mesocosm Video Studio generation request',
      taskTraceId: traceId,
    }
    // Omit undefined model key if schema does not accept undefined (JSON drops it automatically)
    const result = await this.pool.callTool(entry, preferred, body)
    const parsed = parseMcpMediaResult(result)
    if (result?.isError) {
      throw new Error(`可灵 MCP 返回错误：${(parsed.text.join(' ') || '未知错误').slice(0, 200)}`)
    }
    if (!parsed.generationId && parsed.urls.length === 0 && parsed.base64Images.length > 0) {
      return { status: 'succeeded', provider_task_id: traceId, artifacts: parsed.base64Images.map(b => ({ type: 'image', base64: b.base64, mimeType: b.mime })), mcp_tool: preferred }
    }
    if (!parsed.generationId && parsed.urls.length > 0) {
      return { status: 'succeeded', provider_task_id: traceId, artifacts: parsed.urls.map(u => ({ type: isVideo ? 'video' : 'image', url: u })), mcp_tool: preferred }
    }
    if (!parsed.generationId) {
      throw Object.assign(new Error(`可灵 MCP 提交后未解析到 generationId：${(parsed.text.join(' ') || JSON.stringify(parsed.json[0] || {})).slice(0, 220)}`), { code: 'MCP_RESULT_INVALID' })
    }
    return { status: 'queued', provider_task_id: parsed.generationId, mcp_tool: preferred, trace_id: traceId }
  }

  async _submitRest({ connectionId, ep, model, mode, prompt, negativePrompt, params = {}, references = [] }) {
    const key = this._apiKey(connectionId)
    const isVideo = mode.includes('video') || params.asset_type === '视频'
    const isImageTo = mode === 'image_to_video' || (mode.includes('image') && !mode.includes('text_to'))
    let path
    if (isVideo) {
      path = isImageTo ? `/image-to-video/${model}` : `/text-to-video/${model}`
      // fall back to standard versioned paths if 4.5-preview rejected
      if (model === 'kling-4.0' && false) {}
    } else {
      path = `/image-generation/${model === 'kling-4.5-preview' ? 'kling-4.0' : model}`
    }
    // Use Kling new-style contents + settings contract; fall back to legacy endpoint if 404.
    const contents = [{ type: 'prompt', text: prompt || '' }]
    for (const ref of references || []) {
      if (ref.url) contents.push({ type: 'refer_image', url: ref.url, id: ref.id || 'ref1' })
    }
    const settings = {
      aspect_ratio: params.aspect_ratio || '16:9',
      duration: Number(params.duration || 5),
      resolution: params.resolution || '1080p',
    }
    const body = { contents, settings }
    const tryUrls = []
    // Versioned new spec
    if (isVideo) {
      const modernPath = `/v1/${isImageTo ? 'image2video' : 'text2video'}/${model}`
      // Also support legacy /v1/videos/text2video (model_name)
      tryUrls.push({ url: `${ep.api}${path}`, body, modern: true })
      tryUrls.push({ url: `${ep.api}/v1/videos/${isImageTo ? 'image2video' : 'text2video'}`, body: { model_name: model === 'kling-4.5-preview' ? 'kling-v2-6' : model.replace(/^kling-/, 'kling-').replace('4.0-flash', 'v2-6').replace('4.0', 'v2-6'), prompt: prompt || '', negative_prompt: negativePrompt || '', aspect_ratio: settings.aspect_ratio, duration: String(settings.duration), ...(isImageTo && references[0]?.url ? { image: references[0].url } : {}) }, modern: false })
    } else {
      tryUrls.push({ url: `${ep.api}${path}`, body, modern: true })
      tryUrls.push({ url: `${ep.api}/v1/images/generations`, body: { model_name: 'kling-v2-1', prompt: prompt || '', negative_prompt: negativePrompt || '', aspect_ratio: settings.aspect_ratio, n: 1 }, modern: false })
    }
    let lastErr = ''
    for (const candidate of tryUrls) {
      const res = await fetch(candidate.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, accept: 'application/json' },
        body: JSON.stringify(candidate.body),
        signal: AbortSignal.timeout(30000),
      })
      const txt = await res.text().catch(() => '')
      let json = null
      try { json = JSON.parse(txt) } catch {}
      if (res.ok && (json?.code === 0 || json?.data?.task_id || json?.data?.taskId || json?.task_id || json?.taskId)) {
        const d = json.data || json
        const taskId = String(d.task_id || d.taskId || '')
        return { status: 'queued', provider_task_id: taskId, rest_path: candidate.url.replace(ep.api, ''), model }
      }
      lastErr = `HTTP ${res.status} ${json?.message || txt.slice(0, 160)}`
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error(`可灵 API 鉴权失败：${this.vault.redact(lastErr)}`), { code: 'AUTH_FAILED' })
      }
      if (res.status !== 404 && json?.code !== 1201) break
    }
    throw Object.assign(new Error(`可灵开放平台提交失败：${this.vault.redact(lastErr)}`), { code: 'KLING_REST_FAILED' })
  }

  async poll({ connectionId, taskId, accessMode = 'oauth_mcp', region = 'cn', mcpTool = '', isVideoHint = true }) {
    const ep = endpoints(region)
    if (accessMode === 'oauth_mcp') {
      const entry = await this.pool.getClient({
        connectionId, serverUrl: ep.mcp, tokenKind: 'kling-oauth',
        tokenProvider: async () => this.oauth.getValidAccessToken(connectionId),
      })
      const result = await this.pool.callTool(entry, 'query_tasks', { generationId: taskId })
      const parsed = parseMcpMediaResult(result)
      // Look for works[] in structured/json objects to detect status explicitly
      const works = findValueDeep(result?.structuredContent || parsed.json[0] || {}, ['works'], 6)
      const st = String(parsed.status || '').toLowerCase()
      const done = /succeed|complete|finish|success/.test(st) || (Array.isArray(works) && works.length > 0 && works.some(w => w?.url))
      const failed = /fail|error|reject/.test(st)
      const artifacts = []
      if (Array.isArray(works) && works.length > 0) {
        for (const w of works) {
          if (w?.url) artifacts.push({ type: /\.mp4|\.mov|\.webm/i.test(w.url.split('?')[0]) ? 'video' : (isVideoHint ? 'video' : 'image'), url: w.url, cover: w.cover || w.poster || '' })
        }
      }
      if (!artifacts.length && done) {
        for (const u of parsed.urls) artifacts.push({ type: isVideoHint ? 'video' : 'image', url: u })
      }
      if (done && artifacts.length) return { status: 'succeeded', provider_task_id: taskId, artifacts }
      if (failed) return { status: 'failed', provider_task_id: taskId, error: parsed.text.join(' ').slice(0, 200) || '可灵任务失败' }
      return { status: 'running', provider_task_id: taskId, raw_status: st || 'running' }
    }
    const key = this._apiKey(connectionId)
    const isVideo = isVideoHint
    // Try modern status path first, fallback legacy
    const candidates = [
      `${ep.api}/text-to-video/${taskId}`,
      `${ep.api}/v1/videos/${isVideo ? 'text2video' : 'text2video'}/${taskId}`,
      `${ep.api}/v1/images/generations/${taskId}`,
    ]
    for (const u of candidates) {
      const res = await fetch(u, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal: AbortSignal.timeout(20000) })
      if (res.status === 404) continue
      const text = await res.text().catch(() => '')
      let json = null
      try { json = JSON.parse(text) } catch {}
      if (!res.ok) continue
      const d = json?.data || json
      const st = String(d?.task_status || d?.taskStatus || d?.status || '').toLowerCase()
      if (st.includes('succeed') || st === 'complete') {
        const videos = d?.task_result?.videos || d?.videos || d?.task_result?.images || d?.images || []
        const artifacts = videos.map(v => ({ type: isVideo ? 'video' : 'image', url: v.url, cover: v.cover_url || v.coverUrl || '' })).filter(a => a.url)
        return { status: 'succeeded', provider_task_id: taskId, artifacts }
      }
      if (st.includes('fail')) {
        return { status: 'failed', provider_task_id: taskId, error: d?.task_status_msg || '可灵任务失败' }
      }
      return { status: 'running', provider_task_id: taskId, raw_status: st }
    }
    return { status: 'running', provider_task_id: taskId, raw_status: 'polling' }
  }

  async cancel({ accessMode = 'oauth_mcp' }) {
    return { cancelled: false, message: accessMode === 'oauth_mcp' ? '可灵官方 MCP 不支持取消已开始生成的任务，上游可能继续计费' : '可灵开放平台 API 任务提交后不可直接取消' }
  }
}
