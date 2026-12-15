/**
 * 小米 MiMo 的积分 / 订阅读数解析。
 *
 * 2026-12-15 用户报障：小米面板显示「凭据未配置或缺少 passToken」，且积分读不出来。
 * 核实官方客户端后确认了两件事：
 *
 * 1. `GET /api/user/usage` **只给百分比**（`percent` / `resetDate` / `resetAt`）。
 *    官方桌面客户端自己的解析器也只读这三个字段 —— 所以旧实现「只解析 percent」
 *    不是解析不全。**百分比不是积分数**，把它折成积分是错的。
 *
 * 2. 官方还有**读积分数（个）**的端点，本渠道一个都没用：
 *    - `GET /api/user/xiaomi/subscription/self`（桌面服务器 `mimo-server-cn`，
 *      同一 cookie 会话可读）→ `current.planCode` / `current.status` /
 *      `current.percent` / `current.endTime` / `current.nextResetTime`。
 *      注意它的 `percent` **也是百分比**，不含积分数。
 *    - `GET /open-apis/user/mimo-claw/tokenPlanUsage`（Studio Web）→
 *      `creditUsed` / `creditTotal` / `creditRemaining`，**这三个才是积分数（个）**。
 *
 * 本模块只做**纯解析**（零 import，以便被 `node --test` 直接 import）：
 * 端点与请求在 `mimo-auth.ts` / `mimo-session.ts`。
 */

/** `tokenPlanUsage` 的套餐状态（官方 zod 枚举）。 */
export type MimoTokenPlanStatus = 'NONE' | 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED'

/**
 * Token Plan 积分读数。
 *
 * `creditRemaining` 是**剩余积分（个）**；`creditUsed` / `creditTotal` 是已用/总量。
 * 官方 UI 的百分比是**自己算的**（`creditUsed / creditTotal * 100`），不是上游字段。
 */
export interface MimoTokenPlanUsage {
  status: MimoTokenPlanStatus
  /** 剩余积分（个）。上游没给就是 undefined —— **不是 0**。 */
  creditRemaining?: number
  /** 已用积分（个）。 */
  creditUsed?: number
  /** 套餐积分总量（个）。 */
  creditTotal?: number
  /** 套餐编码（如 `mimo-cn-pro`）。 */
  planCode?: string
  /** 套餐到期时刻。 */
  entitlementExpireTime?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 官方信封是 `{code:0, data:{...}}`；`code !== 0` 官方自己当失败抛 `no-data`。 */
function unwrapEnvelope(payload: unknown): Record<string, unknown> | undefined {
  const record = asRecord(payload)
  if (record === undefined) return undefined
  const code = record.code
  if (typeof code === 'number' && code !== 0) return undefined
  const data = asRecord(record.data)
  return data ?? record
}

function finiteNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 解析 `GET /open-apis/user/mimo-claw/tokenPlanUsage`。
 *
 * 上游形状：`{status, planCode, entitlementExpireTime, creditUsed, creditTotal,
 * creditRemaining, exhausted}`（外层可能有 `{code, data}` 信封）。
 */
export function parseMimoTokenPlanUsage(payload: unknown): MimoTokenPlanUsage | undefined {
  const data = unwrapEnvelope(payload)
  if (data === undefined) return undefined
  const rawStatus = data.status
  const status = rawStatus === 'NONE' || rawStatus === 'ACTIVE'
    || rawStatus === 'EXHAUSTED' || rawStatus === 'EXPIRED'
    ? rawStatus
    : undefined
  if (status === undefined) return undefined
  const creditRemaining = finiteNumber(data.creditRemaining)
  const creditUsed = finiteNumber(data.creditUsed)
  const creditTotal = finiteNumber(data.creditTotal)
  const planCode = typeof data.planCode === 'string' && data.planCode.length > 0
    ? data.planCode
    : undefined
  const expiry = typeof data.entitlementExpireTime === 'string' && data.entitlementExpireTime.length > 0
    ? data.entitlementExpireTime
    : undefined
  return {
    status,
    ...creditRemaining !== undefined ? { creditRemaining } : {},
    ...creditUsed !== undefined ? { creditUsed } : {},
    ...creditTotal !== undefined ? { creditTotal } : {},
    ...planCode !== undefined ? { planCode } : {},
    ...expiry !== undefined ? { entitlementExpireTime: expiry } : {},
  }
}

/** `subscription/self` 里的单个订阅。 */
export interface MimoSubscription {
  planCode?: string
  /** 官方状态串（`ACTIVE` / `EXPIRED` / …）。 */
  status?: string
  title?: string
  /** 套餐档位。 */
  planTier?: number
  /** **仍然是百分比**，不是积分数。 */
  percent?: number
  /** 套餐到期时刻。 */
  endTime?: string
  /** 下次重置时刻。 */
  nextResetTime?: string
}

/**
 * 解析 `GET /api/user/xiaomi/subscription/self`。
 *
 * 外层：`{groupCode, current: {...}, subscriptions: [...]}`（可能套 `{code, data}` 信封）。
 */
export function parseMimoSubscription(payload: unknown): {
  current?: MimoSubscription
  subscriptions: MimoSubscription[]
} | undefined {
  const data = unwrapEnvelope(payload)
  if (data === undefined) return undefined
  const parseOne = (value: unknown): MimoSubscription | undefined => {
    const record = asRecord(value)
    if (record === undefined) return undefined
    const planCode = typeof record.planCode === 'string' && record.planCode.length > 0
      ? record.planCode
      : undefined
    const status = typeof record.status === 'string' && record.status.length > 0
      ? record.status
      : undefined
    const title = typeof record.title === 'string' && record.title.length > 0
      ? record.title
      : undefined
    const percent = finiteNumber(record.percent)
    const planTier = finiteNumber(record.planTier)
    const endTime = typeof record.endTime === 'string' && record.endTime.length > 0
      ? record.endTime
      : undefined
    const nextResetTime = typeof record.nextResetTime === 'string' && record.nextResetTime.length > 0
      ? record.nextResetTime
      : undefined
    if (planCode === undefined && status === undefined && percent === undefined) return undefined
    return {
      ...planCode !== undefined ? { planCode } : {},
      ...status !== undefined ? { status } : {},
      ...title !== undefined ? { title } : {},
      ...planTier !== undefined ? { planTier } : {},
      ...percent !== undefined ? { percent } : {},
      ...endTime !== undefined ? { endTime } : {},
      ...nextResetTime !== undefined ? { nextResetTime } : {},
    }
  }
  const current = parseOne(data.current)
  const list = Array.isArray(data.subscriptions)
    ? data.subscriptions.flatMap(item => {
      const parsed = parseOne(item)
      return parsed === undefined ? [] : [parsed]
    })
    : []
  if (current === undefined && list.length === 0) return undefined
  return {
    ...current !== undefined ? { current } : {},
    subscriptions: list,
  }
}
