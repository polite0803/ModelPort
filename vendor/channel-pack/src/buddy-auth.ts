/**
 * Buddy (腾讯 CodeBuddy) 认证服务
 *
 * 管理 external-link-v2 轮询式登录、凭据存储与 RefreshScheduler 静默续期，
 * 结构与 CodeArtsAuth 保持一致（同样的调度语义、同样的登出竞态保护）。
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import {
  credentialExpiresAtMs,
  isExpired,
  isRefreshable,
} from './buddy.js'
import {
  RefreshTokenExpiredError,
  fetchModels,
  refreshToken,
  runBuddyLoginFlow,
  type BuddyLoginFlowOptions,
} from './buddy-oauth.js'
import { RefreshScheduler } from './refresh.js'
import type { BuddyCredential, BuddyRemoteModel } from './buddy.js'
import { AccountPool } from './account-pool.js'
import { isAccountIsolated } from './account-risk.js'
import { CODEBUDDY, type BuddyProduct } from './product.js'
import {
  REFRESH_LOCK_STALE_MS,
  REFRESH_LOCK_WAIT_MS,
  REFRESH_LOCK_WRITE_WAIT_MS,
  refreshLockDirFor,
  withRefreshFileLock,
  type RefreshLockMeta,
} from './refresh-lock.js'
import {
  refreshAccountWithReconcile,
  shouldRefreshNow,
  syncAccountExpiry,
  type ExpiryAccessors,
} from './expiry-sync.js'

/**
 * CodeBuddy 系凭据 → 账号池有效期的提取器。
 *
 * `BuddyAuth` 一个类服务两个产品（buddy / workbuddy），故 tag 取
 * `this.product.id`，日志里能区分是哪个面板。
 */
const BUDDY_EXPIRY_ACCESSORS: ExpiryAccessors<BuddyCredential> = {
  expiresAtOf: credentialExpiresAtMs,
  refreshableOf: isRefreshable,
  identityOf: (credential) => credential.access_token ?? '',
}

/**
 * CodeBuddy 的登录结果存储所用的凭据引用。
 *
 * 等价于 `CODEBUDDY.defaultCredentialRef`，保留此导出仅为兼容既有导入方；
 * 新代码请改用 `BuddyAuth` 实例的 `credentialRefName` 字段（随产品变化）。
 */
export const BUDDY_CREDENTIAL_REF = 'BUDDY_ACCESS_TOKEN'

/** 一次成功登录的结果。 */
export interface BuddyLoginResult {
  /** 已存储的凭据 JSON 字符串。 */
  access: string
  /** 凭据过期的毫秒时间戳（无法解析时为 0）。 */
  expires: number
  /** 凭据值存储所用的凭据引用。 */
  ref: CredentialRef
  /** 打开的登录 URL。 */
  loginUrl: string
  /** 凭据是否携带 refresh_token。 */
  refreshable: boolean
}

/** 用于配置界面的只读登录状态。 */
export interface BuddyLoginStatus {
  configured: boolean
  source?: string
  expiresAt?: number
  /** 存储的凭据是否可通过刷新令牌静默续期。 */
  refreshable: boolean
  /** 最近一次刷新失败的原因（如有）。 */
  refreshError?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    buddyAuth: BuddyAuth
    /**
     * WorkBuddy 的认证服务实例。
     *
     * 与 `buddyAuth`（CodeBuddy）并列存在：cordis 的 `Service` 构造时按名称
     * 注册，同名第二次注册会抛 `service "buddyAuth" has been registered`，
     * 故两个产品必须各占一个服务名。
     */
    workbuddyAuth: BuddyAuth
  }
}

