/**
 * Loomy 积分：余额查询（只读）与每日额度签到。
 *
 * ## ⚠️ 根因：字段名是**编的**（2026-12-15 用户报障，已修过至少三次）
 *
 * 用户报障「讯飞积分显示错误」，且这个问题**反复修复未果**。核实官方 2.0.0
 * 客户端源码（`Loomy-Setup-2.0.0.exe` → NSIS → `resources/app/src/application/
 * points-service.js:95`）后确认：
 *
 * ```js
 * const permanent = amount(value.permanent, true), daily = amount(value.daily, true)
 * // available = permanent + daily —— 服务端**不**返回总分，是客户端自己加的
 * ```
 *
 * 也就是说工作区域 `GET /api/workspace/auth/points-summary` 的真实字段是
 * **`permanent` / `daily`**，而本模块此前读的是 **`permanentBalance` /
 * `dailyBalance` / `currentBalance`** —— 这三个名字**在官方客户端源码里根本
 * 不存在**（全量 grep 0 命中）。于是：
 *
 * 1. 读数永远是 `undefined`；
 * 2. `?? 0` 把「读不到」写成 **0** ⇒ 面板显示「剩余积分 0」；
 * 3. 更糟的是**选号器**也吃同一份读数：`loomyBalanceTier` 判
 *    `permanent > 0` 不成立 ⇒ 账号被判成 `none` 档 ⇒ **从候选里剔除**。
 *
 * 所以前几次修复（在换端点 / 拆错误原因）都没碰到真凶 —— 真凶是字段名，
 * 而且还被 `loomy-workspace.test.ts` 用臆造的样本**锁死了**。
 *
 * ## 两套账的真相（不需要跨域合并）
 *
 * | 账本 | 端点 | 2026-12-15 实测 | 结论 |
 * |---|---|---|---|
 * | 工作区域 | `GET loomy.xunfei.cn/api/workspace/auth/points-summary` | `{permanent:0, daily:0, dailyCheckIn:{status:"available",amount:5000,…}}` | **权威** —— 官方 2.0.0 只读它就渲染全部积分 UI |
 * | 业务域 | `GET loomyad.xunfei.cn/api/v1/points/records` | `{balance:0, dailyBalance:5000, availableBalance:5000}` | 历史遗留快照；官方 2.0.0 **已不引用**（`NativePointsClient` 全仓 0 引用） |
 *
 * 官方 2.0.0 **不碰**业务域那套 —— 所以不需要跨域合并，读工作区域就够。
 *
 * ## 每日额度：靠 `dailyCheckIn` 表达，不再靠 `first-login`
 *
 * 服务端在 `dailyCheckIn` 里下发**今日签到态与额度上限**：
 * - `status === 'available'` → 今日额度**可领取但尚未领取**（`daily` 仍是 0）；
 * - `status === 'claimed'` → 已领取，`daily` 就是余额。
 *
 * `dailyCheckIn.amount` **就是**服务端下发的额度上限，**不需要硬编码 5000**。
 *
 * ## 读与写严格分离
 *
 * | 动作 | 端点 | 域 | 性质 |
 * |---|---|---|---|
 * | 查余额 | `GET /auth/points-summary` | 工作区域 | **只读**，无副作用 |
 * | 一键签到 | `POST /points/daily-check-in` | 工作区域 | 写，幂等 |
 *
 * 这样「打开面板」不会悄悄触发签到。
 */

import type { ClaimOutcome, CreditBalance, CreditPackage } from './credits.js'
import {
  LOOMY_AUTH_ERROR_CODE,
  LOOMY_REWARD_VERIFICATION_REQUIRED_CODE,
  LOOMY_REQUEST_TIMEOUT_MS,
  LOOMY_WORKSPACE_BASE,
  loomyBusinessHeaders,
  loomyWorkspaceHeaders,
  parseLoomyEnvelope,
  parseLoomyWorkspaceEnvelope,
  readLoomyDailyCheckIn,
  readLoomyWorkspaceCredit,
  type LoomyCredential,
} from './loomy.js'
import type { LoomyProduct } from './loomy-product.js'

