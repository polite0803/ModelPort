/**
 * 千问办公（qwenwork）的额度读数解析。
 *
 * 2026-12-15 用户报障：千问办公的积分显示「待确认」，面板文案还写死了
 * 「没有供网关查询积分数数量的端点」。核实官方桌面客户端后确认：**那个结论是错的**
 * —— 端点一直存在，只是本渠道包**从没实现过**。
 *
 * 官方客户端（`qwenworkcn-linux-amd64.deb` → asar → `_out_main_main.js`）里的
 * 确切路径与字段：
 *
 * ```
 * GET /api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing
 *   → { quota: { user_quota: { total, used, remaining, percentage, unit }, … } }
 * GET /api/v1/adapter/user/wallets
 *   → { daily_credits: { total_balance }, monthly_credits: {…}, longterm_credits: {…} }
 * ```
 *
 * ⚠️ 这批 `/api/v1/adapter/user/*` 是 **OpenAPI，走纯 Bearer**，**不需要** COSY
 * 签名（COSY 签名只服务 `/algo/api/v2/*` 的模型目录与推理）。
 *
 * 官方客户端自己把 `quota.user_quota.remaining` 当「余额/剩余积分」用
 * （`fetchUserBalance` → `{balance: r.userQuota.remaining}`），本模块照此口径。
 *
 * 本模块只做**纯解析**（零 import，以便被 `node --test` 直接 import）：
 * 端点与请求在 `qwenwork-auth.ts`。
 */

/** 一档额度（官方叫 `user_quota` / `add_on_quota` / `daily_quota` / …）。 */
export interface QwenworkQuotaBucket {
  total: number
  used: number
  remaining: number
  /** 官方按 0..1 或 0..100 两种口径都见过，这里归一到 0..100。 */
  percentage?: number
  /** 计量单位，官方默认 `credits`。 */
  unit?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 官方同时用 snake_case 与 camelCase，两种都认。 */
function pick(record: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (record[name] !== undefined && record[name] !== null) return record[name]
  }
  return undefined
}

function parseBucket(value: unknown): QwenworkQuotaBucket | undefined {
  const record = isRecord(value) ? value : undefined
  if (record === undefined) return undefined
  const total = finiteNumber(pick(record, 'total', 'total_balance', 'totalBalance'))
  const used = finiteNumber(pick(record, 'used', 'used_balance', 'usedBalance'))
  const reportedRemaining = finiteNumber(
    pick(record, 'remaining', 'remaining_balance', 'remainingBalance', 'available'),
  )
  // 官方 `fetchQuotaUsage` 同款口径：`remaining` 缺失时由 `total - used` 推导
  // （clamp 到 0）。这是官方 UI 自己算余额的方式，不是编造。
  const remaining = reportedRemaining ?? (
    total !== undefined && used !== undefined ? Math.max(total - used, 0) : undefined
  )
  if (total === undefined && used === undefined && remaining === undefined) return undefined
  const rawPercentage = finiteNumber(pick(record, 'percentage', 'percent', 'usage_percentage'))
  const unit = pick(record, 'unit')
  return {
    total: total ?? 0,
    used: used ?? 0,
    remaining: remaining ?? 0,
    ...rawPercentage !== undefined
      ? { percentage: rawPercentage <= 1 ? rawPercentage * 100 : rawPercentage }
      : {},
    ...typeof unit === 'string' && unit.length > 0 ? { unit } : {},
  }
}

/** 账号上下文里的额度画像。 */
export interface QwenworkAccountQuota {
  /** 主额度档（官方 `user_quota`）——**剩余积分**取这里。 */
  userQuota?: QwenworkQuotaBucket
  /** 加购额度档。 */
  addOnQuota?: QwenworkQuotaBucket
  /** 每日额度档。 */
  dailyQuota?: QwenworkQuotaBucket
  /** 月度额度档。 */
  monthlyQuota?: QwenworkQuotaBucket
  /** 其它额度档。 */
  otherQuota?: QwenworkQuotaBucket
  /** 套餐名。 */
  planName?: string
  /** 套餐 id（如 `qwen-office-basic`）。 */
  planId?: string
  /** 订阅是否有效。 */
  subscriptionStatus?: boolean
  /** 套餐到期时刻。 */
  expiresAt?: string
  /** 额度是否已超限。 */
  isQuotaExceeded?: boolean
  /** 账号类型（`personal` / …）。 */
  userType?: string
}

/**
 * 解析 `GET /api/v1/adapter/user/account-context`。
 *
 * 响应可能是 `{ data: {...} }` 或直接对象（官方 `unwrapAdapterResponse` 兼容两种）。
 */
