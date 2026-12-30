/**
 * Browser half of the MCL Cloud Space bundle.
 *
 * Wrapped by scripts/build-client.mjs into `window.__ModuleLoader__.load`.
 * The factory supplies React, and the pre-bundled `@mcl/browser-renderer`
 * (BrowserRenderSDK). The Host owns account credentials; this file only talks
 * to the same-origin `/api/cloud-space/*` bridge and never persists or inspects
 * a token beyond passing user input to the Host once.
 */

/* global React, ui, BrowserRenderSDK */

const h = React.createElement
const NS = 'mclCloudSpace'
const TAB_ID = '@mcl-space/dsh-cloud-plugin/space'
const TAB_KIND = 'mcl-cloud-space'
const API_BASE = '/api/cloud-space'
const ENTRY_ROUTE = '/'
const DEFAULT_WEB_ORIGIN = 'https://www.mesocosm.im'
const TAB_SELECTION_STORAGE_KEY = 'mcl-cloud-space.tab-selections.v1'
const REFERENCE_SOURCE = 'cloud-space'
const REFERENCE_PREFIX = '/cloud-space-'
const AGENT_DETAILS_ID = 'mcl-cloud-agent-details'
// MCL pages position dialogs with `position:fixed` and size them with `vw/vh`.
// A DOM adapter would resolve both against the whole DSH window, so overlays
// escape the Cloud Space region. Keep the page in its own iframe viewport like
// the local Space panel does.
const CLOUD_PAGE_RENDER_ADAPTER = 'iframe'