/** 从存储值解析凭据 JSON；解析失败返回 undefined。 */
function parseCredential(value: string): BuddyCredential | undefined {
  try {
    const parsed = JSON.parse(value) as BuddyCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** Buddy 登录服务：轮询式登录 + refresh_token 静默续期。 */
export class BuddyAuth extends Service {
  /** 本实例所属的产品配置（CodeBuddy 或 WorkBuddy）。 */
  readonly product: BuddyProduct

  /**
   * 本实例默认读写的凭据 ref 名称。
   * CodeBuddy 为 `BUDDY_ACCESS_TOKEN`，WorkBuddy 为 `WORKBUDDY_ACCESS_TOKEN`；
   * 两个产品各自读写自己的 ref，凭据互不可见。
   */
  readonly credentialRefName: string

  private readonly scheduler = new RefreshScheduler(
    () => this.refresh(),
    (error) => {
      if (error instanceof RefreshTokenExpiredError) {
        // 失效：停止重试，并向 status() 暴露 refreshable: false 与重新登录提示。
        this.markRefreshTokenInvalid()
        return
      }
      this.lastRefreshError = error instanceof Error ? error.message : String(error)
    },
  )
  /** refresh_token 已被后端判定失效；登录/刷新成功时重置。 */
  private refreshTokenInvalid = false
  private lastRefreshError: string | undefined
  /** 登录会话是否仍处于活跃状态；logout()/stop() 置 false，防止在途刷新回写已登出凭据。 */
  private active = true
  /**
   * 在途刷新去重（键 = 凭据 ref 名）：同一 ref 的并发刷新只发一次 POST，
   * 其余调用共享同一个 Promise。
   *
   * ⚠️ 不去重的后果（「账号被连续拉下线」的代码侧触发器）：刷新端点是
   * **轮换**制——每次成功刷新签发新 refresh_token、旧的立即作废。N 个请求并发
   * 401 时，各自走 `createPoolRefresh` → `refreshAccountCredential`，读到的都是
   * 同一把 refresh_token，随后发 N 次 POST：第二次起就是「已轮换旧 token 的重放」，
   * 平台按重放吊销**整个会话**（access + refresh 一起作废），账号即被拉下线。
   * 调度批扫（`refreshAll`）与请求路径的按需刷新之间存在同一竞态。
   */
  private readonly refreshInFlight = new Map<string, Promise<unknown>>()
  /**
   * 刷新失败负缓存（键 = 凭据 ref 名，值 = 抑制截止时间与失败时使用的 refresh_token）：
   * refresh_token 被判失效（`RefreshTokenExpiredError`）后，重登之前不会复活；
   * 窗口内不再打刷新端点、直接抛错，防止「此后每一次 401 都拿死 token 重捶」
   * 刷新端点（持续 POST 死凭据的形态本身就是风控指纹）。
   * 重新登录成功（`login` / `saveCredential`）时清对应条目；若存储里的
   * refresh_token 被**外部路径**（官方客户端 / 另一个进程）换成了新凭据，
   * 抑制自动失效，避免把健康账号白白锁 10 分钟。
   */
  private readonly refreshFailedUntil = new Map<string, { until: number; refreshToken: string | undefined }>()
  /** 刷新失败抑制窗口：死 token 只能靠重登，短窗口足以挡住连环捶打。 */
  private static readonly REFRESH_FAIL_SUPPRESS_MS = 10 * 60 * 1000

  /** 跨进程刷新锁目录（默认在 channel-pack home 下）。 */
  private readonly refreshLockDir: string

  constructor(
    ctx: Context,
    private readonly options: {
      fetcher?: typeof fetch
      product?: BuddyProduct
      serviceName?: string
      /** 测试 / 宿主可覆盖的刷新锁目录；必须让共享凭据存储的进程指向同一目录。 */
      refreshLockDir?: string
      /** 请求路径等待跨进程锁的上限（默认 15s）。 */
      refreshLockWaitMs?: number
      /** 锁文件超过多久未更新视为遗留锁（默认 120s）。 */
      refreshLockStaleMs?: number
    } = {},
  ) {
    // 默认 CodeBuddy，保证既有行为完全不变。
    const product = options.product ?? CODEBUDDY
    // 服务名必须随产品区分：cordis 的 Service 在构造时按名称注册，同名第二次
    // 注册会抛 `service "buddyAuth" has been registered at <root>`，而
    // CodeBuddy 与 WorkBuddy 需要同时存在两个实例。按产品 id 派生即可得到
    // 稳定且互不冲突的两个字：buddy → `buddyAuth`（与改造前完全一致）、
    // workbuddy → `workbuddyAuth`；显式传入 serviceName 可覆盖。
    super(ctx, options.serviceName ?? `${product.id}Auth`)
    this.product = product
    this.credentialRefName = this.product.defaultCredentialRef
    this.refreshLockDir = options.refreshLockDir ?? refreshLockDirFor(ctx)
  }

  /** 在跨进程刷新锁保护下执行；超时抛可重试的 RefreshLockBusyError。 */
  private withRefreshLock<T>(
    refName: string,
    run: (meta: RefreshLockMeta) => Promise<T>,
    waitMs?: number,
  ): Promise<T> {
    return withRefreshFileLock(this.refreshLockDir, refName, run, {
      waitMs: waitMs ?? this.options.refreshLockWaitMs ?? REFRESH_LOCK_WAIT_MS,
      ...(this.options.refreshLockStaleMs === undefined
        ? {}
        : { staleMs: this.options.refreshLockStaleMs }),
    })
  }

  /** 标记 refresh_token 已失效：停止重试，并向 status() 暴露 refreshable: false 与重新登录提示。 */
  private markRefreshTokenInvalid(): void {
    this.refreshTokenInvalid = true
    this.lastRefreshError = 'refresh_token 已失效，请重新登录'
  }

  /**
   * 在「在途去重 + 失败负缓存」下执行一次刷新（按凭据 ref 名共享）。
   *
   * - 在途去重：同 ref 已有刷新在跑时直接等待其结果（失败同样共享），**绝不**
   *   发第二个 POST —— 第二个 POST 用的是已被第一个轮换掉的 refresh_token，
   *   即重放，平台会借此吊销整个会话；
   * - 失败负缓存：`RefreshTokenExpiredError` 后窗口内直接抛错、不打网络。
   *
   * `run` 只在**本次调用是执行方**时运行（等待方拿到执行方的返回值）；
   * `run` 内部要写回存储前请自行用 {@link isStaleRefresh} 防陈旧回写。
   */
  private async runRefreshSingleFlight<T>(
    refName: string,
    run: () => Promise<T>,
    usedRefreshToken?: () => string | undefined,
  ): Promise<T> {
    const inFlight = this.refreshInFlight.get(refName)
    if (inFlight !== undefined) {
      return (await inFlight) as T
    }
    const task = (async () => {
      const suppressed = this.refreshFailedUntil.get(refName)
      if (suppressed !== undefined) {
        if (Date.now() >= suppressed.until) {
          this.refreshFailedUntil.delete(refName)
        } else {
          // 外部路径（官方客户端 / 另一个进程）已把存储里的 refresh_token 换掉：
          // 旧失败记录不再适用于新凭据，解除抑制继续刷新。
          const latest = await this.readStoredCredential(credentialRef(refName)).catch(() => undefined)
          const replacedExternally = suppressed.refreshToken !== undefined
            && latest !== undefined
            && latest.refresh_token !== suppressed.refreshToken
          if (!replacedExternally) {
            throw new RefreshTokenExpiredError('refresh_token 近期已判失效（抑制窗口内不再请求刷新端点），请重新登录')
          }
          this.refreshFailedUntil.delete(refName)
        }
      }
      try {
        const result = await run()
        this.refreshFailedUntil.delete(refName)
        return result
      } catch (error) {
        if (error instanceof RefreshTokenExpiredError) {
          this.refreshFailedUntil.set(refName, {
            until: Date.now() + BuddyAuth.REFRESH_FAIL_SUPPRESS_MS,
            refreshToken: usedRefreshToken?.(),
          })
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

  /**
   * 防陈旧回写：判断存储里的 refresh_token 是否已**不是**本次刷新所用的那一把
   * （另一条路径刚轮换过凭据：重新登录 / 在途刷新）。是则本次刷新结果过期，
   * 不得写回 —— 否则会把旧会话的「新对」盖掉新会话的凭据，再次自锁。
   */
  private async isStaleRefresh(ref: CredentialRef, used: BuddyCredential): Promise<boolean> {
    const resolved = await this.ctx.credentials.resolve(ref)
    // 存储里的凭据被删除（账号移除 / 登出）同样属于陈旧：绝不把在途刷新写回复活。
    if (resolved === undefined) return true
    const current = parseCredential(resolved.value)
    if (current === undefined) return false
    return current.refresh_token !== used.refresh_token
      || current.access_token !== used.access_token
  }

  /** 读当前存储里的凭据（不触碰调度状态）。 */
  private async readStoredCredential(ref: CredentialRef): Promise<BuddyCredential | undefined> {
    const resolved = await this.ctx.credentials.resolve(ref)
    return resolved === undefined ? undefined : parseCredential(resolved.value)
  }

  /**
   * 「我刚用的旧 refresh_token 被拒，但存储里已经是他处轮换出的新凭据」判据。
   *
   * 并发交错下服务端拒的往往是**已经失效的旧 token**（别处刚续成功），而存储里
   * 躺着一份可续期的新凭据。这属于「他处已续」而不是「本账号不能续期」—— 不加
   * 这层判据会把好账号标死（`refreshable: false`）并进 10 分钟负缓存。
   */
  private async recoverRotatedCredential(
    ref: CredentialRef,
    used: BuddyCredential,
  ): Promise<BuddyCredential | undefined> {
    const latest = await this.readStoredCredential(ref)
    if (latest === undefined) return undefined
    if (!isRefreshable(latest)) return undefined
    const refreshTokenChanged = latest.refresh_token !== used.refresh_token
    // 个别情况下他处只换发了 access_token（refresh_token 未变）：只要新 access_token
    // 还没过期，同样说明他处已经续过，不能把账号标死。
    const accessTokenRefreshed = latest.access_token !== used.access_token && !isExpired(latest)
    if (!refreshTokenChanged && !accessTokenRefreshed) return undefined
    return latest
  }

  /** 运行登录流程并持久化凭据。 */
  async login(flowOptions: { refName?: string; accountId?: string; pool?: AccountPool } & BuddyLoginFlowOptions = {}): Promise<BuddyLoginResult> {
    this.active = true
    const ref = flowOptions.refName ? credentialRef(flowOptions.refName) : credentialRef(this.credentialRefName)
    const flow = await runBuddyLoginFlow({
      ...this.options.fetcher !== undefined ? { fetcher: this.options.fetcher } : {},
      ...flowOptions,
      // 产品配置决定 auth/state 的 platform 与登录 URL 附加参数：调用方显式传入优先，
      // 否则用本实例的产品（WorkBuddy 实例不会退回 CodeBuddy）。
      product: flowOptions.product ?? this.product,
    })
    const refName = flowOptions.refName ?? this.credentialRefName
    await this.withRefreshLock(refName, async () => {
      await this.ctx.credentials.set(ref, flow.access)
    }, REFRESH_LOCK_WRITE_WAIT_MS)
    this.refreshTokenInvalid = false
    this.lastRefreshError = undefined
    // 重新登录成功 ⇒ 新会话凭据：清掉该 ref 的刷新失败抑制，恢复自动续期资格。
    this.refreshFailedUntil.delete(refName)
    this.scheduleRefresh()
    const credential = parseCredential(flow.access)
    // 多账号：accountId 提供时自动注册到 pool
    if (flowOptions.accountId && flowOptions.pool) {
      await flowOptions.pool.addAccount({
        id: flowOptions.accountId,
        provider: this.product.id,
        nickname: flowOptions.accountId,
        enabled: true,
        credentialRef: flowOptions.refName ?? this.credentialRefName,
        createdAt: Date.now(),
        expiresAt: credential ? credentialExpiresAtMs(credential) : undefined,
        refreshable: Boolean(credential) && isRefreshable(credential!),
      })
    }
    return {
      access: flow.access,
      expires: flow.expires,
      ref,
      loginUrl: flow.loginUrl,
      refreshable: Boolean(credential) && isRefreshable(credential!),
    }
  }

  /**
   * 保存凭据并注册到账号池（供后台登录流程使用）。
   * 账号池已预先创建占位条目时，只做凭据写入和更新。
   */
  async saveCredential(credentialJson: string, refName: string, accountId: string, pool: AccountPool): Promise<void> {
    this.active = true
    const ref = credentialRef(refName)
    await this.withRefreshLock(refName, async () => {
      await this.ctx.credentials.set(ref, credentialJson)
    }, REFRESH_LOCK_WRITE_WAIT_MS)
    this.refreshTokenInvalid = false
    this.lastRefreshError = undefined
    // 重新登录成功 ⇒ 新会话凭据：清掉该 ref 的刷新失败抑制，恢复自动续期资格。
    this.refreshFailedUntil.delete(refName)
    this.scheduleRefresh()
    const credential = parseCredential(credentialJson)
    if (accountId && pool) {
      await pool.updateAccount(accountId, {
        nickname: credential?.nickname ?? accountId,
        expiresAt: credential ? credentialExpiresAtMs(credential) : undefined,
        refreshable: Boolean(credential) && isRefreshable(credential!),
      })
    }
  }

  /** 报告凭据是否已配置、过期时间、是否可刷新以及最近刷新错误。 */
  async status(): Promise<BuddyLoginStatus> {
    const ref = credentialRef(this.credentialRefName)
    const info = await this.ctx.credentials.describe(ref)
    if (!info.configured) return { configured: false, refreshable: false }
    let expiresAt: number | undefined
    let refreshable = false
    const resolved = await this.ctx.credentials.resolve(ref)
    if (resolved) {
      const credential = parseCredential(resolved.value)
      if (credential) {
        expiresAt = credentialExpiresAtMs(credential)
        refreshable = isRefreshable(credential) && !this.refreshTokenInvalid
      }
    }
    return {
      configured: true,
      source: info.source,
      expiresAt,
      refreshable,
      ...this.lastRefreshError === undefined ? {} : { refreshError: this.lastRefreshError },
    }
  }

  /** 静默续期：refresh_token 换取；无 refresh_token 时明确报错（由命令提示重新登录）。 */
  async refresh(): Promise<void> {
    const refName = this.credentialRefName
    const ref = credentialRef(refName)
    let usedRefreshToken: string | undefined
    // 进锁前记基线：拿到跨进程锁后若存储已被他处轮换且仍有效，直接采用新凭据。
    const baseline = await this.readStoredCredential(ref).catch(() => undefined)
    await this.runRefreshSingleFlight(refName, async () => {
      await this.withRefreshLock(refName, async () => {
        if (!this.active) return
        const resolved = await this.ctx.credentials.resolve(ref)
        if (!resolved) throw new Error('未配置凭据，请先登录')
        const credential = parseCredential(resolved.value)
        if (!credential) throw new Error('凭据解析失败')
        usedRefreshToken = credential.refresh_token
        if (!isRefreshable(credential)) {
          throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
        }
        const changedSinceBaseline = baseline === undefined
          ? true
          : credential.access_token !== baseline.access_token || credential.refresh_token !== baseline.refresh_token
        if (changedSinceBaseline && !isExpired(credential)) {
          this.refreshTokenInvalid = false
          this.lastRefreshError = undefined
          this.scheduleRefresh()
          return
        }
        try {
          // 第 4 个参数是本实例的产品：WorkBuddy 续期时必须带自己的 UA，
          // 否则会以 CodeBuddy 的身份标识请求刷新接口。
          const refreshed = await this.refreshCredential(credential)
          // 防陈旧回写：重新登录/在途刷新刚轮换过凭据时，本次结果已过期，跳过写回。
          if (await this.isStaleRefresh(ref, credential)) return
          // 登出竞态保护：在途刷新期间已 logout()/stop() 时，跳过凭据回写与调度武装，
          // 避免已登出的凭据被在途刷新复活。
          if (!this.active) return
          await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
          this.refreshTokenInvalid = false
          this.lastRefreshError = undefined
          this.scheduleRefresh()
        } catch (error) {
          // 被拒的是我刚用的旧 refresh_token，他处已经轮换出新凭据 ⇒ 不标死、不进
          // 负缓存（否则一次并发交错就把好账号判成需重新登录）。
          if (error instanceof RefreshTokenExpiredError) {
            const latest = await this.recoverRotatedCredential(ref, credential)
            if (latest !== undefined) {
              if (this.active) {
                this.refreshTokenInvalid = false
                this.lastRefreshError = undefined
                this.scheduleRefresh()
              }
              return
            }
            this.markRefreshTokenInvalid()
          }
          throw error
        }
      })
    }, () => usedRefreshToken)
  }

  /**
   * 用给定凭据换新令牌并合并字段（不触碰存储、调度器与错误状态）。
   *
   * 抽出来供 {@link refresh} 与 {@link refreshAccountCredential} 共用，
   * 避免两处各写一遍「换 token → 合并字段」而逐渐分叉。
   */
  private async refreshCredential(credential: BuddyCredential): Promise<BuddyCredential> {
    const token = await refreshToken(credential, this.fetchImpl, undefined, this.product)
    return {
      ...credential,
      access_token: token.accessToken,
      refresh_token: token.refreshToken,
      expires_at: token.expiresAt,
      refresh_expires_at: token.refreshExpiresAt,
      token_type: token.tokenType,
      scope: token.scope,
      // 后端未返回 domain 时保留原值。
      ...token.domain.length > 0 ? { domain: token.domain } : {},
    }
  }

  /**
   * 按凭据 ref 续期**指定账号**的凭据。
   *
   * 与 {@link refresh} 的区别（这是修复既有缺陷的关键）：
   * - `refresh()` 读写的是本实例的**默认单凭据 ref**（如 `BUDDY_ACCESS_TOKEN`），
   *   而 Channel Pack 的账号卡片对应的是 `BUDDY_ACCOUNT_XXX` ——
   *   用 `refresh()` 去刷账号池里的账号，实际刷的是另一个凭据；
   * - 本方法也**不触碰** `refreshTokenInvalid` / `lastRefreshError` / 调度器：
   *   那些状态属于「单凭据路径」，被多账号操作污染会让 UI 显示错误的失效提示。
   *
   * ⚠️ **必须回写账号池的 `expiresAt`**（issue !IKIRTT）：UI 卡片读的是池值，
   * 只更新凭据会让「已过期」的红字在续期成功后依然挂着，用户无处自救。
   */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
    observedAccessToken?: string,
  ): Promise<void> {
    const ref = credentialRef(refName)
    const syncExpiry = async (credential: BuddyCredential): Promise<void> => {
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential,
        accessors: BUDDY_EXPIRY_ACCESSORS,
        accountId,
        tag: `[${this.product.id}]`,
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
    }
    let usedRefreshToken: string | undefined
    // Baseline before acquiring the cross-process lock (see withRefreshLock).
    const baseline = await this.readStoredCredential(ref).catch(() => undefined)
    // 在途去重 + 失败负缓存：并发 401 各自走进来时只有第一个真发 POST，
    // 其余共享结果；死 token 的窗口内直接抛错（见 runRefreshSingleFlight）。
    await this.runRefreshSingleFlight(refName, async () => {
      await this.withRefreshLock(refName, async () => {
        const resolved = await this.ctx.credentials.resolve(ref)
        if (!resolved) throw new Error('凭据未配置')
        const credential = parseCredential(resolved.value)
        if (!credential) throw new Error('凭据解析失败')
        usedRefreshToken = credential.refresh_token
        if (!isRefreshable(credential)) {
          throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
        }
        // 并发 401 / 预发续期防「重复轮换」：调用方说「我用的 access_token 是 X」，
        // 而锁内读到的存储已经是另一把未过期 token ⇒ 他处已续好；再 POST 只会把
        // 刚签发的新 refresh_token 再转一圈，让同会话其他持有方手里的 token 变旧
        // 成重放（平台据此吊销整个会话）。只做有效期对账，不发网络请求。
        const replacedSinceBaseline = baseline === undefined
          ? credential.access_token.length > 0
          : credential.access_token !== baseline.access_token || credential.refresh_token !== baseline.refresh_token
        const observedSuperseded = observedAccessToken !== undefined
          && observedAccessToken.length > 0
          && credential.access_token !== observedAccessToken
        if ((replacedSinceBaseline || observedSuperseded) && !isExpired(credential)) {
          await syncExpiry(credential)
          return
        }
        try {
          const refreshed = await this.refreshCredential(credential)
          // 防陈旧回写：重新登录刚换了凭据时，本次结果属于旧会话，不得覆盖。
          if (await this.isStaleRefresh(ref, credential)) return
          await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
          await syncExpiry(refreshed)
        } catch (error) {
          // 刚用的旧 token 被拒、但存储已被他处轮换成新凭据：按新凭据对账，不抛
          // 终态错误（否则 runRefreshSingleFlight 会把整个 ref 负缓存 10 分钟）。
          if (error instanceof RefreshTokenExpiredError) {
            const latest = await this.recoverRotatedCredential(ref, credential)
            if (latest !== undefined) {
              await syncExpiry(latest)
              return
            }
          }
          throw error
        }
      })
    }, () => usedRefreshToken)
  }

  /**
   * 批量续期本产品的所有账号。
   *
   * **包含已停用账号**（判据只读凭据，不读 `enabled`，也不读池里的 `refreshable`）。
   *
   * 为什么不能跳过停用账号（真实缺陷）：停用只应影响「账号池的自动选号」，
   * 不该让凭据烂掉。早期实现有 `if (!entry.enabled ...) continue`，于是停用
   * 一段时间后 refresh_token 过期，用户重新启用时拿到的是一个死凭据 ——
   * 表现为「账号显示凭证过期」且**无法自动恢复**，只能重新登录。
   * 更糟的是停用账号仍会出现在 Channel Pack 里并参与积分领取，于是点「一键领取」
   * 时用过期凭据打腾讯接口，服务端回 HTML 错误页 → 前端报
   * `Unexpected token '<'`。续期不该依赖「是否参与自动选号」。
   *
   * 单账号失败不影响其他账号，但失败**必须留日志**：静默的实现会让账号
   * 在 UI 上永远显示「可续期」却刷不动，用户与开发者都拿不到线索。
   *
   * ⚠️ **lead-time 过滤**（issue !IKIRTT）：距过期不足 1 小时才发续期请求，
   * 跳过的账号只做有效期对账。详见 `refreshAccountWithReconcile`。
   *
   * ## ⚠️ 调度判据读**凭据**，不读账号池里的 `refreshable`
   *
   * 旧实现第一行是 `if (!entry.refreshable) continue`，那让这个布尔变成一道
   * **单向门**：任何一次把它写成 false 的路径都会让该账号此后**永远不进本循环**
   * （定时续期跳过它、启动首轮也跳过它），而凭据本体可能完全健康 ——
   * 表现为「自动续期没工作、重启还是过期」，只能手动重新登录。
   * 口径同 codearts：`refreshable` 只是凭据材料的镜像，每轮由本方法对账得出；
   * 被误写成 false 而凭据齐全时，本轮自动改回 true。
   */
  async refreshAll(pool: AccountPool): Promise<void> {
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      // 上游已停服（serviceStopped）、风控冷却中或风控自动停用的账号
      // 不再后台轮转 refresh_token：用户显式重新启用会清除隔离记录。
      if (isAccountIsolated(entry)) continue
      // enabled 与续期无关（见方法注释）；这里也不看池里的 refreshable。
      const ref = credentialRef(entry.credentialRef)
      let credential: BuddyCredential | undefined
      try {
        const resolved = await this.ctx.credentials.resolve(ref)
        if (!resolved) {
          // 凭据确实不存在：这才是「不可续期」的真实含义（写盘前先判，避免每轮重复写）。
          if (entry.refreshable) await pool.updateAccount(entry.id, { refreshable: false })
          continue
        }
        credential = parseCredential(resolved.value)
        if (!credential || !isRefreshable(credential)) {
          if (entry.refreshable) await pool.updateAccount(entry.id, { refreshable: false })
          continue
        }
        // 池里说不能续、凭据说能续 —— 以**凭据**为准（判据不能读池里的布尔，见方法注释）。
        // 这里只记日志不回写：下面的有效期对账本来就会把 `refreshable` 改回来。
        if (!entry.refreshable) {
          this.ctx.logger?.info?.(
            `[${this.product.id}] 账号 ${entry.id} 的凭据具备续期材料，本轮恢复自动续期（此前的标记与凭据不符）`,
          )
        }
        await refreshAccountWithReconcile({
          pool,
          provider: this.product.id,
          tag: `[${this.product.id}]`,
          accountId: entry.id,
          credential,
          accessors: BUDDY_EXPIRY_ACCESSORS,
          current: entry,
          refresh: async (stored) => {
            // 单飞锁内完成「重读 -> 按需刷新 -> 写回」；写回不能留在锁外
            // （锁释放到写回之间的请求路径会拿旧 refresh_token 重放，且无
            // 条件覆盖可能盖掉他处刚轮换的新凭据）。
            let usedRefreshToken: string | undefined
            return await this.runRefreshSingleFlight(entry.credentialRef, async () => {
              return await this.withRefreshLock(entry.credentialRef, async (lockMeta) => {
                const fresh = await this.readStoredCredential(ref)
                if (fresh === undefined) {
                  // 凭据在锁外快照之后被删除（账号移除 / 退出登录）：绝不能用旧快照复活。
                  throw new Error('凭据已删除，跳过续期')
                }
                const current = fresh
                usedRefreshToken = current.refresh_token
                if (!isRefreshable(current)) {
                  throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
                }
                const changedElsewhere = fresh !== undefined
                  && (fresh.refresh_token !== stored.refresh_token || fresh.access_token !== stored.access_token)
                if (
                  fresh !== undefined
                  && changedElsewhere
                  && (lockMeta.waited || !shouldRefreshNow(credentialExpiresAtMs(fresh)))
                ) {
                  return fresh
                }
                try {
                  const refreshed = await this.refreshCredential(current)
                  const latest = await this.readStoredCredential(ref)
                  if (latest === undefined) {
                    // POST 在途期间凭据被删除：丢弃结果，绝不写回复活。
                    throw new Error('凭据已删除，放弃续期结果')
                  }
                  if (latest.refresh_token !== current.refresh_token || latest.access_token !== current.access_token) {
                    return latest
                  }
                  await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
                  return refreshed
                } catch (error) {
                  if (error instanceof RefreshTokenExpiredError) {
                    const latest = await this.recoverRotatedCredential(ref, current)
                    if (latest !== undefined) return latest
                  }
                  throw error
                }
              })
            }, () => usedRefreshToken)
          },
          save: async (c) => {
            // 写回已在锁内完成：内容一致（幂等）或存储已被他处更新时不再覆盖。
            const latest = await this.readStoredCredential(ref)
            if (latest !== undefined) {
              if (latest.access_token === c.access_token && latest.refresh_token === c.refresh_token) return
              if (latest.refresh_token !== c.refresh_token) return
            }
            await this.ctx.credentials.set(ref, JSON.stringify(c))
          },
          warn: (message) => this.ctx.logger?.warn?.(message),
          info: (message) => this.ctx.logger?.info?.(message),
        })
      } catch (error) {
        if (error instanceof RefreshTokenExpiredError) {
          const latest = credential === undefined
            ? undefined
            : await this.recoverRotatedCredential(ref, credential).catch(() => undefined)
          if (latest !== undefined) {
            this.ctx.logger?.info?.(
              `[${this.product.id}] 账号 ${entry.id} 续期被拒但凭据已被他处更新（并发重放），`
              + '按最新凭据对账，不标记为不可续期',
            )
            await syncAccountExpiry({
              pool,
              provider: this.product.id,
              credential: latest,
              accessors: BUDDY_EXPIRY_ACCESSORS,
              accountId: entry.id,
              current: entry,
              tag: `[${this.product.id}]`,
              warn: (message) => this.ctx.logger?.warn?.(message),
            })
            continue
          }
          try {
            await pool.updateAccount(entry.id, { refreshable: false })
          } catch {
            // 忽略 updateAccount 本身的错误
          }
          this.ctx.logger?.warn?.(
            `[${this.product.id}] 账号 ${entry.id} 的 refresh_token 已失效，`
            + '已标记为不可续期（需重新登录）',
          )
        } else {
          this.ctx.logger?.warn?.(
            `[${this.product.id}] 账号 ${entry.id} 续期失败：`
            + `${error instanceof Error ? error.message : String(error)}`,
          )
        }
        // 单账号失败不中断循环
      }
    }
  }

  /** 移除已存储的凭据并停止任何待处理的刷新。 */
  async logout(): Promise<void> {
    // 先置 inactive，再清凭据：在途刷新完成后不得回写/重新武装调度。
    this.active = false
    this.scheduler.stop()
    await this.withRefreshLock(this.credentialRefName, async () => {
      await this.ctx.credentials.unset(credentialRef(this.credentialRefName))
    }, REFRESH_LOCK_WRITE_WAIT_MS)
  }

  /** 停止刷新调度（不清理凭据）。 */
  stop(): void {
    this.active = false
    this.scheduler.stop()
  }

  /** 启动时若已有可刷新凭据则安排续期（由 apply 调用）。 */
  scheduleRefresh(): void {
    void this.ctx.credentials.resolve(credentialRef(this.credentialRefName)).then((resolved) => {
      if (!resolved) return
      const credential = parseCredential(resolved.value)
      if (!credential || !isRefreshable(credential)) return
      const expiresAt = credentialExpiresAtMs(credential)
      if (expiresAt !== undefined) this.scheduler.arm(expiresAt)
    })
  }

  /** 从存储重载凭据，返回是否已过期（供 UI 判断是否需要提示重新登录）。 */
  async checkExpired(): Promise<boolean> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    if (!resolved) return true
    const credential = parseCredential(resolved.value)
    return credential === undefined ? true : isExpired(credential)
  }

  /**
   * GET /v3/config → 获取远端模型列表（craft agent 的 models）。
   * 失败或未登录时返回空数组（调用方回退到内置列表）。
   *
   * 优先使用账号池中的可用账号；无账号池或池为空时回退到固定凭据 ref。
   *
   * **关键**：两处调用都必须把 `this.product` 传给 `fetchModels`，否则
   * WorkBuddy 实例（Task 7 的 `fetchRemoteModels: () => workbuddy.fetchModels(pool)`）
   * 会以 `X-Product-Code: codebuddy` + CodeBuddy 的 UA 请求 /v3/config，
   * 即携带另一个产品的身份标识。
   */
  async fetchModels(pool?: AccountPool): Promise<BuddyRemoteModel[]> {
    // 优先账号池
    if (pool) {
      const available = await pool.getAvailableAccount(this.product.id, '')
      if (available) return fetchModels(available.credential as BuddyCredential, this.fetchImpl, undefined, this.product)
    }
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    if (!resolved) return []
    const credential = parseCredential(resolved.value)
    if (!credential) return []
    return fetchModels(credential, this.fetchImpl, undefined, this.product)
  }

  /** 注入的 fetch（测试用）；默认为全局 fetch。 */
  private get fetchImpl(): typeof fetch {
    return this.options.fetcher ?? fetch
  }

}

/**
 * 构造 buddy / workbuddy 适配器的 refresh 回调。
 *
 * 回调签名 `(accountId?, observedAccessToken?)`：
 * - 点名账号：只刷该账号（属于本产品时），并把调用方手里的 access_token 传进锁内；
 *   点名但找不到 / 不属于本产品时直接返回，绝不回退去刷别的账号。
 * - 未点名：池里已有本产品账号时不猜一个去刷；只有池内完全没有本产品账号
 *   时才走旧的默认刷新路径（unavailable 时回退 BuddyAuth.refresh 单凭据）。
 */
export function createPoolRefresh(
  pool: AccountPool,
  productId: string,
  auth: Pick<BuddyAuth, 'refreshAccountCredential' | 'refresh'>,
): (accountId?: string, observedAccessToken?: string) => Promise<void> {
  return async (accountId?: string, observedAccessToken?: string) => {
    if (accountId !== undefined && accountId.length > 0) {
      const entry = pool.findAccount(accountId)
      if (entry !== undefined && entry.provider === productId) {
        await auth.refreshAccountCredential(entry.credentialRef, pool, entry.id, observedAccessToken)
      }
      return
    }
    const listByProvider = typeof pool.listAccountsByProvider === 'function'
      ? pool.listAccountsByProvider(productId)
      : undefined
    if (listByProvider !== undefined && listByProvider.length > 0) return
    const available = await pool.getAvailableAccount(productId, '')
    if (available) {
      await auth.refreshAccountCredential(available.entry.credentialRef, pool, available.entry.id, observedAccessToken)
    } else {
      await auth.refresh()
    }
  }
}
