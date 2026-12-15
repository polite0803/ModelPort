/**
 * 千问办公设备码登录 + token 续期（官方协议，纯函数 + 网络调用）。
 *
 * 协议要点：client_id 固定、PKCE S256、machine_id 必须参与授权 URL；
 * poll 用 nonce/verifier/challenge_method=S256 轮询；refresh_token 是**单代际
 * 轮换**——刷新成功后必须把新 token + 新 refreshToken 交给调用方立刻回写凭据库。
 * 本模块不读写任何本地凭据文件，也不使用 DPAPI。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import {
  QWENWORK_AUTH_PATH,
  QWENWORK_BASE_URL,
  QWENWORK_DEVICE_CLIENT_ID,
  QWENWORK_POLL_PATH,
  QWENWORK_REFRESH_PATH,
  decodeQwenworkJwt,
  qwenworkPkceChallenge,
  type QwenworkCredential,
} from './qwenwork.js'

export interface QwenworkPkce {
  verifier: string
  challenge: string
}

/** 生成 PKCE verifier/challenge（S256）。 */
export function qwenworkCreatePkce(): QwenworkPkce {
  const verifier = randomBytes(48).toString('base64url')
  return { verifier, challenge: qwenworkPkceChallenge(verifier) }
}

export interface QwenworkAuthUrlParams {
  challenge: string
  nonce: string
  machineId: string
  clientId?: string
  base?: string
}

/** 构造供用户在浏览器打开的授权 URL。 */
export function qwenworkBuildAuthUrl(params: QwenworkAuthUrlParams): string {
  const qs = new URLSearchParams({
    challenge: params.challenge,
    challenge_method: 'S256',
    nonce: params.nonce,
    machine_id: params.machineId,
    client_id: params.clientId ?? QWENWORK_DEVICE_CLIENT_ID,
    redirect_uri: 'qwenwork-cn://',
  })
  return `${params.base ?? QWENWORK_BASE_URL}${QWENWORK_AUTH_PATH}?${qs.toString()}`
}

export interface QwenworkLoginChallenge {
  machineId: string
  nonce: string
  verifier: string
  challenge: string
  url: string
}

/** 一步生成登录挑战（PKCE + nonce + 授权 URL）。machineId 由调用方提供。 */
export function qwenworkCreateLoginChallenge(params: {
  machineId: string
  clientId?: string
  base?: string
}): QwenworkLoginChallenge {
  const { verifier, challenge } = qwenworkCreatePkce()
  const nonce = randomUUID()
  const url = qwenworkBuildAuthUrl({
    challenge,
    nonce,
    machineId: params.machineId,
    ...params.clientId === undefined ? {} : { clientId: params.clientId },
    ...params.base === undefined ? {} : { base: params.base },
  })
  return { machineId: params.machineId, nonce, verifier, challenge, url }
}

/**
 * 单次设备码轮询（给 RPC `login.poll` 用）。
 *
 * `qwenworkPollDeviceToken()` 是桌面端的一次性长轮询（2s 间隔、最长 5 分钟）；
 * 放进 HTTP RPC 里会让一次 `login.poll` 卡住整个请求。未授权返回 `undefined`，
 * 由调用方回 `{done:false}`。
 */
export async function qwenworkPollDeviceTokenOnce(options: {
  nonce: string
  verifier: string
  fetchImpl?: typeof fetch
  base?: string
  signal?: AbortSignal
}): Promise<Record<string, unknown> | undefined> {
  const qs = new URLSearchParams({ nonce: options.nonce, verifier: options.verifier, challenge_method: 'S256' })
  const url = `${options.base ?? QWENWORK_BASE_URL}${QWENWORK_POLL_PATH}?${qs.toString()}`
  const doFetch = options.fetchImpl ?? globalThis.fetch
  const response = await doFetch(url, { signal: options.signal })
  if (response.status === 404) return undefined
  if (response.status !== 200) {
    const text = await response.text().catch(() => '')
    throw new Error(`qwenwork: deviceToken/poll HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`)
  }
  const body: unknown = await response.json().catch(() => undefined)
  if (body === null || typeof body !== 'object') return undefined
  const token = (body as Record<string, unknown>).token
  return typeof token === 'string' && token !== '' ? body as Record<string, unknown> : undefined
}