export function parseQwenworkAccountQuota(payload: unknown): QwenworkAccountQuota | undefined {
  const root = isRecord(payload) ? payload : undefined
  if (root === undefined) return undefined
  const data = isRecord(root.data) ? root.data : root
  const quota = isRecord(data.quota) ? data.quota : undefined
  const plan = isRecord(data.plan) ? data.plan : undefined
  // 官方 `fetchQuotaUsage` 同款回退：`user_quota.userQuota ?? quota`（整个 quota 当桶）。
  // 用户真机报「上游没给出剩余积分数量」就是漏了最后一种：剩余积分直接在
  // `quota.remaining`，没有 user_quota 子对象（2026-12-15 官方 bundle 取证）。
  const userQuota = quota === undefined
    ? undefined
    : parseBucket(pick(quota, 'user_quota', 'userQuota') ?? quota)
  const addOnQuota = quota === undefined
    ? undefined
    : parseBucket(pick(quota, 'add_on_quota', 'addOnQuota'))
  const dailyQuota = quota === undefined
    ? undefined
    : parseBucket(pick(quota, 'daily_quota', 'dailyQuota', 'daily_credits', 'dailyCredits'))
  const monthlyQuota = quota === undefined
    ? undefined
    : parseBucket(pick(quota, 'monthly_quota', 'monthlyQuota', 'monthly_credits', 'monthlyCredits'))
  const otherQuota = quota === undefined
    ? undefined
    : parseBucket(pick(quota, 'other_quota', 'otherQuota', 'other_credits', 'otherCredits'))
  const planName = plan === undefined ? undefined : plan.name
  const planId = plan === undefined ? undefined : pick(plan, 'pid', 'id')
  const subscriptionStatus = plan === undefined ? undefined : pick(plan, 'subscription_status', 'subscriptionStatus')
  const expiresAt = quota === undefined ? undefined : pick(quota, 'expires_at', 'expiresAt')
  const isQuotaExceeded = quota === undefined ? undefined : pick(quota, 'is_quota_exceeded', 'isQuotaExceeded')
  const userType = quota === undefined ? undefined : pick(quota, 'user_type', 'userType')
  if (userQuota === undefined
    && addOnQuota === undefined
    && dailyQuota === undefined
    && monthlyQuota === undefined
    && otherQuota === undefined
    && planName === undefined) {
    return undefined
  }
  return {
    ...userQuota !== undefined ? { userQuota } : {},
    ...addOnQuota !== undefined ? { addOnQuota } : {},
    ...dailyQuota !== undefined ? { dailyQuota } : {},
    ...monthlyQuota !== undefined ? { monthlyQuota } : {},
    ...otherQuota !== undefined ? { otherQuota } : {},
    ...typeof planName === 'string' && planName.length > 0 ? { planName } : {},
    ...typeof planId === 'string' && planId.length > 0 ? { planId } : {},
    ...typeof subscriptionStatus === 'boolean' ? { subscriptionStatus } : {},
    ...typeof expiresAt === 'string' && expiresAt.length > 0 ? { expiresAt } : {},
    ...typeof isQuotaExceeded === 'boolean' ? { isQuotaExceeded } : {},
    ...typeof userType === 'string' && userType.length > 0 ? { userType } : {},
  }
}

/**
 * 解析 `GET /api/v1/adapter/user/wallets`。
 *
 * 三档钱包：每日刷新 / 月度 / 长期。官方把长期积分算作 `other`。
 */
export function parseQwenworkWallets(payload: unknown): {
  daily?: number
  monthly?: number
  longterm?: number
} | undefined {
  const root = isRecord(payload) ? payload : undefined
  if (root === undefined) return undefined
  const data = isRecord(root.data) ? root.data : root
  const read = (value: unknown): number | undefined => {
    const record = isRecord(value) ? value : undefined
    if (record === undefined) return undefined
    return finiteNumber(pick(record, 'total_balance', 'totalBalance'))
  }
  const daily = read(pick(data, 'daily_credits', 'dailyCredits'))
  const monthly = read(pick(data, 'monthly_credits', 'monthlyCredits'))
  const longterm = read(pick(data, 'longterm_credits', 'longtermCredits'))
  if (daily === undefined && monthly === undefined && longterm === undefined) return undefined
  return {
    ...daily !== undefined ? { daily } : {},
    ...monthly !== undefined ? { monthly } : {},
    ...longterm !== undefined ? { longterm } : {},
  }
}
