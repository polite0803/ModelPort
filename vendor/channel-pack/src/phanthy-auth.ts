/**
 * PhanthyCode 账号认证服务：PKCE 浏览器登录、令牌轮换续期与在线模型目录。
 *
 * 沿用 `BuddyAuth` 的三道防护（官方 CLI 的 `/oauth/token` 是轮换制，重放会吊销整会话）：
 * 1. **按凭据 ref 在途去重**：并发 401 只有第一个真发刷新 POST，其余共享结果；
 * 2. **失败负缓存**：`PhanthyRefreshTokenExpiredError` 后窗口内不再打刷新端点；
 * 3. **陈旧回写防护**：刷新期间凭据被重新登录换掉时，放弃写回旧会话的结果。
 */
import { isAccountIsolated } from './account-risk.js'
import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { AccountPool } from './account-pool.js'
import {
  isPhanthyRefreshable,
  parsePhanthyCredential,
  phanthyExpiresAtMs,
  normalizePhanthyCatalog,
  fallbackPhanthyCatalog,
  type PhanthyCatalogEntry,
  type PhanthyCredential,
} from './phanthy.js'
import { PHANTHY } from './phanthy-product.js'
import {
  PhanthyRefreshTokenExpiredError,
  createPhanthyLoginChallenge,
  exchangePhanthyCode,
  fetchPhanthyModels,
  fetchPhanthyProfile,
  fetchPhanthyUsage,
  refreshPhanthyToken,
} from './phanthy-oauth.js'
import { RefreshScheduler } from './refresh.js'
import { syncAccountExpiry, type ExpiryAccessors } from './expiry-sync.js'

const REFRESH_FAIL_SUPPRESS_MS = 10 * 60 * 1000

const EXPIRY_ACCESSORS: ExpiryAccessors<PhanthyCredential> = {
  expiresAtOf: phanthyExpiresAtMs,
  refreshableOf: isPhanthyRefreshable,
  identityOf: credential => credential.access_token,
}

export class PhanthyAuth extends Service {
  readonly product = PHANTHY
  readonly credentialRefName = PHANTHY.defaultCredentialRef

  private readonly scheduler = new RefreshScheduler(
    () => this.refreshAll(),
    (error) => {
      if (error instanceof PhanthyRefreshTokenExpiredError) {
        this.lastError = 'refresh_token 已失效，请重新登录'
        return
      }
      this.lastError = error instanceof Error ? error.message : String(error)
    },
  )
  private lastError: string | undefined
  private readonly refreshInFlight = new Map<string, Promise<unknown>>()
  private readonly refreshFailedUntil = new Map<string, number>()
  private remoteModels: PhanthyCatalogEntry[] | undefined
  private catalogError: string | undefined

  constructor(
    ctx: Context,
    private readonly options: { fetcher?: typeof fetch } = {},
  ) {
    super(ctx, 'phanthyAuth')
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetcher ?? fetch
  }

  /** 登录完成后武装定时续期。 */
  scheduleRefresh(expiresAtMs?: number): void {
    if (expiresAtMs !== undefined && Number.isFinite(expiresAtMs)) {
      this.scheduler.arm(expiresAtMs)
    }
  }

  /** 生成 PKCE 登录挑战（`account.create` 立刻返回 loginUrl，不阻塞手势窗口）。 */
  createLoginChallenge(options?: { forceLogin?: boolean }) {
    return createPhanthyLoginChallenge(options)
  }

  /** 用授权码换凭据，并补上 `/api/oauth/profile` 的稳定身份与昵称。 */
  async completeLogin(
    code: string,
    challenge: ReturnType<typeof createPhanthyLoginChallenge>,
  ): Promise<{ credential: PhanthyCredential; nickname: string; expiresAt: number }> {
    const credential = await exchangePhanthyCode(code, challenge, this.fetchImpl)
    const profile = await fetchPhanthyProfile(credential.access_token, this.fetchImpl)
    if (profile !== undefined) {
      credential.account_id = profile.accountId
      if (profile.email !== '') credential.email = profile.email
    }
    const expiresAt = credential.expires_at ?? 0
    this.refreshFailedUntil.delete('')
    this.scheduleRefresh(expiresAt)
    return {
      credential,
      nickname: profile?.email !== undefined && profile.email !== '' ? profile.email : PHANTHY.displayName,
      expiresAt,
    }
  }

  private async runRefreshSingleFlight<T>(refName: string, run: () => Promise<T>): Promise<T> {
    const inFlight = this.refreshInFlight.get(refName)
    if (inFlight !== undefined) return (await inFlight) as T
    const task = (async () => {
      const suppressedUntil = this.refreshFailedUntil.get(refName)
      if (suppressedUntil !== undefined && Date.now() < suppressedUntil) {
        throw new PhanthyRefreshTokenExpiredError('refresh_token 近期已判失效（抑制窗口内不再请求刷新端点），请重新登录')
      }
      try {
        const result = await run()
        this.refreshFailedUntil.delete(refName)
        return result
      } catch (error) {
        if (error instanceof PhanthyRefreshTokenExpiredError) {
          this.refreshFailedUntil.set(refName, Date.now() + REFRESH_FAIL_SUPPRESS_MS)
        }
        throw error
      }
    })()
    this.refreshInFlight.set(refName, task)
    try {
      return await task
    } finally {
      this.refreshInFlight.delete(refName)
    }
  }

