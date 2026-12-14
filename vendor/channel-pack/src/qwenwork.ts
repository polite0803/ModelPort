/**
 * 「千问办公」(qwenwork) 协议常量、凭据形状与纯函数。
 *
 * 凭据由 ModelPort 凭据库保存；本文件只做解析/校验，不读写任何本地凭据文件，
 * 也不使用 Windows DPAPI / %APPDATA% 链路。设备码登录与 COSY 签名分居
 * `qwenwork-auth.ts` 与 `qwenwork-cosy.ts`。
 */

import { createHash } from 'node:crypto'

/** 官方网关默认地址（VPC 租户由调用方显式传入 endpoint 覆盖）。 */
export const QWENWORK_BASE_URL = 'https://gateway.qwenwork.cn'

/** 目录端点（5 分钟 TTL 由调用方维护）。 */
export const QWENWORK_CATALOG_PATH = '/algo/api/v2/model/list?Encode=1'
export const QWENWORK_CATALOG_TTL_MS = 5 * 60 * 1000

/** 推理端点：SSE，FetchKeys/AgentId/Encode 查询串必须逐字保留。 */
export const QWENWORK_INFER_PATH =
  '/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1'

/** 官方设备码登录 client_id。 */
export const QWENWORK_DEVICE_CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb'
export const QWENWORK_REFRESH_PATH = '/api/v1/deviceToken/refresh'
export const QWENWORK_POLL_PATH = '/api/v1/deviceToken/poll'
export const QWENWORK_AUTH_PATH = '/device/selectAccounts'

/** 产品标识：COSY 头里的固定值。 */
export const QWENWORK_CLIENT_METADATA = Object.freeze({
  clientType: '6',
  businessProduct: 'qoder_work',
  businessType: 'agent',
  scene: 'assistant',
})

/** 输入/输出上限，与 qwenwork-product.ts 的兜底模型一致。 */
export const QWENWORK_MAX_INPUT_TOKENS = 1_000_000
export const QWENWORK_MAX_OUTPUT_TOKENS = 32_000

/** ModelPort 凭据库保存的凭据形状。 */
export interface QwenworkCredential {
  token: string
  refreshToken?: string
  expiresAt?: string
  machineId: string
  user: {
    uid?: string
    id?: string
    name?: string
    email?: string
    organization_id?: string
    data_policy_agreed?: boolean
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 解析凭据 JSON；只认 token 与 machineId 非空，其余字段允许缺失。 */
export function parseQwenworkCredential(value: string | unknown): QwenworkCredential | undefined {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (!isRecord(parsed)) return undefined
  if (typeof parsed.token !== 'string' || parsed.token.length === 0) return undefined
  if (typeof parsed.machineId !== 'string' || parsed.machineId.length === 0) return undefined
  const rawUser = isRecord(parsed.user) ? parsed.user : {}
  const user: QwenworkCredential['user'] = {}
  for (const key of ['uid', 'id', 'name', 'email', 'organization_id'] as const) {
    const item = rawUser[key]
    if (typeof item === 'string' && item.length > 0) user[key] = item
  }
  if (typeof rawUser.data_policy_agreed === 'boolean') user.data_policy_agreed = rawUser.data_policy_agreed
  return {
    token: parsed.token,
    machineId: parsed.machineId,
    ...typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0
      ? { refreshToken: parsed.refreshToken } : {},
    ...typeof parsed.expiresAt === 'string' && parsed.expiresAt.length > 0
      ? { expiresAt: parsed.expiresAt } : {},
    user,
  }
}

/** 凭据是否满足 COSY 签名条件（uid 或 id 至少有一个）。 */
export function isQwenworkCredentialUsable(credential: QwenworkCredential | undefined): boolean {
  return credential !== undefined && credential.token.length > 0 && credential.machineId.length > 0
    && (typeof credential.user.uid === 'string' || typeof credential.user.id === 'string')
}

/** 展示用身份摘要：优先 uid/id，不暴露 token。 */
export function qwenworkIdentityOf(credential: QwenworkCredential): string {
  const raw = credential.user.uid ?? credential.user.id ?? ''
  if (raw.length === 0) return 'qwenwork'
  return raw.length <= 8 ? raw : `${raw.slice(0, 8)}…`
}

/** token 是否过期（含提前量）；无 expiresAt 时视为未知，不主动刷新。 */
export function isQwenworkTokenExpired(
  credential: QwenworkCredential,
  skewMs = 60_000,
  now = Date.now(),
): boolean {
  if (credential.expiresAt === undefined) return false
  const at = Date.parse(credential.expiresAt)
  return !Number.isNaN(at) && at - skewMs <= now
}

/** 解析 JWT payload（只取第二段；失败返回空对象），用于从登录响应补齐用户身份。 */
export function decodeQwenworkJwt(token: string): Record<string, unknown> {
  try {
    const part = token.split('.')[1]
    if (part === undefined || part === '') return {}
    const parsed: unknown = JSON.parse(
      Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
    )
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** PKCE S256：`base64url(sha256(verifier))`。 */
export function qwenworkPkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}
