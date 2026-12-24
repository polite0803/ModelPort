/**
 * 账号级风控隔离：同一账号在 7 天内反复被上游安全策略拦截（如 buddy 11140）
 * 时，逐次升级冷却时间，第三次起自动停用，避免网关继续拿它撞上游风控。
 *
 * 与模型级限流（`modelRateLimits`）的区别：限流是「某一模型暂时不可用」，
 * 风控拦截往往是「这个账号被平台盯上了」，跨模型继续打同一账号会放大风险。
 * 因此这里维护账号维度的命中历史，并让所有模型都避开它。
 *
 * 纯数据结构与纯函数，零依赖，便于单测直接调用；调用方（AccountPool）
 * 负责合并写盘。
 */

export interface AccountRiskState {
  /** 7 天窗口内的命中次数 */
  hits: number
  /** 当前计数窗口起点（毫秒） */
  windowStartedAt: number
  /** 最近一次命中时刻（毫秒） */
  lastAt: number
  /** 账号级冷却截止时刻（毫秒） */
  until: number
  /** 达到阈值后是否自动停用，等待用户显式重新启用 */
  parked: boolean
  /** 上游原始报文摘要（证据保留，供排查） */
  text: string
}

/** 命中历史的滑动窗口：7 天。 */
export const ACCOUNT_RISK_WINDOW_MS = 7 * 24 * 60 * 60_000

/** 第几次命中起自动停用账号。 */
export const ACCOUNT_RISK_PARK_HITS = 3

const ACCOUNT_RISK_COOLDOWNS_MS = [
  30 * 60_000,
  2 * 60 * 60_000,
  24 * 60 * 60_000,
] as const

const RISK_TEXT_LIMIT = 400

/** 第 `hits` 次命中对应的账号级冷却时长。 */
export function accountRiskCooldownMs(hits: number): number {
  if (!Number.isFinite(hits) || hits <= 1) return ACCOUNT_RISK_COOLDOWNS_MS[0]
  if (hits === 2) return ACCOUNT_RISK_COOLDOWNS_MS[1]
  return ACCOUNT_RISK_COOLDOWNS_MS[2]
}

/**
 * 由上一次记录与本次命中计算新状态。
 * 超过 7 天窗口（或旧记录损坏）则重新从 1 次开始计数。
 */
export function nextAccountRiskState(
  previous: AccountRiskState | undefined,
  now: number,
  text: string,
): AccountRiskState {
  const usablePrevious = previous !== undefined
    && Number.isFinite(previous.hits)
    && previous.hits >= 1
    && Number.isFinite(previous.windowStartedAt)
    && now >= previous.windowStartedAt
    && now - previous.windowStartedAt < ACCOUNT_RISK_WINDOW_MS
  const hits = usablePrevious ? Math.floor(previous.hits) + 1 : 1
  const windowStartedAt = usablePrevious ? previous.windowStartedAt : now
  const excerpt = text.length > RISK_TEXT_LIMIT
    ? `${text.slice(0, RISK_TEXT_LIMIT)}…`
    : text
  return {
    hits,
    windowStartedAt,
    lastAt: now,
    until: now + accountRiskCooldownMs(hits),
    parked: hits >= ACCOUNT_RISK_PARK_HITS,
    text: excerpt,
  }
}

/** 账号当前是否处于账号级风控冷却期。 */
export function isAccountRiskBlocked(
  entry: { riskControl?: AccountRiskState } | undefined,
  now: number = Date.now(),
): boolean {
  const state = entry?.riskControl
  return state !== undefined && Number.isFinite(state.until) && now < state.until
}

/**
 * 是否应暂停所有后台自动触达（刷新 / 签到 / 成长任务 / 余额查询）。
 *
 * 统一覆盖三种隔离事实：
 * - 处于账号级风控冷却期的启用账号；
 * - 因反复风控被自动停用的账号（enabled:false + riskControl）；
 * - 被上游明确停止服务而停用的账号（enabled:false + serviceStopped）。
 *
 * 用户显式重新启用时 AccountPool 会清除两类记录；在那之前不再发任何后台请求。
 */
