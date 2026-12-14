/**
 * Nuwax 类型定义与头部构造。
 *
 * 登录走短信（/api/user/codeLogin），得 ticket（JWT，~72h）。ticket 驱动：
 *   - 业务端点 /api/user/api-key/*（列 / 建 user key，Bearer ticket 即可）
 *   - plain 通道 /api/agent/conversation/*（需 ticket + cookie）
 *
 * 无头渠道（v1）推理走 OpenApi 通道，用 user key（ak-…，稳定不过期）驱动：
 *   - POST /api/v1/agent/add            建云端 ChatAgent
 *   - POST /api/v1/chat/conversation/add 开会话
 *   - POST /api/v1/chat/{cid}          该 POST 本身回 SSE（text/event-stream）
 *
 * 头部分三条（见下方构造函数）：chat（ticket）、business（ticket，user key 端点）、
 * openApi（ukey，推理与 agent 端点）。OpenApi 通道实测只认 Bearer ukey，不带 ticket。
 */

export const NUWAX_PROVIDER = 'nuwax'

export interface NuwaxCredential {
  access_token: string
  token_type?: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  user_id?: string
  nickname?: string
  // 桌面端持久化的会话 token
  session_token?: string
  // 过期时间戳（ms）
  expires_at?: number
  // ── OpenApi 自举产物（v1 推理通道，与 access_token 一起持久化在同一份凭据里）──
  // 用户级 API Key（ak-…）。由登录自举时列/建 user key 得到；OpenApi 通道
  // （/api/v1/chat/*）只认这一把 key，无需 ticket，稳定不过期（status=1）。
  api_key?: string
  // 云端 ChatAgent id。渠道在无头推理时固定用这一个 agent；agent 服务端钉
  // 死默认模型，v1 只对外公布该 agent 能稳定出字的那一个模型。
  agent_id?: number
}

/** 桌面端注入的客户端类型头。 */
export const NUWAX_CLIENT_TYPE = 'nuwax-desktop'

/**
 * 自举渠道 API 访问时使用的**渠道专属** user key / agent 名字。
 *
 * 名字固定，但两侧幂等能力不对称（2026-12 实测）：
 * - user key：**有** list 端点 → 重复登录按名字 `ModelPort` 复用，不产生孤儿 key；
 * - agent：**没有** list 端点 → 凭据缺 `agent_id` 时每次自举都会新建一个同名
 *   `ModelPort-Nuwax` agent（孤儿靠人工在 Nuwax 网页端删，`POST /api/agent/delete/{id}`）。
 *   正常运行不泄漏：`agent_id` 持久化在凭据里，bootstrap 见齐即跳过，一份凭据只建一个。
 */
export const NUWAX_CHANNEL_KEY_NAME = 'ModelPort'
export const NUWAX_CHANNEL_AGENT_NAME = 'ModelPort-Nuwax'

/** 构造 chat 端点的鉴权头（ticket 通道）。 */
export function nuwaxChatHeaders(token: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
    'X-Client-Type': NUWAX_CLIENT_TYPE,
  }
}

/** 构造业务端点（/api/user/api-key/*，ticket 通道）的鉴权头。 */
export function nuwaxBusinessHeaders(token: string): Record<string, string> {
  return {
    'Accept': 'application/json',
    'Authorization': `Bearer ${token}`,
    'X-Client-Type': NUWAX_CLIENT_TYPE,
  }
}

/**
 * 构造 OpenApi 通道（/api/v1/chat/*、/api/v1/agent/add）的鉴权头。
 *
 * 实测该通道**只认 user key（Bearer ak-…）**，不带 ticket 也能出字；ticket 带
 * 进来反而被拒（plain /api/agent/conversation/* 才要 ticket）。故这里只发 Bearer。
 */
export function nuwaxOpenApiHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
    'X-Client-Type': NUWAX_CLIENT_TYPE,
    'Accept': 'text/event-stream',
  }
}

/** 构造 OpenApi 普通 JSON 端点（/api/v1/agent/add）的鉴权头。 */
export function nuwaxOpenApiJsonHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
    'X-Client-Type': NUWAX_CLIENT_TYPE,
    'Accept': 'application/json',
  }
}

/** 判断凭据是否过期。 */
export function isNuwaxExpired(credential: NuwaxCredential): boolean {
  if (credential.expires_at !== undefined) {
    return Date.now() >= credential.expires_at
  }
  return false
}

/** 解析 Nuwax 远端模型条目。 */
export interface NuwaxRemoteModel {
  id: string
  name: string
  /** 上游声明的上下文窗口；未知则留 undefined（对外省略，绝不写 0）。 */
  contextWindow?: number
  supportsImage: boolean
  supportsThinking: boolean
  efforts?: string[]
  defaultEffort?: string
}

/** 兜底模型条目。 */
export interface NuwaxFallbackModel {
  id: string
  name: string
  contextWindow?: number
  efforts?: string[]
  defaultEffort?: string
}