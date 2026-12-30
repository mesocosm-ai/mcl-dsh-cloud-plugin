/**
 * Local media generation Task Runner.
 *
 * Responsibilities:
 *  - Persistent local job store (<stateDir>/media-studio/jobs.json, 0600)
 *    mapping job_id <-> provider_task_id <-> space_id <-> idempotency_key <-> status.
 *  - Concurrency limits (images 4, videos 2) and status state machine:
 *    待执行 / 排队中 / 生成中 / 转存中 / 已完成 / 失败 / 已取消.
 *  - Strict idempotency by idempotency_key (concurrent calls share one job, one paid submit).
 *  - Asynchronous polling with restart recovery.
 *  - Artifact ingestion:
 *      images -> decode base64 or SSRF-safe download -> upload to Space file library
 *                via Host CloudClient.writeBytes + signFile, store `storage_path`.
 *      videos -> SSRF-safe download -> local media dir <stateDir>/media-studio/artifacts/<spaceId>/<jobId>/<uuid>.<ext>
 *                served via local Range-capable stream route `/api/cloud-space-media/stream/<token>`.
 *  - Cloud write-back ONLY non-sensitive fields (no apiKey / OAuth token ever leaves Host).
 */

import { EventEmitter } from 'node:events'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { safeFetchBuffer, stripUrlQuery } from './net-safe.js'
import { invokeSpaceMethod } from './space-invoke.js'

export const JOB_STATUS = {
  PENDING: '待执行',
  QUEUED: '排队中',
  RUNNING: '生成中',
  INGESTING: '转存中',
  SUCCEEDED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
}

const STATUS_KEYS = {
  '排队中': 'queued', '生成中': 'running', '转存中': 'ingesting',
  '已完成': 'succeeded', '失败': 'failed', '已取消': 'cancelled', '待执行': 'pending',
}

const TERMINAL = new Set(['已完成', '失败', '已取消'])

function sha256(s) { return createHash('sha256').update(String(s)).digest('hex') }

export class MediaTaskRunner extends EventEmitter {
  constructor({
    vault, pool, oauth, providers, cloud, tokens, config, logger, stateDir, mediaBaseUrl,
  }) {
    super()
    const base = stateDir || join(homedir(), 'Library', 'Application Support', 'Mesocosm')
    this.stateRoot = resolve(base, 'media-studio')
    this.storeFile = join(this.stateRoot, 'jobs.json')
    this.artifactRoot = resolve(this.stateRoot, 'artifacts')
    this.vault = vault
    this.pool = pool
    this.oauth = oauth
    this.providers = providers
    this.cloud = cloud
    this.tokens = tokens
    this.config = config || {}
    this.logger = logger
    this.mediaBaseUrl = mediaBaseUrl || 'http://127.0.0.1:55622'
    this.jobs = new Map() // jobId -> job
    this.idempotencyIndex = new Map() // scopeKey -> jobId
    this.runningCount = { image: 0, video: 0 }
    this.pollTimer = null
    this.streamTokens = new Map() // token -> absolute filePath
    this.limits = { max_image: 4, max_video: 2 }
    this.disposed = false
    this._ensureDirs()
    this._load()
  }

