/**
 * PhanthyCode Token Plan 的浏览器 PKCE OAuth 登录与静默续期。
 *
 * 按官方 CLI `phanthy-codeo` 源码逐字对齐：
 * - `GET https://code.phanthy.com/oauth/authorize?code=true&client_id=phanthy-code-cli
 *    &response_type=code&redirect_uri=…&scope=…&code_challenge=…&code_challenge_method=S256
 *    &state=…`（未登录时 307 跳 `/login`，故必须是浏览器登录）
 * - `POST https://code.phanthy.com/oauth/token`，`application/x-www-form-urlencoded`：
 *   `grant_type=authorization_code&code=…&redirect_uri=…&client_id=phanthy-code-cli
 *   &code_verifier=…&state=…`
 * - 刷新：`POST /oauth/token`，`application/json` + JSON body
 *   `{ grant_type: 'refresh_token', refresh_token: …, client_id: 'phanthy-code-cli', scope: … }`
 *   （官方 `PhanthyAuth.exchange`，返回 `{ access_token, refresh_token?, expires_in, scope? }`，
 *   refresh_token 缺席时沿用旧值；注意刷新与授权码换取的内容类型不同）
 * - `GET /api/oauth/profile` 取 `account.uuid` / `account.email` 作稳定身份与昵称。
 *
 * 回调形态采用官方 CLI 无桌面浏览器时的授权成功页
 * `https://code.phanthy.com/oauth/code/success`：`code` 与 `state` 在 URL 片断
 * （`#code=…&state=…`）或查询串里，用户把整条 URL 粘回来即可，无需本地监听端口。
 * 前端 `Channels.tsx` 的 `browser` 流程打开 `loginUrl` 后轮询 `login.poll`，
 * 因此登录中间态由 `channel-pack-rpc.ts` 持有、换到令牌后写回凭据库。
 */
import { createHash, randomBytes } from 'node:crypto'
import { PHANTHY } from './phanthy-product.ts'
import { PHANTHY_USER_AGENT, phanthyDeviceHeaders, phanthyIdentityHeaders } from './phanthy-client.ts'
import type { PhanthyCredential, PhanthyProfileResponse, PhanthyTokenResponse } from './phanthy.ts'

const REQUEST_TIMEOUT_MS = 15_000
const RETRY_DELAY_MS = 500

export class PhanthyRefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PhanthyRefreshTokenExpiredError'
  }
}

export interface PhanthyLoginChallenge {
  state: string
  verifier: string
  challenge: string
  redirectUri: string
  loginUrl: string
}

/** 生成 PKCE S256 挑战并拼出 `loginUrl`（不含秘密以外的任何本地状态）。 */
export function createPhanthyLoginChallenge(options?: { forceLogin?: boolean }): PhanthyLoginChallenge {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(16).toString('hex')
  const redirectUri = PHANTHY.manualRedirectUri
  const url = new URL(PHANTHY.authorizeUrl)
  url.searchParams.set('code', 'true')
  url.searchParams.set('client_id', PHANTHY.clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', PHANTHY.scopes.join(' '))
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)
  // 切账号/重新登录时强制走一次登录页，避免浏览器残留会话直接复用旧账号。
  // 服务端未实现 OIDC prompt/max_age 语义，只透传到 `/login?next=...`，
  // 所以它只是提示；真正的账号切换仍由用户在浏览器登出后完成。
  if (options?.forceLogin === true) {
    url.searchParams.set('prompt', 'login')
    url.searchParams.set('max_age', '0')
  }
  return { state, verifier, challenge, redirectUri, loginUrl: url.toString() }
}

/**
 * 解析用户粘回的授权码。官方无桌面浏览器时，`/oauth/code/success` 页面展示的
 * 是 `<pre>code#state</pre>`（CLI `PL7` 也按此读取），而不是完整 URL；同时兼容
 * `#code=…&state=…` 与 `?code=…&state=…` 两种 URL 形态。
 */
export function parsePhanthyAuthorizationInput(raw: string): { code: string; state: string } | undefined {
  const input = raw.trim()
  if (input === '') return undefined
  const [beforeHash, hash] = input.split('#')
  if (beforeHash && hash) {
    const hashParams = new URLSearchParams(hash)
    const code = hashParams.get('code')
    const state = hashParams.get('state')
    if (code && state) return { code, state }
    // 官方成功页就是 `<pre>abc123#deadbeef</pre>`；授权码本身可含 `=`，
    // 只把最后一个 `#` 之后当作 state（`PL7` 用 split('#') 取前两段）。
    if (!hash.includes('=')) return { code: beforeHash, state: hash }
  }
  try {
    const url = new URL(input)
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    if (code && state) return { code, state }
  } catch {
    // 裸 `code#state` 不是 URL，上面已处理。
  }
  return undefined
}

