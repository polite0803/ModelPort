/**
 * 小米 MiMo 协议常量、凭据类型与纯函数。
 *
 * 端点与 cookie 形状来自官方 MiMo 桌面端协议（DSH 逆向记录 2026-12-14）：
 * - server：`https://mimo-server-cn.xiaomimimo.com`
 * - chat：`POST /api/route/chat/completions`（OpenAI 兼容 SSE）
 * - 会话：`GET /api/user/xiaomi/me`，跟随重定向收 `serviceToken`
 * - 余额：`GET /api/user/usage`
 * - 目录：`/api/route/models` / `/api/route/model/list` / `/api/models`
 *
 * ⚠️ 凭据持久化 `passToken` / `cUserId` / `userId` 与登录窗口在 `mimo.mi.com`
 * 上自然持有的全部会话 cookie（`studioCookies`）；`serviceToken`（桌面 API
 * 域、10 分钟寿命）是进程内会话态，绝不写进凭据文件。
 *
 * 为什么 studio 域 cookie 必须整批带：官方 Studio Web 客户端只靠
 * `credentials:"same-origin"` 同源 cookie 鉴权（请求包装器默认
 * `credentials='same-origin'`、不加任何 token 头，2026-12-16 核实官方
 * bundle），积分端点只认浏览器在该域自然持有的会话 cookie。用桌面 API
 * 的 `serviceToken` 去拼 studio 请求只会把无关的另一套树的 cookie 塞过去，
 * studio 依然 401。
 */

export const MIMO_PROVIDER = 'mimo'

export const MIMO_SERVER = 'https://mimo-server-cn.xiaomimimo.com'
export const MIMO_USER_AGENT = 'MiClaw/1.0'
export const MIMO_SERVICE_TOKEN_TTL_MS = 10 * 60 * 1000

export interface MimoCredential {
  passToken: string
  cUserId?: string
  userId?: string
  savedAtMs?: number
  /**
   * `passToken` 所在的 Cookie 域（浏览器登录采集到的实际域）。
   *
   * ⚠️ **必须记**：小米的 `passToken` 是 **host-only cookie**（`Set-Cookie`
   * 没有 `Domain=` 属性），所以它只对签发它的那个 host 有效。
   * 登录入口不同，签发 host 就不同：
   * - 走 `mimo.mi.com/studio` → `passToken` 属于 `mimo.mi.com`；
   * - 走 `mimo-server-cn.xiaomimimo.com` → 属于该域。
   *
   * 两个域**不在同一棵树下**（`mi.com` vs `xiaomimimo.com`），把 `mimo.mi.com`
   * 的 passToken 当成 `mimo-server-cn.xiaomimimo.com` 的用，上游永远收不到 →
   * 401 → 被误报成「凭据未配置或缺少 passToken」（2026-12-15 用户报障）。
   */
  cookieDomain?: string
  /**
   * 登录窗口在 `mimo.mi.com` 上自然持有的会话 cookie（名 → 值）。
   *
   * ⚠️ 官方 Studio Web 只靠同源 cookie 鉴权（`credentials:"same-origin"`，
   * 无 token 头），积分端点只认该域的真实会话 cookie。我们只留
   * `passToken/cUserId/userId` 时，studio 域的真实会话 cookie 被丢弃 →
   * 积分端点永远 401 → 面板只剩「账号会话没读到积分数量」
   * （2026-12-16 官方 bundle 实证后修复）。旧凭据没有它 → 积分读不到，
   * 应在**原账号上重新授权**补回；桌面 API 链路（chat/usage）不受影响。
   */
  studioCookies?: Record<string, string>
}

/** 用户展示用身份：优先账号 id，末尾附 passToken 摘要避免两账号同名。 */
export function mimoIdentityOf(credential: MimoCredential): string {
  const id = credential.userId ?? credential.cUserId ?? ''
  const digest = Array.from(new TextEncoder().encode(credential.passToken))
  // FNV-1a 16 位十六进制：只需区分账号，不需要密码学强度。
  let hash = 0x811c9dc5
  for (const byte of digest) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, '0').slice(0, 16)
  return `${id}#${suffix}`
}

export function mimoDisplayName(credential: MimoCredential, fallback: string): string {
  const id = credential.userId ?? credential.cUserId
  return id !== undefined && id.length > 0 ? id : fallback
}

/**
 * 把持久化 cookie 种进 jar；只种必需字段，不把未知 cookie 带给上游。
 *
 * ⚠️ **两个域都要种**：`passToken` 是 host-only cookie，登录签发域
 * （`cookieDomain`，通常是 `mimo.mi.com`）与 API 域
 * （`mimo-server-cn.xiaomimimo.com`）是两棵不同的域树。会话建立
 * （`GET /api/user/xiaomi/me`）发往 API 域，积分端点发往 studio 域 ——
 * 只种其中一边，另一边就拿不到 passToken，上游 401，而用户界面看到的是
 * 「凭据未配置或缺少 passToken」（2026-12-15 用户报障）。
 *
 * 旧凭据没有 `cookieDomain` 时，把两个候选域都种上，无需重新登录即可自愈。
 */
