/**
 * Midjourney adapter — official MCP (https://mcp.midjourney.com/mcp) with
 * OAuth 2.1 qualification check. No public official REST API exists.
 * Strictly forbids Discord token / cookie / reverse-engineered scraping.
 * Optional third-party MCP relay is OFF by default and clearly marked non-official.
 */

import { parseMcpMediaResult } from './kling.js'

export const MJ_OFFICIAL_MCP = 'https://mcp.midjourney.com/mcp'

export class MidjourneyAdapter {
  constructor({ vault, pool, oauth, logger }) {
    this.vault = vault
    this.pool = pool
    this.oauth = oauth
    this.logger = logger
  }

  async testConnection({ connectionId, accessMode = 'oauth_mcp', customMcpUrl = '', customApiKey = '' }) {
    if (accessMode === 'third_party_mcp') {
      // Explicit non-official relay (user opt-in).
      if (!customMcpUrl || !customApiKey) return { ok: false, code: 'KEY_MISSING', error: '第三方中转已启用但未填写中转 MCP 地址或 Key。非官方渠道风险自担，Midjourney 官方不认可。' }
      try {
        const entry = await this.pool.getClient({
          connectionId: `${connectionId}:third`, serverUrl: customMcpUrl, tokenKind: 'mj-third',
          tokenProvider: async () => this.vault.getConnectionSecret(`${connectionId}:third`)?.apiKey || customApiKey,
        })
        const tools = await this.pool.listTools(entry, { refresh: true })
        const genTools = tools.filter(t => /generate|imagine|image|video/i.test(t.name))
        return {
          ok: genTools.length > 0,
          official: false,
          warning: '第三方中转 · 非官方渠道（风险自担）',
          models: genTools.map(t => t.name),
          account_summary: `非官方中转 MCP 连通（${new URL(customMcpUrl).hostname}），生成相关工具 ${genTools.length} 个`,
          billing_channel: '第三方中转平台余额（非 Midjourney 官方）',
          no_charge: true,
        }
      } catch (error) {
        return { ok: false, code: 'MCP_CONNECT_FAILED', error: `第三方中转连接失败：${this.vault.redact(error?.message || String(error))}` }
      }
    }
    try {
      const token = await this.oauth.getValidAccessToken(connectionId)
      if (!token) {
        return {
          ok: false,
          code: 'OAUTH_REQUIRED',
          available_official: false,
          status_text: '未登录官方账号',
          error: '请先点击「OAuth 登录 Midjourney 官方 MCP」完成授权与测试资格检测。Midjourney 没有公开 API Key。',
        }
      }
      const entry = await this.pool.getClient({
        connectionId, serverUrl: MJ_OFFICIAL_MCP, tokenKind: 'mj-oauth',
        tokenProvider: async () => this.oauth.getValidAccessToken(connectionId),
      })
      const tools = await this.pool.listTools(entry, { refresh: true })
      const genTools = tools.filter(t => /generate_image|imagine|generate|video/i.test(t.name))
      if (!genTools.length) {
        return {
          ok: false,
          code: 'MJ_NOT_ELIGIBLE',
          available_official: false,
          status_text: '不可用（未获官方测试资格）',
          error: '你的 Midjourney 账号暂未获得官方 MCP 开放资格（或仅返回非生成工具）。Midjourney 目前没有公开 API。',
          tools_found: tools.map(t => t.name),
        }
      }
      return {
        ok: true,
        official: true,
        available_official: true,
        status_text: '已验证 · 官方 MCP',
        models: genTools.map(t => t.name).slice(0, 8),
        account_summary: `Midjourney 官方 MCP 已验证，检测到 ${genTools.length} 个生成工具`,
        billing_channel: 'Midjourney 消费版账号（官方 MCP）',
        tools_found: tools.map(t => t.name),
        no_charge: true,
      }
    } catch (error) {
      const status = error?.status || error?.statusCode
      if (status === 401 || status === 403 || /401|403|unauthorized|forbidden/i.test(String(error?.message))) {
        return {
          ok: false,
          code: 'MJ_NOT_ELIGIBLE',
          available_official: false,
          status_text: '不可用（未获官方测试资格）',
          error: `你的 Midjourney 账号暂未获得官方 MCP 开放资格（HTTP ${status || 401/403}）。Midjourney 目前没有公开 API。`,
        }
      }
      return { ok: false, code: 'MCP_CONNECT_FAILED', error: `Midjourney 官方 MCP 连接异常：${this.vault.redact(error?.message || String(error))}` }
    }
  }

