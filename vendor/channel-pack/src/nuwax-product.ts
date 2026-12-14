/**
 * Nuwax（Nuwax AI）产品配置。
 *
 * 登录：短信验证码（/api/user/codeLogin），得 ticket（JWT，~72h）。
 * 无头推理（v1）走 OpenApi 通道：用 user key（ak-…，稳定不过期）驱动
 *   POST /api/v1/agent/add            建云端 ChatAgent
 *   POST /api/v1/chat/conversation/add 开会话
 *   POST /api/v1/chat/{cid}          该 POST 本身回 SSE（text/event-stream）
 * 凭据：登录自举时列 / 建 user key + 建云端 agent，把 api_key / agent_id
 * 与 ticket 一起持久化进同一份凭据。
 *
 * 模型目录：平台把无头 ChatAgent 钉死在默认模型 DeepSeek，服务端无头拿不到
 * 其它模型，故 v1 只对外公布这一个可稳定出字的模型（见 `channelModels`）。
 */
export const PROVIDER = 'nuwax'

export const apiBase = 'https://agent.nuwax.com'

export const defaultCredentialRef = 'NUWAX_ACCESS_TOKEN'

/**
 * OpenApi / user key 端点路径。
 *
 * `userKey*` 走 ticket 通道（Bearer ticket，见 `nuwaxBusinessHeaders`）；
 * `agentAdd` / `conversationAdd` / `chat` 走 ukey 通道（Bearer ak-…，见
 * `nuwaxOpenApiHeaders`）。路径常量只描述 URL，鉴权头由调用方按通道选。
 */
export const openApiPaths = {
  agentAdd: '/api/v1/agent/add',
  conversationAdd: '/api/v1/chat/conversation/add',
  userKeyList: '/api/user/api-key/list',
  userKeyCreate: '/api/user/api-key/create',
} as const

/** 由 cid 拼出该会话的推理端点（POST 本身回 SSE）。 */
export function chatPath(cid: number): string {
  return `/api/v1/chat/${cid}`
}

/**
 * v1 渠道模型目录（单模型）。
 *
 * 只公布平台无头 ChatAgent 能稳定出字的那一个模型。`contextWindow` 取自
 * 平台 per-model options 探测的**上游声明值**（DeepSeek Flash = 256000）；
 * 缺该值时省略键、绝不写 0 或猜测（对齐 /v1/models context_window 不变量）。
 */
export interface NuwaxChannelModel {
  id: string
  name: string
  /** 上游声明的上下文窗口；未知则留 undefined（对外省略，不写 0）。 */
  contextWindow?: number
}

export const channelModels: readonly NuwaxChannelModel[] = [
  { id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 256000 },
]

export const product: NuwaxProduct = {
  id: PROVIDER,
  displayName: 'Nuwax',
  apiBase,
  // 兜底模型：无头渠道的模型目录由 fetchModels 在凭据 bootstrap 完成后才
  // 返回（见 nuwax-auth.ts），失败 / 未登录时返回 [] 让宿主如实停用渠道。
  // 故这里不预置兜底表，避免「没登录也显示能用的模型」。
  fallbackModels: [],
  // 模型倍率拆分使用的中文字典（与 Qoder/trae 同源）。
  effortNames: {
    none: '关闭思考',
    minimal: '最小',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
  },
}

export interface NuwaxProduct {
  id: string
  displayName: string
  apiBase: string
  defaultCredentialRef?: string
  fallbackModels: readonly { id: string; name: string; contextWindow?: number }[]
  effortNames: Readonly<Record<string, string>>
}

export const NUWAX: NuwaxProduct = {
  id: 'nuwax',
  displayName: 'Nuwax',
  apiBase: 'https://agent.nuwax.com',
  fallbackModels: [],
  defaultCredentialRef,
  effortNames: {
    none: '关闭思考',
    minimal: '最小',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
  },
}
