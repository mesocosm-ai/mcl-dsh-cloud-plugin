/**
 * Seedance (Volcengine Ark / BytePlus) adapter.
 * Two modes:
 *  - API Key (default): Ark REST asynchronous tasks (`/api/v3/contents/generations/tasks`)
 *  - Agent Plan Key: official remote MCP (`https://ark.mcp.volcbiz.com/mcp`) via Host MCP pool
 */

export const SEEDANCE_MODELS = [
  { id: 'doubao-seedance-2-6-flash-261215', label: 'Seedance 2.6 Flash（默认性价比）', region: 'cn', max_duration: 30, resolutions: ['480p', '720p', '1080p'], default: true },
  { id: 'doubao-seedance-2-6-261215', label: 'Seedance 2.6 标准版', region: 'cn', max_duration: 30, resolutions: ['720p', '1080p', '4K'] },
  { id: 'doubao-seedance-2-5-260628', label: 'Seedance 2.5', region: 'cn', max_duration: 30, resolutions: ['480p', '720p', '1080p'] },
  { id: 'doubao-seedance-2-0-260128', label: 'Seedance 2.0', region: 'cn', max_duration: 15, resolutions: ['480p', '720p', '1080p'] },
]

const REGION_BASES = {
  cn: 'https://ark.cn-beijing.volces.com/api/v3',
  intl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
}
const AGENT_PLAN_MCP = 'https://ark.mcp.volcbiz.com/mcp'
const AGENT_PLAN_MCP_INTL = 'https://ark.mcp.bytepluses.com/mcp'

export class SeedanceAdapter {
  constructor({ vault, pool, logger }) {
    this.vault = vault
    this.pool = pool
    this.logger = logger
  }

  _base(region) { return REGION_BASES[region] || REGION_BASES.cn }
  _secret(connectionId) { return this.vault.getConnectionSecret(connectionId)?.apiKey || '' }

