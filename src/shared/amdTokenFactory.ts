/**
 * AMD Token Factory 今日用量读取与可选「每日首调激活」的纯逻辑层。
 *
 * 不碰网络、不读存储，只做三件事：
 * - 解析官方 `GET /v1/usage` 响应（字段形状与 `zh-cn/api/usage` 文档一致）；
 * - 按北京时间（UTC+8，无夏令时）计算「当天」，并判断当日该不该发送首调；
 * - 归一每日首调配置 / 本地去重台账，供主进程与界面共用。
 *
 * 重要单位：官方字段名以 `_usd` 结尾，但文档明确说明单位是 Token Factory 的 pts，
 * 不产生美元费用，也**不是** Radeon 积分余额。这里统一命名为 `*Pts`，绝不与
 * `aggregateCredit`（美元 / 人民币余额）混用或换算。
 */

export const AMD_TOKENFACTORY_ENTRY_ID = 'amd_tokenfactory'
export const AMD_TOKENFACTORY_USAGE_PATH = '/usage'
/** 每日首调打哪条模型：目录首项 Hy4-flash，单请求 `max_tokens: 1`。 */
export const AMD_DAILY_ACTIVATION_MODEL_ID = 'Hy4-flash'
/** 每 30 分钟检查一次；平时只是只读 GET /v1/usage，只有确实需要时才 POST 一次。 */
export const AMD_DAILY_ACTIVATION_CHECK_INTERVAL_MS = 30 * 60_000

export const AMD_TOKENFACTORY_LINKS = {
  /** 积分与用量页：可打开 Token Factory credit redemption 开关。 */
  activity: 'https://developer.amd.com.cn/radeon/activity',
  /** AMD AI 开发者积分兑换 Radeon Cloud 优惠码。 */
  pointsRedeem: 'https://developer.amd.com.cn/points/redeem',
  tokenFactory: 'https://developer.amd.com.cn/radeon/tokenfactory',
} as const

export type AmdUsageFailureReason = 'http-status' | 'not-json' | 'unexpected-shape' | 'network'

export interface AmdUsageReadingOk {
  ok: true
  rpmLimit?: number
  /** `daily_cost_*_usd` 三项单位是 pts（官方字段名历史原因带 `_usd`）。 */
  dailyLimitPts: number
  dailyUsedPts: number
  dailyRemainingPts: number
  resetTimezone: string
  resetAt: string
  todayRequests: number
  todayErrors?: number
  todayTotalTokens?: number
  todayPromptTokens?: number
  todayCompletionTokens?: number
  todayCostPts?: number
  todayLastRequestAt?: string
  /** 截断并脱敏后的原文摘要，供界面诊断响应形状。 */
  raw: string
}

export interface AmdUsageReadingFail {
  ok: false
  reason: AmdUsageFailureReason
  detail: string
}

export type AmdUsageReading = AmdUsageReadingOk | AmdUsageReadingFail

export interface AmdUsageKeyRow {
  keyId: string
  keyName: string
  maskedKey: string
  reading: AmdUsageReading
}

export type AmdUsageQueryFailure = 'unknown_entry' | 'no_probe' | 'not_configured' | 'missing_api_key'

export interface AmdUsageQueryResult {
  entryId: string
  asOf: string
  /** 每把尝试过的 Key 都读出了可用形状，且没有跳过任何 Key。 */
  ok: boolean
  failure?: AmdUsageQueryFailure
  /** `ok` 为 false 时首个失败读数的分类。 */
  reason?: AmdUsageFailureReason
  rows: AmdUsageKeyRow[]
  accounts: number
  skipped: number
  docUrl?: string
  probeAsOf?: string
}

export type AmdDailyActivationOutcome = 'activated' | 'already-used' | 'failed' | 'partial' | 'skipped'
export type AmdDailyActivationAction = 'activated' | 'already-used' | 'already-attempted' | 'failed' | 'skipped'

export interface AmdDailyActivationLastRun {
  at: string
  day: string
  outcome: AmdDailyActivationOutcome
  detail: string
}

/**
 * 每日首调配置与本地防重台账。
 *
 * `attemptedDayByAccount` 在真正发出 POST 之前落盘：只要 ModelPort 今天对这把 Key
 * 发过首调请求（无论响应如何），当天就不再自动重发 —— 宁可漏一次，也不重复扣 1 积分。
 */
export interface AmdTokenFactoryDailyConfig {
  enabled: boolean
  attemptedDayByAccount: Record<string, string>
  lastRun?: AmdDailyActivationLastRun
}