async function postToken(
  body: string,
  contentType: 'application/x-www-form-urlencoded' | 'application/json',
  fetchImpl: typeof fetch,
): Promise<PhanthyTokenResponse> {
  const response = await fetchImpl(PHANTHY.tokenUrl, {
    method: 'POST',
    headers: {
      // 官方 ML7 / PhanthyAuth.exchange 都只带 RsA.headers()（设备指纹）。
      ...phanthyDeviceHeaders(),
      'content-type': contentType,
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`Phanthy token 端点 HTTP ${response.status}`)
  }
  if (!response.ok) {
    const error = parsed as { error?: unknown; error_description?: unknown }
    const code = typeof error.error === 'string'
      ? error.error
      : typeof (error.error as { code?: unknown } | undefined)?.code === 'string'
        ? (error.error as { code: string }).code
        : ''
    if (response.status === 400 || response.status === 401 || code === 'invalid_grant' || code === 'invalid_token') {
      throw new PhanthyRefreshTokenExpiredError(
        `Phanthy 登录凭据已失效（${code || `HTTP ${response.status}`}），请重新登录`,
      )
    }
    throw new Error(`Phanthy token 端点 HTTP ${response.status}: ${text.slice(0, 200)}`)
  }
  const token = parsed as Partial<PhanthyTokenResponse>
  if (typeof token.access_token !== 'string' || token.access_token === '') {
    throw new Error('Phanthy token 响应缺少 access_token')
  }
  if (typeof token.expires_in !== 'number' || !Number.isFinite(token.expires_in)) {
    throw new Error('Phanthy token 响应缺少 expires_in')
  }
  return {
    access_token: token.access_token,
    ...(typeof token.refresh_token === 'string' && token.refresh_token !== ''
      ? { refresh_token: token.refresh_token }
      : {}),
    expires_in: token.expires_in,
    ...(typeof token.scope === 'string' ? { scope: token.scope } : {}),
  }
}

/** 授权码换 `{ access_token, refresh_token, expires_at }`。 */
export async function exchangePhanthyCode(
  code: string,
  challenge: PhanthyLoginChallenge,
  fetchImpl: typeof fetch = fetch,
): Promise<PhanthyCredential> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: challenge.redirectUri,
    client_id: PHANTHY.clientId,
    code_verifier: challenge.verifier,
    state: challenge.state,
  })
  const token = await postToken(body.toString(), 'application/x-www-form-urlencoded', fetchImpl)
  return {
    access_token: token.access_token,
    ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}),
    expires_at: Date.now() + token.expires_in * 1000,
  }
}

/**
 * 用 `refresh_token` 静默续期；仅在立即失败（400/401/`invalid_grant`）时抛
 * `PhanthyRefreshTokenExpiredError`，网络/5xx 按官方 CLI 重试一次。
 */
export async function refreshPhanthyToken(
  refreshTokenValue: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PhanthyCredential> {
  const body = JSON.stringify({
    grant_type: 'refresh_token',
    refresh_token: refreshTokenValue,
    client_id: PHANTHY.clientId,
    scope: PHANTHY.scopes.join(' '),
  })
  let firstError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS))
    try {
      const token = await postToken(body, 'application/json', fetchImpl)
      return {
        access_token: token.access_token,
        // 官方 `PhanthyAuth.exchange`：新 refresh_token 缺席时沿用旧值。
        refresh_token: token.refresh_token ?? refreshTokenValue,
        expires_at: Date.now() + token.expires_in * 1000,
      }
    } catch (error) {
      if (error instanceof PhanthyRefreshTokenExpiredError) throw error
      firstError = error
    }
  }
  throw firstError
}

/** 读官方 `/api/oauth/profile`，返回稳定账号身份（account.uuid）与昵称（email）。 */
export async function fetchPhanthyProfile(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ accountId: string; email: string } | undefined> {
  const response = await fetchImpl(PHANTHY.profileUrl, {
    // 官方 PhanthyAuth.profile 只用这三个头。
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'X-Phanthy-Product': PHANTHY.product,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) return undefined
  const data = await response.json().catch(() => undefined) as PhanthyProfileResponse | undefined
  const accountId = data?.account?.uuid
  if (typeof accountId !== 'string' || accountId === '') return undefined
  return { accountId, email: typeof data?.account?.email === 'string' ? data.account.email : '' }
}

/** 读官方在线模型目录 `GET /api/phanthy_code/models`。 */
export async function fetchPhanthyModels(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const response = await fetchImpl(PHANTHY.modelsUrl, {
    // 官方 PhanthyCatalog.load 只带这三个头。
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': PHANTHY_USER_AGENT,
      'X-Phanthy-Product': PHANTHY.product,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Phanthy 模型目录 HTTP ${response.status}`)
  return response.json()
}

/**
 * 读官方 `GET /api/oauth/usage` 的**套餐剩余积分**。
 *
 * 这个端点是 Phanthy 积分制的事实来源：实测返回
 * `current_plan.remaining_credits / total_credits / resets_at`，并按
 * `five_hour` / `seven_day` / `current_plan` 三个窗口给出同一套计数字段。
 * 面板表头写的是「剩余积分」，所以只读 `current_plan`（月度套餐），
 * 不与短窗口累加，也不把计划积分与每次请求的 `cost_points` 混为一谈。
 */
export async function fetchPhanthyUsage(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ remainingCredits: number; totalCredits?: number; resetsAt?: string }> {
  const response = await fetchImpl(PHANTHY.usageUrl, {
    // 管理面查询也带官方 CLI 身份头与设备指纹，避免被判为第三方客户端；
    // 与 `/oauth/token` 只带设备头不同，这里与推理请求用同一套身份。
    headers: {
      ...phanthyIdentityHeaders(),
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Phanthy 用量查询 HTTP ${response.status}`)
  const data = await response.json().catch(() => undefined) as {
    current_plan?: { remaining_credits?: unknown; total_credits?: unknown; resets_at?: unknown }
  } | undefined
  const value = data?.current_plan?.remaining_credits
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('Phanthy 用量响应缺少 current_plan.remaining_credits')
  }
  const total = data?.current_plan?.total_credits
  const resetsAt = data?.current_plan?.resets_at
  return {
    remainingCredits: value,
    ...typeof total === 'number' && Number.isFinite(total) && total >= 0 ? { totalCredits: total } : {},
    ...typeof resetsAt === 'string' ? { resetsAt } : {},
  }
}
