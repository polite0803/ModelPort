/**
 * Nuwax 类型定义与头部构造。
 *
 * 设备码登录：/api/user/codeLogin，桌面端自动注入 x-client-type。
 * 鉴权头：Authorization: Bearer <token> + x-client-type: nuwax-desktop（桌面端自动）。
 * 模型目录：GET /api/v1/models（需 Bearer Token）。
 * 推理：POST /api/v1/chat/completions（OpenAI 兼容 SSE）。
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
}

/** 桌面端注入的客户端类型头。 */
export const NUWAX_CLIENT_TYPE = 'nuwax-desktop'

/** 构造 chat 端点的鉴权头。 */
export function nuwaxChatHeaders(token: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
    'X-Client-Type': NUWAX_CLIENT_TYPE,
  }
}

/** 构造业务端点（/models、/api-key/*）的鉴权头。 */
export function nuwaxBusinessHeaders(token: string): Record<string, string> {
  return {
    'Accept': 'application/json',
    'Authorization': `Bearer ${token}`,
    'X-Client-Type': NUWAX_CLIENT_TYPE,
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
  contextWindow: number
  supportsImage: boolean
  supportsThinking: boolean
  efforts?: string[]
  defaultEffort?: string
}

/** 兜底模型条目。 */
export interface NuwaxFallbackModel {
  id: string
  name: string
  contextWindow: number
  efforts?: string[]
  defaultEffort?: string
}