export const DEFAULT_AMD_TOKENFACTORY_DAILY: AmdTokenFactoryDailyConfig = {
  enabled: false,
  attemptedDayByAccount: {},
}

export interface AmdDailyActivationRow {
  keyId: string
  keyName: string
  action: AmdDailyActivationAction
  detail: string
}

export interface AmdDailyActivationRunResult {
  entryId: string
  asOf: string
  day: string
  ok: boolean
  outcome: AmdDailyActivationOutcome
  detail: string
  rows: AmdDailyActivationRow[]
}

export interface AmdDailyActivationSetResult {
  success: boolean
  reason?: string
  config?: AmdTokenFactoryDailyConfig
}

export function defaultAmdTokenFactoryDaily(): AmdTokenFactoryDailyConfig {
  return { enabled: false, attemptedDayByAccount: {} }
}

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const OUTCOMES: ReadonlySet<string> = new Set(['activated', 'already-used', 'failed', 'partial', 'skipped'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读取侧归一：畸形 / 旧输入回退默认值，不把非法日期或空账号 ID 带进台账。 */
export function normalizeAmdTokenFactoryDaily(input: unknown): AmdTokenFactoryDailyConfig {
  if (!isRecord(input)) return defaultAmdTokenFactoryDaily()
  const enabled = input.enabled === true
  const attempted: Record<string, string> = {}
  if (isRecord(input.attemptedDayByAccount)) {
    for (const [accountId, day] of Object.entries(input.attemptedDayByAccount)) {
      if (accountId && typeof day === 'string' && DAY_KEY_RE.test(day)) attempted[accountId] = day
    }
  }
  let lastRun: AmdDailyActivationLastRun | undefined
  if (isRecord(input.lastRun)) {
    const { at, day, outcome, detail } = input.lastRun
    if (
      typeof at === 'string' && at.length > 0
      && typeof day === 'string' && DAY_KEY_RE.test(day)
      && typeof outcome === 'string' && OUTCOMES.has(outcome)
      && typeof detail === 'string'
    ) {
      lastRun = { at, day, outcome: outcome as AmdDailyActivationOutcome, detail }
    }
  }
  return {
    enabled,
    attemptedDayByAccount: attempted,
    ...(lastRun ? { lastRun } : {}),
  }
}

/** 北京时间（UTC+8，无夏令时）日期键 `YYYY-MM-DD`。 */
export function shanghaiDayKey(nowMs: number = Date.now()): string {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 每日首调优先使用目录里的 Hy4-flash；清单里没有则退回第一条模型。 */
export function amdDailyModelId(models: ReadonlyArray<{ id: string }>): string {
  return models.find(model => model.id === AMD_DAILY_ACTIVATION_MODEL_ID)?.id
    ?? models[0]?.id
    ?? AMD_DAILY_ACTIVATION_MODEL_ID
}

export type AmdDailyActivationPlan = 'activate' | 'already-used' | 'already-attempted' | 'usage-unavailable'

/**
 * 单把 Key 的当日判断：
 * 1. 本地台账已记今天 → 已尝试，绝不重发；
 * 2. 用量读不出来 → 不猜「没有请求」，这次不激活；
 * 3. `today.requests > 0` → 今日首调已经发生；
 * 4. 只有读得出来且确为 0 次请求，才发送那条最小请求。
 */
export function planAmdDailyActivation(input: {
  reading: AmdUsageReading
  attemptedDay?: string
  day: string
}): AmdDailyActivationPlan {
  const { reading, attemptedDay, day } = input
  if (attemptedDay === day) return 'already-attempted'
  if (!reading.ok) return 'usage-unavailable'
  return reading.todayRequests > 0 ? 'already-used' : 'activate'
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return undefined
    const parsed = Number(text)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  const parsed = finiteNumber(value)
  return parsed !== undefined && parsed >= 0 ? parsed : undefined
}

function optionalNonNegative(source: Record<string, unknown>, key: string): number | undefined | 'bad' {
  if (!(key in source) || source[key] === undefined || source[key] === null) return undefined
  const parsed = nonNegativeNumber(source[key])
  return parsed === undefined ? 'bad' : parsed
}

function summarizeAmdPayload(payload: unknown, secrets: readonly string[]): string {
  let text: string
  try {
    text = typeof payload === 'string' ? payload : JSON.stringify(payload) ?? String(payload)
  } catch {
    text = String(payload)
  }
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.split(secret).join('••••')
  }
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

/** 读 `GET /v1/usage` 的官方响应；缺字段 / 类型不对一律 `unexpected-shape`，不做近似猜测。 */
export function readAmdUsage(payload: unknown, secrets: readonly string[] = []): AmdUsageReading {
  const raw = summarizeAmdPayload(payload, secrets)
  const shapeFail = (detail: string): AmdUsageReadingFail => ({
    ok: false,
    reason: 'unexpected-shape',
    detail: `${detail} · ${raw}`,
  })

  if (!isRecord(payload)) return shapeFail('top level is not an object')

  const today = payload.today
  if (!isRecord(today)) return shapeFail('no "today" object')
  const todayRequests = nonNegativeNumber(today.requests)
  if (todayRequests === undefined) return shapeFail('"today.requests" is not a non-negative number')

  const dailyLimitPts = nonNegativeNumber(payload.daily_cost_limit_usd)
  if (dailyLimitPts === undefined) return shapeFail('"daily_cost_limit_usd" is not a non-negative number')
  const dailyUsedPts = nonNegativeNumber(payload.daily_cost_used_usd)
  if (dailyUsedPts === undefined) return shapeFail('"daily_cost_used_usd" is not a non-negative number')
  const dailyRemainingPts = nonNegativeNumber(payload.daily_cost_remaining_usd)
  if (dailyRemainingPts === undefined) return shapeFail('"daily_cost_remaining_usd" is not a non-negative number')

  const resetTimezone = payload.daily_reset_timezone
  if (typeof resetTimezone !== 'string' || resetTimezone.trim() === '') {
    return shapeFail('"daily_reset_timezone" is missing')
  }
  const resetAt = payload.daily_reset_at
  if (typeof resetAt !== 'string' || resetAt.trim() === '' || Number.isNaN(Date.parse(resetAt))) {
    return shapeFail('"daily_reset_at" is not a valid timestamp')
  }

  const rpmLimit = optionalNonNegative(payload, 'rpm_limit')
  if (rpmLimit === 'bad') return shapeFail('"rpm_limit" is not a non-negative number')
  const todayErrors = optionalNonNegative(today, 'errors')
  if (todayErrors === 'bad') return shapeFail('"today.errors" is not a non-negative number')
  const todayTotalTokens = optionalNonNegative(today, 'total_tokens')
  if (todayTotalTokens === 'bad') return shapeFail('"today.total_tokens" is not a non-negative number')
  const todayPromptTokens = optionalNonNegative(today, 'prompt_tokens')
  if (todayPromptTokens === 'bad') return shapeFail('"today.prompt_tokens" is not a non-negative number')
  const todayCompletionTokens = optionalNonNegative(today, 'completion_tokens')
  if (todayCompletionTokens === 'bad') return shapeFail('"today.completion_tokens" is not a non-negative number')
  const todayCostPts = optionalNonNegative(today, 'cost')
  if (todayCostPts === 'bad') return shapeFail('"today.cost" is not a non-negative number')

  let todayLastRequestAt: string | undefined
  if (today.last_request_at !== undefined && today.last_request_at !== null) {
    if (typeof today.last_request_at !== 'string' || Number.isNaN(Date.parse(today.last_request_at))) {
      return shapeFail('"today.last_request_at" is not a valid timestamp')
    }
    todayLastRequestAt = today.last_request_at
  }

  return {
    ok: true,
    ...(rpmLimit === undefined ? {} : { rpmLimit }),
    dailyLimitPts,
    dailyUsedPts,
    dailyRemainingPts,
    resetTimezone: resetTimezone.trim(),
    resetAt: resetAt.trim(),
    todayRequests,
    ...(todayErrors === undefined ? {} : { todayErrors }),
    ...(todayTotalTokens === undefined ? {} : { todayTotalTokens }),
    ...(todayPromptTokens === undefined ? {} : { todayPromptTokens }),
    ...(todayCompletionTokens === undefined ? {} : { todayCompletionTokens }),
    ...(todayCostPts === undefined ? {} : { todayCostPts }),
    ...(todayLastRequestAt === undefined ? {} : { todayLastRequestAt }),
    raw,
  }
}

/** 抓取层入口：先处理字符串报文，再按官方字段解析。 */
export function parseAmdUsagePayload(payload: unknown, secrets: readonly string[] = []): AmdUsageReading {
  let value = payload
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return {
        ok: false,
        reason: 'not-json',
        detail: `body is not JSON · ${summarizeAmdPayload(payload, secrets)}`,
      }
    }
  }
  return readAmdUsage(value, secrets)
}
