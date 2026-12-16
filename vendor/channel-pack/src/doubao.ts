/**
 * 豆包工作（www.doubao.com）协议常量、凭据类型与纯函数。
 *
 * 端点与帧格式来自对网页版协议的手工记录（不可信外部参考只读，不执行其脚本）：
 * - 登录态探测：`POST /passport/account/info/v2/`
 * - 模型目录：`POST /alice/slot/action_bar_v3/brief_list`
 * - 对话：`POST /chat/completion`（自定义 SSE 帧，非 OpenAI 格式）
 * - 签到：`POST /alice/ug/campaign/landing/checkin`
 * - 余额：`POST /alice/commerce/sale/subscription/quota/summary/`
 *
 * ## 网关文本铁律（最高优先级）
 *
 * 本文件**不构造任何 gateway-authored text**。参考实现里的 `SAFE_PREFIX`、
 * `[用户]` / `[助手]` / `[工具结果]` 前缀、`[较早的历史已省略]`、
 * `…（内容过长，已截断）` 等一律不移植：`toDoubaoPrompt()` 只做**原文拼接**
 * （用空行分隔），既不写角色标签，也不写任何说明句、省略提示或安全前缀。
 *
 * 取舍：豆包 `/chat/completion` 的请求体只有一条当前用户消息，历史靠服务端
 * `conversation_id` 保存；在「零注入」约束下，多轮角色与工具结果无法可靠地
 * 塞进这一段 prompt（写 `[用户]` 之类标签就是替用户说话）。因此本基础层只做
 * 原文保真：调用方若需要多轮上下文，应传 `conversationId` 复用服务端会话，
 * **不要**指望网关往文本里补角色。工具调用 / 工具结果本层不支持（见报告）。
 *
 * ## usage
 *
 * 上游不返回 token usage；本层任何解析函数都不产出 usage，`extra.usage`
 * 一律省略，绝不编造 0 或猜测值。
 */

/** 动态 query / header 的指纹派生输入只允许这三枚 cookie（不读操作系统信息）。 */
const FINGERPRINT_COOKIES = ['sessionid', 'ttwid', 's_v_web_id'] as const

export const DOUBAO_PROVIDER = 'doubao'
export const DOUBAO_SERVER = 'https://www.doubao.com'
export const DOUBAO_CHAT_PATH = '/chat/completion'
export const DOUBAO_APP_VERSION = '3.45.7'
/** 伪装成浏览器即可，固定值；不读取本机平台（WSL 无头环境没有意义）。 */
export const DOUBAO_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'
export const DOUBAO_DEFAULT_BOT_ID = '7338286299411103781'

export const DOUBAO_CLIENT = {
  aid: 497858,
  real_aid: 497858,
  version_code: 20800,
  chromium: '147.0.7727.149',
  runtime_version: DOUBAO_APP_VERSION,
} as const

/** 上游业务码；语义原样保留，不改写、不吞掉。 */
export const DOUBAO_ERROR = {
  /** 登录态过期：凭据失效，必须重新粘贴 cookie。 */
  SESSION_EXPIRED: '710012001',
  /** 风控 / 限速：有限次退避重试，仍失败就切换账号。 */
  RISK_CONTROL: '710022004',
  /** 任务运行时不可用：确定性拒绝，绝不原地重试打满。 */
  RUNTIME_UNAVAILABLE: '710010702',
  /** 系统错误：确定性拒绝。 */
  SYSTEM_ERROR: '710020702',
  /** 输入过长：客户端输入问题，确定性拒绝，不重试。 */
  INVALID_PARAM: '710020202',
  /** 并发槽满：可有限次退避重试 / 切换账号。 */
  CONCURRENT_SLOTS_FULL: 'TM.00001041',
} as const

export type DoubaoErrorCode = typeof DOUBAO_ERROR[keyof typeof DOUBAO_ERROR]

