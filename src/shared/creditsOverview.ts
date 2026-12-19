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
  /**
   * 该主体所属的渠道 / 供应商。仅渠道行携带（账号昵称会盖住它属于哪个渠道）；
   * 聚合行的 `name` 本身就是条目名，不再重复。渲染层据此显示副标。
   */
  provider?: string
  /** 一个主体下的账号数（渠道账号 / 聚合 key 把数）。 */
  accounts: number
  enabled: boolean
  /**
   * 其下是否有免费额度可用。三种携带方、三个口径（零网络）：
   * - 聚合行：目录静态判据（`free-tier` 类别 / 免密 / 有 `freeModelsHint`，
   *   `isFreePool` 的口径）；
   * - 渠道账号行：该渠道有**免费模型**（模型目录 `free` 且未停用/未失效，缓存
   *   侧读数）且该账号的活跃限流没有封住其中全部（`channelAccountFreeQuota`）；
   * - 渠道的无账号行不携带（没有账号就没有可限流的主体）。
   *
   * 只在 `true` 时渲染徽章；`false` = 已知没有（全限流），`undefined` = 无读数。
   */
  freeQuota?: boolean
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
 * 渠道账号的「免费模型可用」判定（纯函数，供调用方逐账号计算后传进
 * {@link channelOverviewRows} 的 `freeQuotaByAccount`）：渠道有免费模型
 * （`freeModelIds` 的缓存侧读数）且该账号的活跃限流没有封住其中**全部**。
 *
 * - `freeModelIds` 为空（渠道无免费模型或目录缓存冷）→ `undefined`，不附徽章；
 * - 有免费模型但被该账号的 `rateLimits` 全封住 → `false`（徽章不渲染，但
 *   语义是「已知没有」，区别于 `undefined` 的「无读数」）。
 *
 * 两参都是**裸模型名**：`freeModelIds` 来自目录（本就裸名），`rateLimits` 的键
 * 由调用方用 `bareChannelModelId` 归一后传入（包上报的键可能带 `<channel>/` 前缀，
 * 不归一就查不到、徽章会误报可用）。
 */
export function channelAccountFreeQuota(
  freeModelIds: readonly string[],
  rateLimits: Record<string, number> | undefined,
): boolean | undefined {
  if (freeModelIds.length === 0) return undefined
  const limited = new Set(Object.keys(rateLimits ?? {}))
  return freeModelIds.some(modelId => !limited.has(modelId))
}

/**
 * 把一条渠道的 credits 结果折成一行（每个账号一行，而不是把不同单位相加）。
 * 渠道名由调用方给（catalogue 是主进程的），这里只做数据折叠。
 *
 * `freeQuotaByAccount`（可选）：`accountId → 免费额度可用判定`，逐账号挂到对应
 * 行上；不在表里的账号不挂（`undefined` = 无读数，渲染层不显示徽章）。
 */
export function channelOverviewRows(
  id: string,
  name: string,
  credits: ChannelCredits,
  freeQuotaByAccount?: Record<string, boolean>,
): CreditOverviewRow[] {
  if (credits.accounts.length === 0) {
    return [{
      kind: 'channel',
      id,
      name,
      provider: name,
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
    provider: name,
    accounts: 1,
    enabled: account.enabled !== false,
    ...(account.remaining === undefined ? {} : {
      remaining: account.remaining,
      unit: account.unit ?? 'credit',
    }),
    ...(account.status === undefined ? {} : { status: account.status }),
    ...(account.error === undefined ? {} : { error: account.error }),
    ...(freeQuotaByAccount?.[account.accountId] === undefined
      ? {}
      : { freeQuota: freeQuotaByAccount[account.accountId] }),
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
  freeQuota?: boolean,
): CreditOverviewRow {
  const base: CreditOverviewRow = {
    kind: 'aggregate',
    id,
    name,
    accounts: accountCount,
    enabled,
    ...(freeQuota === undefined ? {} : { freeQuota }),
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