// The browser renderer sends a page event binding as the raw handler text
// (`open_read($r.id)`). The hosted runtime needs an explicit `self.` prefix to
// select the page namespace; otherwise it treats the whole string as a service
// method name.
function resolveRuntimeMethodName(rawName, scriptMethods) {
  const expression = String(rawName || '').trim()
  if (!expression) return ''
  // Event bindings may be a bare method name or a call expression such as
  // `open_read($r.id)` / `ask_delete_dir($d.id, $d.name)`. Only the leading
  // identifier identifies the handler; arguments stay in the expression for
  // the hosted page executor to evaluate against the invocation context.
  const match = expression.match(/^(?:(self|mcs)\.)?([A-Za-z_]\w*)\s*(?:\(|$)/)
  if (!match) return expression
  const namespace = match[1] || ''
  const name = match[2]
  if (namespace === 'mcs') return expression
  if (scriptMethods.has(name) || name === 'init') {
    return namespace === 'self' ? expression : `self.${expression}`
  }
  return expression
}

const zh = {
  tabTitle: '云端 Space',
  guideTitle: '云端 Space',
  guideDescription: '登录 Mesocosm，浏览并渲染属于你的云端 Space。',
  title: '云端 Space',
  refresh: '刷新',
  refreshing: '刷新中…',
  logout: '退出登录',
  signingOut: '正在退出…',
  moreActions: '更多操作',
  back: '返回列表',
  chooseTitle: '选择云端 Space',
  createSpace: '新建 Space',
  createBlank: '空白 Space',
  createFromTemplate: '从模板创建',
  createSpaceTitle: '创建云端 Space',
  createEyebrow: 'MESOCOSM CLOUD',
  createSubtitle: '命名并选择起点，创建后即可开始。',
  createSpaceName: '名称',
  createSpaceDescription: '描述',
  optional: '可选',
  namePlaceholder: '例如：产品调研空间',
  descriptionPlaceholder: '一句话说明它用来做什么',
  createSpaceAction: '创建 Space',
  creatingSpace: '正在创建…',
  cancel: '取消',
  selectTemplate: '模板',
  templateListLabel: '可用模板',
  templateCount: '{n} 个模板',
  spaceQuotaShort: 'Space {used}/{limit}',
  noTemplateDescription: '这个模板还没有介绍。',
  noTemplates: '暂无可用模板，可改用空白 Space 创建。',
  loadingTemplates: '正在加载模板…',
  templatesFailed: '模板加载失败，请重试。',
  entitlement: '服务权益',
  spacesUsed: 'Space 使用量',
  upgradeService: '开通增值服务',
  quotaFull: 'Space 额度已用完，请删除 Space 或开通增值服务。',
  quotaDetails: 'Space 额度已满（{used}/{limit}），请删除 Space 或开通增值服务。',
  downgradeNotice: '当前 Space 套餐最多保留 {count} 个可写 Space，超出部分已设为只读；请查看套餐或管理现有 Space。',
  quotaPreflightFailed: '无法读取 Space 权益，创建前请刷新列表。',
  createSuccess: 'Space 创建成功。',
  createFailed: '创建 Space 失败',
  requiredName: '请输入 Space 名称。',
  blankDescription: '从一张干净的画布开始。',
  templateDescription: '用预置页面和数据结构快速起步。',
  unknownTier: '云端 Space',
  tierFree: '免费版',
  tierPlus: 'Plus',
  tierMax: 'Max',
  termsConsent: '我已阅读并同意《服务条款》和《隐私政策》',
  consentLead: '我已阅读并同意',
  termsLabel: '《服务条款》',
  consentJoiner: '和',
  privacyLabel: '《隐私政策》',
  err_QUOTA_EXHAUSTED: 'Space 额度已用完，请删除现有 Space 或开通增值服务。',
  err_INVALID_REQUEST: '请求的模板不可用，请刷新模板列表后重试。',
  err_INVALID_NAME: 'Space 名称无效，请检查后重试。',
  templateLoadFailed: '无法加载模板，请检查网络后重试。',
  retrySameCreate: '安全重试',
  createOutcomeUnknown: '请求结果尚未确认，安全重试会使用同一个幂等键；请勿重新填写后重复创建。',
  openPricing: '查看套餐与权益',
  loading: '加载中…',
  loadingSpaces: '正在加载云端 Space…',
  emptySpaces: '云端还没有 Space。',
  emptyHint: '现在可以直接在此创建空白 Space，或从模板开始。',
  openMesocosm: '在 Mesocosm 中打开',
  loadSpacesFailed: '加载云端 Space 失败',
  loginTitle: '登录 Mesocosm',
  registerTitle: '注册 Mesocosm 账号',
  resetTitle: '找回密码',
  loginHint: '账号凭据只发送给本机 DSH 宿主保存，不会保存在浏览器里。',
  modeLogin: '登录',
  modeRegister: '注册',
  authEyebrow: 'MESOCOSM ACCOUNT',
  authSubLogin: '登录后继续访问你的云端 Space。',
  authSubRegister: '创建账号，开始使用 Mesocosm 云端服务。',
  authSubReset: '输入邮箱，我们会向你发送重置密码的验证码。',
  registerConsentRequired: '请先阅读并同意服务条款与隐私政策。',
  email: '邮箱',
  password: '密码',
  newPassword: '新密码',
  verificationCode: '邮箱验证码',
  sendCode: '获取验证码',
  sendingCode: '发送中…',
  resendIn: '{n}s 后重发',
  codeSent: '验证码已发送，请查看邮箱。',
  debugCodeLabel: '本地调试验证码',
  useDebugCode: '填入',
  signIn: '登录',
  signingIn: '正在登录…',
  register: '注册并登录',
  registering: '正在注册…',
  resetPassword: '重置密码',
  resetting: '正在重置…',
  forgotPassword: '忘记密码？',
  loginLink: '返回登录',
  passwordRule: '至少 8 个字符，以字母开头，并包含字母和数字。',
  resetSuccess: '密码已重置，请使用新密码登录。',
  registerFailed: '注册失败',
  resetFailed: '重置密码失败',
  invalidEmail: '请输入有效的邮箱地址。',
  codeRequired: '请输入 6 位邮箱验证码。',
  passwordRequired: '请输入密码。',
  err_ACCOUNT_NOT_FOUND: '账号不存在，请检查邮箱或先注册。',
  err_PASSWORD_INCORRECT: '密码错误，请重新输入。',
  err_ACCOUNT_ALREADY_REGISTERED: '该账号已注册，请直接登录。',
  err_INVALID_VERIFICATION_CODE: '验证码无效或已过期。',
  err_CODE_EXPIRED: '验证码已过期，请重新获取。',
  err_SEND_CODE_RATE_LIMITED: '获取验证码过于频繁，请稍后再试。',
  err_WEAK_PASSWORD: '密码至少 8 位，以字母开头，并包含字母和数字。',
  err_TOO_MANY_ATTEMPTS: '密码错误次数过多，请稍后再试或找回密码。',
  err_ACCOUNT_DISABLED: '账号已被禁用。',
  err_UPSTREAM_UNAVAILABLE: '无法连接 Mesocosm 云 API，请确认本地 Cloud API 已启动。',
  err_UPSTREAM_TIMEOUT: 'Mesocosm 云 API 响应超时，请稍后重试。',
  err_INVALID_BODY: '提交内容不完整或格式不正确。',
  err_NETWORK_ERROR: '网络异常，请确认本地 Cloud API 已启动。',
  advanced: '高级：粘贴访问令牌',
  hideAdvanced: '隐藏高级选项',
  accessToken: '访问令牌',
  accessTokenHint: '仅在你已从 Mesocosm 获取访问令牌时使用。粘贴的令牌不会自动刷新，过期后需要重新粘贴。',
  useToken: '使用令牌登录',
  usingToken: '正在验证…',
  loginFailed: '登录失败',
  sessionExpired: '会话已过期，请重新登录。',
  loginOAuthPending: '浏览器 OAuth 登录尚未开放，请使用邮箱和密码。',
  pageLoading: '正在加载页面…',
  pageError: '页面加载失败',
  pageMissing: '找不到这个页面。',
  pageMissingHint: '它可能已从 Space 中移除。',
  retry: '重试',
  initFailed: '页面初始化失败',
  invokeFailed: '操作失败',
  dismiss: '关闭提示',
  frozen: '已冻结',
  logoutFailed: '退出登录失败',
  renderUnavailable: '渲染器不可用',
  openInMesocosmTitle: '在 Mesocosm 网站中打开这个 Space',
  openInPanel: '打开云端 Space',
  cloudSpace: '云端 Space',
  agentConnecting: '正在检查 DSH 连接…',
  agentOnline: 'DSH 在线',
  agentOffline: 'DSH 离线',
  agentStatusFailed: '无法读取 DSH 连接状态',
  agentDetails: 'DSH 连接详情',
  agentWebTasksEnabled: '已允许 Web 端发送任务',
  agentWebTasksDisabled: 'Web 端任务已由部署配置关闭',
  agentWebTasksHint: '任何能登录本账号的 Mesocosm Web 会话都可以向这台 DSH 发送任务；任务会使用上面的工作区与 preset 执行，本地文件/Shell 操作仍走 DSH 正常授权。',
  agentWorkspace: '工作区',
  agentWorkspaceDefault: 'DSH 默认工作区',
  agentPreset: 'Preset',
  agentPermissions: '本地权限',
  agentLastHeartbeat: '最后心跳',
  metricsShow: '性能信息',
  metricsHide: '隐藏性能信息',
  metricsTitle: '性能',
  metricsSummary: '{pages} 次打开 · {invokes} 次调用 · 上行 {up} / 下行 {down}',
  metricsLocal: '本地执行',
  metricsRemote: '远程执行',
  metricsRefresh: '刷新',
  metricsEmpty: '还没有调用记录。',
  metricsRequests: '{n} 请求',
  metricsInvokeHead: '最近调用',
  metricsPageHead: '页面打开',
  metricsUp: '上行',
  metricsDown: '下行',
  metricsCached: '缓存命中',
  draftKept: '已保留未提交的输入，返回该页面可继续编辑。',
  draftDiscard: '当前页面有未提交的输入，继续后将丢失。确定继续？',
}

const en = {
  tabTitle: 'Cloud Space',
  guideTitle: 'Cloud Space',
  guideDescription: 'Sign in to Mesocosm and render your hosted Spaces.',
  title: 'Cloud Space',
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  logout: 'Sign out',
  signingOut: 'Signing out…',
  moreActions: 'More actions',
  back: 'Back to list',
  chooseTitle: 'Choose a cloud Space',
  createSpace: 'New Space',
  createBlank: 'Blank Space',
  createFromTemplate: 'From template',
  createSpaceTitle: 'Create a cloud Space',
  createEyebrow: 'MESOCOSM CLOUD',
  createSubtitle: 'Name it and pick a starting point — you can refine it afterwards.',
  createSpaceName: 'Name',
  createSpaceDescription: 'Description',
  optional: 'Optional',
  namePlaceholder: 'e.g. Product research',
  descriptionPlaceholder: 'One line about what this Space is for',
  createSpaceAction: 'Create Space',
  creatingSpace: 'Creating…',
  cancel: 'Cancel',
  selectTemplate: 'Template',
  templateListLabel: 'Available templates',
  templateCount: '{n} templates',
  spaceQuotaShort: '{used}/{limit} Spaces',
  noTemplateDescription: 'No description yet.',
  noTemplates: 'No templates available. Create a blank Space instead.',
  loadingTemplates: 'Loading templates…',
  templatesFailed: 'Could not load templates. Try again.',
  entitlement: 'Service entitlement',
  spacesUsed: 'Spaces used',
  upgradeService: 'Upgrade service',
  quotaFull: 'Your Space quota is full. Delete a Space or upgrade your service.',
  quotaDetails: 'Your Space quota is full ({used}/{limit}). Delete a Space or upgrade your service.',
  downgradeNotice: 'Your current Space plan keeps {count} Space(s) writable; excess Spaces are read-only. Review your plan or manage existing Spaces.',
  quotaPreflightFailed: 'Could not read Space entitlements. Refresh the list before creating.',
  createSuccess: 'Space created.',
  createFailed: 'Could not create Space',
  requiredName: 'Enter a Space name.',
  blankDescription: 'Start from a clean canvas.',
  templateDescription: 'Begin with a ready-made layout and data model.',
  unknownTier: 'Cloud Space',
  tierFree: 'Free',
  tierPlus: 'Plus',
  tierMax: 'Max',
  termsConsent: 'I agree to the Terms of Service and Privacy Policy',
  consentLead: 'I have read and agree to the',
  termsLabel: 'Terms of Service',
  consentJoiner: 'and',
  privacyLabel: 'Privacy Policy',
  err_QUOTA_EXHAUSTED: 'Your Space quota is full. Delete an existing Space or upgrade your service.',
  err_INVALID_REQUEST: 'This template is unavailable. Refresh the template list and try again.',
  err_INVALID_NAME: 'The Space name is invalid. Check it and try again.',
  templateLoadFailed: 'Could not load templates. Check your connection and try again.',
  retrySameCreate: 'Retry safely',
  createOutcomeUnknown: 'The result is not confirmed. A safe retry reuses the same idempotency key; do not start a new request.',
  openPricing: 'View plans and entitlements',
  loading: 'Loading…',
  loadingSpaces: 'Loading cloud Spaces…',
  emptySpaces: 'No cloud Spaces yet.',
  emptyHint: 'Create a blank Space here or start from a template.',
  openMesocosm: 'Open in Mesocosm',
  loadSpacesFailed: 'Could not load cloud Spaces',
  loginTitle: 'Sign in to Mesocosm',
  registerTitle: 'Create a Mesocosm account',
  resetTitle: 'Reset your password',
  loginHint: 'Credentials are sent only to this local DSH Host and are not stored in the browser.',
  modeLogin: 'Sign in',
  modeRegister: 'Register',
  authEyebrow: 'MESOCOSM ACCOUNT',
  authSubLogin: 'Sign in to continue to your cloud Spaces.',
  authSubRegister: 'Create an account to start using Mesocosm cloud services.',
  authSubReset: 'Enter your email and we will send a password reset code.',
  registerConsentRequired: 'Accept the Terms of Service and Privacy Policy to continue.',
  email: 'Email',
  password: 'Password',
  newPassword: 'New password',
  verificationCode: 'Email code',
  sendCode: 'Send code',
  sendingCode: 'Sending…',
  resendIn: 'Resend in {n}s',
  codeSent: 'Verification code sent. Check your inbox.',
  debugCodeLabel: 'Local debug code',
  useDebugCode: 'Use code',
  signIn: 'Sign in',
  signingIn: 'Signing in…',
  register: 'Create account',
  registering: 'Creating account…',
  resetPassword: 'Reset password',
  resetting: 'Resetting…',
  forgotPassword: 'Forgot password?',
  loginLink: 'Back to sign in',
  passwordRule: 'At least 8 characters, starting with a letter and containing both letters and numbers.',
  resetSuccess: 'Password reset. Sign in with your new password.',
  registerFailed: 'Registration failed',
  resetFailed: 'Password reset failed',
  invalidEmail: 'Enter a valid email address.',
  codeRequired: 'Enter the 6-digit email code.',
  passwordRequired: 'Enter your password.',
  err_ACCOUNT_NOT_FOUND: 'This account does not exist. Check the email or create an account first.',
  err_PASSWORD_INCORRECT: 'The password is incorrect. Please try again.',
  err_ACCOUNT_ALREADY_REGISTERED: 'This account is already registered. Please sign in.',
  err_INVALID_VERIFICATION_CODE: 'The verification code is invalid or has expired.',
  err_CODE_EXPIRED: 'The verification code has expired. Request a new one.',
  err_SEND_CODE_RATE_LIMITED: 'Too many code requests. Try again later.',
  err_WEAK_PASSWORD: 'Use at least 8 characters, starting with a letter and containing both letters and numbers.',
  err_TOO_MANY_ATTEMPTS: 'Too many failed attempts. Try again later or reset your password.',
  err_ACCOUNT_DISABLED: 'This account has been disabled.',
  err_UPSTREAM_UNAVAILABLE: 'The Mesocosm cloud API is unreachable. Confirm the local Cloud API is running.',
  err_UPSTREAM_TIMEOUT: 'The Mesocosm cloud API timed out. Try again.',
  err_INVALID_BODY: 'The submitted form is incomplete or invalid.',
  err_NETWORK_ERROR: 'Network error. Confirm the local Cloud API is running.',
  advanced: 'Advanced: paste an access token',
  hideAdvanced: 'Hide advanced options',
  accessToken: 'Access token',
  accessTokenHint: 'Use only if you already have a Mesocosm access token. A pasted token is not refreshed and must be pasted again when it expires.',
  useToken: 'Sign in with token',
  usingToken: 'Verifying…',
  loginFailed: 'Sign-in failed',
  sessionExpired: 'Your session expired. Sign in again.',
  loginOAuthPending: 'Browser OAuth sign-in is not available yet; use email and password.',
  pageLoading: 'Loading page…',
  pageError: 'Could not load the page',
  pageMissing: 'This page was not found.',
  pageMissingHint: 'It may have been removed from the Space.',
  retry: 'Retry',
  initFailed: 'Page initialization failed',
  invokeFailed: 'Action failed',
  dismiss: 'Dismiss',
  frozen: 'Frozen',
  logoutFailed: 'Sign-out failed',
  renderUnavailable: 'Renderer unavailable',
  openInMesocosmTitle: 'Open this Space on the Mesocosm website',
  openInPanel: 'Open cloud Space',
  cloudSpace: 'Cloud Space',
  agentConnecting: 'Checking DSH connection…',
  agentOnline: 'DSH online',
  agentOffline: 'DSH offline',
  agentStatusFailed: 'Could not read the DSH connection status',
  agentDetails: 'DSH connection details',
  agentWebTasksEnabled: 'Web tasks are allowed',
  agentWebTasksDisabled: 'Web tasks are disabled by the deployment configuration',
  agentWebTasksHint: 'Any Mesocosm Web session signed in to this same account can send tasks to this DSH. Tasks use the workspace and preset above; local file/shell actions still go through normal DSH approvals.',
  agentWorkspace: 'Workspace',
  agentWorkspaceDefault: 'DSH default workspace',
  agentPreset: 'Preset',
  agentPermissions: 'Local permissions',
  agentLastHeartbeat: 'Last heartbeat',
  metricsShow: 'Performance',
  metricsHide: 'Hide performance',
  metricsTitle: 'Performance',
  metricsSummary: '{pages} opens · {invokes} calls · {up} up / {down} down',
  metricsLocal: 'Local',
  metricsRemote: 'Remote',
  metricsRefresh: 'Refresh',
  metricsEmpty: 'No calls recorded yet.',
  metricsRequests: '{n} requests',
  metricsInvokeHead: 'Recent calls',
  metricsPageHead: 'Page opens',
  metricsUp: 'up',
  metricsDown: 'down',
  metricsCached: 'cache hit',
  draftKept: 'Unsubmitted input is kept; return to this page to continue.',
  draftDiscard: 'This page has unsubmitted input. Continue and it will be lost?',
}

function prefersChinese() {
  const language = (typeof navigator !== 'undefined' && navigator.language) || ''
  return /^zh/i.test(language)
}

function localize(key) {
  const dictionary = prefersChinese() ? zh : en
  return typeof dictionary[key] === 'string' ? dictionary[key] : key
}

function translator(ctx) {
  const locale = ctx.get ? ctx.get('locale') : ctx.locale
  if (locale === undefined) return localize
  let bound = undefined
  try {
    locale.register(NS, { zh, en })
    bound = locale.bind(NS)
  } catch {
    return localize
  }
  if (typeof bound !== 'function') return localize
  return key => {
    try {
      const value = bound(key)
      if (typeof value === 'string' && value !== '' && value !== key) return value
    } catch {
      // fall through
    }
    return localize(key)
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// A blank Space is seeded with a scaffold page whose only job is to tell the
// owner to edit `main.mcl`. That is cloud content, not the Space's UI, so the
// panel replaces it with an honest empty state. Product copy is fixed English
// here on purpose: the seed page it replaces is English too.
const BLANK_SPACE_TEXT = 'This Space runs on Mesocosm Cloud. Edit main.mcl to build your page.'
const EMPTY_SPACE_TITLE = 'The current space is empty.'
const EMPTY_SPACE_HINT = 'You can ask Agent to develop or modify this space.'
const BLANK_SPACE_COMPONENTS = new Set(['page', 'heading', 'text'])

function isBlankSpacePage(artifact) {
  if (!isRecord(artifact) || !isRecord(artifact.ir)) return false
  if (Array.isArray(artifact.script_methods) && artifact.script_methods.length > 0) return false
  if (isRecord(artifact.local_methods) && Object.keys(artifact.local_methods).length > 0) return false
  let contentComponents = 0
  let marker = false
  let foreign = false
  const visit = node => {
    if (!isRecord(node) || foreign) return
    if (node.node_type === 'component') {
      const name = String(node.component_name || '')
      if (!BLANK_SPACE_COMPONENTS.has(name)) {
        foreign = true
        return
      }
      if (name === 'heading' || name === 'text') contentComponents += 1
      const text = String(node.textContent || '').trim()
      if (name === 'text') {
        if (text === BLANK_SPACE_TEXT) marker = true
        else foreign = true
      } else if (name === 'heading' && text === '') {
        foreign = true
      }
    }
    const children = Array.isArray(node.children) ? node.children : []
    for (const child of children) visit(child)
  }
  visit(artifact.ir)
  if (foreign) return false
  // An empty `view` is blank too, not just the exact seeded scaffold.
  if (contentComponents === 0) return true
  return marker && contentComponents <= 2
}

function isStrongPassword(value) {
  return (
    typeof value === 'string'
    && value.length >= 8
    && /^[A-Za-z]/.test(value)
    && /[A-Za-z]/.test(value)
    && /[0-9]/.test(value)
    && !/[\r\n]/.test(value)
  )
}

const AUTH_ERROR_KEYS = {
  ACCOUNT_NOT_FOUND: 'err_ACCOUNT_NOT_FOUND',
  PASSWORD_INCORRECT: 'err_PASSWORD_INCORRECT',
  ACCOUNT_ALREADY_REGISTERED: 'err_ACCOUNT_ALREADY_REGISTERED',
  INVALID_VERIFICATION_CODE: 'err_INVALID_VERIFICATION_CODE',
  CODE_EXPIRED: 'err_CODE_EXPIRED',
  SEND_CODE_RATE_LIMITED: 'err_SEND_CODE_RATE_LIMITED',
  WEAK_PASSWORD: 'err_WEAK_PASSWORD',
  TOO_MANY_ATTEMPTS: 'err_TOO_MANY_ATTEMPTS',
  ACCOUNT_DISABLED: 'err_ACCOUNT_DISABLED',
  UPSTREAM_UNAVAILABLE: 'err_UPSTREAM_UNAVAILABLE',
  UPSTREAM_TIMEOUT: 'err_UPSTREAM_TIMEOUT',
  INVALID_BODY: 'err_INVALID_BODY',
  NETWORK_ERROR: 'err_NETWORK_ERROR',
}

function authErrorText(error, t, fallbackKey = 'loginFailed') {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  const key = code ? AUTH_ERROR_KEYS[code] : ''
  if (key) {
    const text = t(key)
    if (typeof text === 'string' && text !== key) return text
  }
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message !== '') {
    return error.message
  }
  return t(fallbackKey)
}

function spaceErrorText(error, t, fallbackKey = 'createFailed') {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  if (code === 'QUOTA_EXHAUSTED') {
    const details = isRecord(error.details) ? error.details : {}
    const limit = Number(details.limit)
    const used = Number(details.used)
    if (Number.isFinite(limit) && Number.isFinite(used)) {
      return t('quotaDetails').replace('{used}', String(used)).replace('{limit}', String(limit))
    }
  }
  const known = code ? t(`err_${code}`) : ''
  if (known && known !== `err_${code}`) return known
  if (code === 'QUOTA_EXHAUSTED' || error?.status === 409) return t('err_QUOTA_EXHAUSTED')
  if (error && typeof error.message === 'string' && error.message) return error.message
  return t(fallbackKey)
}

/**
 * Whether the "开通增值服务" entry should be offered.
 *
 * A paid Space entitlement (client plan or Space-only subscription) already
 * covers the account, so an upgrade entry next to the entitlement summary is
 * noise while the quota still has room. It reappears when the quota is full,
 * where a higher tier is the actionable next step.
 */
function shouldShowUpgradeEntry(limits, spaceCount) {
  const maxSpaces = Number(limits?.max_spaces)
  const spaceLimitKnown = Number.isFinite(maxSpaces) && maxSpaces >= 0
  const atSpaceLimit = spaceLimitKnown && Number(spaceCount) >= maxSpaces
  const sources = Array.isArray(limits?.entitlement_sources) ? limits.entitlement_sources : []
  const hasPaidSpaceService = sources.length > 0
    || limits?.tier === 'plus'
    || limits?.tier === 'max'
    || limits?.stacked === true
  return !hasPaidSpaceService || atSpaceLimit
}

/* ------------------------------------------------------------------ */
/* Selection persistence (space id and name only; never credentials). */
/* ------------------------------------------------------------------ */

const selectionListeners = new Set()
let selectionRevision = 0

function subscribeSelection(listener) {
  selectionListeners.add(listener)
  return () => { selectionListeners.delete(listener) }
}

function selectionSnapshot() {
  return selectionRevision
}

function notifySelection() {
  selectionRevision += 1
  for (const listener of selectionListeners) listener()
}

function tabKey(sessionId, tabId) {
  return `${sessionId || ''}::${tabId || ''}`
}

function readSelectionMap() {
  try {
    const raw = window.localStorage.getItem(TAB_SELECTION_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function readTabSelection(sessionId, tabId) {
  if (!tabId) return undefined
  const entry = readSelectionMap()[tabKey(sessionId, tabId)]
  if (!isRecord(entry) || typeof entry.id !== 'string') return undefined
  return { id: entry.id, name: typeof entry.name === 'string' ? entry.name : '' }
}

function writeSelectionMap(map) {
  try {
    window.localStorage.setItem(TAB_SELECTION_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Selection persistence is optional; private mode simply forgets it.
  }
}

function rememberTabSelection(sessionId, tabId, space) {
  if (!tabId || !space?.id) return
  const map = readSelectionMap()
  map[tabKey(sessionId, tabId)] = { id: space.id, name: space.name || space.slug || space.id || '' }
  const keys = Object.keys(map)
  if (keys.length > 100) {
    for (const key of keys.slice(0, keys.length - 100)) delete map[key]
  }
  writeSelectionMap(map)
  notifySelection()
}

function clearTabSelection(sessionId, tabId) {
  if (!tabId) return
  const map = readSelectionMap()
  delete map[tabKey(sessionId, tabId)]
  writeSelectionMap(map)
  notifySelection()
}

/* ------------------------------------------------------------------ */
/* Host bridge client. No credentials live here.                       */
/* ------------------------------------------------------------------ */

async function cloudRequest(path, { method = 'GET', body, headers = {}, signal, measure } = {}) {
  const requestHeaders = { accept: 'application/json', ...headers }
  if (body !== undefined) requestHeaders['content-type'] = 'application/json'
  const startedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
  const serializedBody = body === undefined ? undefined : JSON.stringify(body)
  if (measure) measure.bytesUp = serializedBody ? serializedBody.length : 0
  let response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: requestHeaders,
      body: serializedBody,
      signal,
      cache: 'no-store',
    })
  } catch (error) {
    if (signal?.aborted) throw error
    const network = new Error(error instanceof Error ? error.message : String(error))
    network.code = 'NETWORK_ERROR'
    network.status = 0
    throw network
  }
  const text = await response.text()
  if (measure) {
    measure.bytesDown = text ? text.length : 0
    const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
    measure.ms = now - startedAt
  }
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!response.ok) {
    const error = new Error(payload?.message || `HTTP ${response.status}`)
    error.status = response.status
    error.code = payload?.code || ''
    error.retryable = payload?.retryable === true
    error.retryAfter = typeof payload?.retryAfter === 'number' ? payload.retryAfter : null
    error.details = isRecord(payload?.details) ? payload.details : undefined
    error.actions = Array.isArray(payload?.actions) ? payload.actions : []
    error.requestId = typeof payload?.requestId === 'string' ? payload.requestId : ''
    throw error
  }
  return payload ?? {}
}

let fileUploadCapabilityPromise = null

/** One Host capability probe per panel lifetime; failures mean "no uploads". */
async function fetchFileUploadCapability() {
  if (fileUploadCapabilityPromise === null) {
    fileUploadCapabilityPromise = cloudRequest('/capabilities')
      .then(payload => isRecord(payload) && payload.file_upload === true)
      .catch(() => false)
  }
  return fileUploadCapabilityPromise
}

/**
 * Upload one picked image through the Host bridge.
 *
 * The Host owns the path (`assets/uploads/<yyyymm>/<uuid>.<ext>`) and returns
 * the durable Space path plus a short-lived read URL. The adapter passes the
 * descriptor to `input_context` unchanged, so pages read `url` for `[img]` and
 * store `storage_path` for a later re-sign.
 */
async function uploadSpaceFile(spaceId, file, maxFileSize) {
  if (!file || typeof file.name !== 'string' || typeof file.size !== 'number') {
    throw new Error('未选择有效文件')
  }
  const limit = Number.isFinite(maxFileSize) && maxFileSize > 0 ? maxFileSize : 0
  if (limit > 0 && file.size > limit) {
    throw new Error(`文件大小超过限制（最大 ${limit} 字节）`)
  }
  const response = await fetch(
    `${API_BASE}/spaces/${encodeURIComponent(spaceId)}/files/upload?filename=${encodeURIComponent(file.name)}`,
    {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
      cache: 'no-store',
    },
  )
  const text = await response.text()
  let payload = null
  try { payload = text ? JSON.parse(text) : null } catch {}
  if (!response.ok) {
    const error = new Error(payload?.message || `上传失败（HTTP ${response.status}）`)
    error.status = response.status
    error.code = typeof payload?.code === 'string' ? payload.code : ''
    error.details = isRecord(payload?.details) ? payload.details : undefined
    throw error
  }
  const descriptor = isRecord(payload?.file) ? payload.file : null
  if (!descriptor || typeof descriptor.file_path !== 'string' || !descriptor.file_path) {
    throw new Error('上传失败：宿主未返回文件描述符')
  }
  return descriptor
}

function normalizeSpaces(payload) {
  const raw = Array.isArray(payload) ? payload : Array.isArray(payload?.spaces) ? payload.spaces : []
  return raw
    .filter(item => isRecord(item) && typeof item.id === 'string')
    .map(item => ({
      id: item.id,
      slug: typeof item.slug === 'string' ? item.slug : '',
      name: typeof item.name === 'string' ? item.name : '',
      description: typeof item.description === 'string' ? item.description : '',
      status: typeof item.status === 'string' ? item.status : '',
      frozenReason: typeof item.frozen_reason === 'string' ? item.frozen_reason : '',
      storageBytes: Math.max(0, Number(item.storage_bytes) || 0),
      dataBytes: Math.max(0, Number(item.data_bytes) || 0),
    }))
}

function spaceLabel(space) {
  if (!space) return ''
  return space.name || space.slug || space.id || ''
}

let cloudSpacesCache = []

async function fetchCloudSpaces() {
  const payload = await cloudRequest('/spaces')
  const list = normalizeSpaces(payload)
  cloudSpacesCache = list
  return list
}

function findCloudSpace(value) {
  const needle = String(value || '')
  if (!needle) return undefined
  return cloudSpacesCache.find(space => space.id === needle)
    || cloudSpacesCache.find(space => space.name === needle)
    || cloudSpacesCache.find(space => space.slug === needle)
}

function openCloudSpaceTab(sidebar, space) {
  if (!sidebar || typeof sidebar.openTab !== 'function') return
  try {
    if (!space?.id) sidebar.openTab(TAB_KIND, { params: {} })
    else sidebar.openTab(TAB_KIND, { params: { spaceId: space.id, spaceName: space.name || space.id } })
  } catch {
    // The sidebar may not be mounted for the active session yet; the `/`
    // reference still inserts and the guide can be opened manually.
  }
}

function newIdempotencyKey() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // fall through
  }
  return `mcl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/* ------------------------------------------------------------------ */
/* Route helpers, matching the website runtime.                        */
/* ------------------------------------------------------------------ */

function normalizePagePath(value) {
  const raw = String(value || '/').split('?')[0].trim()
  if (!raw || raw === '/') return '/'
  return '/' + raw.replace(/\\/g, '/').split('/').filter(Boolean).join('/')
}

function splitRoute(value) {
  const raw = String(value || '/').trim() || '/'
  const [pathPart, queryPart = ''] = raw.split('?')
  const query = {}
  for (const [key, item] of new URLSearchParams(queryPart)) query[key] = item
  return { path: normalizePagePath(pathPart), query }
}

function resolvePageTarget(currentPath, target) {
  const raw = String(target || '').trim()
  if (!raw || raw.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return null
  const [rawPath] = raw.split('?')
  if (rawPath.startsWith('/')) return normalizePagePath(rawPath)
  const segments = String(currentPath || '/').split('/').filter(Boolean)
  segments.pop()
  for (const part of rawPath.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      segments.pop()
      continue
    }
    segments.push(part)
  }
  return segments.length ? '/' + segments.join('/') : '/'
}

/* ------------------------------------------------------------------ */
/* Page state + component context contract.                            */
/* Mirrors website/lib/space-state-sync.ts and space-component-       */
/* context.ts so the panel and the web runtime send the same payload. */
/* ------------------------------------------------------------------ */

function stateEquals(left, right) {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!stateEquals(left[index], right[index])) return false
    }
    return true
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false
      if (!stateEquals(left[key], right[key])) return false
    }
    return true
  }
  return false
}

/**
 * The state a stateless invoke may see: `shared` + `server` roots. `client`
 * roots never leave the panel. An artifact without ownership analysis keeps
 * the legacy full-upload behaviour.
 */
function filterHostVisibleState(live, ownership) {
  const state = isRecord(live) ? live : {}
  if (!isRecord(ownership) || Object.keys(ownership).length === 0) return { ...state }
  const next = {}
  for (const [root, value] of Object.entries(state)) {
    if (ownership[root] === 'client') continue
    next[root] = value
  }
  return next
}

/** Apply a local `shared`-root patch to the host's mirror. */
function mergeLocalSharedPatch(shadow, patch, removedKeys, ownership) {
  const next = isRecord(shadow) ? { ...shadow } : {}
  for (const [root, value] of Object.entries(isRecord(patch) ? patch : {})) {
    if (ownership[root] === 'client') continue
    next[root] = value
  }
  for (const root of Array.isArray(removedKeys) ? removedKeys : []) {
    if (ownership[root] === 'client') continue
    delete next[root]
  }
  return next
}

/**
 * §6.2: a `shared` root written locally while the call was in flight is newer
 * than the response; drop the server's older value for that root only.
 */
function reconcileSharedWriteBack(patch, removedKeys, ownership, sentState, liveState) {
  const nextPatch = { ...(isRecord(patch) ? patch : {}) }
  const removed = new Set(Array.isArray(removedKeys) ? removedKeys : [])
  const localWon = root =>
    ownership[root] === 'shared'
    && Object.prototype.hasOwnProperty.call(sentState || {}, root)
    && !stateEquals(liveState ? liveState[root] : undefined, sentState[root])
  for (const root of Object.keys(nextPatch)) {
    if (localWon(root)) delete nextPatch[root]
  }
  for (const root of Array.from(removed)) {
    if (localWon(root)) removed.delete(root)
  }
  return { patch: nextPatch, removedKeys: Array.from(removed) }
}

/**
 * Only the fields the compiled IR cannot reconstruct: a live form value and
 * the transient button state. `text` is visible content (task bodies, notes)
 * and is deliberately not uploaded.
 */
function compactComponentContext(map) {
  if (!isRecord(map)) return {}
  const next = {}
  for (const [componentId, handle] of Object.entries(map)) {
    if (!componentId || !isRecord(handle)) continue
    const entry = {}
    if (handle.input_context !== undefined) entry.input_context = handle.input_context
    if (handle.is_disabled === true) entry.is_disabled = true
    if (handle.is_executing === true) entry.is_executing = true
    if (typeof handle.last_request_id === 'string' && handle.last_request_id) {
      entry.last_request_id = handle.last_request_id
    }
    if (Object.keys(entry).length > 0) next[componentId] = entry
  }
  return next
}

/**
 * Does the mounted page hold input the user typed but never submitted?
 * Retained pages keep those values, so the panel can say so instead of
 * silently dropping them when the route changes.
 */
function pageHasDrafts(sdk) {
  try {
    const map = sdk && typeof sdk.getComponentContextMap === 'function'
      ? sdk.getComponentContextMap()
      : null
    if (!isRecord(map)) return false
    for (const handle of Object.values(map)) {
      if (!isRecord(handle)) continue
      const input = handle.input_context
      if (input === undefined || input === null || input === '') continue
      const initial = isRecord(handle.attributes) ? handle.attributes.value : undefined
      if (!stateEquals(input, initial)) return true
    }
  } catch {
    // A draft check must never block navigation.
  }
  return false
}

/** Ask before an action that would destroy a page holding unsubmitted input. */
function confirmDiscard(sdk, message) {
  if (!pageHasDrafts(sdk)) return true
  try {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      return window.confirm(message)
    }
  } catch {
    // A blocked dialog must not trap the user in the page.
  }
  return true
}

/* ------------------------------------------------------------------ */
/* Perf counters (T6). The panel shows them in dev mode.               */
/* ------------------------------------------------------------------ */

const METRICS_LIMIT = 40
const METRICS_STORAGE_KEY = 'mcl-cloud-space.metrics'

const metricsState = {
  enabled: false,
  invokes: [],
  pages: [],
  counters: { requests: 0, bytesUp: 0, bytesDown: 0, local: 0, remote: 0 },
}

function metricsEnabled() {
  return metricsState.enabled
}

function setMetricsEnabled(enabled) {
  metricsState.enabled = Boolean(enabled)
  try {
    if (enabled) localStorage.setItem(METRICS_STORAGE_KEY, '1')
    else localStorage.removeItem(METRICS_STORAGE_KEY)
  } catch {
    // Private mode: the in-memory flag still works for this session.
  }
}

function restoreMetricsPreference() {
  try {
    metricsState.enabled = localStorage.getItem(METRICS_STORAGE_KEY) === '1'
  } catch {
    metricsState.enabled = false
  }
}

function metricsReset() {
  metricsState.invokes = []
  metricsState.pages = []
  metricsState.counters = { requests: 0, bytesUp: 0, bytesDown: 0, local: 0, remote: 0 }
}

function metricsRecordInvoke(entry) {
  metricsState.counters.requests += 1
  metricsState.counters.bytesUp += entry.bytesUp || 0
  metricsState.counters.bytesDown += entry.bytesDown || 0
  if (entry.local) metricsState.counters.local += 1
  else metricsState.counters.remote += 1
  if (!metricsEnabled()) return
  metricsState.invokes.push(entry)
  if (metricsState.invokes.length > METRICS_LIMIT) metricsState.invokes.shift()
}

function metricsRecordPage(entry) {
  if (!metricsEnabled()) return
  metricsState.pages.push(entry)
  if (metricsState.pages.length > METRICS_LIMIT) metricsState.pages.shift()
}

function bytesOf(value) {
  try {
    return value === undefined ? 0 : JSON.stringify(value).length
  } catch {
    return 0
  }
}

function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/* ------------------------------------------------------------------ */
/* Small UI pieces.                                                    */
/* ------------------------------------------------------------------ */

function RefreshIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'a', d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }),
  h('path', { key: 'b', d: 'M21 3v5h-5' }),
  h('path', { key: 'c', d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }),
  h('path', { key: 'd', d: 'M8 16H3v5' }))
}

function MesocosmMark() {
  return h('svg', {
    viewBox: '0 0 256 256',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 14,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'a', d: 'M128 24L189.6 85.6L159.9 115.3L128 83.4L83.4 128L98.3 142.9L68.6 172.6L24 128Z' }),
  h('path', { key: 'b', d: 'M202.3 98.3L232 128L128 232L81.3 185.3L111 155.6L128 172.6Z' }))
}

function ExternalLinkIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 14,
    height: 14,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'a', d: 'M14 4h6v6' }),
  h('path', { key: 'b', d: 'M20 4 11 13' }),
  h('path', { key: 'c', d: 'M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4' }))
}

function MoreIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    fill: 'currentColor',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('circle', { key: 'a', cx: 12, cy: 5, r: 1.6 }),
  h('circle', { key: 'b', cx: 12, cy: 12, r: 1.6 }),
  h('circle', { key: 'c', cx: 12, cy: 19, r: 1.6 }))
}

function CloseIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 14,
    height: 14,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.9,
    strokeLinecap: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'a', d: 'M6 6l12 12' }),
  h('path', { key: 'b', d: 'M18 6L6 18' }))
}

function ChevronDownIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 14,
    height: 14,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'a', d: 'm6 9 6 6 6-6' }))
}

function CheckIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2.2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'a', d: 'm4 12.5 5 5L20 6.5' }))
}

function BlankModeIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('rect', { key: 'a', x: 3, y: 3, width: 18, height: 18, rx: 4.5 }),
  h('path', { key: 'b', d: 'M12 8.5v7M8.5 12h7' }))
}

function TemplateModeIcon() {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('rect', { key: 'a', x: 3.5, y: 3.5, width: 7, height: 7, rx: 2 }),
  h('rect', { key: 'b', x: 13.5, y: 3.5, width: 7, height: 7, rx: 2 }),
  h('rect', { key: 'c', x: 3.5, y: 13.5, width: 7, height: 7, rx: 2 }),
  h('rect', { key: 'd', x: 13.5, y: 13.5, width: 7, height: 7, rx: 2 }))
}

function templateLetter(name) {
  const text = String(name || '').trim()
  return text ? text.slice(0, 1).toUpperCase() : '·'
}

function AgentStatusIcon({ state }) {
  if (state === 'online') {
    return h('svg', {
      viewBox: '0 0 16 16',
      width: 15,
      height: 15,
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('circle', { key: 'disc', cx: 8, cy: 8, r: 7, fill: 'currentColor' }),
    h('path', {
      key: 'check',
      d: 'm4.9 8.2 2.1 2.1 4.1-4.3',
      fill: 'none',
      stroke: 'var(--mcl-cloud-status-contrast,var(--mcl-cloud-bg))',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }))
  }
  if (state === 'offline') {
    return h('svg', {
      viewBox: '0 0 16 16',
      width: 15,
      height: 15,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('circle', { key: 'ring', cx: 8, cy: 8, r: 6.25 }),
    h('path', { key: 'slash', d: 'M3.6 12.4 12.4 3.6' }))
  }
  return h('svg', {
    viewBox: '0 0 16 16',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  h('path', { key: 'arc', d: 'M8 1.75a6.25 6.25 0 1 1-6.25 6.25' }))
}

function Spinner({ label }) {
  return h('div', { className: 'mcl-cloud-loading', role: 'status', 'aria-live': 'polite' },
    h('span', { className: 'mcl-cloud-spinner', 'aria-hidden': 'true' }),
    h('span', null, label))
}

/* ------------------------------------------------------------------ */
/* Panel.                                                              */
/* ------------------------------------------------------------------ */

function CloudPanel(props) {
  const { useTabInfo, sessionId, t } = props
  const currentLocale = t('modeLogin') === zh.modeLogin ? 'zh-CN' : 'en-US'
  const tab = typeof useTabInfo === 'function' ? useTabInfo().tab : undefined
  const params = tab?.navigation?.params || {}
  const remembered = React.useMemo(
    () => (tab?.id ? readTabSelection(sessionId, tab.id) : undefined),
    [sessionId, tab?.id],
  )

  const [auth, setAuth] = React.useState(null)
  const [authError, setAuthError] = React.useState('')
  const [authBusy, setAuthBusy] = React.useState(false)
  const [loginError, setLoginError] = React.useState('')
  const [accountNotice, setAccountNotice] = React.useState('')
  const [accountNoticeIsError, setAccountNoticeIsError] = React.useState(false)
  const [authMode, setAuthMode] = React.useState('login')
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [legalConsent, setLegalConsent] = React.useState(false)
  const [code, setCode] = React.useState('')
  const [sendingCode, setSendingCode] = React.useState(false)
  const [codeCooldown, setCodeCooldown] = React.useState(0)
  const [codeNotice, setCodeNotice] = React.useState('')
  const [debugCode, setDebugCode] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [advancedOpen, setAdvancedOpen] = React.useState(false)
  const [tokenInput, setTokenInput] = React.useState('')
  const [spaces, setSpaces] = React.useState([])
  const [spaceLimits, setSpaceLimits] = React.useState(null)
  const [spaceNotice, setSpaceNotice] = React.useState(null)
  const [spacesState, setSpacesState] = React.useState('idle')
  const [spacesError, setSpacesError] = React.useState('')
  const [createOpen, setCreateOpen] = React.useState(false)
  const [createBusy, setCreateBusy] = React.useState(false)
  const [createUncertain, setCreateUncertain] = React.useState(false)
  const [createError, setCreateError] = React.useState('')
  const [createName, setCreateName] = React.useState('')
  const [createDescription, setCreateDescription] = React.useState('')
  const [createMode, setCreateMode] = React.useState('blank')
  const [templates, setTemplates] = React.useState([])
  const [templatesState, setTemplatesState] = React.useState('idle')
  const [selectedTemplateId, setSelectedTemplateId] = React.useState('')
  const [templatePickerOpen, setTemplatePickerOpen] = React.useState(false)
  const [lastCreateIdempotencyKey, setLastCreateIdempotencyKey] = React.useState(null)
  const [selectedId, setSelectedId] = React.useState(() => params.spaceId || remembered?.id || '')
  const [route, setRoute] = React.useState(ENTRY_ROUTE)
  const [routeQuery, setRouteQuery] = React.useState({})
  const [pageState, setPageState] = React.useState('idle')
  const [pageError, setPageError] = React.useState('')
  const [pageMissing, setPageMissing] = React.useState(false)
  const [pageEmpty, setPageEmpty] = React.useState(false)
  const [contentRendered, setContentRendered] = React.useState(false)
  const [banner, setBanner] = React.useState('')
  const [reloadNonce, setReloadNonce] = React.useState(0)
  const [refreshing, setRefreshing] = React.useState(false)
  const [agentStatus, setAgentStatus] = React.useState(null)
  const [agentError, setAgentError] = React.useState('')
  const [agentDetailsOpen, setAgentDetailsOpen] = React.useState(false)
  const [metricsOpen, setMetricsOpen] = React.useState(() => {
    restoreMetricsPreference()
    return metricsEnabled()
  })
  const [hostMetrics, setHostMetrics] = React.useState(null)
  const [metricsTick, setMetricsTick] = React.useState(0)
  const [draftNote, setDraftNote] = React.useState(false)

  const hostRef = React.useRef(null)
  const menuRef = React.useRef(null)
  const createDialogRef = React.useRef(null)
  const templateTriggerRef = React.useRef(null)
  const templatePickerRef = React.useRef(null)
  const templateListRef = React.useRef(null)
  const createReturnFocusRef = React.useRef(null)
  const createIdempotencyKeyRef = React.useRef('')
  const createBusyRef = React.useRef(false)
  createBusyRef.current = createBusy
  const createUncertainRef = React.useRef(false)
  createUncertainRef.current = createUncertain
  const createFormFingerprint = JSON.stringify([
    createName.trim(),
    createDescription.trim(),
    createMode,
    createMode === 'template' ? selectedTemplateId : '',
  ])
  const lastCreateAttemptMatches = isRecord(lastCreateIdempotencyKey)
    && lastCreateIdempotencyKey.fingerprint === createFormFingerprint
  const agentStatusRef = React.useRef(null)
  const agentDetailsRef = React.useRef(null)
  const sdkRef = React.useRef(null)
  const abortRef = React.useRef(null)
  const generationRef = React.useRef(0)
  const renderedRef = React.useRef('')
  const dataVersionRef = React.useRef(0)
  const historyRef = React.useRef([])
  // T4: one mounted renderer per `space|route|query`, kept alive while the user
  // moves between pages so a return visit is a DOM move (no fetch, no init) and
  // unsubmitted form values survive. Bounded; the oldest page is destroyed.
  const pagesRef = React.useRef(new Map())
  const activePageRef = React.useRef('')
  const lastReloadNonceRef = React.useRef(0)
  const PAGE_CACHE_LIMIT = 4

  const destroyPage = React.useCallback(key => {
    const page = pagesRef.current.get(key)
    if (!page) return
    pagesRef.current.delete(key)
    try { page.controller?.abort() } catch {}
    try { page.sdk?.destroy() } catch {}
    try { page.container?.remove() } catch {}
    if (activePageRef.current === key) activePageRef.current = ''
  }, [])

  const evictPages = React.useCallback(keepKey => {
    while (pagesRef.current.size > PAGE_CACHE_LIMIT) {
      const entries = [...pagesRef.current.entries()]
        .filter(([key]) => key !== keepKey)
        .sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0))
      if (entries.length === 0) break
      destroyPage(entries[0][0])
    }
  }, [destroyPage])

  const disposeSdk = React.useCallback(() => {
    for (const key of [...pagesRef.current.keys()]) destroyPage(key)
    pagesRef.current.clear()
    activePageRef.current = ''
    sdkRef.current = null
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    if (hostRef.current) hostRef.current.replaceChildren()
  }, [destroyPage])

  const handleAuthLost = React.useCallback((message) => {
    disposeSdk()
    generationRef.current += 1
    renderedRef.current = ''
    setAuth({ authenticated: false, user: null })
    setAuthError(message || t('sessionExpired'))
    setAccountNotice('')
    setAccountNoticeIsError(false)
    setSpaces([])
    setSpaceLimits(null)
    setSpaceNotice(null)
    setSpacesState('idle')
    setSpacesError('')
    setPageState('idle')
    setPageError('')
    setPageEmpty(false)
    setBanner('')
  }, [disposeSdk, t])

  // T6: the Host owns request/response byte counts; the module-level counter
  // owns the local-execution split. `metricsTick` re-reads both.
  const loadMetrics = React.useCallback(async () => {
    try {
      const payload = await cloudRequest('/metrics')
      setHostMetrics(isRecord(payload) ? payload : null)
    } catch {
      setHostMetrics(null)
    }
    setMetricsTick(value => value + 1)
  }, [])

  const loadSpaces = React.useCallback(async () => {
    setSpacesState('loading')
    setSpacesError('')
    setSpaceLimits(null)
    setSpaceNotice(null)
    try {
      const payload = await cloudRequest('/spaces')
      const list = normalizeSpaces(payload)
      setSpaces(list)
      setSpaceLimits(isRecord(payload?.limits) ? payload.limits : null)
      setSpaceNotice(isRecord(payload?.entitlement_notice) ? payload.entitlement_notice : null)
      setSpacesState('ready')
      return list
    } catch (error) {
      if (error.status === 401 || error.code === 'AUTH_REQUIRED') {
        handleAuthLost(error.message || t('sessionExpired'))
      } else {
        setSpacesState('error')
        setSpacesError(error.message || t('loadSpacesFailed'))
      }
      return null
    }
  }, [handleAuthLost, t])

  const loadAuth = React.useCallback(async () => {
    try {
      const status = await cloudRequest('/auth/status')
      setAuth(status)
      setAuthError('')
      if (status.authenticated) {
        setSpaces([])
        setSpaceLimits(null)
        setSpaceNotice(null)
        void loadSpaces()
      } else {
        setSpaces([])
        setSpaceLimits(null)
        setSpaceNotice(null)
        setSpacesState('idle')
      }
    } catch (error) {
      setAuth({ authenticated: false, user: null })
      setAuthError(authErrorText(error, t, 'loginFailed'))
    }
  }, [loadSpaces, t])

  React.useEffect(() => {
    void loadAuth()
  }, [loadAuth])

  // Plugin-level DSH presence is checked only while this Cloud Space tab is
  // visible: once on open, then on window focus / visibility return (throttled).
  // There is no global timer or per-Space registration.
  React.useEffect(() => {
    if (!auth?.authenticated) {
      setAgentStatus(null)
      setAgentError('')
      return undefined
    }
    if (!tab?.visible) return undefined
    let cancelled = false
    let lastTouch = 0
    const touch = async () => {
      lastTouch = Date.now()
      try {
        const status = await cloudRequest('/agent/presence', { method: 'POST', body: {} })
        if (!cancelled && isRecord(status)) {
          setAgentStatus(status)
          setAgentError('')
        }
      } catch (error) {
        if (!cancelled) setAgentError(error?.message || '')
      }
    }
    void touch()
    const onFocus = () => {
      if (Date.now() - lastTouch < 5000) return
      void touch()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastTouch >= 5000) void touch()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [auth?.authenticated, tab?.visible])

  React.useEffect(() => () => {
    generationRef.current += 1
    if (abortRef.current) abortRef.current.abort()
    for (const page of pagesRef.current.values()) {
      try { page.controller?.abort() } catch {}
      try { page.sdk?.destroy() } catch {}
    }
    pagesRef.current.clear()
    sdkRef.current = null
  }, [])

  React.useEffect(() => {
    if (codeCooldown <= 0) return undefined
    const timer = window.setTimeout(() => {
      setCodeCooldown(value => Math.max(0, value - 1))
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [codeCooldown])

  React.useEffect(() => {
    if (!createOpen || !tab?.visible) return undefined
    createReturnFocusRef.current = document.activeElement
    const focusTimer = window.setTimeout(() => {
      const dialog = createDialogRef.current
      if (!dialog) return
      const target = dialog.querySelector('input:not([type="checkbox"]):not(:disabled), textarea:not(:disabled)')
        || dialog.querySelector('button:not(:disabled)')
      target?.focus()
    }, 0)
    const onKeyDown = event => {
      if (event.key === 'Escape' && !createBusyRef.current && !createUncertainRef.current) setCreateOpen(false)
      if (event.key !== 'Tab' || !createDialogRef.current) return
      const items = [...createDialogRef.current.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]')]
        .filter(item => item.getClientRects().length > 0)
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKeyDown)
      if (createReturnFocusRef.current && typeof createReturnFocusRef.current.focus === 'function') {
        createReturnFocusRef.current.focus()
      }
    }
  }, [createOpen, tab?.visible])

  // The template list stays inside the dialog flow (not a fixed popover) so the
  // narrow sidebar never clips it; it still behaves like a listbox: focus moves
  // into the list, Escape returns to the trigger, and outside clicks close it.
  const closeTemplatePicker = (returnFocus) => {
    setTemplatePickerOpen(false)
    if (returnFocus) {
      window.setTimeout(() => { templateTriggerRef.current?.focus() }, 0)
    }
  }

  React.useEffect(() => {
    if (!templatePickerOpen) return undefined
    const focusTimer = window.setTimeout(() => {
      const list = templateListRef.current
      if (!list) return
      const target = list.querySelector('[role="option"][aria-selected="true"]')
        || list.querySelector('[role="option"]')
      if (target) target.focus()
    }, 0)
    const onPointerDown = event => {
      if (templatePickerRef.current && !templatePickerRef.current.contains(event.target)) {
        setTemplatePickerOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [templatePickerOpen])

  React.useEffect(() => {
    if (!createOpen || createMode !== 'template') setTemplatePickerOpen(false)
  }, [createOpen, createMode])

  React.useEffect(() => {
    if (!menuOpen) return undefined
    const onPointerDown = event => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setMenuOpen(false)
    }
    const onKeyDown = event => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  React.useEffect(() => {
    if (!auth?.authenticated) setMenuOpen(false)
  }, [auth?.authenticated])

  React.useEffect(() => {
    if (!agentDetailsOpen) return undefined
    const onPointerDown = event => {
      const target = event.target
      if (agentStatusRef.current && agentStatusRef.current.contains(target)) return
      if (agentDetailsRef.current && agentDetailsRef.current.contains(target)) return
      setAgentDetailsOpen(false)
    }
    const onKeyDown = event => {
      if (event.key === 'Escape') setAgentDetailsOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [agentDetailsOpen])

  React.useEffect(() => {
    if (!auth?.authenticated) setAgentDetailsOpen(false)
  }, [auth?.authenticated])

  const switchAuthMode = next => {
    if (authBusy || sendingCode) return
    setAuthMode(next)
      setLoginError('')
      setNotice('')
      setAccountNotice('')
    setCodeNotice('')
    setDebugCode('')
    setCode('')
    setPassword('')
    setLegalConsent(false)
  }

  const requestCode = async (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (sendingCode || codeCooldown > 0 || authBusy) return
    const target = email.trim()
    const requestedMode = authMode
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      setLoginError(t('invalidEmail'))
      return
    }
    setSendingCode(true)
    setLoginError('')
    setCodeNotice('')
    try {
      const payload = await cloudRequest('/auth/send-code', {
        method: 'POST',
        body: {
          email: target,
          purpose: requestedMode === 'register' ? 'register' : 'reset_password',
          language: currentLocale,
        },
      })
      if (authMode !== requestedMode || email.trim() !== target) return
      setCodeCooldown(60)
      setCodeNotice(t('codeSent'))
      const debug = typeof payload.debugCode === 'string' ? payload.debugCode : ''
      setDebugCode(debug)
      if (debug) setCode(debug)
    } catch (error) {
      if (authMode === requestedMode && email.trim() === target) {
        setLoginError(authErrorText(error, t, 'loginFailed'))
      }
    } finally {
      setSendingCode(false)
    }
  }

  const openCreate = () => {
    setCreateError('')
    setCreateUncertain(false)
    setCreateName('')
    setCreateDescription('')
    setCreateMode('blank')
    setSelectedTemplateId('')
    createIdempotencyKeyRef.current = ''
    setLastCreateIdempotencyKey(null)
    setCreateOpen(true)
  }

  const loadTemplates = async () => {
    setTemplatesState('loading')
    try {
      const payload = await cloudRequest(`/space-templates?locale=${currentLocale}`)
      const list = Array.isArray(payload?.templates) ? payload.templates : []
      setTemplates(list)
      setSelectedTemplateId(list[0]?.id || '')
      setTemplatesState('ready')
      return list
    } catch (error) {
      if (error.status === 401 || error.code === 'AUTH_REQUIRED') handleAuthLost(error.message || t('sessionExpired'))
      setTemplates([])
      setTemplatesState('error')
      setCreateError(spaceErrorText(error, t, 'templateLoadFailed'))
      return null
    }
  }

  const createSpace = async (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (createBusy) return
    const name = createName.trim()
    if (!name) {
      setCreateError(t('requiredName'))
      return
    }
    if (name.length > 120) {
      setCreateError(t('err_INVALID_NAME'))
      return
    }
    if (!spaceLimits || !Number.isFinite(Number(spaceLimits.max_spaces))) {
      setCreateError(t('quotaPreflightFailed'))
      await loadSpaces()
      return
    }
    const maxSpaces = Math.max(0, Number(spaceLimits.max_spaces))
    if (spaces.length >= maxSpaces) {
      setCreateError(t('quotaFull'))
      return
    }
    if (createMode === 'template' && !selectedTemplateId) {
      setCreateError(templatesState === 'error' ? t('templatesFailed') : t('noTemplates'))
      return
    }
    setCreateBusy(true)
    setCreateError('')
    const requestFingerprint = JSON.stringify([
      name,
      createDescription.trim(),
      createMode,
      createMode === 'template' ? selectedTemplateId : '',
    ])
    const previousAttempt = createIdempotencyKeyRef.current
    const idempotencyKey = previousAttempt?.fingerprint === requestFingerprint
      ? previousAttempt.key
      : newIdempotencyKey()
    createIdempotencyKeyRef.current = { key: idempotencyKey, fingerprint: requestFingerprint }
    setLastCreateIdempotencyKey(idempotencyKey)
    try {
      const payload = await cloudRequest('/spaces', {
        method: 'POST',
        headers: { 'idempotency-key': idempotencyKey },
        body: {
          name,
          description: createDescription.trim(),
          ...(createMode === 'template' ? { templateId: selectedTemplateId } : {}),
        },
      })
      const created = isRecord(payload?.space) ? payload.space : payload
      if (!isRecord(created) || typeof created.id !== 'string') throw new Error(t('createFailed'))
      const newSpace = {
        id: created.id,
        slug: typeof created.slug === 'string' ? created.slug : '',
        name: typeof created.name === 'string' ? created.name : name,
        description: typeof created.description === 'string' ? created.description : createDescription.trim(),
        status: typeof created.status === 'string' ? created.status : 'active',
        frozenReason: '',
      }
      setSpaces(current => [newSpace, ...current.filter(item => item.id !== newSpace.id)])
      if (isRecord(payload?.limits)) setSpaceLimits(payload.limits)
      setCreateOpen(false)
      setCreateUncertain(false)
      createIdempotencyKeyRef.current = ''
      setLastCreateIdempotencyKey(null)
      setCreateName('')
      setCreateDescription('')
      setAccountNotice(t('createSuccess'))
      setAccountNoticeIsError(false)
      chooseSpace(newSpace)
      void loadSpaces()
    } catch (error) {
      if (error.status === 401 || error.code === 'AUTH_REQUIRED') handleAuthLost(error.message || t('sessionExpired'))
      else {
        setCreateError(spaceErrorText(error, t))
        const uncertain = error.status === 0
          || Number(error.status) >= 500
          || error.code === 'CONFLICT'
          || error.code === 'UPSTREAM_TIMEOUT'
          || error.code === 'UPSTREAM_UNAVAILABLE'
          || error.retryable === true
        setCreateUncertain(uncertain)
        if (!uncertain) {
          createIdempotencyKeyRef.current = ''
          setLastCreateIdempotencyKey(null)
        }
        if (error.code === 'QUOTA_EXHAUSTED' || error.status === 409) void loadSpaces()
      }
    } finally {
      setCreateBusy(false)
    }
  }

  const submitAuth = async (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (authBusy) return
    const target = email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      setLoginError(t('invalidEmail'))
      return
    }
    if (!password) {
      setLoginError(t('passwordRequired'))
      return
    }
    if (authMode !== 'login') {
      if (!/^\d{6}$/.test(code.trim())) {
        setLoginError(t('codeRequired'))
        return
      }
      if (!isStrongPassword(password)) {
        setLoginError(t('err_WEAK_PASSWORD'))
        return
      }
      if (authMode === 'register' && !legalConsent) {
        setLoginError(t('registerConsentRequired'))
        return
      }
    }
    setAuthBusy(true)
    setLoginError('')
    setAccountNotice('')
    setNotice('')
    try {
      if (authMode === 'register') {
        const status = await cloudRequest('/auth/register', {
          method: 'POST',
          body: { email: target, code: code.trim(), password },
        })
        setPassword('')
        setLegalConsent(false)
        setCode('')
        setCodeCooldown(0)
        setCodeNotice('')
        setDebugCode('')
        setAuth(status)
        setAuthError('')
        setSpacesState('idle')
        await loadSpaces()
      } else if (authMode === 'reset') {
        const result = await cloudRequest('/auth/reset-password', {
          method: 'POST',
          body: { email: target, code: code.trim(), newPassword: password },
        })
        setPassword('')
        setLegalConsent(false)
        setCode('')
        setCodeCooldown(0)
        setCodeNotice('')
        setDebugCode('')
        setAuthMode('login')
        setNotice(t('resetSuccess'))
      } else {
        const status = await cloudRequest('/auth/login', {
          method: 'POST',
          body: { email: target, password },
        })
        setPassword('')
        setAuth(status)
        setAuthError('')
        setSpacesState('idle')
        await loadSpaces()
      }
    } catch (error) {
      setLoginError(authErrorText(
        error,
        t,
        authMode === 'register' ? 'registerFailed' : authMode === 'reset' ? 'resetFailed' : 'loginFailed',
      ))
    } finally {
      setAuthBusy(false)
    }
  }

  const submitToken = async (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (authBusy) return
    const token = tokenInput.trim()
    if (!token) {
      setLoginError(t('accessTokenHint'))
      return
    }
    setAuthBusy(true)
    setLoginError('')
    try {
      const status = await cloudRequest('/auth/token', {
        method: 'POST',
        body: { accessToken: token },
      })
      setTokenInput('')
      setAdvancedOpen(false)
      setAuth(status)
      setAuthError('')
      setSpacesState('idle')
      await loadSpaces()
    } catch (error) {
      setLoginError(authErrorText(error, t, 'loginFailed'))
    } finally {
      setAuthBusy(false)
    }
  }

  const logout = async () => {
    if (authBusy) return
    setMenuOpen(false)
    setAuthBusy(true)
    setLoginError('')
    try {
      await cloudRequest('/auth/logout', { method: 'POST' })
      disposeSdk()
      generationRef.current += 1
      renderedRef.current = ''
      historyRef.current = []
      setAuth({ authenticated: false, user: null })
      setAuthError('')
      setAccountNotice('')
      setAccountNoticeIsError(false)
      setSpaces([])
      setSpaceLimits(null)
      setSpaceNotice(null)
      setSpacesState('idle')
      setSpacesError('')
      setSelectedId('')
      setAuthMode('login')
      setPassword('')
      setLegalConsent(false)
      setCode('')
      setCodeCooldown(0)
      setCodeNotice('')
      setDebugCode('')
      setNotice('')
      setRoute(ENTRY_ROUTE)
      setRouteQuery({})
      setPageState('idle')
      setPageError('')
      setPageMissing(false)
      setPageEmpty(false)
      setBanner('')
      clearTabSelection(sessionId, tab?.id)
    } catch (error) {
      setAccountNotice(error.message || t('logoutFailed'))
      setAccountNoticeIsError(true)
    } finally {
      setAuthBusy(false)
    }
  }

  const closeCreateDialog = () => {
    if (createBusy || createUncertain) return
    setCreateOpen(false)
    setCreateError('')
    createIdempotencyKeyRef.current = ''
    setLastCreateIdempotencyKey(null)
  }

  const chooseSpace = (space) => {
    if (!space || authBusy) return
    if (!confirmDiscard(sdkRef.current, t('draftDiscard'))) return
    disposeSdk()
    setDraftNote(false)
    historyRef.current = []
    renderedRef.current = ''
    setRoute(ENTRY_ROUTE)
    setRouteQuery({})
    setPageState('idle')
    setPageError('')
    setPageMissing(false)
    setPageEmpty(false)
    setBanner('')
    setSelectedId(space.id)
    rememberTabSelection(sessionId, tab?.id, space)
  }

  const backToChooser = () => {
    if (!confirmDiscard(sdkRef.current, t('draftDiscard'))) return
    disposeSdk()
    setDraftNote(false)
    historyRef.current = []
    renderedRef.current = ''
    setSelectedId('')
    setRoute(ENTRY_ROUTE)
    setRouteQuery({})
    setPageState('idle')
    setPageError('')
    setPageMissing(false)
    setPageEmpty(false)
    setBanner('')
  }

  const renderPage = async (spaceId, targetRoute, targetQuery) => {
    const host = hostRef.current
    if (!host || !spaceId) return
    const pageStartedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
    let pageRequests = 0
    // An explicit refresh/retry starts from an empty cache.
    if (reloadNonce !== lastReloadNonceRef.current) {
      lastReloadNonceRef.current = reloadNonce
      for (const key of [...pagesRef.current.keys()]) destroyPage(key)
      pagesRef.current.clear()
      activePageRef.current = ''
    }
    // Only a *loading* page is cancelled; a finished page is retained.
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    sdkRef.current = null
    const pageKey = `${spaceId}|${targetRoute}|${JSON.stringify(targetQuery || {})}`
    const cachedPage = pagesRef.current.get(pageKey)
    if (cachedPage) {
      const previous = activePageRef.current ? pagesRef.current.get(activePageRef.current) : null
      if (previous && previous !== cachedPage) previous.container.hidden = true
      if (cachedPage.container.parentNode !== host) host.appendChild(cachedPage.container)
      cachedPage.container.hidden = false
      cachedPage.lastUsed = Date.now()
      activePageRef.current = pageKey
      sdkRef.current = cachedPage.sdk
      dataVersionRef.current = cachedPage.dataVersion
      setPageError('')
      setPageMissing(false)
      setPageEmpty(false)
      setBanner('')
      setPageState('ready')
      setContentRendered(true)
      setDraftNote(false)
      const pageEndedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
      metricsRecordPage({
        route: targetRoute,
        requests: 0,
        ms: Math.round(pageEndedAt - pageStartedAt),
        at: Date.now(),
        cached: true,
      })
      if (metricsEnabled()) void loadMetrics()
      return
    }
    const previous = activePageRef.current ? pagesRef.current.get(activePageRef.current) : null
    if (previous) previous.container.hidden = true
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal
    generationRef.current += 1
    // A retained page keeps its own closures. `generation` cannot identify the
    // active page after another page mounts, so gate on the active page key.
    activePageRef.current = pageKey
    const isCurrent = () => activePageRef.current === pageKey

    setContentRendered(false)
    setPageState('loading')
    setPageError('')
    setPageMissing(false)
    setPageEmpty(false)
    setBanner('')
    const pageContainer = document.createElement('div')
    pageContainer.className = 'mcl-cloud-page'
    host.appendChild(pageContainer)

    try {
      pageRequests += 1
      const start = await cloudRequest(
        `/spaces/${encodeURIComponent(spaceId)}/runtime/start?route=${encodeURIComponent(targetRoute)}`,
        { signal },
      )
      if (!isCurrent()) return
      if (!isRecord(start)) throw new Error(t('pageError'))
      const settings = isRecord(start.runtime) ? start.runtime : {}
      const dataVersion = Number(start.data_version ?? 0)
      let artifact = null
      if (targetRoute === ENTRY_ROUTE && isRecord(start.entry_page) && isRecord(start.entry_page.ir)) {
        artifact = start.entry_page
      } else if (isRecord(start.page) && isRecord(start.page.ir)) {
        // T4: the Host hands back the requested route with `runtime/start`
        // (served from its artifact cache when the tree etag still matches),
        // so opening a sub-page costs one request instead of two.
        artifact = start.page
      } else if (start.page_missing === true) {
        setPageMissing(true)
        setPageState('ready')
        return
      } else {
        pageRequests += 1
        try {
          artifact = await cloudRequest(
            `/spaces/${encodeURIComponent(spaceId)}/runtime/page?route=${encodeURIComponent(targetRoute)}`,
            { signal },
          )
        } catch (error) {
          if (isCurrent() && targetRoute !== ENTRY_ROUTE && (error.status === 404 || error.code === 'PAGE_NOT_FOUND')) {
            setPageMissing(true)
            setPageState('ready')
            return
          }
          throw error
        }
      }
      if (!isCurrent()) return
      if (!isRecord(artifact) || !isRecord(artifact.ir)) {
        setPageMissing(true)
        setPageState('ready')
        return
      }

      // The seeded scaffold is not content the owner wrote: show the panel's
      // empty state instead of mounting it (and skip its missing `init`).
      if (targetRoute === ENTRY_ROUTE && isBlankSpacePage(artifact)) {
        try { pageContainer.remove() } catch {}
        pagesRef.current.delete(pageKey)
        if (!isCurrent()) return
        if (abortRef.current === controller) abortRef.current = null
        setPageEmpty(true)
        setDraftNote(false)
        setBanner('')
        setPageState('ready')
        setContentRendered(true)
        const blankEndedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
        metricsRecordPage({
          route: targetRoute,
          requests: pageRequests,
          ms: Math.round(blankEndedAt - pageStartedAt),
          at: Date.now(),
          cached: false,
        })
        if (metricsEnabled()) void loadMetrics()
        return
      }

      dataVersionRef.current = dataVersion
      let shadowState = isRecord(artifact.initial_state) ? { ...artifact.initial_state } : {}
      const scriptMethods = new Set(
        Array.isArray(artifact.script_methods)
          ? artifact.script_methods.filter(item => typeof item === 'string')
          : [],
      )

      const ownership = isRecord(artifact.state_ownership) ? artifact.state_ownership : {}
      // Live renderer state is authoritative; `shadowState` is only a mirror
      // for artifacts without the ownership analysis.
      const liveSyncState = () => {
        const liveSdk = sdkRef.current
        if (!liveSdk || typeof liveSdk.getSyncState !== 'function') return null
        try {
          const state = liveSdk.getSyncState()
          return isRecord(state) ? state : null
        } catch {
          return null
        }
      }
      const livePageState = () => {
        const liveSdk = sdkRef.current
        if (!liveSdk || typeof liveSdk.getPageState !== 'function') return null
        try {
          const state = liveSdk.getPageState()
          return isRecord(state) ? state : null
        } catch {
          return null
        }
      }

      // One builder for every Space runtime invoke. The initiating DSH
      // session id belongs to the invoke contract, not to each call site: a
      // `trigger_agent_session` inside the called method must create its Agent
      // session in the workspace the user triggered from. The local-execution
      // bridge below was added later without the field and every dispatch fired
      // from the panel landed in the Host default directory — keep this path
      // literal here and nowhere else.
      const runtimeInvoke = (request) => cloudRequest(
        `/spaces/${encodeURIComponent(spaceId)}/runtime/invoke`,
        {
          method: 'POST',
          signal,
          headers: request.headers ?? {},
          measure: request.measure,
          body: {
            ...request.body,
            // Opaque initiating DSH session id; never a credential or an
            // authorization input, only workspace inheritance.
            initiator_session_id: typeof sessionId === 'string' ? sessionId : '',
          },
        },
      )

      const invoke = async (request) => {
        const rawName = String(request?.methodName || '').trim()
        // The renderer runs `init` through this bridge. A page that simply has
        // no `init` is not an error the owner should see.
        const isPageInit = rawName === 'init' || request?.componentId === '__page_init__'
        if (!rawName) {
          return {
            isSuccess: false,
            structuredError: { code: 'METHOD_NOT_FOUND', message: 'No method name was supplied.' },
            fallbackActionList: [],
          }
        }
        const method = resolveRuntimeMethodName(rawName, scriptMethods)
        const headers = {}
        if (request?.originatedFromUserGesture === true) headers['idempotency-key'] = newIdempotencyKey()
        // T2: upload only the roots the cloud may see, and only the component
        // fields the compiled IR cannot reconstruct.
        const sentState = liveSyncState() || filterHostVisibleState(shadowState, ownership)
        const componentContext = compactComponentContext(request?.componentContextMap)
        const measure = {}
        try {
          const response = await runtimeInvoke({
            headers,
            measure,
            body: {
              method,
              args: isRecord(request.inputParameters) ? request.inputParameters : {},
              route: targetRoute,
              state: sentState,
              ...(Object.keys(componentContext).length > 0
                ? { component_context_map: componentContext }
                : {}),
              ...(typeof request?.componentId === 'string' && request.componentId
                ? { current_component_id: request.componentId }
                : {}),
            },
          })
          if (signal.aborted) {
            return {
              isSuccess: false,
              structuredError: { code: 'PAGE_SUPERSEDED', message: 'This page is no longer mounted.' },
              fallbackActionList: [],
            }
          }
          const merged = {
            ...(isRecord(response.state_patch) ? response.state_patch : {}),
            ...(isRecord(response.space_data_patch) ? response.space_data_patch : {}),
          }
          const removed = [
            ...(Array.isArray(response.state_removed_keys) ? response.state_removed_keys : []),
            ...(Array.isArray(response.removed_roots) ? response.removed_roots : []),
          ].filter(item => typeof item === 'string')
          // §6.2: a `shared` root written locally while this call was in flight
          // is newer than the response.
          const reconciled = reconcileSharedWriteBack(
            merged,
            removed,
            ownership,
            sentState,
            liveSyncState() || sentState,
          )
          const patch = reconciled.patch
          const removedKeys = reconciled.removedKeys
          shadowState = mergeLocalSharedPatch(
            { ...shadowState, ...patch },
            {},
            removedKeys,
            ownership,
          )
          for (const key of removed) delete shadowState[key]
          if (typeof response.data_version === 'number') dataVersionRef.current = response.data_version
          metricsRecordInvoke({
            method,
            route: targetRoute,
            bytesUp: measure.bytesUp || 0,
            bytesDown: measure.bytesDown || 0,
            ms: Math.round(measure.ms || 0),
            local: false,
            at: Date.now(),
          })
          setBanner('')
          return {
            isSuccess: true,
            returnData: patch,
            statePatch: patch,
            stateRemovedKeys: removedKeys,
            dataVersion: dataVersionRef.current,
            methodReturnData: response.method_return_data,
            clientActionList: Array.isArray(response.client_actions) ? response.client_actions : [],
            fallbackActionList: [],
          }
        } catch (error) {
          if (signal.aborted) {
            return {
              isSuccess: false,
              structuredError: { code: 'PAGE_SUPERSEDED', message: 'This page is no longer mounted.' },
              fallbackActionList: [],
            }
          }
          if (error.status === 401 || error.code === 'AUTH_REQUIRED') {
            handleAuthLost(error.message || t('sessionExpired'))
          } else if (!(isPageInit && error.code === 'METHOD_NOT_FOUND')) {
            setBanner(`${t('invokeFailed')}: ${error.message || error.code || t('pageError')}`)
          }
          return {
            isSuccess: false,
            structuredError: {
              code: error.code || 'REQUEST_FAILED',
              message: error.message || error.code || t('invokeFailed'),
              isRetryable: error.retryable === true,
            },
            fallbackActionList: [],
          }
        }
      }

      const navigate = (target) => {
        if (!target || !isCurrent()) return
        if (target.back === true) {
          const previous = historyRef.current.pop()
          if (previous) {
            renderedRef.current = ''
            setRoute(previous.route)
            setRouteQuery(previous.query)
          }
          return
        }
        const targetPath = typeof target.path === 'string' ? target.path : ENTRY_ROUTE
        const next = resolvePageTarget(targetRoute, targetPath)
        if (next === null) return
        // The outgoing page is retained, so its drafts survive; say so once
        // instead of silently appearing to discard them.
        if (pageHasDrafts(sdkRef.current)) setDraftNote(true)
        if (target.replace !== true) historyRef.current.push({ route: targetRoute, query: targetQuery })
        const nextQuery = splitRoute(targetPath).query
        renderedRef.current = ''
        setRoute(next)
        setRouteQuery(target.query && isRecord(target.query) ? { ...target.query } : nextQuery)
      }

      if (typeof BrowserRenderSDK !== 'function') throw new Error(t('renderUnavailable'))
      // Capability, not just a config guess: a Host can disable uploads and
      // the component then renders its normal "unavailable" state.
      const fileUploadEnabled = await fetchFileUploadCapability()
      // A page method whose only remote work is `mcs.*` runs in the panel; the
      // call is forwarded alone (no page state) and the method replays with the
      // result. Same contract as the web runtime's `mcsBridge`.
      const mcsBridge = async ({ method: bridgeMethod, args, kwargs }) => {
        const measure = {}
        try {
          const response = await runtimeInvoke({
            measure,
            body: {
              method: bridgeMethod,
              args: {
                __mclPositional: Array.isArray(args) ? args : [],
                ...(isRecord(kwargs) ? kwargs : {}),
              },
              route: targetRoute,
              state: {},
            },
          })
          metricsRecordInvoke({
            method: bridgeMethod,
            route: targetRoute,
            bytesUp: measure.bytesUp || 0,
            bytesDown: measure.bytesDown || 0,
            ms: Math.round(measure.ms || 0),
            local: true,
            bridged: true,
            at: Date.now(),
          })
          return {
            returnData: response.method_return_data,
            spaceData: isRecord(response.space_data_patch) ? response.space_data_patch : undefined,
          }
        } catch (error) {
          metricsRecordInvoke({
            method: bridgeMethod,
            route: targetRoute,
            bytesUp: measure.bytesUp || 0,
            bytesDown: measure.bytesDown || 0,
            ms: Math.round(measure.ms || 0),
            local: false,
            bridged: true,
            error: error.code || 'MCS_BRIDGE_FAILED',
            at: Date.now(),
          })
          return {
            error: {
              code: error.code || 'MCS_BRIDGE_FAILED',
              message: error.message || String(error),
            },
          }
        }
      }
      const sdk = new BrowserRenderSDK({
        spaceId,
        contractVersion: settings.contract_version || start.contract_version || '2.0.0',
        compatibilityProfileName: 'mesocosm-web',
        eventDispatch: settings.event_dispatch === 'nearest' ? 'nearest' : 'bubble',
        enableLocalExpressionEvaluation: true,
        enableFallbackSnapshot: true,
        viewIdentityKeys: ['view_mode'],
        enableStatePatches: true,
        localExecution: settings.local_execution === 'off' ? 'off' : 'auto',
        // Event arguments stay the render scope: the state roots already travel
        // as `state`, so a click on a task card no longer re-uploads `columns`.
        eventArguments: 'scope',
        bridgeExecution: true,
        mcsBridge,
        // A local view method mutates `shared` roots without a round trip; the
        // stateless cloud needs those values on the next invoke.
        onLocalStatePatch: event => {
          shadowState = mergeLocalSharedPatch(
            shadowState,
            event?.patch,
            event?.removedKeys,
            ownership,
          )
        },
        autoSkeleton: true,
        initialDataVersion: dataVersion,
        initialRoutePath: targetRoute,
        initialRouteQuery: targetQuery,
        renderAdapterType: CLOUD_PAGE_RENDER_ADAPTER,
        renderHostConfig: {
          hostType: CLOUD_PAGE_RENDER_ADAPTER,
          scrollOwner: 'host-document',
          backgroundColor: 'transparent',
        },
        navigationAdapter: { navigate },
        serviceBridgeAdapter: { call: request => invoke(request) },
        fileUploadAdapter: fileUploadEnabled
          ? { upload: request => uploadSpaceFile(spaceId, request.file, request.maxFileSize) }
          : undefined,
        // The upload gate also requires a snapshot id. Hosted Spaces have no
        // local runtime snapshot, so the tree etag is a stable stand-in.
        runtimeSnapshotId: fileUploadEnabled
          ? (artifact.tree_etag || `cloud:${spaceId}`)
          : undefined,
        onFirstRender: () => {
          if (isCurrent()) setContentRendered(true)
        },
      })
      sdkRef.current = sdk

      await sdk.loadSource({
        mclSourceText: JSON.stringify(artifact.ir ?? {}),
        initialStateData: shadowState,
        pageNamespace: artifact.page_namespace,
        styleText: artifact.style_text || '',
        pollManifests: Array.isArray(artifact.poll_manifests) ? artifact.poll_manifests : [],
        serverDataKeys: [],
        initialDataVersion: dataVersion,
        flowIrVersion: artifact.flow_ir_version,
        localMethods: artifact.local_methods,
        stateOwnership: artifact.state_ownership,
        methodInputs: artifact.method_inputs,
      })
      if (!isCurrent()) return
      await sdk.mountToContainer(pageContainer)
      if (!isCurrent()) return
      // Idempotent fallback: a page whose first paint never emitted
      // onFirstRender must not leave the loading overlay covering content.
      setContentRendered(true)
      try { sdk.setRoute(targetRoute, isRecord(targetQuery) ? targetQuery : {}) } catch {}
      setPageState('ready')
      let initError = null
      // Do not ask the runtime for an `init` the page does not declare: the
      // hosted executor would answer METHOD_NOT_FOUND for a perfectly valid
      // static page. Older artifacts with no method list still get the call.
      if (!Array.isArray(artifact.script_methods) || scriptMethods.has('init')) {
        try {
          const result = await sdk.triggerAction({ componentId: '__page_init__', eventName: 'init' })
          if (result && result._error && isRecord(result._error)) initError = result._error
        } catch (error) {
          initError = { code: 'RUNTIME_ERROR', message: error instanceof Error ? error.message : String(error) }
        }
      }
      if (!isCurrent()) return
      if (initError && initError.code !== 'METHOD_NOT_FOUND') {
        setBanner(`${t('initFailed')}${initError.message ? `: ${initError.message}` : ''}`)
      }
      const pageEndedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
      metricsRecordPage({
        route: targetRoute,
        requests: pageRequests,
        ms: Math.round(pageEndedAt - pageStartedAt),
        at: Date.now(),
        cached: false,
      })
      if (metricsEnabled()) void loadMetrics()
      // Retain the mounted page: a return visit is a DOM move, not a rebuild.
      pagesRef.current.set(pageKey, {
        container: pageContainer,
        sdk,
        controller,
        dataVersion: dataVersionRef.current,
        shadowState,
        spaceId,
        route: targetRoute,
        query: targetQuery,
        lastUsed: Date.now(),
      })
      activePageRef.current = pageKey
      if (abortRef.current === controller) abortRef.current = null
      evictPages(pageKey)
    } catch (error) {
      if (!isCurrent() || signal.aborted) return
      if (error && (error.status === 401 || error.code === 'AUTH_REQUIRED')) {
        handleAuthLost(error.message || t('sessionExpired'))
        return
      }
      try { pageContainer.remove() } catch {}
      setPageState('error')
      setPageError((error && error.message) || t('pageError'))
    }
  }

  React.useEffect(() => {
    if (!tab?.visible) return
    if (!auth?.authenticated) return
    if (!selectedId) return
    if (hostRef.current === null) return
    const key = `${selectedId}|${route}|${JSON.stringify(routeQuery)}|${reloadNonce}`
    if (renderedRef.current === key) return
    renderedRef.current = key
    void renderPage(selectedId, route, routeQuery)
    // renderPage is intentionally read from the current render; the key above
    // is the identity of one page mount.
    // `spacesState` is part of the dependency set on purpose: after a reload the
    // remembered Space id is restored before the list arrives, so without it the
    // effect runs once while the host element is still unmounted and never again.
  }, [tab?.visible, auth?.authenticated, selectedId, route, routeQuery, reloadNonce, spacesState])

  React.useEffect(() => {
    if (spacesState !== 'ready' || !selectedId) return
    if (spaces.some(space => space.id === selectedId)) return
    disposeSdk()
    historyRef.current = []
    renderedRef.current = ''
    setSelectedId('')
    setRoute(ENTRY_ROUTE)
    setRouteQuery({})
    setPageState('idle')
    setPageError('')
    setPageMissing(false)
    setPageEmpty(false)
    setBanner('')
  }, [spaces, spacesState, selectedId, disposeSdk])

  const refresh = async () => {
    if (refreshing) return
    if (!confirmDiscard(sdkRef.current, t('draftDiscard'))) return
    setRefreshing(true)
    try {
      if (!auth?.authenticated) {
        await loadAuth()
        return
      }
      const list = await loadSpaces()
      if (list === null) return
      if (selectedId) {
        if (list.some(space => space.id === selectedId)) setReloadNonce(value => value + 1)
        else backToChooser()
      }
    } finally {
      setRefreshing(false)
    }
  }

  const selectSpaceFromList = space => chooseSpace(space)
  const selectedSpace = spaces.find(space => space.id === selectedId)
  const configuredWebOrigin = (auth?.webOrigin || DEFAULT_WEB_ORIGIN).replace(/\/+$/, '')
  let webOrigin = DEFAULT_WEB_ORIGIN
  try {
    const target = new URL(configuredWebOrigin)
    if (target.origin === configuredWebOrigin && (target.protocol === 'https:' || target.hostname === 'localhost' || target.hostname === '127.0.0.1')) {
      webOrigin = target.origin
    }
  } catch {
    webOrigin = DEFAULT_WEB_ORIGIN
  }
  const deepLink = selectedSpace
    ? `${webOrigin}/spaces/${encodeURIComponent(selectedSpace.id)}`
    : webOrigin
  const displayName = spaceLabel(selectedSpace)
  const agentState = !auth?.authenticated
    ? null
    : agentStatus === null
      ? (agentError ? 'offline' : 'connecting')
      : (agentStatus.online ? 'online' : 'offline')
  const agentStateLabel = agentState === 'online'
    ? t('agentOnline')
    : agentState === 'offline'
      ? t('agentOffline')
      : agentState === 'connecting'
        ? t('agentConnecting')
        : ''
  const agentDetailsLabel = `${agentStateLabel} · ${t('agentDetails')}`
  const agentStatusButton = agentState
    ? h('span', { className: 'mcl-cloud-status-wrap', ref: agentStatusRef },
        h('button', {
          type: 'button',
          className: 'mcl-cloud-status-button',
          'data-state': agentState,
          'aria-label': agentDetailsLabel,
          'aria-expanded': agentDetailsOpen ? 'true' : 'false',
          'aria-controls': AGENT_DETAILS_ID,
          title: agentDetailsLabel,
          onClick: () => setAgentDetailsOpen(open => !open),
        }, h(AgentStatusIcon, { state: agentState })))
    : null

  /* ---------------- header ---------------- */
  const header = h('div', { className: 'mcl-cloud-header' },
    h('div', { className: 'mcl-cloud-heading' },
      h('span', { className: 'mcl-cloud-badge', title: 'Mesocosm', 'aria-label': 'Mesocosm' },
        h(MesocosmMark)),
      h('span', { className: 'mcl-cloud-title', title: displayName || t('title') },
        displayName || t('title')),
      agentStatusButton,
      selectedSpace
        ? h('a', {
            className: 'mcl-cloud-title-link',
            href: deepLink,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: t('openInMesocosmTitle'),
            'aria-label': t('openInMesocosmTitle'),
          }, h(ExternalLinkIcon))
        : null),
    h('div', { className: 'mcl-cloud-actions' },
      auth?.authenticated
        ? h('button', {
            type: 'button',
            className: 'mcl-cloud-icon-button',
            onClick: refresh,
            disabled: refreshing,
            'data-busy': refreshing ? 'true' : 'false',
            'aria-label': refreshing ? t('refreshing') : t('refresh'),
            title: t('refresh'),
          }, h(RefreshIcon))
        : null,
      auth?.authenticated
        ? h('div', { className: 'mcl-cloud-menu-wrap', ref: menuRef },
            h('button', {
              type: 'button',
              className: 'mcl-cloud-icon-button',
              onClick: () => setMenuOpen(open => !open),
              'aria-haspopup': 'menu',
              'aria-expanded': menuOpen ? 'true' : 'false',
              'aria-label': t('moreActions'),
              title: t('moreActions'),
            }, h(MoreIcon)),
            menuOpen
              ? h('div', { className: 'mcl-cloud-menu', role: 'menu' },
                  h('button', {
                    type: 'button',
                    className: 'mcl-cloud-menu-item',
                    role: 'menuitem',
                    disabled: authBusy,
                    onClick: () => { void logout() },
                  }, authBusy ? t('signingOut') : t('logout')),
                  h('button', {
                    type: 'button',
                    className: 'mcl-cloud-menu-item',
                    role: 'menuitem',
                    'aria-pressed': metricsOpen ? 'true' : 'false',
                    onClick: () => {
                      const next = !metricsOpen
                      setMetricsOpen(next)
                      setMetricsEnabled(next)
                      if (next) void loadMetrics()
                    },
                  }, metricsOpen ? t('metricsHide') : t('metricsShow')))
              : null)
        : null))

  /* ---------------- unauthenticated ---------------- */
  const authTitle = authMode === 'login' ? t('loginTitle') : authMode === 'register' ? t('registerTitle') : t('resetTitle')
  const authSubtitle = authMode === 'login' ? t('authSubLogin') : authMode === 'register' ? t('authSubRegister') : t('authSubReset')
  const passwordLabel = authMode === 'login' ? t('password') : t('newPassword')
  const submitLabel = authBusy
    ? (authMode === 'login' ? t('signingIn') : authMode === 'register' ? t('registering') : t('resetting'))
    : (authMode === 'login' ? t('signIn') : authMode === 'register' ? t('register') : t('resetPassword'))
  const loginView = h('div', { className: 'mcl-cloud-login' },
    authMode === 'reset'
      ? h('div', { className: 'mcl-cloud-auth-back' },
          h('button', {
            type: 'button',
            className: 'mcl-cloud-link-button',
            onClick: () => switchAuthMode('login'),
          }, `← ${t('loginLink')}`))
      : authMode === 'register'
        ? h('div', { className: 'mcl-cloud-auth-back' },
            h('button', {
              type: 'button',
              className: 'mcl-cloud-link-button',
              onClick: () => switchAuthMode('login'),
            }, `← ${t('loginLink')}`))
      : h('div', { className: 'mcl-cloud-auth-eyebrow' }, t('authEyebrow')),
    h('div', { className: 'mcl-cloud-login-title' }, authTitle),
    h('div', { className: 'mcl-cloud-auth-subtitle' }, authSubtitle),
    h('div', { className: 'mcl-cloud-hint' }, t('loginHint')),
    authError ? h('div', { className: 'mcl-cloud-error', role: 'alert' }, authError) : null,
    loginError ? h('div', { className: 'mcl-cloud-error', role: 'alert' }, loginError) : null,
    notice ? h('div', { className: 'mcl-cloud-notice', role: 'status' }, notice) : null,
    h('form', { className: 'mcl-cloud-form', onSubmit: submitAuth },
      h('label', { className: 'mcl-cloud-field' },
        h('span', { className: 'mcl-cloud-label' }, t('email')),
        h('input', {
          type: 'email',
          className: 'mcl-cloud-input',
          value: email,
          autoComplete: 'username',
          spellCheck: false,
          required: true,
          disabled: authBusy || sendingCode,
          onChange: event => { setEmail(event.target.value); setLoginError(''); setCodeNotice(''); setDebugCode(''); setCode('') },
        })),
      authMode === 'login'
        ? null
        : h('label', { className: 'mcl-cloud-field' },
            h('span', { className: 'mcl-cloud-label' }, t('verificationCode')),
            h('span', { className: 'mcl-cloud-code-row' },
              h('input', {
                type: 'text',
                className: 'mcl-cloud-input',
                value: code,
                inputMode: 'numeric',
                autoComplete: 'one-time-code',
                maxLength: 6,
                required: true,
                disabled: authBusy || sendingCode,
                onChange: event => setCode(event.target.value.replace(/[^0-9]/g, '').slice(0, 6)),
              }),
              h('button', {
                type: 'button',
                className: 'mcl-cloud-button',
                disabled: authBusy || sendingCode || codeCooldown > 0,
                onClick: requestCode,
              }, sendingCode
                ? t('sendingCode')
                : codeCooldown > 0
                  ? t('resendIn').replace('{n}', String(codeCooldown))
                  : t('sendCode')))),
      h('label', { className: 'mcl-cloud-field' },
        h('span', { className: 'mcl-cloud-label' }, passwordLabel),
        h('input', {
          type: 'password',
          className: 'mcl-cloud-input',
          value: password,
          autoComplete: authMode === 'login' ? 'current-password' : 'new-password',
          minLength: authMode === 'login' ? undefined : 8,
          required: true,
          disabled: authBusy,
          onChange: event => setPassword(event.target.value),
        })),
      authMode === 'login' ? null : h('div', { className: 'mcl-cloud-hint mcl-cloud-hint-soft' }, t('passwordRule')),
      authMode === 'register'
        ? h('label', { className: 'mcl-cloud-consent' },
            h('input', {
              type: 'checkbox',
              checked: legalConsent,
              disabled: authBusy,
              onChange: event => setLegalConsent(event.target.checked),
            }),
            h('span', null,
              t('consentLead'), ' ',
              h('a', { href: `${webOrigin}${currentLocale === 'zh-CN' ? '/zh' : ''}/legal/terms`, target: '_blank', rel: 'noopener noreferrer' }, t('termsLabel')), ' ',
              t('consentJoiner'), ' ',
              h('a', { href: `${webOrigin}${currentLocale === 'zh-CN' ? '/zh' : ''}/legal/privacy`, target: '_blank', rel: 'noopener noreferrer' }, t('privacyLabel'))))
        : null,
      codeNotice ? h('div', { className: 'mcl-cloud-hint mcl-cloud-hint-soft', role: 'status' }, codeNotice) : null,
      debugCode
        ? h('div', { className: 'mcl-cloud-debug', role: 'status' },
            h('span', null, `${t('debugCodeLabel')}: ${debugCode}`),
            h('button', {
              type: 'button',
              className: 'mcl-cloud-link-button',
              onClick: () => setCode(debugCode),
            }, t('useDebugCode')))
        : null,
      h('button', {
        type: 'submit',
        className: 'mcl-cloud-button mcl-cloud-primary',
        disabled: authBusy,
      }, submitLabel)),
    authMode === 'login'
      ? h('div', { className: 'mcl-cloud-links' },
          h('button', {
            type: 'button',
            className: 'mcl-cloud-link-button',
            onClick: () => switchAuthMode('reset'),
          }, t('forgotPassword')),
          h('span', { className: 'mcl-cloud-auth-register' },
            h('span', { className: 'mcl-cloud-hint' }, t('modeRegister')),
            h('button', {
              type: 'button',
              className: 'mcl-cloud-link-button',
              disabled: authBusy,
              onClick: () => switchAuthMode('register'),
            }, t('register'))))
      : null,
    authMode === 'login' ? h('div', { className: 'mcl-cloud-hint mcl-cloud-hint-soft' }, t('loginOAuthPending')) : null,
    authMode === 'login'
      ? h(React.Fragment, null,
          h('button', {
            type: 'button',
            className: 'mcl-cloud-link-button',
            'aria-expanded': advancedOpen ? 'true' : 'false',
            onClick: () => setAdvancedOpen(open => !open),
          }, advancedOpen ? t('hideAdvanced') : t('advanced')),
          advancedOpen
            ? h('form', { className: 'mcl-cloud-form', onSubmit: submitToken },
                h('label', { className: 'mcl-cloud-field' },
                  h('span', { className: 'mcl-cloud-label' }, t('accessToken')),
                  h('input', {
                    type: 'password',
                    className: 'mcl-cloud-input',
                    value: tokenInput,
                    autoComplete: 'off',
                    spellCheck: false,
                    disabled: authBusy,
                    onChange: event => setTokenInput(event.target.value),
                  })),
                h('div', { className: 'mcl-cloud-hint' }, t('accessTokenHint')),
                h('button', {
                  type: 'submit',
                  className: 'mcl-cloud-button',
                  disabled: authBusy,
                }, authBusy ? t('usingToken') : t('useToken')))
            : null)
      : null)

  /* ---------------- chooser ---------------- */
  const maxSpaces = Number(spaceLimits?.max_spaces)
  const spaceLimitKnown = Number.isFinite(maxSpaces) && maxSpaces >= 0
  const atSpaceLimit = spaceLimitKnown && spaces.length >= maxSpaces
  const showUpgradeEntry = shouldShowUpgradeEntry(spaceLimits, spaces.length)
  const entitlementTier = spaceLimits?.tier_label
    || (spaceLimits?.tier === 'plus' ? t('tierPlus') : spaceLimits?.tier === 'max' ? t('tierMax') : t('tierFree'))
  const usedBytes = Number(spaceLimits?.storage_bytes ?? spaceLimits?.used_storage_bytes ?? 0)
    || spaces.reduce((total, space) => total + Number(space.storageBytes || 0) + Number(space.dataBytes || 0), 0)
  const maxBytes = Number(spaceLimits?.max_storage_bytes ?? 0)
  const entitlementSummary = spaceLimitKnown
    ? `${entitlementTier} · ${t('spacesUsed')}: ${spaces.length}/${maxSpaces}${maxBytes > 0 ? ` · ${formatBytes(usedBytes)} / ${formatBytes(maxBytes)}` : ''}`
    : t('quotaPreflightFailed')
  const openPricing = () => {
    const prefix = currentLocale === 'zh-CN' ? '/zh' : ''
    const url = `${webOrigin}${prefix}/pricing?cycle=1`
    try {
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {}
  }
  const entitlementCard = h('div', { className: 'mcl-cloud-entitlement' },
    h('div', { className: 'mcl-cloud-entitlement-copy' },
      h('span', { className: 'mcl-cloud-entitlement-label' }, t('entitlement')),
      h('span', { className: 'mcl-cloud-entitlement-summary' }, entitlementSummary)),
    showUpgradeEntry
      ? h('button', {
          type: 'button',
          className: 'mcl-cloud-link-button mcl-cloud-upgrade-link',
          onClick: openPricing,
        }, t('upgradeService'))
      : null)
  const selectedTemplate = templates.find(item => item.id === selectedTemplateId) || null
  const templateCountLabel = templates.length > 0 ? t('templateCount').replace('{n}', String(templates.length)) : ''

  const selectTemplate = (templateId) => {
    setSelectedTemplateId(templateId)
    setCreateError('')
    closeTemplatePicker(true)
    if (!createUncertain && lastCreateIdempotencyKey) {
      createIdempotencyKeyRef.current = ''
      setLastCreateIdempotencyKey(null)
    }
  }

  const onTemplateTriggerKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (templates.length > 0 && !createBusy && !createUncertain) setTemplatePickerOpen(true)
    } else if (event.key === 'Escape' && templatePickerOpen) {
      event.preventDefault()
      event.stopPropagation()
      closeTemplatePicker(false)
    }
  }

  const onTemplateOptionKeyDown = (event) => {
    const list = templateListRef.current
    const options = list ? [...list.querySelectorAll('[role="option"]')] : []
    if (options.length === 0) return
    const current = options.indexOf(event.currentTarget)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const step = event.key === 'ArrowDown' ? 1 : -1
      options[(current + step + options.length) % options.length]?.focus()
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      options[event.key === 'Home' ? 0 : options.length - 1]?.focus()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeTemplatePicker(true)
    } else if (event.key === 'Tab') {
      setTemplatePickerOpen(false)
    }
  }

  const templateThumb = template => h('span', { className: 'mcl-cloud-template-thumb', 'aria-hidden': 'true' },
    h('span', { className: 'mcl-cloud-template-thumb-letter' }, templateLetter(template.name)),
    typeof template.previewUrl === 'string' && template.previewUrl
      ? h('img', {
          className: 'mcl-cloud-template-thumb-image',
          src: template.previewUrl,
          alt: '',
          loading: 'lazy',
          decoding: 'async',
          referrerPolicy: 'no-referrer',
          onError: event => { event.currentTarget.style.visibility = 'hidden' },
        })
      : null)

  const templateCopy = template => h('span', { className: 'mcl-cloud-template-copy' },
    h('span', { className: 'mcl-cloud-template-name' }, template.name),
    h('span', { className: 'mcl-cloud-template-desc' },
      template.description ? template.description : t('noTemplateDescription')))

  const templateField = createMode === 'template'
    ? h('div', { className: 'mcl-cloud-field mcl-cloud-template-field' },
        h('div', { className: 'mcl-cloud-field-head' },
          h('label', { className: 'mcl-cloud-label', htmlFor: 'mcl-cloud-template-select' }, t('selectTemplate')),
          templatesState === 'ready' && templates.length > 0
            ? h('span', { className: 'mcl-cloud-field-meta' }, templateCountLabel)
            : null),
        templatesState === 'loading'
          ? h('div', { className: 'mcl-cloud-template-skeleton', role: 'status', 'aria-label': t('loadingTemplates') },
              [0, 1, 2].map(index => h('div', { key: index, className: 'mcl-cloud-template-skeleton-row', 'aria-hidden': 'true' },
                h('span', { className: 'mcl-cloud-template-skeleton-thumb' }),
                h('span', { className: 'mcl-cloud-template-skeleton-lines' },
                  h('span', null),
                  h('span', null)))))
          : templatesState === 'error'
            ? h('div', { className: 'mcl-cloud-create-inline-error', role: 'alert' },
                h('span', null, createError || t('templatesFailed')),
                h('button', {
                  type: 'button',
                  className: 'mcl-cloud-link-button',
                  onClick: () => { setCreateError(''); void loadTemplates() },
                }, t('retry')))
            : templates.length === 0
              ? h('div', { className: 'mcl-cloud-create-empty' }, t('noTemplates'))
              : h('div', { className: 'mcl-cloud-template-picker', ref: templatePickerRef },
                  h('button', {
                    type: 'button',
                    id: 'mcl-cloud-template-select',
                    ref: templateTriggerRef,
                    className: 'mcl-cloud-template-trigger',
                    'data-open': templatePickerOpen ? 'true' : 'false',
                    'aria-haspopup': 'listbox',
                    'aria-expanded': templatePickerOpen ? 'true' : 'false',
                    'aria-controls': templatePickerOpen ? 'mcl-cloud-template-listbox' : undefined,
                    disabled: createBusy || createUncertain,
                    onClick: () => {
                      if (createBusy || createUncertain) return
                      setTemplatePickerOpen(open => !open)
                    },
                    onKeyDown: onTemplateTriggerKeyDown,
                  },
                    selectedTemplate
                      ? h('span', { className: 'mcl-cloud-template-trigger-main' },
                          templateThumb(selectedTemplate),
                          templateCopy(selectedTemplate))
                      : h('span', { className: 'mcl-cloud-template-trigger-main mcl-cloud-template-placeholder' }, t('selectTemplate')),
                    h('span', { className: 'mcl-cloud-template-chevron', 'aria-hidden': 'true' }, h(ChevronDownIcon))),
                  templatePickerOpen
                    ? h('div', { className: 'mcl-cloud-template-popover' },
                        h('div', {
                          className: 'mcl-cloud-template-list',
                          id: 'mcl-cloud-template-listbox',
                          ref: templateListRef,
                          role: 'listbox',
                          tabIndex: -1,
                          'aria-label': t('templateListLabel'),
                          onKeyDown: onTemplateOptionKeyDown,
                        },
                          templates.map(template => {
                            const active = template.id === selectedTemplateId
                            return h('button', {
                              key: template.id,
                              type: 'button',
                              role: 'option',
                              className: 'mcl-cloud-template-option',
                              'aria-selected': active ? 'true' : 'false',
                              tabIndex: active ? 0 : -1,
                              disabled: createBusy || createUncertain,
                              onClick: () => selectTemplate(template.id),
                              onKeyDown: onTemplateOptionKeyDown,
                            },
                              templateThumb(template),
                              templateCopy(template),
                              active
                                ? h('span', { className: 'mcl-cloud-template-check', 'aria-hidden': 'true' }, h(CheckIcon))
                                : null)
                          })))
                    : null))
    : null

  const createSpaceModal = createOpen
    ? h('div', {
        className: 'mcl-cloud-modal-backdrop',
        onMouseDown: event => { if (event.target === event.currentTarget) closeCreateDialog() },
      },
        h('section', {
          className: 'mcl-cloud-create-modal',
          ref: createDialogRef,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'mcl-cloud-create-title',
          'aria-describedby': 'mcl-cloud-create-subtitle',
        },
          h('header', { className: 'mcl-cloud-create-head' },
            h('div', { className: 'mcl-cloud-create-heading' },
              h('span', { className: 'mcl-cloud-create-eyebrow' }, t('createEyebrow')),
              h('h2', { id: 'mcl-cloud-create-title' }, t('createSpaceTitle')),
              h('p', { id: 'mcl-cloud-create-subtitle', className: 'mcl-cloud-create-subtitle' }, t('createSubtitle'))),
            h('button', {
              type: 'button',
              className: 'mcl-cloud-create-close',
              disabled: createBusy || createUncertain,
              'aria-label': t('cancel'),
              title: t('cancel'),
              onClick: closeCreateDialog,
            }, h(CloseIcon))),
          h('div', { className: 'mcl-cloud-create-body' },
            h('form', {
              className: 'mcl-cloud-create-form',
              id: 'mcl-cloud-create-form',
              onSubmit: createSpace,
            },
              h('div', { className: 'mcl-cloud-create-modes', role: 'group', 'aria-label': t('createSpace') },
                h('button', {
                  type: 'button',
                  className: 'mcl-cloud-create-mode',
                  disabled: createBusy || createUncertain,
                  'aria-pressed': createMode === 'blank' ? 'true' : 'false',
                  onClick: () => {
                    setCreateMode('blank')
                    setTemplatePickerOpen(false)
                    setCreateError('')
                    setCreateUncertain(false)
                    createIdempotencyKeyRef.current = ''
                    setLastCreateIdempotencyKey(null)
                  },
                },
                  h('span', { className: 'mcl-cloud-create-mode-icon', 'aria-hidden': 'true' }, h(BlankModeIcon)),
                  h('span', { className: 'mcl-cloud-create-mode-title' }, t('createBlank'))),
                h('button', {
                  type: 'button',
                  className: 'mcl-cloud-create-mode',
                  disabled: createBusy || createUncertain,
                  'aria-pressed': createMode === 'template' ? 'true' : 'false',
                  onClick: () => {
                    setCreateMode('template')
                    setCreateError('')
                    setCreateUncertain(false)
                    createIdempotencyKeyRef.current = ''
                    setLastCreateIdempotencyKey(null)
                    if (templatesState === 'idle' || templatesState === 'error') void loadTemplates()
                  },
                },
                  h('span', { className: 'mcl-cloud-create-mode-icon', 'aria-hidden': 'true' }, h(TemplateModeIcon)),
                  h('span', { className: 'mcl-cloud-create-mode-title' }, t('createFromTemplate')))),
              h('p', { className: 'mcl-cloud-create-mode-hint' },
                createMode === 'template' ? t('templateDescription') : t('blankDescription')),
              templateField,
              h('label', { className: 'mcl-cloud-field' },
                h('span', { className: 'mcl-cloud-label' }, t('createSpaceName')),
                h('input', {
                  type: 'text',
                  className: 'mcl-cloud-input',
                  value: createName,
                  placeholder: t('namePlaceholder'),
                  maxLength: 120,
                  required: true,
                  autoFocus: true,
                  disabled: createBusy || createUncertain,
                  onChange: event => {
                    setCreateName(event.target.value)
                    setCreateError('')
                    if (createUncertain) {
                      setCreateUncertain(false)
                    } else if (lastCreateIdempotencyKey) {
                      createIdempotencyKeyRef.current = ''
                      setLastCreateIdempotencyKey(null)
                    }
                  },
                })),
              h('label', { className: 'mcl-cloud-field' },
                h('span', { className: 'mcl-cloud-label-row' },
                  h('span', { className: 'mcl-cloud-label' }, t('createSpaceDescription')),
                  h('span', { className: 'mcl-cloud-optional' }, t('optional'))),
                h('textarea', {
                  className: 'mcl-cloud-input mcl-cloud-textarea',
                  value: createDescription,
                  placeholder: t('descriptionPlaceholder'),
                  maxLength: 2000,
                  disabled: createBusy || createUncertain,
                  onChange: event => {
                    setCreateDescription(event.target.value)
                    setCreateError('')
                    if (createUncertain) {
                      setCreateUncertain(false)
                    } else if (lastCreateIdempotencyKey) {
                      createIdempotencyKeyRef.current = ''
                      setLastCreateIdempotencyKey(null)
                    }
                  },
                })),
              createError && templatesState !== 'error'
                ? h('div', { className: 'mcl-cloud-create-inline-error', role: 'alert' },
                    h('span', null, createError),
                    lastCreateAttemptMatches && !atSpaceLimit
                      ? h('button', {
                          type: 'button',
                          className: 'mcl-cloud-link-button',
                          disabled: createBusy,
                          onClick: () => { void createSpace() },
                        }, t('retrySameCreate'))
                      : null)
                : null,
              createUncertain
                ? h('div', { className: 'mcl-cloud-create-hint', role: 'status' }, t('createOutcomeUnknown'))
                : null,
              atSpaceLimit
                ? h('div', { className: 'mcl-cloud-quota-alert', role: 'status' },
                    h('span', null, t('quotaFull')),
                    h('button', { type: 'button', className: 'mcl-cloud-link-button', onClick: openPricing }, t('openPricing')))
                : null)),
          h('footer', { className: 'mcl-cloud-create-actions' },
            h('span', {
              className: 'mcl-cloud-create-quota',
              'data-full': atSpaceLimit ? 'true' : 'false',
            }, spaceLimitKnown
              ? `${entitlementTier} · ${t('spaceQuotaShort').replace('{used}', String(spaces.length)).replace('{limit}', String(maxSpaces))}`
              : t('quotaPreflightFailed')),
            h('span', { className: 'mcl-cloud-create-buttons' },
              h('button', {
                type: 'button',
                className: 'mcl-cloud-button mcl-cloud-create-cancel',
                disabled: createBusy || createUncertain,
                onClick: closeCreateDialog,
              }, t('cancel')),
              h('button', {
                type: 'submit',
                form: 'mcl-cloud-create-form',
                className: 'mcl-cloud-button mcl-cloud-primary mcl-cloud-create-submit',
                disabled: createBusy || !spaceLimitKnown || atSpaceLimit || (createMode === 'template' && (templatesState !== 'ready' || templates.length === 0)),
              }, createBusy ? t('creatingSpace') : t('createSpaceAction'))))))
      : null

  const chooser = h('div', { className: 'mcl-cloud-chooser' },
    h('div', { className: 'mcl-cloud-chooser-head' },
      h('span', { className: 'mcl-cloud-chooser-title' }, t('chooseTitle')),
      spacesState === 'loading' ? h('span', { className: 'mcl-cloud-muted' }, t('loading')) : null,
      h('button', {
        type: 'button',
        className: 'mcl-cloud-button mcl-cloud-primary mcl-cloud-new-space',
        onClick: openCreate,
        disabled: spacesState !== 'ready' || !spaceLimitKnown || atSpaceLimit,
        title: atSpaceLimit ? t('quotaFull') : t('createSpace'),
      }, `＋ ${t('createSpace')}`)),
    entitlementCard,
    atSpaceLimit
      ? h('div', { className: 'mcl-cloud-quota-alert', role: 'status' },
          h('span', null, t('quotaFull')),
          h('button', { type: 'button', className: 'mcl-cloud-link-button', onClick: openPricing }, t('openPricing')))
      : null,
    spaceNotice
      ? h('div', { className: 'mcl-cloud-quota-alert', role: 'status' },
          h('span', null,
            spaceNotice.code === 'SPACE_PLAN_DOWNGRADE'
              ? t('downgradeNotice').replace('{count}', String(Array.isArray(spaceNotice.frozen_space_ids) ? spaceNotice.frozen_space_ids.length : 0))
              : (spaceNotice.message || t('quotaFull'))),
          h('button', { type: 'button', className: 'mcl-cloud-link-button', onClick: openPricing }, t('openPricing')))
      : null,
    spacesState === 'error'
      ? h('div', { className: 'mcl-cloud-error', role: 'alert' },
          h('span', null, spacesError || t('loadSpacesFailed')),
          h('button', { type: 'button', className: 'mcl-cloud-button', onClick: refresh, disabled: refreshing }, t('retry')))
      : null,
    spacesState === 'loading' && spaces.length === 0 ? h(Spinner, { label: t('loadingSpaces') }) : null,
    spacesState === 'ready' && spaces.length === 0
      ? h('div', { className: 'mcl-cloud-empty' },
          h('div', { className: 'mcl-cloud-empty-title' }, t('emptySpaces')),
          h('div', { className: 'mcl-cloud-hint' }, t('emptyHint')),
          h('a', {
            className: 'mcl-cloud-link',
            href: webOrigin,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, t('openMesocosm')))
      : null,
    spaces.length > 0
      ? h('div', { className: 'mcl-cloud-options' },
          spaces.map(space => h('button', {
            key: space.id,
            type: 'button',
            className: 'mcl-cloud-option',
            onClick: () => selectSpaceFromList(space),
            'aria-label': spaceLabel(space),
          },
          h('span', { className: 'mcl-cloud-option-head' },
            h('span', { className: 'mcl-cloud-option-name' }, spaceLabel(space)),
            space.status && space.status !== 'active'
              ? h('span', { className: 'mcl-cloud-pill' }, space.status === 'frozen' ? t('frozen') : space.status)
              : null),
          space.description
            ? h('span', { className: 'mcl-cloud-option-desc' }, space.description)
            : null,
          space.frozenReason
            ? h('span', { className: 'mcl-cloud-option-frozen' }, `${t('frozen')}: ${space.frozenReason}`)
            : null)))
      : null,
    createSpaceModal)

  /* ---------------- rendered Space ---------------- */
  const metricsCounters = isRecord(hostMetrics?.counters) ? hostMetrics.counters : {}
  const metricsInvokes = (metricsState.invokes.length > 0
    ? metricsState.invokes
    : (Array.isArray(hostMetrics?.invokes) ? hostMetrics.invokes : []))
    .slice()
    .reverse()
    .slice(0, 8)
  const metricsPages = (Array.isArray(hostMetrics?.pages) && hostMetrics.pages.length > 0
    ? hostMetrics.pages
    : metricsState.pages)
    .slice()
    .reverse()
    .slice(0, 5)
  const metricsSummaryText = t('metricsSummary')
    .replace('{pages}', String(Number(metricsCounters.page || metricsState.pages.length || 0)))
    .replace('{invokes}', String(Number(metricsCounters.invoke || metricsState.counters.requests || 0)))
    .replace('{up}', formatBytes(Number(metricsCounters.bytesUp || metricsState.counters.bytesUp || 0)))
    .replace('{down}', formatBytes(Number(metricsCounters.bytesDown || metricsState.counters.bytesDown || 0)))
  const metricsPanel = metricsOpen
    ? h('div', {
        className: 'mcl-cloud-metrics',
        key: `mcl-cloud-metrics-${metricsTick}`,
        role: 'region',
        'aria-label': t('metricsTitle'),
      },
        h('div', { className: 'mcl-cloud-metrics-head' },
          h('span', { className: 'mcl-cloud-metrics-title' }, t('metricsTitle')),
          h('span', { className: 'mcl-cloud-muted' },
            `${t('metricsLocal')} ${metricsState.counters.local} · ${t('metricsRemote')} ${metricsState.counters.remote}`),
          h('button', {
            type: 'button',
            className: 'mcl-cloud-link-button',
            onClick: () => { void loadMetrics() },
          }, t('metricsRefresh'))),
        h('div', { className: 'mcl-cloud-metrics-summary' }, metricsSummaryText),
        metricsPages.length > 0
          ? h('div', { className: 'mcl-cloud-metrics-group' },
              h('div', { className: 'mcl-cloud-metrics-label' }, t('metricsPageHead')),
              metricsPages.map((entry, index) => h('div', {
                key: `page-${index}-${entry.route || ''}`,
                className: 'mcl-cloud-metrics-row',
              },
                h('span', { className: 'mcl-cloud-metrics-name' }, String(entry.route || ENTRY_ROUTE)),
                h('span', { className: 'mcl-cloud-muted' },
                  `${t('metricsRequests').replace('{n}', String(entry.requests ?? 0))} · ${entry.ms ?? 0} ms · ${formatBytes(entry.bytesDown)}`),
                entry.cached ? h('span', { className: 'mcl-cloud-pill' }, t('metricsCached')) : null)))
          : null,
        metricsInvokes.length > 0
          ? h('div', { className: 'mcl-cloud-metrics-group' },
              h('div', { className: 'mcl-cloud-metrics-label' }, t('metricsInvokeHead')),
              metricsInvokes.map((entry, index) => h('div', {
                key: `invoke-${index}-${entry.method || ''}`,
                className: 'mcl-cloud-metrics-row',
              },
                h('span', { className: 'mcl-cloud-metrics-name' }, String(entry.method || '')),
                h('span', { className: 'mcl-cloud-pill' }, entry.local ? t('metricsLocal') : t('metricsRemote')),
                h('span', { className: 'mcl-cloud-muted' },
                  `${t('metricsUp')} ${formatBytes(entry.bytesUp)} · ${t('metricsDown')} ${formatBytes(entry.bytesDown)} · ${entry.ms ?? 0} ms`))))
          : h('div', { className: 'mcl-cloud-muted' }, t('metricsEmpty')))
    : null

  const renderView = selectedSpace
    ? h('div', { className: 'mcl-cloud-render' },
        banner
          ? h('div', { className: 'mcl-cloud-banner', role: 'alert' },
              h('span', { className: 'mcl-cloud-banner-text' }, banner),
              h('button', {
                type: 'button',
                className: 'mcl-cloud-icon-button',
                onClick: () => setBanner(''),
                'aria-label': t('dismiss'),
                title: t('dismiss'),
              }, '×'))
          : null,
        draftNote
          ? h('div', { className: 'mcl-cloud-notice', role: 'status' }, t('draftKept'))
          : null,
        h('div', { className: 'mcl-cloud-surface' },
          h('div', { className: 'mcl-cloud-host', ref: hostRef, 'aria-label': displayName || t('title') }),
          (pageState === 'loading' || pageState === 'idle') && !contentRendered
            ? h(Spinner, { label: t('pageLoading') })
            : null,
          pageState === 'error'
            ? h('div', { className: 'mcl-cloud-overlay', role: 'alert' },
                h('div', { className: 'mcl-cloud-overlay-title' }, t('pageError')),
                h('div', { className: 'mcl-cloud-hint' }, pageError),
                h('button', {
                  type: 'button',
                  className: 'mcl-cloud-button mcl-cloud-primary',
                  onClick: () => {
                    setPageError('')
                    setReloadNonce(value => value + 1)
                  },
                }, t('retry')))
            : null,
          pageMissing
            ? h('div', { className: 'mcl-cloud-overlay', role: 'status' },
                h('div', { className: 'mcl-cloud-overlay-title' }, t('pageMissing')),
                h('div', { className: 'mcl-cloud-hint' }, t('pageMissingHint')),
                h('button', {
                  type: 'button',
                  className: 'mcl-cloud-button',
                  onClick: () => {
                    setPageMissing(false)
                    setReloadNonce(value => value + 1)
                  },
                }, t('retry')))
            : null,
          pageEmpty
            ? h('div', { className: 'mcl-cloud-overlay mcl-cloud-empty-overlay', role: 'status' },
                h('div', { className: 'mcl-cloud-overlay-title' }, EMPTY_SPACE_TITLE),
                h('div', { className: 'mcl-cloud-hint' }, EMPTY_SPACE_HINT))
            : null),
        metricsPanel)
    : null

  let body = null
  if (auth === null) body = h(Spinner, { label: t('loading') })
  else if (!auth.authenticated) body = loginView
  else if (selectedSpace) body = renderView
  else body = chooser

  const agentErrorText = agentError || (agentStatus?.last_error ? String(agentStatus.last_error) : '')
  const agentErrorLine = agentState && agentErrorText
    ? h('div', { className: 'mcl-cloud-agent-error', role: 'status' }, agentErrorText)
    : null
  const agentDetails = agentState && agentDetailsOpen
    ? h('div', {
        id: AGENT_DETAILS_ID,
        className: 'mcl-cloud-agent',
        ref: agentDetailsRef,
        role: 'region',
        'aria-label': t('agentDetails'),
      },
        h('div', { className: 'mcl-cloud-agent-head' },
          h('span', { className: 'mcl-cloud-agent-state' }, agentStateLabel),
          agentStatus
            ? h('span', { className: 'mcl-cloud-agent-web-tasks' },
                agentStatus.accepting_web_tasks ? t('agentWebTasksEnabled') : t('agentWebTasksDisabled'))
            : null),
        agentStatus
          ? h('div', { className: 'mcl-cloud-agent-meta' },
              h('span', null, `${t('agentWorkspace')}: ${agentStatus.workspace || t('agentWorkspaceDefault')}`),
              h('span', null, `${t('agentPreset')}: ${agentStatus.preset || 'standard'}`),
              h('span', null, `${t('agentLastHeartbeat')}: ${agentStatus.last_heartbeat_at ? new Date(agentStatus.last_heartbeat_at).toLocaleTimeString() : '—'}`))
          : null,
        Array.isArray(agentStatus?.permissions) && agentStatus.permissions.length > 0
          ? h('div', { className: 'mcl-cloud-agent-permissions' },
              `${t('agentPermissions')}: ${agentStatus.permissions.join(' · ')}`)
          : null,
        agentStatus?.accepting_web_tasks
          ? h('div', { className: 'mcl-cloud-agent-hint' }, t('agentWebTasksHint'))
          : null)
    : null

  const accountNoticeLine = accountNotice
    ? h('div', {
        className: accountNoticeIsError ? 'mcl-cloud-account-error' : 'mcl-cloud-account-notice',
        role: accountNoticeIsError ? 'alert' : 'status',
      },
        h('span', null, accountNotice),
        h('button', {
          type: 'button',
          className: 'mcl-cloud-link-button',
          'aria-label': t('dismiss'),
          onClick: () => { setAccountNotice(''); setAccountNoticeIsError(false) },
        }, '×'))
    : null

  return h('div', { className: 'mcl-cloud-panel' }, header, accountNoticeLine, agentDetails, agentErrorLine, body)
}

function CloudTabTitle(props) {
  const { useTabInfo, sessionId, t } = props
  const tab = typeof useTabInfo === 'function' ? useTabInfo().tab : undefined
  React.useSyncExternalStore(subscribeSelection, selectionSnapshot)
  const params = tab?.navigation?.params || {}
  const remembered = tab?.id ? readTabSelection(sessionId, tab.id) : undefined
  const label = params.spaceName || remembered?.name || ''
  return h('span', { className: 'mcl-cloud-tab-title' },
    h('span', { className: 'mcl-cloud-tab-badge', title: 'Mesocosm', 'aria-label': 'Mesocosm' },
      h(MesocosmMark)),
    h('span', { className: 'mcl-cloud-tab-name' }, label || t('tabTitle')))
}

function CloudSpaceTextChip(props) {
  const { node, raw, openSpace, t } = props
  const data = node?.data || {}
  const label = data.label || data.spaceId || raw
  const activate = () => {
    if (typeof openSpace === 'function') openSpace(data)
  }
  if (ui && typeof ui.ReferenceChip === 'function') {
    return h(ui.ReferenceChip, {
      appearance: 'folder',
      label,
      title: t('openInPanel'),
      onActivate: activate,
    })
  }
  return h('button', {
    type: 'button',
    className: 'mcl-cloud-chip',
    title: t('openInPanel'),
    onClick: activate,
  }, label)
}

const cloudSpaceReferenceRule = {
  id: 'mcl-cloud-space',
  order: 30,
  match(text, from) {
    const pattern = /(?<![\w/-])\/cloud-space-([A-Za-z0-9_-]{1,64})/gu
    pattern.lastIndex = Math.max(0, from)
    const match = pattern.exec(text)
    if (match === null) return undefined
    const ref = match[1]
    const space = findCloudSpace(ref)
    return {
      id: 'mcl-cloud-space',
      start: match.index,
      end: match.index + match[0].length,
      data: {
        spaceId: ref,
        label: space?.name || ref,
      },
    }
  },
}

/* ------------------------------------------------------------------ */
/* Styles (DSH theme tokens; no literal UI colors).                    */
/* ------------------------------------------------------------------ */

const STYLES = `
.mcl-cloud-panel{
--mcl-cloud-bg:var(--dsw-alias-bg-base);
--mcl-cloud-surface:var(--dsw-alias-bg-layer-1);
--mcl-cloud-surface-2:var(--dsw-alias-bg-layer-2);
--mcl-cloud-border:var(--dsw-alias-border-l1);
--mcl-cloud-border-strong:var(--dsw-alias-border-l2);
--mcl-cloud-text:var(--dsw-alias-label-primary);
--mcl-cloud-text-2:var(--dsw-alias-label-secondary);
--mcl-cloud-accent:var(--dsw-alias-brand-primary);
--mcl-cloud-danger:var(--dsw-alias-state-error-primary);
--mcl-cloud-online:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary));
display:flex;flex-direction:column;gap:8px;height:100%;min-height:0;padding:10px 10px 12px;position:relative;
color:var(--mcl-cloud-text);background:var(--mcl-cloud-bg);
font:13px/1.45 var(--dsw-font-family,system-ui,-apple-system,"Segoe UI",sans-serif);
-webkit-font-smoothing:antialiased}
.mcl-cloud-panel :focus-visible{outline:2px solid var(--mcl-cloud-accent);outline-offset:2px}
.mcl-cloud-panel button{font:inherit}
.mcl-cloud-header{flex:0 0 auto;display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.mcl-cloud-status-wrap{flex:0 0 auto;display:inline-flex;align-items:center}
.mcl-cloud-status-button{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--mcl-cloud-text-2);cursor:pointer;transition:color .16s ease,background-color .16s ease}
.mcl-cloud-status-button:hover{background:color-mix(in srgb,var(--mcl-cloud-text) 9%,transparent)}
.mcl-cloud-status-button[data-state="online"]{color:var(--mcl-cloud-online)}
.mcl-cloud-status-button[data-state="connecting"] svg{animation:mcl-cloud-spin 1.2s linear infinite}
.mcl-cloud-status-button svg{display:block}
.mcl-cloud-agent{flex:0 0 auto;display:flex;flex-direction:column;gap:5px;padding:7px 8px;border:1px solid var(--mcl-cloud-border);border-radius:9px;background:var(--mcl-cloud-surface-2)}
.mcl-cloud-agent-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.mcl-cloud-agent-state{font-size:11px;font-weight:600;color:var(--mcl-cloud-text)}
.mcl-cloud-agent-web-tasks{font-size:10.5px;line-height:1.4;color:var(--mcl-cloud-text-2)}
.mcl-cloud-agent-meta{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:10.5px;color:var(--mcl-cloud-text-2);word-break:break-word}
.mcl-cloud-agent-permissions,.mcl-cloud-agent-hint{font-size:10.5px;line-height:1.4;color:var(--mcl-cloud-text-2)}
.mcl-cloud-agent-error{font-size:10.5px;line-height:1.4;color:var(--mcl-cloud-danger);word-break:break-word}
.mcl-cloud-metrics{flex:0 1 auto;max-height:38%;overflow:auto;display:flex;flex-direction:column;gap:5px;padding:7px 8px;border:1px solid var(--mcl-cloud-border);border-radius:9px;background:var(--mcl-cloud-surface-2)}
.mcl-cloud-metrics-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.mcl-cloud-metrics-title{font-size:11px;font-weight:600;color:var(--mcl-cloud-text)}
.mcl-cloud-metrics-summary{font-size:10.5px;line-height:1.4;color:var(--mcl-cloud-text-2)}
.mcl-cloud-metrics-group{display:flex;flex-direction:column;gap:3px}
.mcl-cloud-metrics-label{font-size:10.5px;font-weight:600;color:var(--mcl-cloud-text-2)}
.mcl-cloud-metrics-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 6px;font-size:10.5px;line-height:1.4}
.mcl-cloud-metrics-name{font-weight:600;color:var(--mcl-cloud-text);word-break:break-all}
.mcl-cloud-heading{flex:1 1 120px;display:flex;align-items:center;gap:6px;min-width:0}
.mcl-cloud-badge{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border:1px solid var(--mcl-cloud-border-strong);border-radius:999px;background:var(--mcl-cloud-surface-2);color:var(--mcl-cloud-text-2)}
.mcl-cloud-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--mcl-cloud-text)}
.mcl-cloud-title-link{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:6px;color:var(--mcl-cloud-text-2);text-decoration:none;transition:color .16s ease,background-color .16s ease}
.mcl-cloud-title-link:hover{color:var(--mcl-cloud-text);background:color-mix(in srgb,var(--mcl-cloud-text) 9%,transparent)}
.mcl-cloud-title-link svg{display:block}
.mcl-cloud-actions{flex:0 0 auto;display:flex;align-items:center;gap:4px}
.mcl-cloud-menu-wrap{position:relative;display:inline-flex}
.mcl-cloud-menu{position:absolute;top:calc(100% + 4px);right:0;z-index:30;min-width:132px;padding:4px;border:1px solid var(--mcl-cloud-border-strong);border-radius:8px;background:var(--mcl-cloud-surface);box-shadow:0 8px 24px color-mix(in srgb,var(--mcl-cloud-text) 14%,transparent)}
.mcl-cloud-menu-item{display:flex;width:100%;align-items:center;padding:6px 8px;border:0;border-radius:6px;background:none;color:var(--mcl-cloud-text);font:inherit;font-size:12px;text-align:left;cursor:pointer}
.mcl-cloud-menu-item:hover:not(:disabled){background:color-mix(in srgb,var(--mcl-cloud-text) 8%,transparent)}
.mcl-cloud-menu-item:disabled{opacity:.5;cursor:default}
.mcl-cloud-icon-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--mcl-cloud-text-2);cursor:pointer;transition:color .16s ease,background-color .16s ease}
.mcl-cloud-icon-button:hover:not(:disabled){color:var(--mcl-cloud-text);background:color-mix(in srgb,var(--mcl-cloud-text) 9%,transparent)}
.mcl-cloud-icon-button:disabled{opacity:.45;cursor:default}
.mcl-cloud-icon-button svg{display:block}
.mcl-cloud-icon-button[data-busy="true"] svg{animation:mcl-cloud-spin .9s linear infinite}
@keyframes mcl-cloud-spin{to{transform:rotate(360deg)}}
.mcl-cloud-button{flex:0 0 auto;min-height:28px;padding:0 10px;border:1px solid var(--mcl-cloud-border-strong);border-radius:8px;background:var(--mcl-cloud-surface);color:inherit;font:inherit;cursor:pointer;transition:border-color .16s ease,background-color .16s ease}
.mcl-cloud-button:hover:not(:disabled){background:color-mix(in srgb,var(--mcl-cloud-text) 8%,transparent)}
.mcl-cloud-button:disabled{opacity:.5;cursor:default}
.mcl-cloud-primary{background:var(--mcl-cloud-accent);border-color:var(--mcl-cloud-accent);color:var(--mcl-cloud-bg)}
.mcl-cloud-primary:hover:not(:disabled){background:var(--mcl-cloud-accent);opacity:.88}
.mcl-cloud-button.mcl-cloud-primary{background:var(--mcl-cloud-accent);border-color:var(--mcl-cloud-accent);color:var(--mcl-cloud-bg)}
.mcl-cloud-link{color:var(--mcl-cloud-accent);font-size:12px;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.mcl-cloud-link:hover{opacity:.8}
.mcl-cloud-link-button{padding:0;border:0;background:none;color:var(--mcl-cloud-accent);font:inherit;font-size:12px;text-align:left;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.mcl-cloud-link-button:hover{opacity:.8}
.mcl-cloud-login{flex:1 1 auto;display:flex;flex-direction:column;gap:8px;min-height:0;overflow:auto;padding:4px 2px}
.mcl-cloud-auth-eyebrow{font-size:9px;font-weight:600;letter-spacing:.12em;color:var(--mcl-cloud-accent);text-transform:uppercase}
.mcl-cloud-login-title{font-size:16px;font-weight:650;letter-spacing:-.015em;color:var(--mcl-cloud-text)}
.mcl-cloud-auth-subtitle{margin-top:-4px;font-size:12px;line-height:1.55;color:var(--mcl-cloud-text-2)}
.mcl-cloud-hint{font-size:12px;line-height:1.5;color:var(--mcl-cloud-text-2);word-break:break-word}
.mcl-cloud-hint-soft{opacity:.85}
.mcl-cloud-auth-tabs{display:flex;flex-wrap:wrap;gap:4px}
.mcl-cloud-auth-back{display:flex;align-items:center}
.mcl-cloud-form{display:flex;flex-direction:column;gap:8px}
.mcl-cloud-field{display:flex;flex-direction:column;gap:4px}
.mcl-cloud-label{font-size:12px;color:var(--mcl-cloud-text-2)}
.mcl-cloud-input{min-width:0;width:100%;height:38px;padding:0 10px;border:1px solid var(--mcl-cloud-border-strong);border-radius:6px;background:var(--mcl-cloud-surface);color:inherit;font:inherit;transition:border-color .16s ease,box-shadow .16s ease}
.mcl-cloud-input:focus-visible{border-color:var(--mcl-cloud-accent);outline:none;box-shadow:0 0 0 2px color-mix(in srgb,var(--mcl-cloud-accent) 25%,transparent)}
.mcl-cloud-code-row{display:flex;align-items:stretch;gap:6px}
.mcl-cloud-code-row .mcl-cloud-input{flex:1 1 auto;min-width:0}
.mcl-cloud-code-row .mcl-cloud-button{max-width:48%;white-space:normal;line-height:1.25;font-size:11px}
.mcl-cloud-consent{display:flex;align-items:flex-start;gap:7px;font-size:11px;line-height:1.5;color:var(--mcl-cloud-text-2)}
.mcl-cloud-consent input{flex:0 0 auto;margin-top:2px;accent-color:var(--mcl-cloud-accent)}
.mcl-cloud-consent a{color:var(--mcl-cloud-accent);text-underline-offset:2px}
.mcl-cloud-links{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:12px}
.mcl-cloud-auth-register{display:flex;align-items:center;gap:5px}
.mcl-cloud-notice{padding:8px 10px;border:1px solid var(--dsw-alias-state-success-primary);border-radius:8px;color:var(--dsw-alias-state-success-primary);font-size:12px;line-height:1.5;word-break:break-word}
.mcl-cloud-debug{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:7px 9px;border:1px dashed var(--dsw-alias-state-warn-primary);border-radius:8px;color:var(--dsw-alias-state-warn-primary);font-size:12px;word-break:break-all}
.mcl-cloud-error{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--mcl-cloud-danger);border-radius:8px;color:var(--mcl-cloud-danger);font-size:12px;word-break:break-word}
.mcl-cloud-account-error,.mcl-cloud-account-notice{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:7px 9px;border:1px solid var(--mcl-cloud-border-strong);border-radius:8px;font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.mcl-cloud-account-error{border-color:var(--mcl-cloud-danger);color:var(--mcl-cloud-danger)}
.mcl-cloud-account-notice{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.mcl-cloud-chooser{flex:1 1 auto;display:flex;flex-direction:column;gap:8px;min-height:0;overflow:auto;padding-bottom:2px}
.mcl-cloud-chooser-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:2px 2px 0}
.mcl-cloud-chooser-title{font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--mcl-cloud-text-2)}
.mcl-cloud-new-space{margin-left:auto}
.mcl-cloud-entitlement{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 9px;border:1px solid var(--mcl-cloud-border);border-radius:9px;background:var(--mcl-cloud-surface-2)}
.mcl-cloud-entitlement-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.mcl-cloud-entitlement-label{font-size:10px;color:var(--mcl-cloud-text-2)}
.mcl-cloud-entitlement-summary{font-size:11px;font-weight:600;line-height:1.45;color:var(--mcl-cloud-text);overflow-wrap:anywhere}
.mcl-cloud-upgrade-link{flex:0 0 auto;font-size:11px}
.mcl-cloud-quota-alert{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:8px 9px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:8px;color:var(--mcl-cloud-text);font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.mcl-cloud-create-modal,.mcl-cloud-create-modal *{box-sizing:border-box}
.mcl-cloud-modal-backdrop{position:absolute;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;padding:10px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.24));-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);animation:mcl-cloud-fade-in .16s ease both}
.mcl-cloud-create-modal{position:relative;display:flex;flex-direction:column;width:min(100%,420px);max-height:calc(100% - 12px);overflow:hidden;border:1px solid var(--mcl-cloud-border-strong);border-radius:var(--dsw-radius-lg,16px);background:var(--mcl-cloud-surface);box-shadow:0 24px 60px -18px var(--dsw-alias-bg-mask-3,rgba(0,0,0,.48)),0 8px 20px -12px var(--dsw-alias-bg-mask-2,rgba(0,0,0,.2));animation:mcl-cloud-dialog-in .2s cubic-bezier(.2,.7,.2,1) both}
.mcl-cloud-create-head{position:relative;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 20px 13px;border-bottom:1px solid var(--mcl-cloud-border)}
.mcl-cloud-create-heading{display:flex;flex-direction:column;gap:3px;min-width:0}
.mcl-cloud-create-eyebrow{font-size:9px;font-weight:650;letter-spacing:.14em;color:var(--mcl-cloud-text-2);text-transform:uppercase}
.mcl-cloud-create-head h2{margin:0;font-size:16.5px;line-height:1.3;font-weight:650;letter-spacing:-.018em;color:var(--mcl-cloud-text)}
.mcl-cloud-create-subtitle{margin:1px 0 0;font-size:11.5px;line-height:1.55;color:var(--mcl-cloud-text-2)}
.mcl-cloud-create-close{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;margin:1px -4px 0 0;padding:0;border:0;border-radius:7px;background:transparent;color:var(--mcl-cloud-text-2);cursor:pointer;transition:color .16s ease,background-color .16s ease}
.mcl-cloud-create-close:hover:not(:disabled){color:var(--mcl-cloud-text);background:color-mix(in srgb,var(--mcl-cloud-text) 8%,transparent)}
.mcl-cloud-create-close:disabled{opacity:.45;cursor:default}
.mcl-cloud-create-close svg{display:block}
.mcl-cloud-create-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:15px 20px 16px}
.mcl-cloud-create-form{display:flex;flex-direction:column;gap:14px;min-width:0}
.mcl-cloud-create-modes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px;padding:3px;border:1px solid var(--mcl-cloud-border);border-radius:10px;background:color-mix(in srgb,var(--mcl-cloud-text) 4%,transparent)}
.mcl-cloud-create-mode{display:flex;align-items:center;justify-content:center;gap:6px;min-width:0;height:32px;padding:0 8px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--mcl-cloud-text-2);font-size:12px;font-weight:600;cursor:pointer;transition:color .16s ease,background-color .16s ease,border-color .16s ease,box-shadow .16s ease}
.mcl-cloud-create-mode:hover:not(:disabled):not([aria-pressed="true"]){color:var(--mcl-cloud-text);background:color-mix(in srgb,var(--mcl-cloud-text) 5%,transparent)}
.mcl-cloud-create-mode[aria-pressed="true"]{border-color:var(--mcl-cloud-border);background:var(--mcl-cloud-surface);color:var(--mcl-cloud-text);box-shadow:0 1px 2px var(--dsw-alias-bg-mask-2,rgba(0,0,0,.12))}
.mcl-cloud-create-mode:disabled{opacity:.5;cursor:default}
.mcl-cloud-create-mode-icon{display:inline-flex;color:currentColor;opacity:.85}
.mcl-cloud-create-mode-icon svg{display:block}
.mcl-cloud-create-mode-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcl-cloud-create-mode-hint{margin:-6px 0 0;font-size:11px;line-height:1.5;color:var(--mcl-cloud-text-2)}
.mcl-cloud-create-form .mcl-cloud-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.mcl-cloud-create-form .mcl-cloud-label{font-size:11.5px;font-weight:600;color:var(--mcl-cloud-text-2)}
.mcl-cloud-field-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.mcl-cloud-field-meta{font-size:10px;color:var(--mcl-cloud-text-2);font-variant-numeric:tabular-nums}
.mcl-cloud-label-row{display:flex;align-items:baseline;gap:6px}
.mcl-cloud-optional{font-size:10px;color:var(--mcl-cloud-text-2);opacity:.75}
.mcl-cloud-create-form .mcl-cloud-input{height:36px;padding:0 10px;border-radius:8px;background:var(--mcl-cloud-surface);border-color:var(--mcl-cloud-border-strong);font-size:12.5px}
.mcl-cloud-create-form .mcl-cloud-input::placeholder{color:var(--mcl-cloud-text-2);opacity:.7}
.mcl-cloud-create-form .mcl-cloud-input:hover:not(:disabled):not(:focus-visible){border-color:var(--dsw-alias-border-l3,color-mix(in srgb,var(--mcl-cloud-text) 16%,transparent))}
.mcl-cloud-create-form .mcl-cloud-input:focus-visible{border-color:var(--mcl-cloud-accent);outline:none;box-shadow:0 0 0 3px color-mix(in srgb,var(--mcl-cloud-accent) 14%,transparent)}
.mcl-cloud-template-field{position:relative}
.mcl-cloud-template-picker{position:relative;display:flex;flex-direction:column;min-width:0}
.mcl-cloud-template-trigger{display:flex;align-items:center;gap:10px;width:100%;min-height:58px;padding:7px;border:1px solid var(--mcl-cloud-border-strong);border-radius:10px;background:var(--mcl-cloud-surface);color:var(--mcl-cloud-text);text-align:left;cursor:pointer;transition:border-color .16s ease,background-color .16s ease,box-shadow .16s ease}
.mcl-cloud-template-trigger:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,color-mix(in srgb,var(--mcl-cloud-text) 16%,transparent));background:color-mix(in srgb,var(--mcl-cloud-text) 2.5%,var(--mcl-cloud-surface))}
.mcl-cloud-template-trigger[data-open="true"]{border-color:var(--mcl-cloud-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--mcl-cloud-accent) 10%,transparent)}
.mcl-cloud-template-trigger:disabled{opacity:.55;cursor:default}
.mcl-cloud-template-trigger-main{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 auto}
.mcl-cloud-template-placeholder{font-size:12px;color:var(--mcl-cloud-text-2)}
.mcl-cloud-template-thumb{position:relative;flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:46px;height:46px;overflow:hidden;border:1px solid var(--mcl-cloud-border);border-radius:8px;background:linear-gradient(145deg,color-mix(in srgb,var(--mcl-cloud-text) 10%,transparent),color-mix(in srgb,var(--mcl-cloud-text) 4%,transparent));color:var(--mcl-cloud-text-2)}
.mcl-cloud-template-thumb-letter{font-size:16px;font-weight:650;letter-spacing:-.02em;opacity:.7}
.mcl-cloud-template-thumb-image{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover;object-position:top center}
.mcl-cloud-template-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto}
.mcl-cloud-template-name{font-size:12.5px;font-weight:600;line-height:1.35;color:var(--mcl-cloud-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcl-cloud-template-desc{font-size:10.5px;line-height:1.45;color:var(--mcl-cloud-text-2);display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.mcl-cloud-template-chevron{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;color:var(--mcl-cloud-text-2);transition:transform .18s cubic-bezier(.2,.7,.2,1)}
.mcl-cloud-template-trigger[data-open="true"] .mcl-cloud-template-chevron{transform:rotate(180deg)}
.mcl-cloud-template-chevron svg{display:block}
.mcl-cloud-template-popover{position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:6;overflow:hidden;border:1px solid var(--mcl-cloud-border-strong);border-radius:10px;background:var(--mcl-cloud-surface);box-shadow:0 16px 36px -18px var(--dsw-alias-bg-mask-3,rgba(0,0,0,.4)),0 4px 12px -8px var(--dsw-alias-bg-mask-2,rgba(0,0,0,.18));animation:mcl-cloud-pop-in .16s cubic-bezier(.2,.7,.2,1) both}
.mcl-cloud-template-list{display:flex;flex-direction:column;gap:2px;max-height:174px;overflow:auto;overscroll-behavior:contain;padding:4px}
.mcl-cloud-template-option{display:flex;align-items:center;gap:10px;width:100%;padding:6px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--mcl-cloud-text);text-align:left;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}
.mcl-cloud-template-option:hover:not(:disabled){background:color-mix(in srgb,var(--mcl-cloud-text) 6%,transparent)}
.mcl-cloud-template-option[aria-selected="true"]{border-color:color-mix(in srgb,var(--mcl-cloud-accent) 22%,transparent);background:color-mix(in srgb,var(--mcl-cloud-accent) 7%,transparent)}
.mcl-cloud-template-option:disabled{opacity:.55;cursor:default}
.mcl-cloud-template-option .mcl-cloud-template-thumb{width:52px;height:40px;border-radius:6px}
.mcl-cloud-template-option .mcl-cloud-template-thumb-letter{font-size:14px}
.mcl-cloud-template-option .mcl-cloud-template-name{font-size:12px}
.mcl-cloud-template-check{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:999px;background:var(--mcl-cloud-accent);color:var(--mcl-cloud-surface)}
.mcl-cloud-template-check svg{display:block}
.mcl-cloud-template-skeleton{display:flex;flex-direction:column;gap:4px}
.mcl-cloud-template-skeleton-row{display:flex;align-items:center;gap:10px;padding:6px;border:1px solid var(--mcl-cloud-border);border-radius:8px;animation:mcl-cloud-pulse 1.4s ease-in-out infinite}
.mcl-cloud-template-skeleton-thumb{flex:0 0 auto;width:52px;height:40px;border-radius:6px;background:color-mix(in srgb,var(--mcl-cloud-text) 7%,transparent)}
.mcl-cloud-template-skeleton-lines{display:flex;flex-direction:column;gap:6px;flex:1 1 auto}
.mcl-cloud-template-skeleton-lines>span{height:8px;border-radius:999px;background:color-mix(in srgb,var(--mcl-cloud-text) 6%,transparent)}
.mcl-cloud-template-skeleton-lines>span:first-child{width:46%}
.mcl-cloud-template-skeleton-lines>span:last-child{width:78%}
.mcl-cloud-create-inline-error{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--mcl-cloud-danger) 30%,transparent);border-radius:8px;background:color-mix(in srgb,var(--mcl-cloud-danger) 7%,transparent);color:var(--mcl-cloud-danger);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.mcl-cloud-create-inline-error .mcl-cloud-link-button{flex:0 0 auto;color:inherit;font-weight:600}
.mcl-cloud-create-hint{font-size:11px;line-height:1.5;color:var(--mcl-cloud-text-2)}
.mcl-cloud-create-empty{padding:10px;border:1px dashed var(--mcl-cloud-border-strong);border-radius:8px;color:var(--mcl-cloud-text-2);font-size:11px;line-height:1.5;text-align:center}
.mcl-cloud-textarea{height:72px;min-height:72px;padding:8px 10px;line-height:1.5;resize:none}
.mcl-cloud-create-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;padding:11px 20px;border-top:1px solid var(--mcl-cloud-border);background:color-mix(in srgb,var(--mcl-cloud-text) 2%,var(--mcl-cloud-surface))}
.mcl-cloud-create-quota{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-variant-numeric:tabular-nums;color:var(--mcl-cloud-text-2)}
.mcl-cloud-create-quota[data-full="true"]{color:var(--mcl-cloud-danger)}
.mcl-cloud-create-buttons{display:flex;align-items:center;gap:8px;flex:0 0 auto;margin-left:auto}
.mcl-cloud-create-actions .mcl-cloud-button{min-height:32px;padding:0 14px;border-radius:8px;font-size:12.5px;font-weight:600}
.mcl-cloud-create-actions .mcl-cloud-create-cancel{border-color:transparent;background:transparent;color:var(--mcl-cloud-text-2)}
.mcl-cloud-create-actions .mcl-cloud-create-cancel:hover:not(:disabled){background:color-mix(in srgb,var(--mcl-cloud-text) 7%,transparent);color:var(--mcl-cloud-text)}
.mcl-cloud-create-actions .mcl-cloud-create-submit{min-width:96px}
@keyframes mcl-cloud-fade-in{from{opacity:0}to{opacity:1}}
@keyframes mcl-cloud-dialog-in{from{opacity:0;transform:translateY(6px) scale(.992)}to{opacity:1;transform:none}}
@keyframes mcl-cloud-pop-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@keyframes mcl-cloud-pulse{0%,100%{opacity:.55}50%{opacity:1}}
.mcl-cloud-button.mcl-cloud-primary{background:var(--mcl-cloud-accent);border-color:var(--mcl-cloud-accent);color:var(--mcl-cloud-bg)}
.mcl-cloud-button.mcl-cloud-primary:hover:not(:disabled){background:var(--mcl-cloud-accent);opacity:.88}
.mcl-cloud-muted{font-size:12px;color:var(--mcl-cloud-text-2)}
.mcl-cloud-options{display:flex;flex-direction:column;gap:8px}
.mcl-cloud-option{display:flex;flex-direction:column;gap:4px;width:100%;padding:10px 12px;border:1px solid var(--mcl-cloud-border);border-radius:10px;background:var(--mcl-cloud-surface);color:inherit;font:inherit;text-align:left;cursor:pointer;transition:border-color .16s ease,background-color .16s ease}
.mcl-cloud-option:hover:not(:disabled){border-color:var(--mcl-cloud-border-strong);background:color-mix(in srgb,var(--mcl-cloud-text) 7%,transparent)}
.mcl-cloud-option-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.mcl-cloud-option-name{min-width:0;font-weight:600;color:var(--mcl-cloud-text);word-break:break-word}
.mcl-cloud-option-desc{font-size:12px;line-height:1.5;color:var(--mcl-cloud-text-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.mcl-cloud-option-frozen{font-size:10.5px;line-height:1.4;color:var(--dsw-alias-state-warn-primary);overflow-wrap:anywhere}
.mcl-cloud-pill{padding:1px 6px;border:1px solid var(--mcl-cloud-border-strong);border-radius:999px;background:var(--mcl-cloud-surface-2);color:var(--mcl-cloud-text-2);font-size:10px}
.mcl-cloud-empty{display:flex;flex-direction:column;gap:6px;align-items:flex-start;padding:10px 2px}
.mcl-cloud-empty-title{font-weight:600}
.mcl-cloud-render{flex:1 1 auto;display:flex;flex-direction:column;gap:6px;min-height:0}
.mcl-cloud-toolbar{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.mcl-cloud-banner{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--mcl-cloud-danger);border-radius:8px;color:var(--mcl-cloud-danger);font-size:12px}
.mcl-cloud-banner-text{flex:1 1 auto;min-width:0;word-break:break-word}
.mcl-cloud-surface{flex:1 1 auto;min-height:0;position:relative;overflow:hidden;border:1px solid var(--mcl-cloud-border);border-radius:10px;background:var(--mcl-cloud-surface)}
/* Stay the scroll owner after ThemeInjector adds .mcl-root{overflow:visible}. */
.mcl-cloud-surface .mcl-cloud-host{position:absolute;inset:0;overflow:auto;overscroll-behavior:contain}
.mcl-cloud-page{position:absolute;inset:0;overflow:auto;overscroll-behavior:contain}
.mcl-cloud-page[hidden]{display:none}
.mcl-cloud-loading{position:absolute;inset:0;z-index:5;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:var(--mcl-cloud-surface);color:var(--mcl-cloud-text-2);font-size:12px}
.mcl-cloud-spinner{width:22px;height:22px;border-radius:50%;border:2px solid var(--mcl-cloud-border-strong);border-top-color:var(--mcl-cloud-accent);animation:mcl-cloud-spin .8s linear infinite}
.mcl-cloud-overlay{position:absolute;inset:0;z-index:6;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:16px;text-align:center;background:var(--mcl-cloud-surface);color:var(--mcl-cloud-text);font-size:12px}
.mcl-cloud-overlay-title{font-weight:600}
.mcl-cloud-empty-overlay{gap:6px}
.mcl-cloud-empty-overlay .mcl-cloud-overlay-title{font-size:13px;letter-spacing:-.01em}
.mcl-cloud-empty-overlay .mcl-cloud-hint{max-width:36ch}
.mcl-cloud-tab-title{display:flex;align-items:center;gap:5px;min-width:0;color:inherit;font:inherit}
.mcl-cloud-chip{padding:1px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:inherit;cursor:pointer;font:inherit}
.mcl-cloud-tab-badge{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;color:var(--dsw-alias-label-secondary)}
.mcl-cloud-tab-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion: reduce){
.mcl-cloud-button,.mcl-cloud-option,.mcl-cloud-icon-button,.mcl-cloud-input,.mcl-cloud-create-mode,.mcl-cloud-template-trigger,.mcl-cloud-template-option{transition:none}
.mcl-cloud-modal-backdrop,.mcl-cloud-create-modal,.mcl-cloud-template-popover,.mcl-cloud-template-skeleton-row{animation:none}
.mcl-cloud-icon-button[data-busy="true"] svg{animation:none}
.mcl-cloud-status-button[data-state="connecting"] svg{animation:none}
.mcl-cloud-spinner{animation:none}
}
@media (max-width:360px){
.mcl-cloud-chooser-head{align-items:flex-start}
.mcl-cloud-new-space{width:100%;margin-left:0}
.mcl-cloud-entitlement{align-items:flex-start;flex-direction:column}
.mcl-cloud-code-row{flex-wrap:wrap}
.mcl-cloud-code-row .mcl-cloud-button{max-width:none;width:100%;min-height:34px}
.mcl-cloud-create-head{padding:16px 16px 12px}
.mcl-cloud-create-body{padding:14px 16px 16px}
.mcl-cloud-create-actions{padding:10px 16px}
.mcl-cloud-create-actions .mcl-cloud-button{flex:1 1 0;min-height:34px}
.mcl-cloud-template-thumb{width:42px;height:42px}
.mcl-cloud-template-option .mcl-cloud-template-thumb{width:46px;height:36px}
}
`

/* ------------------------------------------------------------------ */
/* Plugin entry.                                                       */
/* ------------------------------------------------------------------ */

function apply(ctx) {
  const t = translator(ctx)
  const slots = ctx.get ? ctx.get('slots') : ctx.slots
  const tabs = ctx.get ? ctx.get('sidebarRightTabs') : ctx.sidebarRightTabs
  const sidebarRight = ctx.get ? ctx.get('sidebarRight') : ctx.sidebarRight
  const inputTriggers = ctx.get ? ctx.get('inputTriggers') : ctx.inputTriggers
  const uiConversation = ctx.get ? ctx.get('uiConversation') : ctx.uiConversation

  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.mclCloudSpace = '1'
    style.textContent = STYLES
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'mcl-cloud-space: styles')

  if (tabs && typeof tabs.register === 'function') {
    ctx.effect(() => tabs.register({
      id: TAB_ID,
      kind: TAB_KIND,
      keepMounted: true,
      multiple: true,
      title: () => t('tabTitle'),
      guide: [{ id: 'cloud-space', order: 10, title: () => t('guideTitle'), description: () => t('guideDescription') }],
    }), 'mcl-cloud-space: tab type')
  }

  if (slots && typeof slots.inject === 'function') {
    ctx.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
      name: 'sidebar.right.pane.tab',
      key: TAB_ID,
      locale: NS,
      inject: () => ({ t }),
    }, CloudPanel)), 'mcl-cloud-space: tab body')

    ctx.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: TAB_ID,
      locale: NS,
      inject: () => ({ t }),
    }, CloudTabTitle)), 'mcl-cloud-space: tab title')
  }

  const cloudSpaceSource = {
    trigger: '/',
    name: REFERENCE_SOURCE,
    order: 20,
    showGroupTitle: true,
    async candidates(_session, { query, signal }) {
      let spaces
      try {
        spaces = await fetchCloudSpaces()
      } catch (error) {
        if (signal?.aborted) return []
        const authRequired = error?.status === 401 || error?.code === 'AUTH_REQUIRED'
        return [{
          name: authRequired ? '先登录 Mesocosm' : '无法加载云 Space',
          label: authRequired ? '先登录 Mesocosm' : '无法加载云 Space',
          description: authRequired
            ? '登录后即可用 / 引用云 Space'
            : (error?.message || '请稍后重试'),
          icon: 'folder',
          value: JSON.stringify({ error: true, authRequired }),
        }]
      }
      if (signal?.aborted) return []
      const rawNeedle = String(query || '').trim().toLowerCase()
      const needle = ['cloud-space', 'cloudspace', 'cloud', 'space', 'spaces'].includes(rawNeedle)
        ? ''
        : rawNeedle
      return spaces
        .filter(space => !needle
          || space.id.toLowerCase().includes(needle)
          || (space.name || '').toLowerCase().includes(needle)
          || (space.description || '').toLowerCase().includes(needle))
        .map(space => ({
          name: space.name || space.id,
          label: space.name || space.id,
          description: space.description || '',
          icon: 'folder',
          value: JSON.stringify({ id: space.id, name: space.name || space.id }),
        }))
    },
    warm() { void fetchCloudSpaces().catch(() => undefined) },
    onPick(pick) {
      let value = {}
      try { value = JSON.parse(pick?.candidate?.value || '{}') } catch {}
      if (value?.error === true) {
        openCloudSpaceTab(sidebarRight, null)
        return 'handled'
      }
      const space = { id: value.id, name: value.name || pick?.candidate?.label || value.id }
      if (!space.id) return undefined
      openCloudSpaceTab(sidebarRight, space)
      return {
        insert: {
          source: REFERENCE_SOURCE,
          ref: space.id,
          label: space.name,
          appearance: 'folder',
          clipboardText: `${REFERENCE_PREFIX}${space.id}`,
        },
      }
    },
    openReference(_session, reference) {
      const ref = typeof reference === 'string' ? reference : reference?.ref
      if (!ref) return false
      const space = findCloudSpace(ref) || { id: ref, name: ref }
      openCloudSpaceTab(sidebarRight, space)
      return true
    },
    async matchEnter(_session, line) {
      const match = String(line || '').trim().match(/^\/cloud-space(?:\s+|-)([A-Za-z0-9_-]{1,64})$/u)
      if (match === null) return undefined
      const spaces = await fetchCloudSpaces().catch(() => [])
      const space = spaces.find(item => item.id === match[1] || item.name === match[1] || item.slug === match[1])
        || { id: match[1], name: match[1] }
      openCloudSpaceTab(sidebarRight, space)
      return {
        insert: {
          source: REFERENCE_SOURCE,
          ref: space.id,
          label: space.name,
          appearance: 'folder',
          clipboardText: `${REFERENCE_PREFIX}${space.id}`,
        },
      }
    },
    codec: {
      clipboardText(ref) {
        const space = findCloudSpace(ref)
        return space ? `${REFERENCE_PREFIX}${space.id}` : `${REFERENCE_PREFIX}${ref}`
      },
      async serialize(ref) {
        const space = findCloudSpace(ref)
        return space ? `${REFERENCE_PREFIX}${space.id}` : `${REFERENCE_PREFIX}${ref}`
      },
    },
  }

  if (inputTriggers && typeof inputTriggers.registerSource === 'function') {
    ctx.effect(() => inputTriggers.registerSource(cloudSpaceSource), 'mcl-cloud-space: / source')
  }

  if (uiConversation?.userText && typeof uiConversation.userText.register === 'function') {
    ctx.effect(() => uiConversation.userText.register(cloudSpaceReferenceRule), 'mcl-cloud-space: user text rule')
    if (slots && typeof slots.inject === 'function') {
      ctx.effect(() => slots.inject('conversation.user.text.node', () => slots.register({
        name: 'conversation.user.text.node',
        key: 'mcl-cloud-space',
        locale: NS,
        inject: () => ({
          t,
          openSpace: data => {
            if (!data?.spaceId) return
            openCloudSpaceTab(sidebarRight, { id: data.spaceId, name: data.label || data.spaceId })
          },
        }),
      }, CloudSpaceTextChip)), 'mcl-cloud-space: user text chip')
    }
  }
}

exports.name = 'mcl-cloud-space-client'
exports.inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'inputTriggers', 'uiConversation']
exports.apply = apply
exports.__internals = { CLOUD_PAGE_RENDER_ADAPTER, resolveRuntimeMethodName, STYLES, CloudPanel, zh, en }