export const DOUBAO_ENDPOINTS = {
  accountInfo: '/passport/account/info/v2/',
  models: '/alice/slot/action_bar_v3/brief_list',
  chat: DOUBAO_CHAT_PATH,
  checkin: '/alice/ug/campaign/landing/checkin',
  quota: '/alice/commerce/sale/subscription/quota/summary/',
  launch: '/alice/user/launch',
  campaignDetail: '/alice/ug/campaign/v3/detail',
} as const

/** SSE 帧名（豆包自定义，不是 OpenAI 的 `data: {...}` / `[DONE]`）。 */
export const DOUBAO_SSE_EVENTS = {
  ACK: 'SSE_ACK',
  ERROR: 'STREAM_ERROR',
  MESSAGE_NOTIFY: 'STREAM_MSG_NOTIFY',
  CHUNK: 'STREAM_CHUNK',
  CHUNK_DELTA: 'CHUNK_DELTA',
  REPLY_END: 'SSE_REPLY_END',
} as const

/** 回答块与思考块；思考块的文本必须丢弃，否则推理过程会混进回答。 */
const ANSWER_BLOCK_TYPE = 10000
const THINKING_BLOCK_TYPE = 10040
const CHAT_AGENT_MODE = 2
const TASK_AGENT_MODE = 1

/** 用户粘贴的 cookie 凭据形状；uid / source 可选，不存其它内容。 */
export interface DoubaoCredential {
  cookieHeader: string
  uid?: string
  source?: string
  savedAtMs?: number
}

export interface DoubaoReasoningOption {
  level: string
  name: string
}

export interface DoubaoRemoteModel {
  id: string
  name: string
  contextWindow: number
  ratio: string
  tags: string[]
  reasoning: DoubaoReasoningOption[]
  /** 工作任务模式（agent_mode=1），运行时在豆包客户端进程里，外部会话会确定性拒绝。 */
  isTaskMode: boolean
}

export interface DoubaoQuotaWindow {
  kind: string
  label: string
  total: number
  used: number
  left: number
  percent: number
  startAt: number
  endAt: number
  exhausted: boolean
  lessThanOnePercent: boolean
}

export interface DoubaoQuota {
  planName: string
  planShort: string
  active: boolean
  windows: DoubaoQuotaWindow[]
  /**
   * 官方额度面板在 `quota_remaining_amount` 存在时直接显示「可用额度」，
   * 不再从明细窗口里凑数字（2026-12-16 官方懒加载 chunk 实证）。
   * 这里原样保留解析出的数值；没有就是 undefined，绝不编 0。
   */
  remainingAmount?: number
  exhausted: boolean
  at: number
}

export interface DoubaoAccountInfo {
  uid: string
  name: string
  avatar: string
}

export interface DoubaoSseFrame {
  id: string
  event: string
  data: string
}

/** 上游失败分类：决定是否可以原地有限重试。 */
export type DoubaoFailureKind = 'auth' | 'retryable' | 'deterministic' | 'system' | 'transport'

export class DoubaoError extends Error {
  readonly code: string
  readonly status?: number

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'DoubaoError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

/** 把上游业务码归类；`deterministic` / `system` 一律不原地重试。 */
export function doubaoFailureKind(code: string): DoubaoFailureKind {
  switch (code) {
    case DOUBAO_ERROR.SESSION_EXPIRED: return 'auth'
    case DOUBAO_ERROR.RISK_CONTROL:
    case DOUBAO_ERROR.CONCURRENT_SLOTS_FULL: return 'retryable'
    case DOUBAO_ERROR.RUNTIME_UNAVAILABLE:
    case DOUBAO_ERROR.INVALID_PARAM: return 'deterministic'
    case DOUBAO_ERROR.SYSTEM_ERROR: return 'system'
    default: return 'transport'
  }
}

/** 仅风控/限速与并发槽满允许「零字节已发出」时的有限退避重试。 */
export function isDoubaoRetryable(code: string): boolean {
  return doubaoFailureKind(code) === 'retryable'
}

/** 用 UUID v4；Node 内置实现，不依赖浏览器或本机平台。 */
function newId(): string {
  try {
    // 延迟取用，避免在某些只提供 webcrypto 的宿主里顶层解析失败。
    return globalThis.crypto?.randomUUID?.() ?? fallbackUuid()
  } catch {
    return fallbackUuid()
  }
}

function fallbackUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16)
    return (char === 'x' ? value : (value & 0x3) | 0x8).toString(16)
  })
}

