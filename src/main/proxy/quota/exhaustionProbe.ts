/**
 * 额度耗尽标记的「空池试探」（充值后提前解封）。
 *
 * 上游亲口拒绝留下的 `(渠道, 账号, 模型)` 标记有 30 分钟存活期（或报文给的
 * `until`）。用户充值后这笔钱可以立刻用，但旧实现里标记不会提前解除：三把 Key
 * 全被标过 ⇒ 空池 ⇒ 客户端一直读到「没有配额」，直到 TTL 走完 —— 这就是
 * 「opencode_go 充值了一把 Key，还是回复没有配额」的成因。
 *
 * 判据刻意保守，宁可不探也不刷屏：
 * - 标记要「足够老」（至少 60 秒）才允许试探：刚被拒的请求说明上游此刻确实
 *   没钱，立刻再打只是白耗一次往返；也让「全池刚被标空 ⇒ 429」的既有语义在
 *   新鲜标记上保持不变。
 * - 一次试探打开一个短窗口（15 秒）：同一轮请求里换 Key（同家轮换）看到的是
 *   同一批被标账号，否则第一把试探失败后，充值的那把排在其后会被窗口挡住。
 * - 两次试探至少间隔 60 秒：试探失败后标记会以当前时刻重新记下（asOf 刷新），
 *   下一条请求不会无间隔地重撞同一堵墙。
 *
 * 只对 gate 的 `liveExhaustion` 一层生效：`no-credit` 余额快照、账本帽、
 * 用户声明额度各有自己的判据与恢复路径，不归这里管。
 */

import {
  liveExhaustions,
  type AggregateQuotaExhaustionRecord,
} from '../../../shared/aggregateQuotaExhaustion.ts'

/** 标记至少这么老才允许试探（秒级防抖：刚刚被拒的那一轮不重复撞墙）。 */
export const QUOTA_EXHAUSTED_PROBE_MIN_AGE_MS = 60_000

/** 一次试探后的放行窗口：同一轮请求内换 Key / 多步选号都能看到被标账号。 */
export const QUOTA_EXHAUSTED_PROBE_WINDOW_MS = 15_000

/** 两次试探之间的最小间隔（失败后的标记 asOf 也会同步老化，这里是并发保护）。 */
export const QUOTA_EXHAUSTED_PROBE_INTERVAL_MS = 60_000

const lastProbeAt = new Map<string, number>()

const keyOf = (providerId: string, modelId: string): string =>
  `${providerId}\u0000${modelId}`

/**
 * 这个 `(渠道, 模型)` 现在是否允许带上市面上被额度标记挡下的账号去做一次试探。
 *
 * 只有 `accountIds` 里至少有一条**仍然活着**且 `asOf` 可解析的标记时才可能放行；
 * 取最早那条标记的 `asOf` 当作「等够没有」的依据（多把 Key 同时被标时取最老，
 * 最老那把已经老了就值得试一次）。
 */
export function admitQuotaExhaustedProbe(
  providerId: string,
  modelId: string,
  records: readonly AggregateQuotaExhaustionRecord[] | undefined,
  accountIds: readonly string[],
  nowMs: number = Date.now(),
  /** 运行时冷却里残留的额度窗/终止性拒绝时刻（标记已过期或被清掉时的补充证据）。 */
  refusalAtMs: readonly number[] = [],
): boolean {
  if (accountIds.length === 0) return false
  const wanted = new Set(accountIds)
  const live = liveExhaustions(records, nowMs).filter(
    record => record.modelId === modelId && wanted.has(record.accountId)
  )
  let oldest = Number.POSITIVE_INFINITY
  for (const record of live) {
    const at = Date.parse(record.asOf)
    if (!Number.isNaN(at)) oldest = Math.min(oldest, at)
  }
  for (const at of refusalAtMs) {
    if (Number.isFinite(at)) oldest = Math.min(oldest, at)
  }
  if (!Number.isFinite(oldest)) return false

  const key = keyOf(providerId, modelId)
  const last = lastProbeAt.get(key)
  if (last !== undefined) {
    const elapsed = nowMs - last
    if (elapsed >= 0 && elapsed < QUOTA_EXHAUSTED_PROBE_WINDOW_MS) return true
    if (elapsed >= 0 && elapsed < QUOTA_EXHAUSTED_PROBE_INTERVAL_MS) return false
  }
  if (nowMs - oldest < QUOTA_EXHAUSTED_PROBE_MIN_AGE_MS) return false
  lastProbeAt.set(key, nowMs)
  return true
}

/**
 * 用户手动清除某一家的额度标记时同步清掉这家的探针节流：
 * 否则刚清完还会被「60 秒内探过」挡住一轮。只删这批前缀，不碰别家。
 */
export function clearQuotaExhaustedProbeForProvider(providerId: string): void {
  const prefix = `${providerId}\u0000`
  for (const key of lastProbeAt.keys()) {
    if (key.startsWith(prefix)) lastProbeAt.delete(key)
  }
}

/** 清空节流状态（测试用）。生产路径只在进程退出时清空。 */
export function resetQuotaExhaustedProbeState(): void {
  lastProbeAt.clear()
}