export function mimoSeedCookies(credential: MimoCredential): Record<string, Record<string, string>> {
  const coreCookies: Record<string, string> = {}
  if (credential.passToken.length > 0) coreCookies.passToken = credential.passToken
  if (credential.cUserId !== undefined && credential.cUserId.length > 0) coreCookies.cUserId = credential.cUserId
  if (credential.userId !== undefined && credential.userId.length > 0) coreCookies.userId = credential.userId
  const studioDomain = normalizeCookieDomain(credential.cookieDomain) ?? 'mimo.mi.com'
  const apiDomain = new URL(MIMO_SERVER).hostname
  // studio 域的真实会话 cookie 整批种回该域——官方 Studio Web 只靠
  // `credentials:"same-origin"`，积分端点只认这些；凭据里同名的三个
  // 核心字段以已种的为准，不被 studioCookies 里可能的旧快照覆盖语义外的值。
  const studioCookies: Record<string, string> = { ...coreCookies }
  if (credential.studioCookies !== undefined) {
    for (const [name, value] of Object.entries(credential.studioCookies)) {
      if (typeof name !== 'string' || name.length === 0) continue
      if (typeof value !== 'string' || value.length === 0 || value === 'EXPIRED') continue
      studioCookies[name] = value
    }
  }
  return { [studioDomain]: studioCookies, [apiDomain]: coreCookies }
}

/** 归一 cookie 域：去前导点、转小写；空值返回 undefined。 */
export function normalizeCookieDomain(domain: string | undefined): string | undefined {
  if (typeof domain !== 'string') return undefined
  const trimmed = domain.trim().toLowerCase().replace(/^\./, '')
  return trimmed.length > 0 ? trimmed : undefined
}

export function mimoChatHeaders(cookieHeader: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream, application/json',
    'User-Agent': MIMO_USER_AGENT,
    'Cookie': cookieHeader,
  }
}

export function mimoUsageHeaders(cookieHeader: string): Record<string, string> {
  return {
    'Accept': 'application/json',
    'User-Agent': MIMO_USER_AGENT,
    'Cookie': cookieHeader,
  }
}

/** 解析凭据 JSON；只认 passToken 非空（其余字段允许缺失，历史存量凭据兼容）。 */
export function parseMimoCredential(value: string): MimoCredential | undefined {
  try {
    const parsed = JSON.parse(value) as Partial<MimoCredential>
    if (typeof parsed !== 'object' || parsed === null) return undefined
    if (typeof parsed.passToken !== 'string' || parsed.passToken.length === 0 || parsed.passToken === 'EXPIRED') return undefined
    const cookieDomain = normalizeCookieDomain(parsed.cookieDomain)
    const studioCookies = parsed.studioCookies !== null
      && parsed.studioCookies !== undefined
      && typeof parsed.studioCookies === 'object'
      && !Array.isArray(parsed.studioCookies)
      ? Object.fromEntries(
        Object.entries(parsed.studioCookies as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0 && entry[1] !== 'EXPIRED'),
      )
      : undefined
    return {
      passToken: parsed.passToken,
      ...typeof parsed.cUserId === 'string' ? { cUserId: parsed.cUserId } : {},
      ...typeof parsed.userId === 'string' ? { userId: parsed.userId } : {},
      ...typeof parsed.savedAtMs === 'number' ? { savedAtMs: parsed.savedAtMs } : {},
      ...cookieDomain !== undefined ? { cookieDomain } : {},
      ...studioCookies !== undefined && Object.keys(studioCookies).length > 0 ? { studioCookies } : {},
    }
  } catch {
    return undefined
  }
}

/** 解析 `/api/user/usage` 响应；百分比夹在 [0,100]，解不出返回 undefined。 */
export function parseMimoQuota(payload: unknown): {
  percent: number
  resetAt?: number
  resetDate?: string
} | undefined {
  const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : undefined
  const data = record !== undefined && record.data !== null && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : record
  if (data === undefined) return undefined
  const raw = typeof data.percent === 'number' ? data.percent : Number(data.percent)
  if (!Number.isFinite(raw)) return undefined
  const resetAt = typeof data.resetAt === 'number' || typeof data.resetAt === 'string'
    ? Number(data.resetAt)
    : Number.NaN
  return {
    percent: Math.min(100, Math.max(0, raw)),
    ...Number.isFinite(resetAt) ? { resetAt } : {},
    ...typeof data.resetDate === 'string' ? { resetDate: data.resetDate } : {},
  }
}