/** 「一键签到」的语义说明（供 UI 提示用，避免写成「+5000 积分」）。 */
export const LOOMY_DAILY_QUOTA_DESCRIPTION = '每日赠送额度（消耗后不回补）'

/** 两个积分池的明细。 */
export interface LoomyCreditDetail {
  /** 永久积分（工作区域 `permanent`）。 */
  permanent: number
  /** 每日赠送池余额（工作区域 `daily`）。 */
  daily: number
  /** 可用总分（`permanent + daily`；**服务端不返回总分**）。 */
  total: number
  /** 今日签到状态：`available` = 可领取未领取，`claimed` = 已领取。 */
  dailyCheckInStatus?: string
  /** 每日额度上限（`dailyCheckIn.amount`，服务端下发）。 */
  dailyQuota?: number
  /** 每日额度所属业务日（`dailyCheckIn.businessDate`）。 */
  dailyCycleDate?: string
  /** 下次重置时刻（`dailyCheckIn.resetsAt`）。 */
  dailyResetsAt?: string
}

/** 带原因的余额查询结果：失败原因要原样透到卡片，不能压成一句「查询失败」。 */
export type LoomyCreditDetailResult =
  | { ok: true; detail: LoomyCreditDetail }
  | { ok: false; message: string }

/** 请求落到哪个域：业务域（`loomyad`）还是工作区域（`loomy.xunfei.cn`）。 */
type LoomyScope = 'business' | 'workspace'

