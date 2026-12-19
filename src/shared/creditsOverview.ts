/**
 * 全局额度总览的纯折叠层：把三种来源折成一张只读清单。
 *
 * 硬规则（与 AGENTS.md 的额度不变量一致）：
 * - **永不换算**：credit / token / percent / cny 各单位只按原样展示，`remaining`
 *   旁边永远跟着 `unit`；不同单位之间没有加法，也没有汇率；
 * - **零网络**：这里只读调用方已经取到的渠道 creditsAll 结果与 store 里的
 *   聚合额度快照 + 用户声明窗口 —— 总览页绝不触发任何额度探测 GET；
 * - **快照缺失不是 0**：没查过就 `asOf` 缺省、不写 remaining，UI 显示「未查询」。
 */
import type { ChannelCredits } from './channels.ts'
import type { AggregateCreditSnapshot } from './aggregateCredit.ts'
import type { DeclaredQuotaLimit, DeclaredQuotaWindow } from './declaredQuota.ts'

export type CreditUnit = 'credit' | 'token' | 'percent' | 'cny'

/** 总览只读展示声明窗口的上限与单位；用量需要账本投影，不在这个零网络页面里编 0。 */
export interface OverviewWindow {
  window: DeclaredQuotaWindow
  unit: DeclaredQuotaLimit['unit']
  limit: number
}

export interface CreditOverviewRow {
  kind: 'channel' | 'aggregate'
  /** 渠道 id 或聚合条目 id。 */
  id: string
  name: string
  /** 一个主体下的账号数（渠道账号 / 聚合 key 把数）。 */
  accounts: number
  enabled: boolean
  /** 剩余额度；单位见 `unit`。无读数时不写这个键。 */
  remaining?: number
  unit?: CreditUnit
  limit?: number
  /** 无数字余额时的状态（沿用渠道侧的口径）。 */
  status?: ChannelCredits['status']
  /** 上游/查询失败原因：人话，UI 直接显示。 */
  error?: string
  /** 读取时刻（渠道是本轮实时、聚合是上次手点查询的快照）。 */
  asOf?: string
  /** 用户声明的额度窗口行（5h/日/周/月），只读展示。 */
  windows?: OverviewWindow[]
  /** 同一主体混有不同计量单位时的提示（沿用渠道侧的 mixedUnits 口径）。 */
  mixedUnits?: boolean
}

export interface CreditOverviewGroup {
  kind: 'channel' | 'aggregate'
  label: string
  rows: CreditOverviewRow[]
}

/**
 * `credits:overview` 的返回形状：两组成行，加一行渠道 worker 整体不可用时的
 * 降级说明（单个渠道失败在各行 `error` 里，不占用这个顶层字段）。
 */
export interface CreditOverviewResult {
  groups: CreditOverviewGroup[]
  error?: string
}

/**
 * 把一条渠道的 credits 结果折成一行（每个账号一行，而不是把不同单位相加）。
 * 渠道名由调用方给（catalogue 是主进程的），这里只做数据折叠。
 */
export function channelOverviewRows(
  id: string,
  name: string,
  credits: ChannelCredits,
): CreditOverviewRow[] {
  if (credits.accounts.length === 0) {
    return [{
      kind: 'channel',
      id,
      name,
      accounts: 0,
      enabled: false,
      ...(credits.remaining === undefined ? {} : {
        remaining: credits.remaining,
        unit: credits.remainingUnit ?? 'credit',
      }),
      ...(credits.status === undefined ? {} : { status: credits.status }),
      ...(credits.error === undefined ? {} : { error: credits.error }),
    }]
  }

  return credits.accounts.map(account => ({
    kind: 'channel' as const,
    id: `${id}:${account.accountId}`,
    name: account.nickname || name,
    accounts: 1,
    enabled: account.enabled !== false,
    ...(account.remaining === undefined ? {} : {
      remaining: account.remaining,
      unit: account.unit ?? 'credit',
    }),
    ...(account.status === undefined ? {} : { status: account.status }),
    ...(account.error === undefined ? {} : { error: account.error }),
  }))
}

/** 聚合快照 → 一行。无快照时给出「未查询」行，界面能区分「没查」与「查了没有」。 */
export function aggregateOverviewRow(
  id: string,
  name: string,
  enabled: boolean,
  accountCount: number,
  snapshot: AggregateCreditSnapshot | undefined,
  windows?: OverviewWindow[],
): CreditOverviewRow {
  const base: CreditOverviewRow = {
    kind: 'aggregate',
    id,
    name,
    accounts: accountCount,
    enabled,
  }
  if (snapshot === undefined) {
    return { ...base, status: 'no-record', ...(windows === undefined ? {} : { windows }) }
  }
  return {
    ...base,
    ...(snapshot.unlimited
      ? { status: 'available' as const }
      : snapshot.remaining === undefined
        ? {}
        : {
            remaining: snapshot.remaining,
            unit: 'credit' as const,
            ...(snapshot.limit === undefined ? {} : { limit: snapshot.limit }),
          }),
    ...(snapshot.ok ? {} : { error: snapshot.reason ?? '额度查询失败' }),
    asOf: snapshot.asOf,
    ...(windows === undefined ? {} : { windows }),
  }
}

/** 把声明窗口折成展示行。usage/reset 由调用方按账号账本给出，这里不碰数据源。 */
export function overviewWindowsOf(
  declared: readonly DeclaredQuotaLimit[] | undefined,
  build?: (entry: DeclaredQuotaLimit) => OverviewWindow,
): OverviewWindow[] | undefined {
  if (declared === undefined || declared.length === 0) return undefined
  return declared.filter(entry =>
    Number.isSafeInteger(entry.limit) && entry.limit > 0
    && (entry.unit === 'tokens' || entry.unit === 'requests')
  ).map(build ?? (entry => ({ window: entry.window, unit: entry.unit, limit: entry.limit })))
}
