/**
 * 小米 MiMo 认证服务。
 *
 * MiMo 没有自动登录端点：用户先从官方桌面端 / 扩展把
 * `{passToken,cUserId,userId}` 写进凭据 ref；本服务只读凭据、读余额、
 * 逐账号探测，不伪造登录流程。
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { isAccountIsolated } from './account-risk.js'
import type { AccountPool } from './account-pool.js'
import { MIMO_SERVER, MIMO_USER_AGENT, mimoUsageHeaders, parseMimoCredential, parseMimoQuota, type MimoCredential } from './mimo.js'
import {
  parseMimoSubscription,
  parseMimoTokenPlanUsage,
  type MimoSubscription,
  type MimoTokenPlanUsage,
} from './mimo-credits.js'
import { MIMO } from './mimo-product.js'
import { MimoSession } from './mimo-session.js'

export const MIMO_CREDENTIAL_REF = 'MIMO_ACCESS_TOKEN'

/**
 * Studio Web 的用户 API 宿主（`/open-apis/user/*`）。
 *
 * ⚠️ **它不在桌面服务器的域树上**：`mimo.mi.com` vs `mimo-server-cn.xiaomimimo.com`
 * 是两棵不同的树，而 `passToken` 是 **host-only cookie** —— 只有登录态落在
 * `mimo.mi.com` 时，这个端点才认我们的 cookie。
 */
export const MIMO_STUDIO_API = 'https://mimo.mi.com/studio/open-apis/user'

/** 只读凭据；形状不对返回 undefined。 */
export async function resolveMimoCredential(
  ctx: Context,
  refName: string,
): Promise<MimoCredential | undefined> {
  const resolved = await ctx.credentials.resolve(credentialRef(refName))
  return resolved === undefined ? undefined : parseMimoCredential(resolved.value)
}

/** 该 provider 是否有足够的凭据材料。 */
export function isMimoCredentialUsable(credential: MimoCredential | undefined): boolean {
  return credential !== undefined && credential.passToken.length > 0 && credential.passToken !== 'EXPIRED'
}

export class MimoAuth extends Service {
  private readonly fetchImpl: typeof fetch

  constructor(ctx: Context, options: { fetcher?: typeof fetch } = {}) {
    super(ctx, 'mimoAuth')
    this.fetchImpl = options.fetcher ?? fetch
  }

  /** 默认单凭据（兼容没有账号池的调用路径）。 */
  async current(): Promise<MimoCredential | undefined> {
    return resolveMimoCredential(this.ctx, MIMO.defaultCredentialRef)
  }

  /** 刷新凭据：MiMo 没有续期端点，只做逐账号重读。 */
  async refresh(): Promise<MimoCredential | undefined> {
    return this.current()
  }

  /** 逐账号重读 + 有效性探测（RPC `account.refresh`）。 */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
  ): Promise<void> {
    const credential = await resolveMimoCredential(this.ctx, refName)
    if (!isMimoCredentialUsable(credential)) {
      throw new Error('mimo: 账号登录态已失效，请在渠道页删除该账号后重新扫码登录')
    }
    await this.fetchBalance(credential)
    // 有效期未知（cookie 无 exp）：池里保留 refreshable=false，不能假装能续期。
    if (pool !== undefined && accountId !== undefined) {
      const account = pool.findAccount(accountId)
      if (account !== undefined && account.refreshable) {
        await pool.updateAccount(accountId, { refreshable: false })
      }
    }
  }

  /** 读取 `/api/user/usage`（必须先建会话拿 serviceToken）。 */
  async fetchBalance(credential: MimoCredential): Promise<number | undefined> {
    const session = new MimoSession(credential, this.fetchImpl)
    const serviceToken = await session.ensureSession()
    const baseCookie = session.cookieHeader()
    const cookie = `${baseCookie}${baseCookie.length > 0 ? '; ' : ''}serviceToken=${serviceToken}`
    const response = await this.fetchImpl(`${MIMO_SERVER}/api/user/usage`, {
      headers: mimoUsageHeaders(cookie),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return undefined
    const quota = parseMimoQuota(await response.json())
    return quota?.percent
  }

  /**
   * 读**积分数（个）**。
   *
   * ⚠️ `/api/user/usage` 的 `percent` **不是积分数**（官方桌面客户端自己也
   * 只从那个端点读百分比）。真正含积分数的是 Studio 的
   * `GET /open-apis/user/mimo-claw/tokenPlanUsage` → `creditUsed` /
   * `creditTotal` / `creditRemaining`（2026-12-15 核实官方 bundle 后新增）。
   *
   * 读不到就返回 undefined —— **绝不折算、绝不编造**。
   */
  async fetchTokenPlanUsage(
    credential: MimoCredential,
  ): Promise<MimoTokenPlanUsage | undefined> {
    const session = new MimoSession(credential, this.fetchImpl)
    // ⚠️ studio 域只带该域会话 cookie（镜像官方客户端的
    // `credentials:"same-origin"`）：**绝不**拼桌面 API 的 `serviceToken`
    // ——那是另一棵域树的会话态，塞过去只会继续 401。旧凭据没有
    // `studioCookies` 时这里只有核心三个 cookie，读不到返回 undefined。
    const cookie = session.studioCookieHeader()
    const response = await this.fetchImpl(`${MIMO_STUDIO_API}/mimo-claw/tokenPlanUsage`, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': MIMO_USER_AGENT,
        'Cookie': cookie,
      },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return undefined
    return parseMimoTokenPlanUsage(await response.json())
  }

  /**
   * 读**订阅/套餐**信息（`/api/user/xiaomi/subscription/self`）。
   *
   * 与积分端点不同，这个在桌面服务器（`mimo-server-cn`）上，**用现有凭据
   * 就能读**。它的 `percent` 也仍是百分比，但能告诉我们账号有没有有效订阅
   * （官方把 `resetDate === null` 解释为「无有效订阅」）。
   */
  async fetchSubscription(
    credential: MimoCredential,
  ): Promise<{ current?: MimoSubscription; subscriptions: MimoSubscription[] } | undefined> {
    const session = new MimoSession(credential, this.fetchImpl)
    const serviceToken = await session.ensureSession()
    const baseCookie = session.cookieHeader()
    const cookie = `${baseCookie}${baseCookie.length > 0 ? '; ' : ''}serviceToken=${serviceToken}`
    const response = await this.fetchImpl(`${MIMO_SERVER}/api/user/xiaomi/subscription/self`, {
      headers: mimoUsageHeaders(cookie),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return undefined
    return parseMimoSubscription(await response.json())
  }
}

/** 本 provider 没有续期令牌；`refreshAll` 只探测过期/不可用的账号。 */
export async function refreshAllMimo(
  ctx: Context,
  pool: AccountPool,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const auth = new MimoAuth(ctx, { fetcher })
  for (const entry of await pool.listAccounts(MIMO.id)) {
    if (isAccountIsolated(entry)) continue
    const credential = await resolveMimoCredential(ctx, entry.credentialRef)
    if (!isMimoCredentialUsable(credential)) {
      if (entry.refreshable) await pool.updateAccount(entry.id, { refreshable: false })
      continue
    }
    try {
      await auth.fetchBalance(credential)
    } catch {
      // 读余额失败只记日志，不改账号状态（网络抖动不应让账号消失）。
      ctx.logger?.warn?.(`[mimo] 账号 ${entry.id} 余额探测失败`)
    }
  }
}
