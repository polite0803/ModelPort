/**
 * OpenCode Go 的「本应用账本实测 vs 官方估算」展示投影。
 *
 * 这里只做读数与软告警，不做任何额度判定：
 * - 官方 Console 的 Est. 请求数是按 token 折算出来的估算，不是请求数硬上限；
 * - 美元月度额度只作文字说明，永不参与比值；tokens 也只单独显示，永不拿去除请求数估算；
 * - `level` 只给 UI 选颜色，不进 quotaViewOf / gate / 选路。
 */
import type { AggregateModelEstimateUsage } from './aggregate'
import { getAggregateQuota, type AggregateModelQuota } from './aggregateQuota.ts'

/** 接近阈值：刻意不复用路由的 0.8，软告警与选路档互不绑死。 */
export const AGGREGATE_ESTIMATE_NEAR_RATIO = 0.8

export interface AggregateEstimateRow {
  modelId: string
  window: 'fiveHour' | 'month'
  actual: { requests: number; tokens: number }
  estimatedRequests?: number
  /** 仅 requests ÷ estimatedRequests；tokens 与美元都不参与 */
  ratio?: number
  level: 'none' | 'near' | 'over'
  /** 官方没有逐模型月度请求估算：这一行只显示本地真实计数，不做阈值告警。 */
  monthHasOfficialEstimate: boolean
  usdCapText?: { amount: number; verifiedAt: string; sourceUrl: string }
}

const levelOf = (ratio: number | undefined): AggregateEstimateRow['level'] => {
  if (ratio === undefined) return 'none'
  if (ratio >= 1) return 'over'
  if (ratio >= AGGREGATE_ESTIMATE_NEAR_RATIO) return 'near'
  return 'none'
}

/** 没有估算数字的模型一律不出现；宁缺毋录。 */
export function aggregateEstimateRows(
  entryId: string,
  estimateUsage: readonly AggregateModelEstimateUsage[] | undefined,
): AggregateEstimateRow[] {
  if (!estimateUsage || estimateUsage.length === 0) return []
  const quota = getAggregateQuota(entryId)
  const models = new Map<string, AggregateModelQuota>(
    (quota?.perModel ?? []).map(model => [model.modelId, model]),
  )
  const usdCapText = quota?.estimateMonthlyUsdCap !== undefined && quota.estimateVerifiedAt && quota.estimateSourceUrl
    ? { amount: quota.estimateMonthlyUsdCap, verifiedAt: quota.estimateVerifiedAt, sourceUrl: quota.estimateSourceUrl }
    : undefined

  const rows: AggregateEstimateRow[] = []
  for (const usage of estimateUsage) {
    const model = models.get(usage.modelId)
    if (!model) continue
    for (const window of ['fiveHour', 'month'] as const) {
      // 官网只给 Est. requests / 5 hr。月度美元上限不能折成请求数，绝不冒充逐模型月度估算。
      const estimatedRequests = window === 'fiveHour' ? model.estimatedRequestsPer5h : undefined
      const actual = usage[window]
      const ratio = estimatedRequests !== undefined && estimatedRequests > 0
        ? actual.requests / estimatedRequests
        : undefined
      rows.push({
        modelId: usage.modelId,
        window,
        actual: { requests: actual.requests, tokens: actual.tokens },
        ...(estimatedRequests !== undefined ? { estimatedRequests } : {}),
        ...(ratio !== undefined ? { ratio } : {}),
        level: levelOf(ratio),
        monthHasOfficialEstimate: false,
        ...(usdCapText ? { usdCapText } : {}),
      })
    }
  }
  return rows
}