  async testConnection({ connectionId, accessMode, region }) {
    const key = this._secret(connectionId)
    if (!key) return { ok: false, code: 'KEY_MISSING', error: '尚未配置火山方舟 API Key。' }
    if (accessMode === 'agent_plan_mcp') {
      try {
        const entry = await this.pool.getClient({
          connectionId, serverUrl: region === 'intl' ? AGENT_PLAN_MCP_INTL : AGENT_PLAN_MCP, tokenKind: 'agent-plan',
          tokenProvider: async () => this._secret(connectionId),
        })
        // Agent Plan official MCP requires `X-Api-Key` header instead of Authorization.
        // Rebuild transport via custom header fetch if needed: fallback check via tools/list.
        const tools = await this.pool.listTools(entry, { refresh: true })
        if (!tools.length) return { ok: false, code: 'NO_TOOLS', error: 'Agent Plan MCP 未返回工具列表，请确认 Key 为 Agent Plan 专属 Key。' }
        return { ok: true, models: SEEDANCE_MODELS.filter(m => !region || m.region === region || region === 'intl').map(m => m.id), account_summary: `Agent Plan MCP 连通，工具 ${tools.length} 个`, billing_channel: '火山方舟 Agent Plan 专属 Key', no_charge: true }
      } catch (error) {
        return { ok: false, code: error?.code || 'MCP_CONNECT_FAILED', error: `Agent Plan MCP 连接失败：${this.vault.redact(error?.message || String(error))}。请确认使用的是 Agent Plan 专属 Key，而非普通按量 ARK_API_KEY。` }
      }
    }
    try {
      const base = this._base(region)
      // Free read-only call: list tasks (page_size=1). Requires valid key; does not consume credits.
      const res = await fetch(`${base}/contents/generations/tasks?page_num=1&page_size=1`, {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      })
      if (res.status === 401) {
        return { ok: false, code: 'AUTH_FAILED', error: '火山方舟 API Key 校验失败（401）：Key 无效或区域选错（国内/海外 Key 不通用）。' }
      }
      if (res.status === 403 || res.status === 402) {
        return { ok: false, code: 'ARK_QUOTA_OR_BALANCE', error: '鉴权被拒（403/402）：Seedance 开通要求国内账户余额 > 200 元或已购 ≥ 200 元资源包；海外 BytePlus 同理。请充值或开通模型后重试。' }
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => '')
        return { ok: false, code: `HTTP_${res.status}`, error: `Ark 接口返回 HTTP ${res.status}：${this.vault.redact(txt.slice(0, 180))}` }
      }
      const data = await res.json().catch(() => ({}))
      const list = Array.isArray(data?.items) ? data.items : Array.isArray(data?.data) ? data.data : []
      return {
        ok: true,
        models: SEEDANCE_MODELS.filter(m => m.region === (region || 'cn')).map(m => m.id),
        account_summary: `火山方舟 API 连通（${region === 'intl' ? '海外 BytePlus' : '国内'}），已有任务记录 ${list.length} 条`,
        billing_channel: '火山方舟开放平台 API 余额 / 资源包',
        no_charge: true,
        hint: '国内 Seedance 开通门槛：账户余额 > 200 元或 ≥ 200 元套餐/资源包。',
      }
    } catch (error) {
      return { ok: false, code: 'NETWORK_ERROR', error: `无法连接火山方舟：${this.vault.redact(error?.message || String(error))}` }
    }
  }

  async submit({ connectionId, accessMode, region, modelId, mode = 'text_to_video', prompt, negativePrompt, params = {}, references = [] }) {
    const key = this._secret(connectionId)
    if (!key) throw Object.assign(new Error('尚未配置 Seedance API Key'), { code: 'KEY_MISSING' })
    if (accessMode === 'agent_plan_mcp') {
      return this._submitAgentPlanMcp({ connectionId, region, modelId, prompt, params, references })
    }
    const base = this._base(region)
    const model = modelId || 'doubao-seedance-2-6-flash-261215'
    const maxDuration = (SEEDANCE_MODELS.find(m => m.id === model)?.max_duration) || 30
    let duration = Math.max(4, Math.min(maxDuration, Number(params.duration || 5)))
    if (params.duration === -1 || params.duration === '-1') duration = -1
    // 2.0 series is 4-15s only
    if (model.includes('2-0') && duration > 15) duration = 15
    let ratio = params.aspect_ratio || '16:9'
    let resolution = params.resolution || '720p'
    // 2.6 standard does not support 480p
    if (model === 'doubao-seedance-2-6-261215' && resolution === '480p') resolution = '720p'

    const content = []
    const hasFirst = references.find(r => r.role === 'first_frame')
    const hasLast = references.find(r => r.role === 'last_frame')
    const refImages = references.filter(r => r.role === 'reference_image')

    // Mutual exclusion rules: text-to-video vs first-frame vs first+last vs reference images
    let actualMode = mode
    if (hasFirst && hasLast) actualMode = 'first_last_frame'
    else if (hasFirst) actualMode = 'image_to_video'
    else if (refImages.length > 0) actualMode = 'reference'
    // Force adaptive ratio for 2.6/2.5 first/last frame, editing & extension
    let ratioNotice = ''
    if ((actualMode === 'first_last_frame' || actualMode === 'image_to_video' || actualMode === 'reference') && (model.includes('2-6') || model.includes('2-5'))) {
      if (ratio !== 'adaptive') { ratio = 'adaptive'; ratioNotice = '画幅跟随首帧（已自动改写为 adaptive）' }
    }

    if (actualMode === 'first_last_frame') {
      content.push({ type: 'text', text: prompt || '' })
      content.push({ type: 'image_url', image_url: { url: hasFirst.url }, role: 'first_frame' })
      content.push({ type: 'image_url', image_url: { url: hasLast.url }, role: 'last_frame' })
    } else if (actualMode === 'image_to_video') {
      content.push({ type: 'text', text: prompt || '' })
      content.push({ type: 'image_url', image_url: { url: hasFirst.url }, role: 'first_frame' })
    } else if (actualMode === 'reference') {
      content.push({ type: 'text', text: prompt || '' })
      for (const ref of refImages) {
        content.push({ type: 'image_url', image_url: { url: ref.url }, role: 'reference_image' })
      }
    } else {
      content.push({ type: 'text', text: negativePrompt ? `${prompt || ''}` : (prompt || '') })
    }
    if (!content.some(c => c.type === 'text' && c.text)) {
      content.unshift({ type: 'text', text: prompt || 'cinematic video' })
    }
    const body = {
      model,
      content,
      ratio,
      duration,
      resolution,
      generate_audio: params.generate_audio !== false,
      watermark: false,
    }
    // NOTE: do NOT send seed or camera_fixed (latest Ark API no longer supports them)
    const res = await fetch(`${base}/contents/generations/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    })
    if (!res.ok) {
      let txt = ''
      try { txt = await res.text() } catch {}
      let msg = txt.slice(0, 260)
      try { msg = JSON.parse(txt)?.error?.message || msg } catch {}
      const code = res.status === 401 ? 'AUTH_FAILED' : res.status === 403 || res.status === 402 ? 'ARK_QUOTA_OR_BALANCE' : `HTTP_${res.status}`
      throw Object.assign(new Error(`Seedance 提交失败（HTTP ${res.status}）：${this.vault.redact(msg)}`), { code })
    }
    const data = await res.json()
    return {
      status: 'queued',
      provider_task_id: data.id,
      applied_params: { ratio, duration, resolution, generate_audio: body.generate_audio },
      notices: ratioNotice ? [ratioNotice] : [],
    }
  }

  async _submitAgentPlanMcp({ connectionId, region, modelId, prompt, params, references }) {
    const entry = await this.pool.getClient({
      connectionId, serverUrl: region === 'intl' ? AGENT_PLAN_MCP_INTL : AGENT_PLAN_MCP, tokenKind: 'agent-plan',
      tokenProvider: async () => this._secret(connectionId),
    })
    const args = { model: modelId || SEEDANCE_MODELS[0].id, prompt: prompt || '', ratio: params.aspect_ratio || '16:9', duration: Number(params.duration || 5) }
    const res = await this.pool.callTool(entry, 'generate_video', args)
    const structured = res?.structuredContent || this._parseTextJson(res)
    const taskId = structured?.task_id || structured?.id || structured?.taskId
    if (!taskId) throw Object.assign(new Error('MCP generate_video 未返回任务 ID'), { code: 'MCP_RESULT_INVALID' })
    return { status: 'queued', provider_task_id: taskId, mcp_raw: structured }
  }

  _parseTextJson(res) {
    if (Array.isArray(res?.content)) {
      for (const item of res.content) {
        if (item?.type === 'text' && item.text) {
          try { return JSON.parse(item.text) } catch {}
        }
      }
    }
    return {}
  }

  async poll({ connectionId, taskId, accessMode, region }) {
    const base = this._base(region)
    const key = this._secret(connectionId)
    const res = await fetch(`${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw Object.assign(new Error(`Seedance 查询失败（HTTP ${res.status}）：${this.vault.redact(txt.slice(0, 160))}`), { code: `HTTP_${res.status}` })
    }
    const data = await res.json()
    const statusRaw = String(data.status || '').toLowerCase()
    let status = 'running'
    if (statusRaw === 'succeeded' || statusRaw === 'success') status = 'succeeded'
    else if (statusRaw === 'failed' || statusRaw === 'error') status = 'failed'
    else if (statusRaw === 'cancelled' || statusRaw === 'canceled') status = 'cancelled'
    else if (statusRaw === 'queued' || statusRaw === 'pending') status = 'queued'
    const errObj = data?.error
    const artifacts = []
    if (status === 'succeeded') {
      const videoUrl = data?.content?.video_url || data?.output?.video_url
      if (videoUrl) artifacts.push({ type: 'video', url: videoUrl })
      const lastFrame = data?.content?.last_frame_url || data?.output?.last_frame_url
      if (lastFrame) artifacts.push({ type: 'image', role: 'last_frame', url: lastFrame })
    }
    return {
      status,
      progress: typeof data?.progress === 'number' ? data.progress : (statusRaw || 'running'),
      provider_task_id: taskId,
      artifacts,
      usage: data?.usage || {},
      error: status === 'failed' ? (errObj?.message || errObj?.code || 'Seedance 生成失败') : '',
      raw_status: statusRaw,
    }
  }

  async cancel({ connectionId, taskId, region }) {
    const base = this._base(region)
    const key = this._secret(connectionId)
    // Only queued tasks can be cancelled per Ark API.
    const res = await fetch(`${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20000),
    })
    if (res.ok) return { cancelled: true, message: '已向火山方舟发出取消请求（仅 queued 状态可取消）' }
    const txt = await res.text().catch(() => '')
    return { cancelled: false, message: `取消失败（HTTP ${res.status}）：${this.vault.redact(txt.slice(0, 140))}。上游已开始生成时取消不保证免扣费。` }
  }
}