export function isAccountIsolated(
  entry: {
    enabled: boolean
    riskControl?: AccountRiskState
    serviceStopped?: { at: number; text: string }
  },
  now: number = Date.now(),
): boolean {
  if (entry.serviceStopped !== undefined) return true
  if (entry.enabled === false && entry.riskControl !== undefined) return true
  return isAccountRiskBlocked(entry, now)
}

/** @deprecated 使用 {@link isAccountIsolated}；保留别名避免旧调用点静默失效。 */
export const isRiskIsolatedAccount = isAccountIsolated

/** 后台路径发现账号级风控拦截时的上报回调（通常是 pool.recordAccountPolicyBlock）。 */
export type AccountPolicyBlockObserver = (text: string) => void | Promise<void>

/**
 * 响应体是否属于**账号级安全策略拦截**（腾讯系 11140 等）。
 *
 * 只用于后台自动触达（签到 / 成长 / 余额）的隔离登记，不用于停服判定：
 * 11140 在 `account-stop.ts` 中仍刻意排除（它由账号风控冷却处理，不是永久停服）。
 * 11128 是渠道校验拦截，必须排除，不能把健康账号计成风控命中。
 */
export function isAccountPolicyBlockMessage(text: string): boolean {
  if (text.length === 0) return false
  if (/"code"\s*:\s*11128\b/.test(text)) return false
  return /"code"\s*:\s*11140\b/.test(text)
    || /request illegal/i.test(text)
    || text.includes('请求被拦截')
    || /安全审核|safety review/i.test(text)
}

/**
 * 把命中的风控响应体交给观察者登记；未命中或没有观察者时什么都不做。
 * 登记失败只走 onError，绝不替换本次上游结果。
 */
export async function reportAccountPolicyBlock(
  observer: AccountPolicyBlockObserver | undefined,
  text: string,
  onError?: (error: unknown) => void,
): Promise<void> {
  if (observer === undefined || !isAccountPolicyBlockMessage(text)) return
  try {
    await observer(text)
  } catch (error) {
    onError?.(error)
  }
}

/** 该批账号中最早的账号级风控解禁时刻（仅统计当前仍在冷却的）。 */
export function earliestAccountRiskUntil(
  accounts: readonly { riskControl?: AccountRiskState }[],
  now: number = Date.now(),
): number | undefined {
  let earliest: number | undefined
  for (const entry of accounts) {
    const state = entry.riskControl
    if (state === undefined || !Number.isFinite(state.until) || now >= state.until) continue
    earliest = earliest === undefined ? state.until : Math.min(earliest, state.until)
  }
  return earliest
}

/** 校验并清洗从磁盘读到的 riskControl（只在校验边界信任外部数据）。 */
export function sanitizeAccountRiskControl(raw: unknown): AccountRiskState | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const candidate = raw as Partial<AccountRiskState>
  if (
    typeof candidate.hits !== 'number' || !Number.isFinite(candidate.hits) || candidate.hits < 1
    || typeof candidate.windowStartedAt !== 'number' || !Number.isFinite(candidate.windowStartedAt)
    || typeof candidate.lastAt !== 'number' || !Number.isFinite(candidate.lastAt)
    || typeof candidate.until !== 'number' || !Number.isFinite(candidate.until)
  ) {
    return undefined
  }
  return {
    hits: Math.floor(candidate.hits),
    windowStartedAt: candidate.windowStartedAt,
    lastAt: candidate.lastAt,
    until: candidate.until,
    parked: candidate.parked === true,
    text: typeof candidate.text === 'string'
      ? candidate.text.slice(0, RISK_TEXT_LIMIT + 1)
      : '',
  }
}
