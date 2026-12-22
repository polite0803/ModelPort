/**
 * PhanthyCode Token Plan 的凭据形状、在线目录与 Token 端点。
 *
 * 凭据由浏览器 PKCE OAuth 获得（`phanthy-oauth.ts`）：
 * `{ access_token, refresh_token, expires_at }`；其中 `expires_at` 是毫秒时间戳，
 * 与 buddy 同口径（`credentialExpiresAtMs` / `isExpired` 能直接读）。
 *
 * 官方 CLI 的刷新端点是**轮换**制：每次成功刷新签发新的 refresh_token，旧的立即
 * 作废，重放会吊销整个会话。因此所有刷新必须经 `PhanthyAuth` 的**按 ref 在途去重
 * + 失败负缓存 + 陈旧回写防护**，适配器绝不自己打 `/oauth/token`。
 */
import { credentialExpiresAtMs } from './buddy.js'
import { FALLBACK_MODELS, wireOfModel } from './phanthy-product.ts'
import { phanthyClientHeaders } from './phanthy-client.ts'

export interface PhanthyCredential {
  access_token: string
  refresh_token?: string | null
  /** 毫秒时间戳（与 BuddyCredential 同口径） */
  expires_at?: number
  /** 稳定账号身份（来自 `/api/oauth/profile` 的 `account.uuid`），用于登录去重 */
  account_id?: string
  email?: string
}

export interface PhanthyTokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  scope?: string
}

export interface PhanthyProfileResponse {
  account: { uuid: string; email: string }
  organization: { uuid: string }
}

/** 官方 `/api/phanthy_code/models` 的目录条目（CLI `sb9` 解码器的必要字段）。 */
export interface PhanthyRemoteModel {
  id: string
  name?: string
  label?: string
  /** 仅静态兜底使用：官方页面标注的免费/倍率后缀 */
  free?: boolean
  nameSuffix?: string
  context_window?: number
}

export interface PhanthyCatalogEntry {
  id: string
  name: string
  wire: 'messages' | 'chat'
  contextWindow?: number
  free?: boolean
}

export const PHANTHY_AUTH_HEADERS: Record<string, string> = phanthyClientHeaders()

export function parsePhanthyCredential(value: string | undefined | null): PhanthyCredential | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  if (typeof record.access_token !== 'string' || record.access_token.trim() === '') return undefined
  return {
    access_token: record.access_token,
    ...(typeof record.refresh_token === 'string' && record.refresh_token !== ''
      ? { refresh_token: record.refresh_token }
      : {}),
    ...(typeof record.expires_at === 'number' ? { expires_at: record.expires_at } : {}),
    ...(typeof record.account_id === 'string' && record.account_id !== ''
      ? { account_id: record.account_id }
      : {}),
    ...(typeof record.email === 'string' && record.email !== '' ? { email: record.email } : {}),
  }
}

/** 毫秒时间戳优先，缺失时回退解析 access_token JWT 的 `exp`。 */
export function phanthyExpiresAtMs(credential: PhanthyCredential): number | undefined {
  if (typeof credential.expires_at === 'number' && Number.isFinite(credential.expires_at)) {
    return credential.expires_at
  }
  return credentialExpiresAtMs({
    access_token: credential.access_token,
    refresh_token: credential.refresh_token ?? null,
    expires_at: credential.expires_at === undefined ? null : String(credential.expires_at),
  })
}

export function isPhanthyExpired(credential: PhanthyCredential): boolean {
  const expiresAt = phanthyExpiresAtMs(credential)
  return expiresAt === undefined ? false : Date.now() >= expiresAt
}

export function isPhanthyRefreshable(credential: PhanthyCredential): boolean {
  return typeof credential.refresh_token === 'string' && credential.refresh_token.length > 0
}

/**
 * 把上游 `{ schema_version, models, default_model }` 归一成渠道包目录。
 *
 * 模型展示名保留官方 `name` / `label`，静态兜底才附倍率后缀（页面上的
 * `· x0.38` 形态由 `splitModelLabel` 解析成 `weight`，不参与实际计费推断）。
 */
export function normalizePhanthyCatalog(
  payload: unknown,
): { models: PhanthyCatalogEntry[]; defaultModel?: string } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  if (record.schema_version !== 1 || !Array.isArray(record.models)) return undefined
  const models: PhanthyCatalogEntry[] = []
  for (const item of record.models) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || row.id.trim() === '') continue
    const label = typeof row.name === 'string' && row.name.trim() !== ''
      ? row.name.trim()
      : typeof row.label === 'string' && row.label.trim() !== ''
        ? row.label.trim()
        : row.id
    models.push({
      id: row.id,
      name: label,
      wire: wireOfModel(row.id),
      ...(typeof row.context_window === 'number' && row.context_window > 0
        ? { contextWindow: row.context_window }
        : {}),
    })
  }
  if (models.length === 0) return undefined
  return {
    models,
    ...(typeof record.default_model === 'string' ? { defaultModel: record.default_model } : {}),
  }
}

export function fallbackPhanthyCatalog(): PhanthyCatalogEntry[] {
  return FALLBACK_MODELS.map(model => ({
    id: model.id,
    name: `${model.name}${model.nameSuffix ?? ''}`,
    wire: wireOfModel(model.id),
    ...(model.free === true ? { free: true } : {}),
  }))
}
