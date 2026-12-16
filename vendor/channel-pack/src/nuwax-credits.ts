/**
 * Nuwax 积分查询。
 *
 * ⚠️ 端点来源：官方桌面端 bundle
 *   `p__MorePage__MySubscriptions__index.5255185e.async.js`（「我的订阅」页）
 *   与 `5536.917ea8b7.async.js`（services 层）：
 *     - `GET /api/credit/summary` → 积分汇总
 *     - `GET /api/credit/flows`   → 积分流水
 *
 * 积分汇总字段（与页面渲染逐字对应）：
 *   totalCredit / subscriptionCredit / purchaseCredit / activityCredit / dailyGiftCredit
 *
 * 关于「每日登录赠送积分」：截图中活动积分旁的「每日登录赠送 N 积分」是
 * **Tooltip 提示标签**（class `daily-gift-tip`，`ellipsis.tooltip: true`），
 * 展示服务端在登录时已发放的额度；**不是可点击的领取按钮**。全 bundle 扫描
 * 没有任何 claim / receive / sign / checkin / gift 领取端点——积分由服务端
 * 在登录时自动计入 activityCredit。因此本渠道没有「手动签到」动作，
 * dailyCheckin 保持 false（与 Loomy 的自动发放同型，不是漏实现）。
 */

/** 积分汇总（对应 /api/credit/summary 的 data 字段）。 */
export interface NuwaxCreditSummary {
  total: number
  used: number
  remaining: number
  /** 总积分 */
  totalCredit: number
  /** 订阅积分 */
  subscriptionCredit: number
  /** 增购积分 */
  purchaseCredit: number
  /** 活动积分（含每日登录赠送） */
  activityCredit: number
  /** 每日登录赠送额度（提示用，已含在 activityCredit 内） */
  dailyGiftCredit: number
}

/** 兼容旧调用方：余额视图。 */
export interface NuwaxCredits {
  total: number
  used: number
  remaining: number
}

/**
 * 查询 Nuwax 积分余额。
 *
 * 走官方 /api/credit/summary（不再是早期猜的 /api/user/metric/usage）。
 * 失败时返回 null（fail-open，不拦截选号）。
 */
export async function fetchNuwaxCreditBalance(
  credential: { access_token: string },
  fetchImpl: typeof fetch = fetch,
  apiBase = 'https://agent.nuwax.com',
): Promise<NuwaxCredits | null> {
  try {
    const response = await fetchImpl(`${apiBase}/api/credit/summary`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.access_token}`,
        'X-Client-Type': 'nuwax-desktop',
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return null
    const payload = await response.json() as Record<string, unknown>
    const data = (payload.data !== null && typeof payload.data === 'object'
      ? payload.data : payload) as Record<string, unknown>
    const total = numberField(data, 'totalCredit')
    return {
      total,
      used: numberField(data, 'usedCredit'),
      remaining: total > 0 ? numberField(data, 'remainingCredit', total) : total,
    }
  } catch {
    return null
  }
}

/** 查询完整积分汇总（含每日登录赠送额度提示）。 */
export async function fetchNuwaxCreditSummary(
  credential: { access_token: string },
  fetchImpl: typeof fetch = fetch,
  apiBase = 'https://agent.nuwax.com',
): Promise<NuwaxCreditSummary | null> {
  try {
    const response = await fetchImpl(`${apiBase}/api/credit/summary`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.access_token}`,
        'X-Client-Type': 'nuwax-desktop',
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return null
    const payload = await response.json() as Record<string, unknown>
    if (payload.code !== undefined && payload.code !== '0000' && payload.code !== 0 && payload.code !== '0') {
      return null
    }
    const data = (payload.data !== null && typeof payload.data === 'object'
      ? payload.data : payload) as Record<string, unknown>
    const totalCredit = numberField(data, 'totalCredit')
    const usedCredit = numberField(data, 'usedCredit')
    return {
      total: totalCredit,
      used: usedCredit,
      remaining: totalCredit > 0 ? numberField(data, 'remainingCredit', totalCredit - usedCredit) : totalCredit,
      totalCredit,
      subscriptionCredit: numberField(data, 'subscriptionCredit'),
      purchaseCredit: numberField(data, 'purchaseCredit'),
      activityCredit: numberField(data, 'activityCredit'),
      dailyGiftCredit: numberField(data, 'dailyGiftCredit'),
    }
  } catch {
    return null
  }
}

function numberField(data: Record<string, unknown>, key: string, fallback = 0): number {
  const value = data[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