export interface QwenworkPollOptions {
  nonce: string
  verifier: string
  intervalMs?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  base?: string
  signal?: AbortSignal
}

/** 轮询设备码；404 表示尚未授权，继续等；200 但无 token 也继续等。 */
export async function qwenworkPollDeviceToken(options: QwenworkPollOptions): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({ nonce: options.nonce, verifier: options.verifier, challenge_method: 'S256' })
  const url = `${options.base ?? QWENWORK_BASE_URL}${QWENWORK_POLL_PATH}?${qs.toString()}`
  const interval = options.intervalMs ?? 2_000
  const deadline = Date.now() + (options.timeoutMs ?? 5 * 60 * 1000)
  const doFetch = options.fetchImpl ?? globalThis.fetch
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted()
    let response: Response
    try {
      response = await doFetch(url, { signal: options.signal })
    } catch (error) {
      if (options.signal?.aborted) throw error
      await sleep(interval, options.signal)
      continue
    }
    if (response.status === 200) {
      const body: unknown = await response.json().catch(() => undefined)
      if (body !== null && typeof body === 'object' && typeof (body as Record<string, unknown>).token === 'string'
        && (body as Record<string, unknown>).token !== '') {
        return body as Record<string, unknown>
      }
    } else if (response.status !== 404) {
      const text = await response.text().catch(() => '')
      throw new Error(`qwenwork: deviceToken/poll HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`)
    }
    await sleep(interval, options.signal)
  }
  throw new Error('qwenwork: 登录超时')
}

/** 把 poll 响应转成 ModelPort 凭据库保存的形状（不落盘，交给调用方）。 */
export function qwenworkCredentialFromLogin(
  payload: Record<string, unknown>,
  machineId: string,
): QwenworkCredential {
  const token = typeof payload.token === 'string' ? payload.token : ''
  if (token === '') throw new Error('qwenwork: 登录响应缺少 token')
  const claims = decodeQwenworkJwt(token)
  const rawUser = payload.user !== null && typeof payload.user === 'object'
    ? payload.user as Record<string, unknown> : {}
  const user: QwenworkCredential['user'] = {}
  const uid = firstString(payload.user_id, claims.user_id, claims.sub, rawUser.uid, rawUser.id)
  if (uid !== undefined) user.uid = uid
  const name = firstString(payload.user_name, claims.username, claims.name, rawUser.name)
  if (name !== undefined) user.name = name
  const email = firstString(claims.email, rawUser.email)
  if (email !== undefined) user.email = email
  const org = firstString(claims.biz_org_id, rawUser.organization_id, rawUser.organizationId)
  if (org !== undefined) user.organization_id = org
  user.data_policy_agreed = typeof rawUser.data_policy_agreed === 'boolean' ? rawUser.data_policy_agreed : true
  return {
    token,
    ...typeof payload.refresh_token === 'string' && payload.refresh_token !== ''
      ? { refreshToken: payload.refresh_token } : {},
    ...typeof payload.expires_at === 'number' || typeof payload.expires_at === 'string'
      ? { expiresAt: toIso(payload.expires_at as number | string) } : {},
    machineId,
    user,
  }
}

export interface QwenworkRefreshed {
  token: string
  refreshToken: string | undefined
  expiresAt: string | undefined
}

/** 解析刷新响应；字段名兼容 snake_case / camelCase。 */
export function qwenworkParseRefreshResponse(json: unknown): QwenworkRefreshed {
  if (json === null || typeof json !== 'object') throw new Error('qwenwork: 刷新响应不是合法 JSON')
  const data = json as Record<string, unknown>
  const token = firstString(data.device_token, data.deviceToken, data.token)
  if (token === undefined) throw new Error('qwenwork: 刷新响应中未包含 device_token')
  const expires = data.expires_at ?? data.expiresAt
  return {
    token,
    refreshToken: firstString(data.refresh_token, data.refreshToken),
    expiresAt: typeof expires === 'number' || typeof expires === 'string' ? toIso(expires) : undefined,
  }
}