  _ensureDirs() {
    mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 })
    mkdirSync(this.artifactRoot, { recursive: true, mode: 0o700 })
    chmodSync(this.stateRoot, 0o700)
  }

  _load() {
    if (!existsSync(this.storeFile)) return
    try {
      const raw = JSON.parse(readFileSync(this.storeFile, 'utf8'))
      for (const job of raw.jobs || []) {
        this.jobs.set(job.id, job)
        if (job.idempotency_key) {
          this.idempotencyIndex.set(`${job.space_id}::${job.connection_id}::${job.idempotency_key}`, job.id)
        }
      }
      if (raw.limits) this.limits = { ...this.limits, ...raw.limits }
    } catch (error) {
      this.logger?.warn?.('media-studio: failed to load local job store: %s', error?.message)
    }
  }

  _save() {
    const tmp = `${this.storeFile}.tmp.${process.pid}`
    const snapshot = {
      version: 1,
      updatedAt: Date.now(),
      limits: this.limits,
      jobs: [...this.jobs.values()],
    }
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.storeFile)
    chmodSync(this.storeFile, 0o600)
  }

  setLimits(limits) {
    if (!limits) return
    if (Number.isFinite(Number(limits.max_image))) this.limits.max_image = Math.max(1, Math.min(16, Number(limits.max_image)))
    if (Number.isFinite(Number(limits.max_video))) this.limits.max_video = Math.max(1, Math.min(8, Number(limits.max_video)))
    this._save()
  }

  /** Public snapshot of a job with secrets scrubbed. */
  publicJob(job) {
    if (!job) return null
    const clone = { ...job }
    delete clone.references_raw
    delete clone.pending_artifacts
    return this.vault.redact(clone)
  }

  listJobs({ space_id } = {}) {
    const list = [...this.jobs.values()]
      .filter(j => !space_id || j.space_id === space_id)
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
      .slice(0, 200)
      .map(j => this.publicJob(j))
    return { jobs: list, active: list.filter(j => !TERMINAL.has(j.status)).length }
  }

  getJob(jobId) { return this.publicJob(this.jobs.get(jobId)) }

  /** Resolve a stream token persisted across Host restarts from local job store. */
  resolveStreamToken(token) {
    for (const job of this.jobs.values()) {
      for (const item of job.artifacts || []) {
        if (item.stream_token === token && item.local_path) {
          this.streamTokens.set(token, item.local_path)
          return item.local_path
        }
      }
    }
    return null
  }

  prepareJobInput(payload) {
    return {
      connection_id: payload.connection_id,
      model_id: payload.model_id,
      capability: payload.capability || 'image',
      mode: payload.mode || 'text_to_image',
      prompt: payload.prompt || '',
      negative_prompt: payload.negative_prompt || '',
      params: payload.params || {},
      references: Array.isArray(payload.references) ? payload.references : [],
      project_id: payload.project_id || '',
      shot_id: payload.shot_id || '',
      step_key: payload.step_key || '',
      composer_job_id: payload.job_id || '',
      asset_type: payload.asset_type || (payload.capability === 'video' ? '视频' : '图片'),
      asset_name: payload.asset_name || '',
      tags: payload.tags || '',
      tags_list: Array.isArray(payload.tags_list) ? payload.tags_list : [],
      model_name: payload.model_name || '',
      provider: payload.provider || '',
      access_mode: payload.access_mode || 'api_key_rest',
      region: payload.region || 'cn',
    }
  }

  /**
   * Submit a local generation job. Idempotent on (space_id, connection_id, idempotency_key).
   * Immediately returns the job record; execution runs in background.
   */
  submit(payload) {
    const spaceId = String(payload.space_id || '').trim()
    const connectionId = String(payload.connection_id || '').trim()
    const idem = String(payload.idempotency_key || '').trim() || `auto-${randomUUID()}`
    if (!spaceId) throw Object.assign(new Error('缺少 space_id'), { code: 'BAD_REQUEST' })
    if (!connectionId) throw Object.assign(new Error('缺少 connection_id（请先在本机配置并验证模型连接）'), { code: 'BAD_REQUEST' })
    const scopedKey = `${spaceId}::${connectionId}::${idem}`
    const existingId = this.idempotencyIndex.get(scopedKey)
    if (existingId && this.jobs.has(existingId)) {
      return { ok: true, duplicate: true, job: this.publicJob(this.jobs.get(existingId)) }
    }
    const jobId = `mjob_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const input = this.prepareJobInput(payload)
    const now = Date.now()
    const job = {
      id: jobId,
      space_id: spaceId,
      connection_id: connectionId,
      idempotency_key: idem,
      ...input,
      status: JOB_STATUS.QUEUED,
      status_key: 'queued',
      stage: '排队中',
      provider_task_id: '',
      progress: 0,
      artifacts: [], // filled on completion
      error: '',
      error_code: '',
      notice: '',
      executor_info: `本机客户端 · ${payload.provider || 'MCP'}`,
      created_at: now,
      updated_at: now,
      submitted_at: 0,
      started_at: 0,
      finished_at: 0,
      duration_ms: 0,
      result_summary: null,
      mcp_tool: '',
    }
    this.jobs.set(jobId, job)
    this.idempotencyIndex.set(scopedKey, jobId)
    this._save()
    this.emit('job', job)
    // kick execution loop on next tick
    queueMicrotask(() => { void this._tick() })
    return { ok: true, duplicate: false, job: this.publicJob(job) }
  }

  _canStart(job) {
    const kind = job.capability === 'video' ? 'video' : 'image'
    const cap = kind === 'video' ? this.limits.max_video : this.limits.max_image
    return this.runningCount[kind] < cap
  }

  _kind(job) { return job.capability === 'video' ? 'video' : 'image' }

  _nextQueued() {
    const queued = [...this.jobs.values()].filter(j => j.status === JOB_STATUS.QUEUED).sort((a, b) => a.created_at - b.created_at)
    for (const job of queued) if (this._canStart(job)) return job
    return null
  }

  _activePending() {
    return [...this.jobs.values()].filter(j => j.status === JOB_STATUS.RUNNING || j.status === JOB_STATUS.INGESTING)
  }

  async _tick() {
    if (this.disposed) return
    let job
    while ((job = this._nextQueued())) {
      const kind = this._kind(job)
      this.runningCount[kind] += 1
      void this._execute(job).catch(error => {
        this.logger?.warn?.('media-studio: job execution crashed: %s', this.vault.redact(error?.message))
      })
    }
    this._ensurePollLoop()
  }

  _ensurePollLoop() {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      if (this.disposed) return
      void this._pollRunning()
      void this._tick()
    }, 2500)
    this.pollTimer.unref?.()
  }

  async _transition(job, status, extra = {}) {
    const prev = job.status
    if (status === JOB_STATUS.RUNNING && !job.started_at) job.started_at = Date.now()
    if (TERMINAL.has(status)) {
      job.finished_at = Date.now()
      job.duration_ms = job.started_at ? job.finished_at - job.started_at : 0
    }
    Object.assign(job, { status, status_key: STATUS_KEYS[status] || status, stage: extra.stage || status, updated_at: Date.now(), ...extra })
    this._save()
    this.emit('job', job)
    if (prev !== status) {
      await this._syncCloud(job, prev)
    }
  }

  /** Get cloud client (Host shared instance) — optional in unit tests. */
  _cloud() { return this.cloud }

  async _syncCloud(job, prevStatus) {
    const cloud = this._cloud()
    if (!cloud || !job.space_id) return
    if (this._syncDisabled) return
    try {
      // Only record safe execution reference fields; never any credentials.
      const payload = {
        job_id: job.id,
        status: job.status,
        stage: job.stage,
        provider_task_id: job.provider_task_id || '',
        executor_info: job.executor_info || '',
        error: job.error || '',
        result_url: job.result_summary?.primary_url || '',
        storage_path: job.result_summary?.storage_path || '',
        thumb_url: job.result_summary?.thumb_url || '',
        duration_sec: job.result_summary?.duration_sec || 0,
        cost_summary: job.result_summary?.cost_summary || {},
        artifacts: (job.result_summary?.artifacts || []).map(a => ({
          type: a.type, url: a.url, storage_path: a.storage_path || '', thumb_url: a.thumb_url || '',
          duration_sec: a.duration_sec || 0, index: a.index, mime: a.mime || '',
        })),
        asset_ids: job.result_summary?.asset_ids || [],
      }
      this.vault.assertNoSecretsOutbound(payload, { label: 'media_job_record_status' })
      await invokeSpaceMethod(cloud, {
        spaceId: job.space_id,
        initiator: '',
        input: {
          method: 'media_job_record_status',
          args: payload,
          route: '/sub_pages/studio',
          state: {},
        },
      })
    } catch (error) {
      if (error?.code === 'SECRET_UPLOAD_BLOCKED') {
        this.logger?.warn?.('media-studio: blocked cloud write-back due to secret guard')
        return
      }
      this.logger?.warn?.('media-studio: cloud write-back failed for %s: %s', job.id, this.vault.redact(error?.message || String(error)).slice(0, 200))
    }
  }

  async _execute(job) {
    const kind = this._kind(job)
    let counted = true
    const release = () => { if (counted) { counted = false; if (this.runningCount[kind] > 0) this.runningCount[kind] -= 1 } }
    try {
      await this._transition(job, JOB_STATUS.RUNNING, { stage: '生成中', submitted_at: Date.now() })
      const adapter = this.providers[job.provider]
      if (!adapter) throw Object.assign(new Error(`不支持的模型供应商：${job.provider}`), { code: 'PROVIDER_UNSUPPORTED' })
      const connection = this._connections?.get(job.connection_id)
      // Gating: must be verified before real generation
      if (this._enforceVerified && connection && !connection.verified) {
        throw Object.assign(new Error('该模型连接尚未通过验证，请先在「模型与接入」页完成测试连接'), { code: 'NOT_VERIFIED' })
      }
      const accessMode = job.access_mode || connection?.access_mode || 'api_key_rest'
      const region = job.region || connection?.region || 'cn'

      // Resolve references for providers that need inline base64 (Banana) vs URLs
      const preparedRefs = await this._prepareReferences(job)

      const submitResult = await adapter.submit({
        connectionId: job.connection_id,
        accessMode,
        region,
        modelId: job.model_id,
        mode: job.mode,
        prompt: job.prompt,
        negativePrompt: job.negative_prompt,
        params: { ...job.params, asset_type: job.asset_type },
        references: preparedRefs,
      })

      if (submitResult.status === 'succeeded') {
        job.provider_task_id = submitResult.provider_task_id || job.provider_task_id
        job.mcp_tool = submitResult.mcp_tool || ''
        if (Array.isArray(submitResult.notices) && submitResult.notices.length) job.notice = submitResult.notices.join('；')
        await this._ingestArtifacts(job, submitResult.artifacts || [], { usage: submitResult.usage || {}, accessMode })
        release()
        return
      }
      // Queued / running asynchronously: record provider task id and go to poll loop.
      job.provider_task_id = String(submitResult.provider_task_id || '')
      job.mcp_tool = submitResult.mcp_tool || ''
      job.access_mode = accessMode
      job.region = region
      if (Array.isArray(submitResult.notices) && submitResult.notices.length) job.notice = submitResult.notices.join('；')
      job.applied_params = submitResult.applied_params || null
      if (submitResult.status === 'running') {
        // still running: keep status RUNNING, poll will pick it up
      }
      job.updated_at = Date.now()
      this._save()
      this._ensurePollLoop()
      release()
    } catch (error) {
      const message = this.vault.redact(error?.message || String(error))
      const code = error?.code || 'GENERATION_FAILED'
      job.error = message
      job.error_code = String(code)
      await this._transition(job, JOB_STATUS.FAILED, { stage: '失败', error: message, error_code: String(code) })
      release()
    }
  }

  /** Prepare reference images: for Banana, download Space files / signed URLs locally to base64. For others, pass URLs. */
  async _prepareReferences(job) {
    const refs = Array.isArray(job.references) ? job.references : []
    if (!refs.length) return []
    const out = []
    for (const ref of refs) {
      if (ref.mode === 'local_file' || ref.data_base64) {
        // Reference already fetched into local temp by Host route (path under stateRoot/refs)
        if (ref.local_path && existsSync(ref.local_path)) {
          const buf = readFileSync(ref.local_path)
          out.push({ ...ref, mimeType: ref.mime || 'image/png', base64: buf.toString('base64') })
        }
        continue
      }
      if (job.provider === 'banana') {
        // Banana needs inline base64. Fetch locally via Host's cloud client or safe fetch.
        let buf = null
        let mime = 'image/png'
        try {
          if (ref.storage_path && this._cloud()) {
            // Use Host cloud file download (authenticated) to get raw bytes
            const signed = await this._cloud().signFile(job.space_id, ref.storage_path, 120)
            const dlUrl = typeof signed?.url === 'string' ? signed.url : ''
            if (dlUrl) {
              const fetched = await safeFetchBuffer(dlUrl, { kind: 'image', allowHttpOrigins: [new URL(dlUrl).origin], timeoutMs: 60000 })
              buf = fetched.buffer; mime = fetched.mime
            }
          }
        } catch {}
        if (!buf && /^https?:\/\//i.test(ref.url || '')) {
          try {
            const fetched = await safeFetchBuffer(ref.url, { kind: 'image', timeoutMs: 60000 })
            buf = fetched.buffer; mime = fetched.mime
          } catch {}
        }
        if (buf) out.push({ ...ref, mimeType: mime, base64: buf.toString('base64') })
      } else {
        // For Seedance/Kling etc, pass the signed URL. If only storage_path is known, sign it on cloud.
        let url = ref.url || ''
        if (!url && ref.storage_path && this._cloud()) {
          try {
            const signed = await this._cloud().signFile(job.space_id, ref.storage_path, 3600)
            if (typeof signed?.url === 'string') url = signed.url
          } catch {}
        }
        if (url) out.push({ ...ref, url })
      }
    }
    return out
  }

  async _pollRunning() {
    const active = [...this.jobs.values()].filter(j => j.status === JOB_STATUS.RUNNING && j.provider_task_id)
    for (const job of active) {
      if (this._disposed) return
      try {
        const adapter = this.providers[job.provider]
        if (!adapter) continue
        const pollResult = await adapter.poll({
          connectionId: job.connection_id,
          taskId: job.provider_task_id,
          accessMode: job.access_mode || 'oauth_mcp',
          region: job.region || 'cn',
          mcpTool: job.mcp_tool,
          isVideoHint: job.capability === 'video',
        })
        if (pollResult.status === 'succeeded') {
          job.updated_at = Date.now()
          if (pollResult.usage) job.usage = pollResult.usage
          await this._ingestArtifacts(job, pollResult.artifacts || [], { usage: pollResult.usage || {}, accessMode: job.access_mode })
        } else if (pollResult.status === 'failed') {
          const msg = this.vault.redact(pollResult.error || '上游生成失败')
          job.error = msg
          await this._transition(job, JOB_STATUS.FAILED, { error: msg, error_code: 'upstream_FAILED', stage: '失败' })
        } else if (pollResult.status === 'cancelled') {
          await this._transition(job, JOB_STATUS.CANCELLED, { stage: '已取消' })
        } else {
          // still running: update progress field if provided
          if (typeof pollResult.progress === 'number') job.progress = Math.max(job.progress || 0, Math.min(99, pollResult.progress))
          else if (typeof pollResult.progress === 'string') job.stage = `生成中（${pollResult.progress}）`
          job.updated_at = Date.now()
        }
      } catch (error) {
        const msg = this.vault.redact(error?.message || String(error))
        if (error?.code === 'AUTH_FAILED' || error?.status === 401) {
          job.error = msg
          await this._transition(job, JOB_STATUS.FAILED, { error: msg, error_code: 'AUTH_FAILED', stage: '失败' })
        } else {
          // Transient network errors: record but keep polling (bounded by age)
          job.last_poll_error = msg.slice(0, 200)
          const age = Date.now() - (job.started_at || job.created_at)
          if (age > (this.config.videoPollTimeoutMs || 45 * 60 * 1000)) {
            job.error = `轮询超时：${msg}`
            await this._transition(job, JOB_STATUS.FAILED, { error: job.error, error_code: 'POLL_TIMEOUT', stage: '失败' })
          }
        }
      }
    }
  }

  async _ingestArtifacts(job, artifacts, { usage = {}, accessMode = 'api_key_rest' } = {}) {
    await this._transition(job, JOB_STATUS.INGESTING, { stage: '转存中' })
    const cloud = this._cloud()
    const kind = this._kind(job)
    const stored = []
    let index = 0
    try {
      for (const artifact of artifacts) {
        index += 1
        const isVideo = artifact.type === 'video' || kind === 'video' && artifact.type !== 'image'
        let buffer = null
        let mime = artifact.mimeType || (isVideo ? 'video/mp4' : 'image/png')
        let ext = isVideo ? 'mp4' : 'png'
        if (artifact.base64) {
          buffer = Buffer.from(artifact.base64, 'base64')
          if (mime === 'image/jpeg') ext = 'jpg'
          else if (mime === 'image/webp') ext = 'webp'
          else if (mime === 'image/gif') ext = 'gif'
        } else if (artifact.url) {
          const fetched = await safeFetchBuffer(artifact.url, { kind: isVideo ? 'video' : 'image', timeoutMs: job.capability === 'video' ? 300000 : 90000 })
          buffer = fetched.buffer; mime = fetched.mime; ext = fetched.ext
        } else {
          continue
        }
        const assetId = randomUUID()
        const entry = {
          index,
          type: isVideo ? 'video' : 'image',
          mime,
          bytes: buffer.length,
          storage_scope: isVideo ? 'local' : 'space',
          url: '',
          storage_path: '',
          local_path: '',
          thumb_url: '',
          duration_sec: 0,
        }
        if (isVideo) {
          // Video and audio stay strictly local; served with Range via signed local route.
          const dir = join(this.artifactRoot, job.space_id, job.id)
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          const filePath = join(dir, `${assetId}.${ext}`)
          writeFileSync(filePath, buffer, { mode: 0o600 })
          const token = randomBytes(24).toString('base64url')
          this.streamTokens.set(token, filePath)
          entry.stream_token = token
          const streamUrl = `${this.mediaBaseUrl.replace(/\/$/, '')}/api/cloud-space-media/stream/${token}`
          entry.url = streamUrl
          entry.local_path = filePath
          entry.duration_sec = Number(job.params?.duration || job.applied_params?.duration || 0) || 0
          // Optional cover/last-frame artifact handled in next iteration via thumb ref
          stored.push(entry)
        } else {
          // Images enter the Space file library by default (configurable local-only)
          const imageLocalOnly = this.imageStorageMode === 'local_only'
          if (imageLocalOnly || !cloud) {
            const dir = join(this.artifactRoot, job.space_id, job.id)
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            const filePath = join(dir, `${assetId}.${ext}`)
            writeFileSync(filePath, buffer, { mode: 0o600 })
            const token = randomBytes(24).toString('base64url')
            this.streamTokens.set(token, filePath)
            entry.stream_token = token
            entry.url = `${this.mediaBaseUrl.replace(/\/$/, '')}/api/cloud-space-media/stream/${token}`
            entry.storage_scope = 'local'
            entry.local_path = filePath
          } else {
            const month = new Date().toISOString().slice(0, 7).replace('-', '')
            const storagePath = `assets/uploads/${month}/${assetId}.${ext}`
            await cloud.writeBytes(job.space_id, storagePath, buffer, mime)
            const signed = await cloud.signFile(job.space_id, storagePath, 3600)
            entry.storage_path = storagePath
            entry.url = typeof signed?.url === 'string' && signed.url ? signed.url
              : `${cloud.apiBase}/spaces/${encodeURIComponent(job.space_id)}/files/download?path=${encodeURIComponent(storagePath)}&token=${encodeURIComponent(String(signed?.token || ''))}&account_id=${encodeURIComponent(String(signed?.account_id || ''))}`
          }
          entry.duration_sec = 0
          stored.push(entry)
        }
      }
      if (stored.length === 0) throw Object.assign(new Error('上游未返回可用的图片或视频产物'), { code: 'EMPTY_ARTIFACTS' })

      // Attach last-frame cover to the video entry if present (as separate image artifact with role cover)
      const coverArtifact = artifacts.find(a => a.role === 'last_frame' || a.role === 'cover')
      const videoEntry = stored.find(s => s.type === 'video')
      if (videoEntry && coverArtifact) {
        try {
          const fetched = await safeFetchBuffer(coverArtifact.url, { kind: 'image', timeoutMs: 60000 })
          const assetId = randomUUID()
          if (cloud && !this.imageStorageMode?.includes('local')) {
            const month = new Date().toISOString().slice(0, 7).replace('-', '')
            const storagePath = `assets/uploads/${month}/${assetId}.${fetched.ext}`
            await cloud.writeBytes(job.space_id, storagePath, fetched.buffer, fetched.mime)
            const signed = await cloud.signFile(job.space_id, storagePath, 3600)
            videoEntry.thumb_url = signed?.url || ''
            videoEntry.cover_storage_path = storagePath
          }
        } catch {}
      }

      const primary = stored.find(s => s.type === 'video') || stored[0]
      job.artifacts = stored
      job.result_summary = {
        primary_url: primary.url,
        storage_path: primary.storage_path || '',
        thumb_url: primary.thumb_url || '',
        duration_sec: videoEntry?.duration_sec || 0,
        artifacts: stored,
        usage,
        cost_summary: usage,
        billing_channel: this._connections?.get(job.connection_id)?.billing_channel || '',
        asset_ids: [],
        partial: stored.length < artifacts.filter(a => a.type === 'video' || a.type === 'image').length,
      }
      // Backfill to Cloud Space generation_jobs + assets via protected MCS method
      if (cloud) {
        const safeBackfill = {
          job_id: job.id,
          composer_job_id: job.composer_job_id || '',
          space_id: job.space_id,
          project_id: job.project_id || '',
          shot_id: job.shot_id || '',
          step_key: job.step_key || '',
          capability: job.capability,
          asset_type: job.asset_type || (job.capability === 'video' ? '视频' : '图片'),
          asset_name: job.asset_name || '',
          model_name: job.model_name || '',
          provider: job.provider,
          prompt: job.prompt || '',
          tags: job.tags || '',
          tags_list: job.tags_list || [],
          artifacts: stored.map(s => ({
            type: s.type, url: s.url, storage_path: s.storage_path || '', local_only: s.storage_scope === 'local',
            thumb_url: s.thumb_url || '', duration_sec: s.duration_sec || 0, mime: s.mime, index: s.index,
          })),
          provider_task_id: job.provider_task_id || '',
          executor_info: job.executor_info || '',
          cost_summary: usage || {},
          duration_sec: videoEntry?.duration_sec || 0,
        }
        this.vault.assertNoSecretsOutbound(safeBackfill, { label: 'media_job_complete_ingest' })
        try {
          const res = await invokeSpaceMethod(cloud, {
            spaceId: job.space_id,
            initiator: '',
            input: { method: 'media_job_complete_ingest', args: safeBackfill, route: '/sub_pages/studio', state: {} },
          })
          const ret = res?.method_return_data || res?.methodReturnData || res
          if (ret && Array.isArray(ret.asset_ids)) job.result_summary.asset_ids = ret.asset_ids
          if (ret && ret.composer_job_id) job.composer_job_id = job.composer_job_id || ret.composer_job_id
        } catch (e) {
          job.result_summary.cloud_backfill_error = this.vault.redact(e?.message || String(e)).slice(0, 160)
        }
      }
      await this._transition(job, JOB_STATUS.SUCCEEDED, { stage: '已完成', progress: 100, error: '', error_code: '' })
    } catch (error) {
      const msg = this.vault.redact(error?.message || String(error))
      job.error = msg
      await this._transition(job, JOB_STATUS.FAILED, { error: msg, error_code: String(error?.code || 'INGEST_FAILED'), stage: '失败' })
    }
  }

  async cancelJob(jobId) {
    const job = this.jobs.get(jobId)
    if (!job) return { ok: false, message: '任务不存在' }
    if (TERMINAL.has(job.status)) return { ok: false, message: `任务已是「${job.status}」状态，无法取消` }
    if (job.status === JOB_STATUS.QUEUED) {
      await this._transition(job, JOB_STATUS.CANCELLED, { stage: '已取消' })
      return { ok: true, message: '任务已取消（尚未向上游提交，不会扣费）' }
    }
    const adapter = this.providers[job.provider]
    if (!adapter || !job.provider_task_id) return { ok: false, message: '任务正在提交中，暂无法取消' }
    try {
      const r = await adapter.cancel({ connectionId: job.connection_id, taskId: job.provider_task_id, accessMode: job.access_mode, region: job.region })
      if (r?.cancelled) {
        await this._transition(job, JOB_STATUS.CANCELLED, { stage: '已取消' })
      }
      return { ok: Boolean(r?.cancelled), message: r?.message || '上游不支持取消，可能继续计费' }
    } catch (error) {
      return { ok: false, message: this.vault.redact(error?.message || String(error)) }
    }
  }

  dispose() {
    this.disposed = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }
}