/** 发一次请求并拆信封；失败返回结构化错误（余额查询不抛错）。 */
async function tryRequestLoomy<T>(
  credential: LoomyCredential,
  product: LoomyProduct,
  path: string,
  init: { method: string; body?: unknown },
  fetcher: typeof fetch,
  scope: LoomyScope = 'business',
): Promise<{ ok: true; data: T } | { ok: false; code: string; message: string }> {
  const base = scope === 'workspace' ? LOOMY_WORKSPACE_BASE : product.apiBase
  const headers: Record<string, string> = scope === 'workspace'
    ? loomyWorkspaceHeaders(credential.access_token)
    : loomyBusinessHeaders(credential.access_token)
  let payload: string | undefined
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }

  let response: Response
  try {
    response = await fetcher(`${base}${path}`, {
      method: init.method,
      headers,
      ...payload === undefined ? {} : { body: payload },
      signal: AbortSignal.timeout(LOOMY_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    return { ok: false, code: 'NETWORK', message: error instanceof Error ? error.message : String(error) }
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    return { ok: false, code: `HTTP_${response.status}`, message: `响应不是 JSON（HTTP ${response.status}）` }
  }

  const envelope = scope === 'workspace'
    ? parseLoomyWorkspaceEnvelope<T>(parsed)
    : parseLoomyEnvelope<T>(parsed)
  if (!envelope.ok) {
    return { ok: false, code: envelope.code, message: envelope.message }
  }
  return { ok: true, data: envelope.data as T }
}

/**
 * 把任意值读成有限数字；非法返回 undefined（**不编造 0**）。
 *
 * ⚠️ `null` 必须显式排除：`Number(null) === 0`，直接 `Number()` 会把
 * 「上游没给这个数」变成「余额 0」——那正是本次讯飞缺陷的形态。
 */
function readNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 查询两个积分池的明细（**只读**）。
 *
 * ⚠️ **读工作区域而不是 `loomyad`**（2026-12-10 抓包修正）：官方 2.0 客户端
 * 只认 `GET /api/workspace/auth/points-summary`；旧域 `loomyad /points/records`
 * 是历史遗留快照（官方 2.0.0 已不引用 `NativePointsClient`），照它读会显示
 * 官方早已不存在的数字。
 *
 * ⚠️ 用 `points-summary` 而不是 `points/daily-check-in`：后者是**写**端点，
 * 在「打开面板」这种高频路径上调用会意外触发签到。
 *
 * @returns 查不到（凭据失效 / 响应异常）时返回 `null`，与「余额为 0」严格区分。
 */
export async function fetchLoomyCreditDetail(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<LoomyCreditDetail | null> {
  const result = await fetchLoomyCreditDetailResult(credential, product, fetcher)
  return result.ok ? result.detail : null
}

/**
 * 与 {@link fetchLoomyCreditDetail} 同一次只读请求，但保留失败原因。
 *
 * 用户报障「积分查询失败（凭据失效或响应异常）」时，原实现只回 null，调用方
 * 只能给出一个笼统文案：到底是会话过期（需重新登录）、网络不通还是响应格式
 * 变了完全看不出来。这里把三类原因分开，供渠道余额卡片显示。
 */
export async function fetchLoomyCreditDetailResult(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<LoomyCreditDetailResult> {
  const result = await tryRequestLoomy<Record<string, unknown>>(
    credential, product, '/auth/points-summary', { method: 'GET' }, fetcher, 'workspace',
  )
  if (!result.ok) {
    return {
      ok: false,
      message: result.code === LOOMY_AUTH_ERROR_CODE
        ? '凭据已失效，请重新登录讯飞账号'
        : `积分查询失败：${result.message}`,
    }
  }

  // 字段名与业务域不同：工作区读 `permanent` / `daily`（非 `balance` / `availableBalance`），
  // 且**服务端不返回总分** —— 总分由客户端自己加（官方 `points-service.js:97`）。
  const detail = readLoomyWorkspaceCredit(result.data)
  if (detail === null) {
    return { ok: false, message: '积分查询失败：工作区返回的积分格式无法识别' }
  }
  return { ok: true, detail }
}

/** 构造一个资源包条目（两池各一个）。 */
function makePackage(name: string, remaining: number): CreditPackage {
  return {
    name,
    unit: '积分',
    remaining,
    total: remaining,
    used: 0,
    active: true,
    cycleStartTime: '',
    cycleEndTime: '',
    expiredTime: '',
  }
}

/**
 * 查询积分余额（映射成既有的 `CreditBalance` 形状，供 Channel Pack 账号卡片渲染）。
 *
 * ⚠️ **两个池各作一个 package**，让用户看出「永久」与「每日」是分开计算的
 * （用户明确要求的展示方式）。`total` 是 `permanent + daily` —— **服务端不返回
 * 总分**，是客户端自己加的（官方 `points-service.js:97`）。
 *
 * @returns 查不到时返回 `null`（卡片显示原因，**不是** 0）。
 */
export async function fetchLoomyCreditBalance(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<CreditBalance | null> {
  const result = await fetchLoomyCreditDetailResult(credential, product, fetcher)
  if (!result.ok) return null
  const detail = result.detail
  return {
    total: detail.total,
    packages: [
      makePackage('永久积分', detail.permanent),
      makePackage('每日赠送', detail.daily),
    ],
    // 两池都视为有效额度，没有「已失效」概念。
    expiredTotal: 0,
  }
}

/**
 * 一键签到：领取今日赠送额度。
 *
 * ## 端点（2026-12-15 按官方 2.0.0 源码更正）
 *
 * 官方 2.0.0 的工作区客户端（`adapters/points/points-client.js:35-38`）：
 * ```js
 * dailyCheckIn({ businessDate }, { verificationId }) {
 *   return this.request('points/daily-check-in', { businessDate }, grant(verificationId))
 * }
 * ```
 * ⇒ 端点是 **`POST /api/workspace/points/daily-check-in`，请求体 `{businessDate}`**。
 *
 * ⚠️ 旧实现打的是**业务域** `POST /api/v1/points/first-login`，而该路径在
 * 2026-12-15 实测**已 404**（GET 探测确认）—— 也就是说旧实现**从来没领取成功过**，
 * 却因为「失败也返回 `failed`」而不显眼。
 *
 * ## 幂等判据
 *
 * 官方 `points-service.js:124-132`：签到后读响应里的 `dailyCheckIn`，要求
 * `status === 'claimed'` **且** `businessDate` 与请求的一致，否则视为「结果未确认」。
 * 本实现照此判定：已 `claimed` → `already-claimed`；`available` → 发起领取；
 * `inactive` → `inactive`。
 *
 * ## ⚠️ 语义是「领取今日额度」，不是「+5000 积分」
 *
 * 额度上限是**服务端下发的** `dailyCheckIn.amount`（不是硬编码 5000）。
 * UI 文案必须准确（见 {@link LOOMY_DAILY_QUOTA_DESCRIPTION}）。
 *
 * ## ⚠️ 风控验证码
 *
 * 官方在领取时可能要求 `X-Loomy-Reward-Verification` 头（配合 GT4 验证码，
 * `adapters/protection/reward-protection.js`）。本模块**没有**验证码通道，
 * 故服务端返回 `FREE_REWARD_VERIFICATION_REQUIRED` 时如实报「需在官方客户端完成
 * 安全验证」，**不**伪造成功、也**不**反复重试。
 *
 * 本函数**不抛错**（失败也返回 `failed`），保证批量领取不会因单个账号中断。
 */
export async function claimLoomyDailyQuota(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<ClaimOutcome> {
  // 先读签到态：既是幂等判据，也是 `businessDate` 的来源。
  const summary = await fetchLoomyCreditDetailResult(credential, product, fetcher)
  if (!summary.ok) {
    return { kind: 'failed', code: -1, message: summary.message }
  }
  const detail = summary.detail
  const status = detail.dailyCheckInStatus
  if (status === undefined || detail.dailyCycleDate === undefined) {
    return { kind: 'failed', code: -1, message: '今日签到状态读取失败：工作区未返回签到信息' }
  }
  if (status === 'claimed') {
    return {
      kind: 'already-claimed',
      message: detail.dailyQuota === undefined
        ? '今日额度已领取'
        : `今日额度已领取（${detail.dailyQuota}）`,
    }
  }
  if (status === 'inactive') {
    return { kind: 'inactive', message: '今日额度暂未开放' }
  }

  const result = await tryRequestLoomy<Record<string, unknown>>(
    credential,
    product,
    '/points/daily-check-in',
    { method: 'POST', body: { businessDate: detail.dailyCycleDate } },
    fetcher,
    'workspace',
  )

  if (!result.ok) {
    if (result.code === LOOMY_REWARD_VERIFICATION_REQUIRED_CODE) {
      return {
        kind: 'failed',
        code: -1,
        message: '领取今日额度需要安全验证，请在 Loomy 官方客户端完成验证后再领取',
      }
    }
    // 认证失效与其它失败都归为 failed：批量领取的调用方据 kind 计数，
    // 具体原因由 message 携带（100002 的文案已含「请重新登录」）。
    return { kind: 'failed', code: -1, message: result.message }
  }

  // 官方判据：签到后必须能读到 `dailyCheckIn.status === 'claimed'`，
  // 且 businessDate 与请求一致，否则视为「结果未确认」（不是领取成功）。
  const state = readLoomyDailyCheckIn(result.data?.dailyCheckIn)
  if (state === null || state.status !== 'claimed' || state.businessDate !== detail.dailyCycleDate) {
    return { kind: 'failed', code: -1, message: '签到结果暂未确认，请刷新积分后重试' }
  }

  const granted = readNumber(state.amount)
  return {
    kind: 'claimed',
    // 额度上限是服务端下发的；读不到时按 0 报（**不编造**，且 message 说明）。
    credit: granted ?? 0,
    streakDays: 0,
    isStreakDay: false,
    ...granted === undefined ? { delayedMessage: '今日额度已领取（额度数量未返回）' } : {},
  }
}
