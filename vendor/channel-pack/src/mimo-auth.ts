/**
 * 小米 MiMo 认证服务。
 *
 * MiMo 没有自动登录端点：用户先从官方桌面端 / 扩展把
 * `{passToken,cUserId,userId}` 写进凭据 ref；本服务只读凭据、读余额、
 * 逐账号探测，不伪造登录流程。
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { AccountPool } from './account-pool.js'
import { MIMO_SERVER, mimoUsageHeaders, parseMimoCredential, parseMimoQuota, type MimoCredential } from './mimo.js'
import { MIMO } from './mimo-product.js'
import { MimoSession } from './mimo-session.js'

export const MIMO_CREDENTIAL_REF = 'MIMO_ACCESS_TOKEN'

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
  return credential !== undefined && credential.passToken.length > 0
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
    if (!isMimoCredentialUsable(credential)) throw new Error('mimo: 凭据未配置或缺少 passToken')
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
}

/** 本 provider 没有续期令牌；`refreshAll` 只探测过期/不可用的账号。 */
export async function refreshAllMimo(
  ctx: Context,
  pool: AccountPool,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const auth = new MimoAuth(ctx, { fetcher })
  for (const entry of await pool.listAccounts(MIMO.id)) {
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
