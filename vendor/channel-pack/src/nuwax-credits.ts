/**
 * Nuwax 积分查询。
 *
 * Nuwax 桌面端不暴露单独的积分端点；积分由 /api/user/metric/usage 统计。
 * 这里提供一个占位实现，返回 "未知"（fail-open），让选号器不拦截。
 */

export interface NuwaxCredits {
  total: number
  used: number
  remaining: number
}

export async function fetchNuwaxCreditBalance(
  credential: { access_token: string },
  fetchImpl: typeof fetch = fetch,
): Promise<NuwaxCredits | null> {
  try {
    const response = await fetchImpl('https://agent.nuwax.com/api/user/metric/usage', {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${credential.access_token}`,
        'X-Client-Type': 'nuwax-desktop',
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return null
    const data = await response.json() as Record<string, unknown>
    // ⚠️ 从 metric/usage 的返回中提取积分字段。
    // 目前 Nuwax 未明确下发积分字段，按「未知」处理（fail-open）。
    const total = typeof data.total === 'number' ? data.total : 0
    const used = typeof data.used === 'number' ? data.used : 0
    return { total, used, remaining: Math.max(0, total - used) }
  } catch {
    return null
  }
}