  private async isStaleRefresh(ref: CredentialRef, used: PhanthyCredential): Promise<boolean> {
    const resolved = await this.ctx.credentials.resolve(ref)
    if (resolved === undefined) return false
    const current = parsePhanthyCredential(resolved.value)
    if (current === undefined) return false
    return current.refresh_token !== used.refresh_token
  }

  /** 刷新指定凭据 ref；401 适配器与调度器共用同一条去重路径。 */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
  ): Promise<PhanthyCredential> {
    const ref = credentialRef(refName)
    return this.runRefreshSingleFlight(refName, async () => {
      const resolved = await this.ctx.credentials.resolve(ref)
      if (!resolved) throw new Error('凭据未配置')
      const credential = parsePhanthyCredential(resolved.value)
      if (credential === undefined) throw new Error('凭据解析失败')
      if (!isPhanthyRefreshable(credential)) {
        throw new PhanthyRefreshTokenExpiredError('无 refresh_token，请重新登录')
      }
      const refreshed = await refreshPhanthyToken(credential.refresh_token!, this.fetchImpl)
      // 把稳定身份带进刷新后的凭据，去重与展示不丢。
      if (credential.account_id !== undefined) refreshed.account_id = credential.account_id
      if (credential.email !== undefined) refreshed.email = credential.email
      if (await this.isStaleRefresh(ref, credential)) return credential
      await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
      await syncAccountExpiry({
        pool,
        provider: PHANTHY.id,
        credential: refreshed,
        accessors: EXPIRY_ACCESSORS,
        accountId,
        tag: `[${PHANTHY.id}]`,
        warn: message => this.ctx.logger?.warn?.(message),
      })
      this.scheduleRefresh(refreshed.expires_at)
      return refreshed
    })
  }

  /** 定时批量续期；包含已停用账号，避免重新启用时拿到死凭据。 */
  async refreshAll(pool?: AccountPool): Promise<void> {
    const activePool = pool ?? (this.ctx.get('accountPool') as AccountPool | undefined)
    const accounts = await activePool?.listAccounts(PHANTHY.id) ?? []
    for (const entry of accounts) {
      if (isAccountIsolated(entry)) continue
      try {
        const resolved = await this.ctx.credentials.resolve(credentialRef(entry.credentialRef))
        const credential = parsePhanthyCredential(resolved?.value)
        if (credential === undefined) continue
        // 距过期超过 1 小时才跳过；缺 expires_at 时按需刷新（保守）。
        const expiresAt = phanthyExpiresAtMs(credential)
        if (expiresAt !== undefined && expiresAt - Date.now() > 3_600_000) {
          if (entry.expiresAt !== expiresAt) {
            await activePool?.updateAccount(entry.id, { expiresAt, refreshable: isPhanthyRefreshable(credential) })
          }
          continue
        }
        await this.refreshAccountCredential(entry.credentialRef, activePool, entry.id)
      } catch (error) {
        this.ctx.logger?.warn?.(`[${PHANTHY.id}] 续期 ${entry.id} 失败：${String(error)}`)
      }
    }
  }

  /** 拿某个账号的在线模型目录（5 分钟缓存；失败时退静态兜底并留原因）。 */
  async loadModels(
    pool?: AccountPool,
    modelId?: string,
    force = false,
  ): Promise<PhanthyCatalogEntry[]> {
    if (!force && this.remoteModels !== undefined) return this.remoteModels
    const activePool = pool ?? (this.ctx.get('accountPool') as AccountPool | undefined)
    const available = await activePool?.getAvailableAccount(PHANTHY.id, modelId ?? '')
    const fallbackRef = credentialRef(this.credentialRefName)
    const resolved = available !== undefined
      ? await this.ctx.credentials.resolve(credentialRef(available.entry.credentialRef))
      : await this.ctx.credentials.resolve(fallbackRef)
    const credential = parsePhanthyCredential(resolved?.value)
    if (credential === undefined) {
      this.catalogError = 'PhanthyCode 尚未登录，模型目录来自官方 token-plan 页基线'
      return fallbackPhanthyCatalog()
    }
    try {
      const payload = await fetchPhanthyModels(credential.access_token, this.fetchImpl)
      const normalized = normalizePhanthyCatalog(payload)
      if (normalized === undefined) throw new Error('模型目录形状不认识')
      this.remoteModels = normalized.models
      this.catalogError = undefined
      return normalized.models
    } catch (error) {
      this.catalogError = `在线模型目录获取失败：${error instanceof Error ? error.message : String(error)}`
      return this.remoteModels ?? fallbackPhanthyCatalog()
    }
  }

  /** 管理面只读积分：凭据失效时走与推理 401 同一条在途去重刷新，然后重试一次。 */
  async fetchUsage(
    credential: PhanthyCredential,
    entry: { id: string; credentialRef: string } | undefined,
    pool?: AccountPool,
  ): Promise<{ remainingCredits: number; totalCredits?: number; resetsAt?: string }> {
    const read = (accessToken: string) => fetchPhanthyUsage(accessToken, this.fetchImpl)
    try {
      return await read(credential.access_token)
    } catch (error) {
      const unauthorized = error instanceof Error && /HTTP 401/.test(error.message)
      if (!unauthorized || entry === undefined || !isPhanthyRefreshable(credential)) throw error
      const refreshed = await this.refreshAccountCredential(entry.credentialRef, pool, entry.id)
      return read(refreshed.access_token)
    }
  }

  catalogFailure(): string | undefined {
    return this.catalogError
  }

  status(): { refreshable: boolean; error?: string; expiresAt?: number } {
    return {
      refreshable: this.lastError === undefined,
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
    }
  }
}