/** 从粘贴的整串 cookie 里取一个字段的值（只认 `name=...`）。 */
export function doubaoCookieValue(cookieHeader: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`).exec(cookieHeader)
  return match ? match[1] : ''
}

/** 仅这三枚 cookie 参与指纹派生；缺 s_v_web_id 时从 sessionid/ttwid 确定性派生。 */
export function doubaoFingerprintSeed(cookieHeader: string): string {
  const session = doubaoCookieValue(cookieHeader, 'sessionid')
  if (session !== '') return session
  const ttwid = doubaoCookieValue(cookieHeader, 'ttwid')
  if (ttwid !== '') return ttwid
  const web = doubaoCookieValue(cookieHeader, 's_v_web_id')
  return web !== '' ? web : 'anon'
}

/** 19 位数字 id；用 BigInt 避免 JS number 在 9e18 量级丢精度。 */
function digitId(seed: string, salt: string): string {
  let hash = 0n
  const text = `${salt}:${seed}`
  const modulus = 9_000_000_000_000_000_000n
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31n + BigInt(text.charCodeAt(index))) % modulus
  }
  return (7_000_000_000_000_000_000n + hash).toString().slice(0, 19)
}

/** 对齐 dsh buildQuery：所有标识都由凭据 cookie 派生，绝不读 Windows / 本机信息。 */
export function buildDoubaoQuery(
  cookieHeader = '',
  extra: Record<string, string | number | boolean | undefined | null> = {},
): string {
  const seed = doubaoFingerprintSeed(cookieHeader)
  const webId = doubaoCookieValue(cookieHeader, 's_v_web_id')
  const fp = webId !== '' ? webId : `verify_${digitId(seed, 'fp').slice(0, 16)}`
  const params = new URLSearchParams({
    aid: String(DOUBAO_CLIENT.aid),
    real_aid: String(DOUBAO_CLIENT.real_aid),
    device_id: digitId(seed, 'device'),
    web_id: digitId(seed, 'web'),
    tea_uuid: digitId(seed, 'tea'),
    fp,
    version_code: String(DOUBAO_CLIENT.version_code),
    pc_version: DOUBAO_APP_VERSION,
    doubao_pc_version: DOUBAO_APP_VERSION,
    pkg_type: 'release_version',
    device_platform: 'web',
    doubao_device_platform: 'web',
    web_platform: 'browser',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
    tz_name: 'Asia/Shanghai',
    samantha_web: '1',
    'use-olympus-account': '1',
    web_tab_id: newId(),
  })
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) params.set(key, String(value))
  }
  return params.toString()
}

/** 对齐 dsh buildHeaders；`x-flow-trace` 每次请求新生成，只用随机数与时钟。 */
export function buildDoubaoHeaders(
  cookieHeader: string,
  options: { accept?: string } = {},
): Record<string, string> {
  const flow = `${newId().replace(/-/g, '')}${newId().replace(/-/g, '').slice(0, 16)}`
  return {
    'Cookie': cookieHeader,
    'User-Agent': DOUBAO_USER_AGENT,
    'Origin': DOUBAO_SERVER,
    'Referer': `${DOUBAO_SERVER}/chat/`,
    'accept': options.accept ?? '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'Agw-Js-Conv': 'str',
    'x-flow-trace': `04-${flow}-${Date.now().toString(16)}-01`,
    'last-event-id': 'undefined',
    'Content-Type': 'application/json',
  }
}

/** 把粘贴文本规范化为 cookie 头；兼容 `"cookie": "..."` 的 JSON 片段。 */
export function parseDoubaoCookieText(text: string): string {
  const raw = String(text ?? '').trim()
  if (raw === '') return ''
  const fromJson = /"cookie"\s*:\s*"([^"]+)"/i.exec(raw)
  const body = fromJson ? fromJson[1] : raw
  return body
    .replace(/\r?\n/g, ' ')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.includes('=') && !part.toLowerCase().startsWith('cookie:'))
    .join('; ')
}

/** 凭据 JSON → 结构化对象；只认非空的 cookieHeader。 */
export function parseDoubaoCredential(value: string): DoubaoCredential | undefined {
  try {
    const parsed = JSON.parse(value) as Partial<DoubaoCredential>
    if (typeof parsed !== 'object' || parsed === null) return undefined
    if (typeof parsed.cookieHeader !== 'string' || parsed.cookieHeader.length === 0) return undefined
    return {
      cookieHeader: parsed.cookieHeader,
      ...typeof parsed.uid === 'string' ? { uid: parsed.uid } : {},
      ...typeof parsed.source === 'string' ? { source: parsed.source } : {},
      ...typeof parsed.savedAtMs === 'number' ? { savedAtMs: parsed.savedAtMs } : {},
    }
  } catch {
    return undefined
  }
}

/** cookie 里必须有 sessionid / sessionid_ss，否则无法登录。 */
export function hasDoubaoSession(cookieHeader: string): boolean {
  return /(?:^|;\s*)(sessionid|sessionid_ss)=[^;\s]+/.test(cookieHeader)
}

/** 从 `multi_sids` 或 `sessionid` 推一个稳定 uid（只用于账号去重/展示）。 */
export function uidFromDoubaoCookie(cookieHeader: string): string {
  const multi = /(?:^|;\s*)multi_sids=([^;]+)/.exec(cookieHeader)
  if (multi) {
    try {
      const uid = decodeURIComponent(multi[1]).split(':')[0]
      if (/^\d{6,}$/.test(uid)) return uid
    } catch {
      // 畸形转义就退回 sessionid 派生。
    }
  }
  const session = doubaoCookieValue(cookieHeader, 'sessionid')
  return session !== '' ? `s_${session.slice(0, 12)}` : ''
}

/** 用户可见身份：优先 uid，其次从 sessionid 派生短摘要；绝不回显整串 cookie。 */
export function doubaoIdentityOf(credential: DoubaoCredential): string {
  const uid = credential.uid ?? uidFromDoubaoCookie(credential.cookieHeader)
  if (uid !== '') return uid
  const seed = doubaoFingerprintSeed(credential.cookieHeader)
  return `doubao_${digitId(seed, 'identity').slice(-8)}`
}

export interface DoubaoMessageLike {
  role?: string
  content?: unknown
}

/**
 * 从 harness content 提取纯文本：string 原样；块数组只拼 `text` 字段。
 *
 * ⚠️ 图片 / 音频等块被**忽略**，不写 `[图片]` 之类占位文字 —— 那是网关自造文本。
 * 角色也不在这里处理：调用方若要区分角色，只能用结构化字段，不能往文本里加标签。
 */
export function extractDoubaoText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      out.push(block)
      continue
    }
    if (block !== null && typeof block === 'object') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') out.push(text)
    }
  }
  return out.join('\n').trim()
}

/**
 * 多轮消息 → 单段 prompt：**只做原文拼接**，用空行分隔，不注入任何句子。
 *
 * 不写 SAFE_PREFIX、不写 `[用户]/[助手]/[工具结果]`、不写省略提示、不写截断说明；
 * system 原文排在最前（同样是客户端原文，不是网关提示词）。角色信息不进文本 ——
 * 上游协议没有 role 字段，写进去就是替用户说话。需要保真的多轮对话请改用
 * `conversationId` 走服务端会话。
 */
export function toDoubaoPrompt(
  messages: readonly DoubaoMessageLike[],
  system?: string,
): string {
  const rows: string[] = []
  if (typeof system === 'string' && system.trim() !== '') rows.push(system.trim())
  for (const message of messages) {
    const text = extractDoubaoText(message?.content)
    if (text !== '') rows.push(text)
  }
  return rows.join('\n\n')
}

export interface DoubaoChatOptions {
  modelId?: string
  taskMode?: boolean
  reasoningLevel?: number
  conversationId?: string
}

/** 构造 `/chat/completion` 请求体；`prompt` 必须是原文，本函数不再拼接任何文字。 */
export function buildDoubaoChatBody(prompt: string, options: DoubaoChatOptions = {}): Record<string, unknown> {
  const modelKey = options.modelId ?? '0'
  const taskMode = options.taskMode === true
  const agentMode = taskMode ? TASK_AGENT_MODE : CHAT_AGENT_MODE
  const modeId = taskMode ? '3' : '1'
  const requested = options.reasoningLevel
  const reasoningLevel = typeof requested === 'number' && Number.isFinite(requested) ? requested : 3
  const localMessageId = newId()
  const plainTaskParam = {
    runtime_type: 0,
    agent_task_param: {},
    project_id: '',
    server_do_compare: true,
  }
  const newConversation = options.conversationId === undefined || options.conversationId === ''
  const modelExtraParams = taskMode
    ? { input_token_limit: '256k', ...(modelKey === 'seed-lite-7b' ? { reasoning_effort: String(reasoningLevel) } : {}) }
    : {}
  return {
    messages: [
      {
        local_message_id: localMessageId,
        message_status: 0,
        content_block: [
          {
            block_type: ANSWER_BLOCK_TYPE,
            block_id: newId(),
            parent_id: '',
            meta_info: [],
            extra_info: {},
            append_fields: [],
            content: {
              // 客户端原文，逐字下发；不拼接任何网关文本。
              text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: Date.now(),
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: agentMode,
      tts_switch: false,
      need_deep_think: taskMode ? 10001 : 0,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: newId(),
      start_seq: 0,
      need_create_conversation: newConversation,
      conversation_init_option: { need_ack_conversation: true },
      ...(taskMode && newConversation ? { conversation_mode: 2 } : {}),
      conversation_init_ext: { model_item_key: modelKey, reasoning_effort: String(reasoningLevel), mode_id: modeId },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: plainTaskParam,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: { model_item_key: modelKey, model_extra_params: modelExtraParams, reasoning_effort: reasoningLevel },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: taskMode && newConversation ? '2' : '',
        mode_id: modeId,
        model_item_key: modelKey,
        agent_mode: String(agentMode),
        reasoning_effort: String(reasoningLevel),
        provider_id: '',
      },
    },
    client_meta: {
      local_conversation_id: `local_${newId()}`,
      conversation_id: options.conversationId ?? '',
      bot_id: DOUBAO_DEFAULT_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: taskMode ? '10001' : '0',
      sub_conv_firstmet_type: '1',
      general_task_param: JSON.stringify(plainTaskParam),
      collection_id: '',
      is_finish: '1',
      conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
      commerce_credit_config_enable: '0',
    },
  }
}

/** 增量 SSE 拆帧；返回未闭合的剩余缓冲，由调用方继续喂入。 */
export function parseDoubaoSseFrames(buffer: string): { frames: DoubaoSseFrame[]; rest: string } {
  const frames: DoubaoSseFrame[] = []
  let rest = buffer
  for (;;) {
    const boundary = rest.search(/\r?\n\r?\n/)
    if (boundary < 0) break
    const block = rest.slice(0, boundary)
    rest = rest.slice(boundary).replace(/^(\r?\n){2}/, '')
    const frame: DoubaoSseFrame = { id: '', event: '', data: '' }
    for (const line of block.split(/\r?\n/)) {
      if (line === '' || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      if (colon < 0) continue
      const field = line.slice(0, colon).trim()
      const value = line.slice(colon + 1).trim()
      if (field === 'id') frame.id = value
      else if (field === 'event') frame.event = value
      else if (field === 'data') frame.data = value
    }
    if (frame.data !== '' || frame.event !== '') frames.push(frame)
  }
  return { frames, rest }
}

interface DoubaoTextState {
  thinkingIds: Set<string>
}

/** 递归收集回答文本；思考块（10040）连 id 一起记住，后续引用也丢弃。 */
export function collectDoubaoText(
  node: unknown,
  out: string[],
  state: DoubaoTextState = { thinkingIds: new Set() },
): void {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectDoubaoText(item, out, state)
    return
  }
  const record = node as Record<string, unknown>
  if (record.block_type === THINKING_BLOCK_TYPE && typeof record.block_id === 'string') {
    state.thinkingIds.add(record.block_id)
  }
  if (record.block_type === THINKING_BLOCK_TYPE) return
  const textBlock = record.text_block
  if (textBlock !== null && typeof textBlock === 'object') {
    const text = (textBlock as Record<string, unknown>).text
    if (typeof text === 'string' && text !== '') out.push(text)
  }
  if (typeof record.text === 'string' && record.text !== ''
    && record.content_block === undefined && record.message === undefined) {
    if (!(typeof record.id === 'string' && state.thinkingIds.has(record.id))) out.push(record.text)
  }
  for (const [key, value] of Object.entries(record)) {
    // text_block 已在上面处理；content_block / message 需要递归但不能重复算父节点的 text。
    if (key === 'text_block') continue
    if (typeof value === 'object' && value !== null) collectDoubaoText(value, out, state)
  }
}

function parseAmount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string') return 0
  const cleaned = value.replace(/[^\d.-]/g, '')
  const parsed = Number.parseFloat(cleaned)
  return Number.isFinite(parsed) ? parsed : 0
}

function readPayloadData(payload: unknown): unknown {
  if (payload === null || typeof payload !== 'object') return payload
  const record = payload as Record<string, unknown>
  return record.data ?? payload
}

function readMessage(payload: unknown): string {
  if (payload === null || typeof payload !== 'object') return ''
  const record = payload as Record<string, unknown>
  for (const key of ['msg', 'message', 'status_msg']) {
    if (typeof record[key] === 'string') return record[key] as string
  }
  return ''
}

/** `post()` 用：业务码非 0 就抛错；HTTP 401 统一映射成登录态过期。 */
export function assertDoubaoOk(payload: unknown, status: number): unknown {
  if (status === 401) {
    throw new DoubaoError(DOUBAO_ERROR.SESSION_EXPIRED, '登录态失效（HTTP 401）', 401)
  }
  if (payload === null || typeof payload !== 'object') return readPayloadData(payload)
  const record = payload as Record<string, unknown>
  const rawCode = record.code ?? record.status_code
  const code = typeof rawCode === 'number' || typeof rawCode === 'string' ? String(rawCode) : ''
  if (code !== '' && code !== '0') {
    throw new DoubaoError(code, readMessage(payload) || `上游业务码 ${code}`, status)
  }
  if (status < 200 || status >= 300) {
    throw new DoubaoError(`HTTP_${status}`, `HTTP ${status}`, status)
  }
  return readPayloadData(payload)
}

const MODEL_KEY_SHAPE = /^[\w.-]{1,64}$/
/** 官方枚举：H5=1 / D7=2 / SubscriptionTotal=3 / M1=4（懒加载 chunk 实证）。 */
const WINDOW_KINDS: Readonly<Record<number, string>> = {
  1: 'h5',
  2: 'd7',
  3: 'subscription-total',
  4: 'm1',
}

/** 目录响应 → 远端模型列表；只收形态合法的 key。 */
export function parseDoubaoModels(payload: unknown): DoubaoRemoteModel[] {
  const data = readPayloadData(payload)
  if (data === null || typeof data !== 'object') return []
  const entries = (data as Record<string, unknown>).entry_list
  if (!Array.isArray(entries)) return []
  const preferred = entries.find((entry) =>
    entry !== null && typeof entry === 'object'
    && (entry as Record<string, unknown>).action_bar_key === 'coco_deep_thinking')
  const menu = preferred ?? entries.find((entry) => {
    if (entry === null || typeof entry !== 'object') return false
    const conf = (entry as Record<string, unknown>).active_switch_conf
    if (conf === null || typeof conf !== 'object') return false
    const conf2 = (conf as Record<string, unknown>).menu_conf_v2
    if (conf2 === null || typeof conf2 !== 'object') return false
    const list = (conf2 as Record<string, unknown>).model_list
    return list !== null && typeof list === 'object'
      && Array.isArray((list as Record<string, unknown>).item_list)
  })
  if (menu === null || menu === undefined || typeof menu !== 'object') return []
  const conf = (menu as Record<string, unknown>).active_switch_conf
  const conf2 = conf !== null && typeof conf === 'object' ? (conf as Record<string, unknown>).menu_conf_v2 : undefined
  const list = conf2 !== null && conf2 !== undefined && typeof conf2 === 'object'
    ? (conf2 as Record<string, unknown>).model_list : undefined
  const items = list !== null && list !== undefined && typeof list === 'object'
    ? (list as Record<string, unknown>).item_list : undefined
  if (!Array.isArray(items)) return []
  const seen = new Set<string>()
  const models: DoubaoRemoteModel[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const key = String(record.model_item_key ?? record.key ?? '').trim()
    if (!MODEL_KEY_SHAPE.test(key) || seen.has(key)) continue
    seen.add(key)
    const name = String(record.name ?? record.title ?? key).trim()
    const tagList = Array.isArray(record.tag_list)
      ? record.tag_list.map((tag) => tag !== null && typeof tag === 'object'
        ? String((tag as Record<string, unknown>).text ?? '') : '').filter((tag) => tag !== '')
      : []
    const ratioTag = tagList.map((tag) => /(\d+(?:\.\d+)?)\s*[x×]/i.exec(tag)).find(Boolean)
    const extra = record.model_extra_params
    const contextWindow = extra !== null && extra !== undefined && typeof extra === 'object'
      ? Number((extra as Record<string, unknown>).total_window_size) || 0
      : 0
    const effortConfig = record.reasoning_effort_config
    const options = effortConfig !== null && effortConfig !== undefined && typeof effortConfig === 'object'
      ? (effortConfig as Record<string, unknown>).option_list : undefined
    const reasoning = Array.isArray(options)
      ? options.filter((option) => option !== null && typeof option === 'object').map((option) => {
          const row = option as Record<string, unknown>
          return { level: String(row.level ?? ''), name: String(row.name ?? '') }
        })
      : []
    models.push({
      id: key,
      name,
      contextWindow,
      ratio: ratioTag ? `${ratioTag[1]}x` : '',
      tags: tagList,
      reasoning,
      isTaskMode: name.startsWith('工作任务'),
    })
  }
  return models
}

function readWindows(section: unknown, fallbackLabel: string): DoubaoQuotaWindow[] {
  if (section === null || section === undefined || typeof section !== 'object') return []
  const groups = (section as Record<string, unknown>).window_limit_groups
  if (!Array.isArray(groups)) return []
  const out: DoubaoQuotaWindow[] = []
  for (const group of groups) {
    if (group === null || typeof group !== 'object') continue
    const limits = (group as Record<string, unknown>).window_limits
    if (!Array.isArray(limits)) continue
    const label = String((group as Record<string, unknown>).feature_group_name ?? fallbackLabel)
    for (const limit of limits) {
      if (limit === null || typeof limit !== 'object') continue
      const row = limit as Record<string, unknown>
      const total = parseAmount(row.total_amount)
      const used = parseAmount(row.used_amount)
      const percentRaw = Number(row.used_percent)
      const percent = Number.isFinite(percentRaw)
        ? percentRaw : total > 0 ? Math.round((used / total) * 1000) / 10 : 0
      out.push({
        kind: WINDOW_KINDS[Number(row.window_type)] ?? 'other',
        label,
        total,
        used,
        left: Math.max(total - used, 0),
        percent,
        startAt: Number(row.start_time) || 0,
        endAt: Number(row.end_time) || 0,
        exhausted: row.usage_exhausted === true || (total > 0 && used >= total),
        lessThanOnePercent: row.less_than_one_percent === true,
      })
    }
  }
  return out
}

/** 余额响应 → 周期窗口；只做单位内换算，不跨美元/人民币/token 猜测。 */
export function parseDoubaoQuota(payload: unknown): DoubaoQuota {
  const data = readPayloadData(payload)
  const record = data !== null && typeof data === 'object' ? data as Record<string, unknown> : {}
  const windows = [
    ...readWindows(record.window_limit_section, '周期额度'),
    ...readWindows(record.incentive_quota_section, '赠送额度'),
  ]
  const current = record.current_subscription
  const subscription = current !== null && current !== undefined && typeof current === 'object'
    ? (current as Record<string, unknown>).display : undefined
  const display = subscription !== null && subscription !== undefined && typeof subscription === 'object'
    ? subscription as Record<string, unknown> : {}
  const memberInfo = record.member_info
  const rawRemaining = record.quota_remaining_amount
  const remainingAmount = typeof rawRemaining === 'number' && Number.isFinite(rawRemaining)
    ? rawRemaining
    : typeof rawRemaining === 'string' && rawRemaining.trim() !== ''
      ? parseAmount(rawRemaining)
      : undefined
  return {
    planName: String(display.product_name ?? ''),
    planShort: String(display.short_name ?? ''),
    active: memberInfo !== null && memberInfo !== undefined && typeof memberInfo === 'object'
      && (memberInfo as Record<string, unknown>).hasActiveSubscription === true,
    windows,
    ...remainingAmount !== undefined ? { remainingAmount } : {},
    exhausted: windows.length > 0 && windows.every((row) => row.exhausted),
    at: Date.now(),
  }
}

/** `/passport/account/info/v2/` → 账号身份。 */
export function parseDoubaoAccountInfo(payload: unknown): DoubaoAccountInfo {
  const data = readPayloadData(payload)
  const record = data !== null && typeof data === 'object' ? data as Record<string, unknown> : {}
  return {
    uid: String(record.user_id_str ?? record.user_id ?? ''),
    name: String(record.screen_name ?? record.user_name ?? ''),
    avatar: String(record.avatar_url ?? ''),
  }
}

/** STREAM_ERROR 帧 → 上游错误码（原样保留）与消息。 */
export function readDoubaoStreamError(frame: DoubaoSseFrame): DoubaoError {
  let code = ''
  let message = '上游报错'
  try {
    const payload = JSON.parse(frame.data) as Record<string, unknown>
    code = String(payload?.error_code ?? '')
    message = String(payload?.error_msg ?? message)
  } catch {
    // 用默认文案，不编造 upsteam code。
  }
  return new DoubaoError(code || 'STREAM_ERROR', message)
}

/** SSE_ACK 帧 → 服务端会话 id（历史靠它保真，网关不往文本里写历史）。 */
export function readDoubaoConversationId(frame: DoubaoSseFrame): string {
  try {
    const payload = JSON.parse(frame.data) as Record<string, unknown>
    const meta = payload?.ack_client_meta
    if (meta !== null && meta !== undefined && typeof meta === 'object') {
      return String((meta as Record<string, unknown>).conversation_id ?? '')
    }
  } catch {
    // 帧不完整时交给下一帧，不抛。
  }
  return ''
}

/** 该帧是否携带回答文本（思考帧不在此列）。 */
export function isDoubaoTextFrame(event: string): boolean {
  return event === DOUBAO_SSE_EVENTS.MESSAGE_NOTIFY
    || event === DOUBAO_SSE_EVENTS.CHUNK
    || event === DOUBAO_SSE_EVENTS.CHUNK_DELTA
}

/** 从 msToken cookie 读取；chat 请求需要带到 query 上。 */
export function doubaoMsToken(cookieHeader: string): string {
  return doubaoCookieValue(cookieHeader, 'msToken')
}

/** 供签到流程挑选活动窗口（不注入任何文本，只做结构化解析）。 */
export function doubaoFingerprintAllowlist(): readonly string[] {
  return FINGERPRINT_COOKIES
}