  async submit({ connectionId, accessMode = 'oauth_mcp', modelId = 'V9', mode = 'text_to_image', prompt, params = {}, references = [] }) {
    const isVideo = mode.includes('video')
    if (accessMode === 'third_party_mcp') {
      const entry = await this.pool.getClient({
        connectionId: `${connectionId}:third`,
        serverUrl: this._thirdUrl(connectionId),
        tokenKind: 'mj-third',
        tokenProvider: async () => this.vault.getConnectionSecret(`${connectionId}:third`)?.apiKey || '',
      })
      const tools = await this.pool.listTools(entry)
      const tool = tools.find(t => (isVideo && /video/i.test(t.name)) || /generate_image|imagine|generate/i.test(t.name)) || tools[0]
      const args = { prompt: prompt || '', ...(isVideo ? { type: 'video' } : {}) }
      if (references.length) args.image_urls = references.map(r => r.url)
      const res = await this.pool.callTool(entry, tool.name, args)
      const parsed = parseMcpMediaResult(res)
      if (parsed.urls.length) return { status: 'succeeded', provider_task_id: parsed.generationId || `mj_${Date.now()}`, artifacts: parsed.urls.map(u => ({ type: isVideo ? 'video' : 'image', url: u })) }
      throw new Error('第三方中转未返回图片或任务 ID')
    }

    const entry = await this.pool.getClient({
      connectionId, serverUrl: MJ_OFFICIAL_MCP, tokenKind: 'mj-oauth',
      tokenProvider: async () => this.oauth.getValidAccessToken(connectionId),
    })
    const tools = await this.pool.listTools(entry)
    const preferred = isVideo
      ? (tools.find(t => /video/i.test(t.name)) || tools.find(t => /generate_image/i.test(t.name)))
      : tools.find(t => t.name === 'generate_image') || tools.find(t => /generate|imagine/i.test(t.name))
    if (!preferred) throw Object.assign(new Error('你的 Midjourney 账号暂未获得官方 MCP 生成工具权限'), { code: 'MJ_NOT_ELIGIBLE' })
    // Build arguments from tool inputSchema to be resilient to schema naming
    const schemaProps = Object.keys(preferred.inputSchema?.properties || {})
    const args = {}
    const put = (candidates, val) => { for (const k of candidates) if (schemaProps.length === 0 || schemaProps.includes(k)) { args[k] = val; return } }
    put(['prompt', 'text', 'prompt_text'], prompt || '')
    if (schemaProps.includes('model') || schemaProps.includes('version')) put(['model', 'version'], modelId === 'V1' ? 'V1' : (modelId || 'V9'))
    if (schemaProps.includes('aspect_ratio') || schemaProps.includes('ar')) put(['aspect_ratio', 'ar'], params.aspect_ratio || '16:9')
    if (references.length) {
      const urls = references.map(r => r.url)
      put(['image_urls', 'image_url', 'reference_images', 'images'], urls.length === 1 && !schemaProps.includes('image_urls') ? urls[0] : urls)
    }
    const res = await this.pool.callTool(entry, preferred.name, args, { timeoutMs: 120000 })
    if (res?.isError) {
      const p = parseMcpMediaResult(res)
      throw new Error(`Midjourney 官方 MCP 返回错误：${p.text.join(' ').slice(0, 200) || '未知错误'}`)
    }
    const p = parseMcpMediaResult(res)
    if (p.base64Images.length) {
      return { status: 'succeeded', provider_task_id: p.generationId || `mj_${Date.now()}`, artifacts: p.base64Images.map(b => ({ type: 'image', base64: b.base64, mimeType: b.mime })), third_party: accessMode === 'third_party_mcp' }
    }
    if (p.urls.length) {
      return { status: 'succeeded', provider_task_id: p.generationId || `mj_${Date.now()}`, artifacts: p.urls.map(u => ({ type: isVideo ? 'video' : 'image', url: u })) }
    }
    if (p.generationId) {
      return { status: 'queued', provider_task_id: p.generationId }
    }
    throw new Error(`未能从 Midjourney MCP 结果解析出图片：${p.text.join(' ').slice(0, 200)}`)
  }

  _thirdUrl(connectionId) {
    return this._thirdUrls?.get(connectionId) || ''
  }

  setThirdUrl(connectionId, url) {
    if (!this._thirdUrls) this._thirdUrls = new Map()
    this._thirdUrls.set(connectionId, url)
  }

  async poll() {
    return { status: 'succeeded', artifacts: [] }
  }

  async cancel() { return { cancelled: false, message: 'Midjourney MCP 不支持任务取消' } }
}
