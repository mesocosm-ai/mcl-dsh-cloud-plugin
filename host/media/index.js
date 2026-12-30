/**
 * @mesocosm/media-studio — Host half.
 *
 * Runs entirely inside the local Mesocosm client Host process.
 * Provides:
 *  1. SecretVault (Keychain-KEK AES-GCM encrypted store, 0600, masked reads)
 *  2. MCP Client pool (`@modelcontextprotocol/client` v2 Streamable HTTP)
 *  3. Four whitelist adapters: Banana, Seedance, Kling, Midjourney
 *  4. Local TaskRunner (concurrency, idempotency, artifact ingestion, cloud write-back)
 *  5. Local routes `/api/cloud-space/media/*` and Range-capable `/api/cloud-space-media/stream/<token>`
 *  6. Defense-in-depth interception on `/runtime/invoke`: `mcp_media_*` methods
 *     NEVER reach the cloud MCS invoke; sensitive fields NEVER reach cloud.
 *  7. Safe Agent tools (no secret access) + `ctx.tools.guard` blocking Agent bash/read
 *     from accessing `media-secrets` or `.credentials.yaml` for media keys.
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { SecretVault } from './media-secrets.js'
import { MediaOAuthManager } from './oauth.js'
import { McpPool } from './mcp-pool.js'
import { BananaAdapter } from '../providers/banana.js'
import { SeedanceAdapter } from '../providers/seedance.js'
import { KlingAdapter } from '../providers/kling.js'
import { MidjourneyAdapter } from '../providers/midjourney.js'
import { ConnectionRegistry } from './connections.js'
import { MediaTaskRunner } from './task-runner.js'
import { createMediaBridgeHandler, createMediaStreamHandler } from './routes.js'

// Prefer real DSH defineTool when resolvable; fallback minimal builder for tests.
let defineTool = null
let invokeSpaceMethod = null
try {
  const m = await import('@deepseek-ai/dsh-tools')
  if (typeof m.defineTool === 'function') defineTool = m.defineTool
} catch {}

const fallbackDefineTool = options => ({
  name: options.name,
  description: options.description,
  parameters: options.parameters || {},
  execute: options.execute,
})

function openExternalUrl(url) {
  if (process.platform === 'darwin') {
    const child = spawn('open', [url], { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  }
}

function isSecretBearingPath(input) {
  const s = String(input || '').toLowerCase()
  return s.includes('media-secrets') || s.includes('secrets.enc') || s.includes('.kek-fallback')
}

export function createGuardFn({ vault, stateRoot }) {
  const protectedDir = resolve(stateRoot, 'media-secrets').toLowerCase()
  return function mediaGuard(exec) {
    const name = String(exec?.name || '').toLowerCase()
    const args = exec?.arguments ?? exec?.args ?? {}
    let serialized = ''
    try { serialized = JSON.stringify(args).toLowerCase() } catch { serialized = '' }
    // 1. Block reading SecretVault files via file/bash tools.
    const fileTool = /bash|shell|read|cat|edit|write|grep|glob|exec|terminal/.test(name)
    if (fileTool && (serialized.includes(protectedDir) || isSecretBearingPath(serialized))) {
      return '安全策略：媒体模型密钥库（media-secrets）受系统钥匙串保护，禁止通过文件或 Shell 工具读取/修改。'
    }
    // 2. Block reading `.credentials.yaml` only when Agent explicitly tries to extract media keys
    // (Do not over-block legitimate debugging of non-secret config unless media keywords present.)
    if (fileTool && serialized.includes('.credentials.yaml') && /media|api_key|apikey|kling|banana|seedance|gemini|ark/i.test(serialized)) {
      return '安全策略：禁止通过 Shell/读取工具检索媒体模型 API Key（凭据库不含媒体密钥，媒体密钥仅在系统钥匙串保护的加密库中）。'
    }
    // 3. Block piping env/ps to dump media keys
    if (fileTool && /(env|printenv|ps\s+e|ps\s+aux)/.test(serialized) && /(key|token|secret|api)/i.test(serialized) && !name.includes('media_job')) {
      // Only block when specifically targeting media key names to avoid breaking unrelated work
      if (/GEMINI_API_KEY|ARK_API_KEY|KLING_|MOONSHOT.*KEY|MEDIA_.*KEY/i.test(serialized)) {
        return '安全策略：媒体模型密钥不会写入环境变量，禁止通过 env/ps 探测媒体凭据。'
      }
    }
    return undefined
  }
}

export const name = 'mesocosm-media-studio'

export function apply(ctx, config = {}) {
  const logger = ctx.logger
  const defaultBase = join(homedir(), 'Library', 'Application Support', 'Mesocosm')
  const stateDir = config.stateDir || process.env.MESOCOSM_DATA_DIR || defaultBase
  const stateRoot = resolve(stateDir, 'media-studio')

  const vault = new SecretVault({ stateDir, logger })
  const oauth = new MediaOAuthManager({ vault, logger })
  const pool = new McpPool({ vault, logger })
  const providers = {
    banana: new BananaAdapter({ vault, logger }),
    seedance: new SeedanceAdapter({ vault, pool, logger }),
    kling: new KlingAdapter({ vault, pool, oauth, logger }),
    midjourney: new MidjourneyAdapter({ vault, pool, oauth, logger }),
  }
  const registry = new ConnectionRegistry({ vault, oauth, pool, providers, logger, stateDir })

  // Bind to the shared mcl-cloud-space Host instance if available so we reuse
  // its CloudClient + TokenStore (account session stays Host-owned).
  let sharedCloud = null
  let sharedTokens = null
  // Initialized lazily when webServer + mesocosm credentials are ready.
  let runner = null
  let bridgeHandler = null
  let streamHandler = null

  const initCore = async () => {
    if (!vault.loaded) await vault.load()
    return { vault, oauth, pool, providers, registry, runner }
  }

  ctx.inject(['webServer', 'credentials'], scope => {
    const webServer = scope.webServer
    if (!webServer || typeof webServer.register !== 'function') return
    const credentials = scope.credentials
    // Load the shared plugin's TokenStore / CloudClient modules so Host write-back
    // uses the exact same account session + CloudClient as the Cloud Space bridge.
    const buildSharedClients = async () => {
      const apiBase = config.apiBase || 'https://api.mesocosm.im/api/cloud/v1'
      const candidates = []
      if (process.env.DSH_PROFILE_DIR) {
        try {
          const { createRequire } = await import('node:module')
          const req = createRequire(join(process.env.DSH_PROFILE_DIR, 'package.json'))
          const pkgPath = req.resolve('@mcl-space/dsh-cloud-plugin/package.json')
          const root = dirname(pkgPath)
          candidates.push(join(root, 'host/token-store.js'), join(root, 'host/cloud-client.js'))
        } catch {}
      }
      const appPlugin = '/Applications/Mesocosm.app/Contents/Resources/mesocosm-client/mcl-dsh-cloud-plugin/host'
      candidates.push(join(appPlugin, 'token-store.js'), join(appPlugin, 'cloud-client.js'))
      // Pair indices (0,1) from profile first, fallback (2,3) packaged.
      for (let i = 0; i < candidates.length; i += 2) {
        try {
          const { TokenStore } = await import(pathToFileURL(candidates[i]).href)
          const { CloudClient } = await import(pathToFileURL(candidates[i + 1]).href)
          tokens = new TokenStore({ credentials, apiBase })
          client = new CloudClient({ apiBase, tokens, timeoutMs: 30000 })
          return
        } catch {}
      }
      logger?.warn?.('media-studio: CloudClient unavailable; local jobs still run, cloud write-back skipped')
    }

    let tokens = null
    let client = null

    const mediaBaseUrl = config.mediaBaseUrl || (process.env.DSH_WEB_URL || `http://127.0.0.1:${webServer.port || 55622}`)

    // Initialize after async setup completes
    void (async () => {
      await initCore()
      await buildSharedClients()
      runner = new MediaTaskRunner({
        vault, pool, oauth, providers, cloud: client, tokens,
        logger, stateDir: config.stateDir, mediaBaseUrl,
      })
      registry.refreshRunner(runner)
      runner.on('job', () => {
        // Refresh connection metadata snapshot for runner
      })
      ctx.provide?.('mesocosmMediaStudio', { runner, vault, registry, oauth, pool, providers })
      globalThis.__MESOCOSM_MEDIA_STUDIO__ = { runner, vault, registry, oauth, pool, providers, version: '0.1.0' }

      bridgeHandler = createMediaBridgeHandler({
        registry, runner, vault, oauth, pool, logger,
        openBrowser: url => openExternalUrl(url),
      })
      streamHandler = createMediaStreamHandler({ runner, vault })

      scope.effect(
        () => webServer.register({
          kind: 'prefix',
          path: '/api/cloud-space/media',
          auth: 'required',
          handler: bridgeHandler,
        }),
        'mesocosm-media-studio: /api/cloud-space/media routes',
      )
      scope.effect(
        () => webServer.register({
          kind: 'prefix',
          path: '/api/cloud-space-media/stream',
          // Must be reachable by `<video>` inside the Space iframe with session cookie;
          // auth: 'required' admits DSH peer cookies, and the unguessable 192-bit token
          // plus local-path containment protect the bytes.
          auth: 'required',
          handler: streamHandler,
        }),
        'mesocosm-media-studio: local media stream route',
      )
      logger?.info?.('mesocosm-media-studio: local media bridge ready at /api/cloud-space/media (stateDir=%s)', stateDir)
    })()
  })

  // Guard Agent bash/read tools from touching SecretVault.
  ctx.inject(['tools'], toolScope => {
    const toolsService = toolScope.tools
    if (!toolsService || typeof toolsService.guard !== 'function') return
    toolScope.effect(
      () => toolsService.guard(createGuardFn({ vault, stateRoot })),
      'mesocosm-media-studio: protect media-secrets from Agent tools',
    )

    // Agent-facing media tools: at most 4 tools, never expose secrets.
    if (typeof toolsService.register === 'function') {
      const makeTool = defineTool || fallbackDefineTool
      const waitRunner = async () => {
        for (let i = 0; i < 30; i += 1) {
          const r = globalThis.__MESOCOSM_MEDIA_STUDIO__?.runner
          if (r) return r
          await new Promise(res => setTimeout(res, 200))
        }
        throw new Error('本地媒体执行器尚未初始化完成')
      }
      const toolDefs = [
        {
          name: 'media_models_list',
          description: '列出当前客户端已配置的生图/生视频模型连接（白名单 Banana/Seedance/Kling/Midjourney）、验证状态、可用模型与计费账户。绝不返回密钥。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          async execute() {
            await vault.load().catch(() => {})
            return registry.list({ includePresets: false })
          },
        },
        {
          name: 'media_job_submit',
          description: '在本机客户端队列提交生图或生视频任务（直接使用当前客户端 Host 的 MCP/REST 适配器，不创建 LLM 会话）。注意：提交即可能产生真实费用；调用前必须向用户说明预估费用和扣费账户（灵感值或 API 余额）并取得明确同意。密钥只在 Host 内存使用，工具不会返回任何 Key/token。',
          parameters: {
            type: 'object',
            required: ['provider', 'prompt', 'cost_confirmed'],
            properties: {
              provider: { type: 'string', enum: ['banana', 'seedance', 'kling', 'midjourney'] },
              prompt: { type: 'string' },
              model_id: { type: 'string' },
              kind: { type: 'string', enum: ['image', 'video'] },
              aspect_ratio: { type: 'string' },
              duration: { type: 'number' },
              cost_confirmed: { type: 'boolean', description: '必须为 true：表示已向用户展示预估费用与扣费账户并获得同意' },
              space_id: { type: 'string', description: '关联云 Space ID（可空）' },
            },
            additionalProperties: false,
          },
          async execute(args) {
            if (args.cost_confirmed !== true) {
              return { ok: false, error: '请先向用户说明预估费用和扣费账户并取得同意后，将 cost_confirmed 设为 true 再提交。' }
            }
            const r = await waitRunner()
            const meta = registry.getByProvider(args.provider)
            if (!meta) return { ok: false, error: '该供应商尚未在本机配置连接，请前往「模型与接入」页配置并测试。' }
            const submit = r.submit({
              space_id: args.space_id || 'default',
              connection_id: meta.connection_id,
              provider: args.provider,
              model_name: meta.label,
              model_id: args.model_id || meta.models?.[0] || '',
              access_mode: meta.access_mode,
              region: meta.region,
              capability: args.kind || (args.provider === 'seedance' ? 'video' : 'image'),
              kind: args.kind || 'image',
              mode: args.provider === 'banana' ? 'text_to_image' : args.kind === 'video' ? 'text_to_video' : 'text_to_image',
              prompt: args.prompt,
              params: { aspect_ratio: args.aspect_ratio || '16:9', ...(args.duration ? { duration: args.duration } : {}) },
              idempotency_key: `agent-${Date.now()}`,
            })
            return { ok: true, job_id: submit.job.id, status: submit.job.status, billing_channel: meta.billing_channel, message: '任务已加入本机客户端队列' }
          },
        },
        {
          name: 'media_job_get',
          description: '查询本机媒体任务队列与任务状态、产物地址与错误（不返回任何密钥）。',
          parameters: {
            type: 'object',
            properties: { job_id: { type: 'string' } },
            additionalProperties: false,
          },
          async execute(args) {
            const r = await waitRunner()
            if (args.job_id) return { ok: true, job: r.getJob(args.job_id) }
            return { ok: true, ...r.listJobs({}) }
          },
        },
        {
          name: 'media_job_cancel',
          description: '尝试取消一个本机媒体任务（Seedance 仅 queued 可取消；其余模型上游开始后取消不保证免扣费）。',
          parameters: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } }, additionalProperties: false },
          async execute(args) {
            const r = await waitRunner()
            return r.cancelJob(args.job_id)
          },
        },
      ]
      for (const def of toolDefs) {
        const t = makeTool(def)
        toolScope.effect(() => toolsService.register(t), `mesocosm-media-studio: tool ${def.name}`)
      }
      logger?.info?.('mesocosm-media-studio: 4 secret-free Agent media tools registered')
    }
  })

  ctx.effect?.(() => () => {
    try { runner?.dispose() } catch {}
    try { pool?.dispose() } catch {}
    try { oauth?.dispose() } catch {}
  }, 'mesocosm-media-studio: cleanup')
}