export interface QwenworkRefreshOptions {
  base?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/**
 * 用 refresh_token 换 token（单代际轮换）。
 * 返回新 token + 新 refreshToken，由调用方立刻回写凭据库；本函数绝不自己写文件。
 */
export async function qwenworkRequestRefresh(
  refreshToken: string,
  options: QwenworkRefreshOptions = {},
): Promise<QwenworkRefreshed> {
  if (refreshToken.length === 0) throw new Error('qwenwork: 凭据中没有 refresh token，无法续期')
  const doFetch = options.fetchImpl ?? globalThis.fetch
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), options.timeoutMs ?? 15_000)
  let response: Response
  try {
    response = await doFetch(`${options.base ?? QWENWORK_BASE_URL}${QWENWORK_REFRESH_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'qoderwork/1.0.5',
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: ac.signal,
    })
  } catch (error) {
    throw new Error(`qwenwork: 续期请求失败（网络错误）：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text().catch(() => '')
  let json: unknown
  try { json = text === '' ? undefined : JSON.parse(text) } catch { json = undefined }
  if (!response.ok) {
    throw new Error(`qwenwork: 续期请求被拒绝（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }
  return qwenworkParseRefreshResponse(json)
}

/** 把刷新结果合并进当前凭据；新 refreshToken 必须覆盖旧值（单代际轮换）。 */
export function qwenworkApplyRefresh(
  credential: QwenworkCredential,
  refreshed: QwenworkRefreshed,
): QwenworkCredential {
  return {
    ...credential,
    token: refreshed.token,
    ...refreshed.refreshToken !== undefined ? { refreshToken: refreshed.refreshToken } : {},
    ...refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {},
  }
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function toIso(value: number | string): string | undefined {
  if (typeof value === 'number') {
    const d = new Date(value > 1e12 ? value : value * 1000)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * 额度端点（2026-12-15 核实官方桌面客户端后新增）。
 *
 * ⚠️ 这批 `/api/v1/adapter/user/*` 走**纯 Bearer**，**不需要** COSY 签名 ——
 * COSY 签名只服务 `/algo/api/v2/*`（模型目录与推理）。这是官方客户端
 * `openApiJsonRequest` 的口径：`Authorization: Bearer <device token>`。
 *
 * ModelPort 存的 `QwenworkCredential.token` 就是官方客户端拿来当 Bearer 的
 * 那个 device token（`/api/v1/deviceToken/poll` → `token`），鉴权口径一致。
 */
export const QWENWORK_ACCOUNT_CONTEXT_PATH =
  '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing'
export const QWENWORK_WALLETS_PATH = '/api/v1/adapter/user/wallets'

export interface QwenworkOpenApiOptions {
  base?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/**
 * 打一个 `/api/v1/adapter/user/*` OpenAPI 端点（纯 Bearer）。
 *
 * 返回解析后的 JSON；非 2xx 抛错（错误文案带 HTTP 状态与响应片段）。
 */
export async function qwenworkOpenApiGet(
  path: string,
  token: string,
  options: QwenworkOpenApiOptions = {},
): Promise<unknown> {
  const doFetch = options.fetchImpl ?? globalThis.fetch
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), options.timeoutMs ?? 15_000)
  let response: Response
  try {
    response = await doFetch(`${options.base ?? QWENWORK_BASE_URL}${path}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'qoderwork/1.0.5',
        authorization: `Bearer ${token}`,
        'x-request-id': randomUUID(),
      },
      signal: ac.signal,
    })
  } catch (error) {
    throw new Error(`qwenwork: 额度查询失败（网络错误）：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new Error(`qwenwork: 额度查询被拒绝（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }
  if (text === '') return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error('qwenwork: 额度查询响应不是合法 JSON')
  }
}
