/**
 * 供应商卡片上的额度行（`providers:creditSummary`）：把渠道与聚合两种来源折成
 * 一行只读读数，直接画在「供应商」页的卡片上。
 *
 * 硬规则（与 AGENTS.md 的额度不变量一致）：
 * - **永不换算**：credit / token / percent / cny / USD / CNY 各单位只按原样展示，
 *   `remaining` 旁边永远跟着 `unit`；不同单位之间没有加法，也没有汇率；
 * - **零轮询**：渠道读数走渠道包 `usage.badge` 的宿主 TTL 缓存（缓存冷才逐账号
 *   顺序打上游），聚合只读 store 里的上次手点快照 —— 进页一次调用，没有定时器；
 * - **快照缺失不是 0**：没查过就 `remaining` 缺省，UI 显示「未查询」；无额度概念
 *   的主体（内置 / 自定义 Key 供应商）压根不在返回表里。
 */
import type { ChannelCredits } from './channels.ts'
import type { AggregateCreditSnapshot } from './aggregateCredit.ts'

/** 渠道余额的计量口径（`credits.balances` 侧）。 */
export type ChannelCreditUnit = 'credit' | 'token' | 'percent' | 'cny'

/**
 * 卡片额度行的单位：渠道口径（`ChannelCredits.remainingUnit`）与聚合口径
 * （`AggregateCreditSnapshot.unit` 的 USD/CNY）原样并列。两种人民币（`cny` 与
 * `CNY`）来源不同不合并：一个是渠道上报的人民币额度，一个是聚合快照的余额币种。
 */
export type ProviderCreditUnit = ChannelCreditUnit | 'USD' | 'CNY'

export interface ProviderCreditLine {
  /** 渠道：启用账号的可观测余额之和（口径见 `ChannelCredits.remaining`）；聚合：快照余额。 */
  remaining?: number
  unit?: ProviderCreditUnit
  /** 无数字余额时的额度状态（渠道自带 / 聚合 `unlimited` 折成 `available`）。 */
  status?: ChannelCredits['status']
  /** 上游/查询失败原因：人话，UI 直接显示（truncate + tooltip）。 */
  error?: string
  /** 渠道同时存在多种计量口径（积分与 token 不相加，见 `ChannelCredits.mixedUnits`）。 */
  mixedUnits?: boolean
  /** 该渠道没有可查询的余额端点（产品事实，不是失败）。 */
  unsupported?: boolean
  /**
   * 有免费额度可用（只在 `true` 时渲染徽章）：
   * - 聚合：目录静态判据（`free-tier` 类别 / 免密 / 有 `freeModelsHint`，`isFreePool`）；
   * - 渠道：该渠道有免费模型（目录缓存 `free` 且未停用/未失效）且**任一启用账号**
   *   的活跃限流没有封住全部免费模型（`channelAccountFreeQuota` 的 some 投影）；
   * - 目录缓存冷（无已知免费模型）时不附这个键 —— 不猜。
   */
  freeQuota?: boolean
}

/** `providers:creditSummary` 的返回形状：`providerId → 卡片一行`。 */
export interface ProviderCreditSummary {
  lines: Record<string, ProviderCreditLine>
}

/** 渠道 `ChannelCredits`（`summarizeChannelCredits` 的产出）→ 卡片一行。 */
export function providerCreditLine(
  credits: ChannelCredits,
  freeQuota?: boolean,
): ProviderCreditLine {
  return {
    ...(credits.remaining === undefined ? {} : {
      remaining: credits.remaining,
      unit: credits.remainingUnit ?? 'credit',
    }),
    ...(credits.status === undefined ? {} : { status: credits.status }),
    ...(credits.error === undefined ? {} : { error: credits.error }),
    ...(credits.mixedUnits === true ? { mixedUnits: true } : {}),
    ...(credits.unsupported === true ? { unsupported: true } : {}),
    ...(freeQuota === undefined ? {} : { freeQuota }),
  }
}

/**
 * 聚合快照 → 卡片一行。无快照 = 空行（UI 显示「未查询」，不是 0）；
 * `unlimited` 折成 `available`（上游明说没有上限，不是一个数）；失败带原因。
 * `unit` 原样保留（USD/CNY），绝不折成积分。
 */
export function aggregateCreditLine(
  snapshot: AggregateCreditSnapshot | undefined,
  freeQuota?: boolean,
): ProviderCreditLine {
  const free = freeQuota === undefined ? {} : { freeQuota }
  if (snapshot === undefined) return { ...free }
  if (snapshot.unlimited) return { status: 'available', ...free }
  return {
    ...(snapshot.remaining === undefined
      ? {}
      : { remaining: snapshot.remaining, unit: snapshot.unit }),
    ...(!snapshot.ok ? { error: snapshot.reason ?? '额度查询失败' } : {}),
    ...free,
  }
}

/**
 * 渠道账号的「免费模型可用」判定（纯函数，供调用方逐账号计算后传进折叠层）。
 *
 * 判据是「模型目录缓存里有免费模型，且该账号的活跃限流没有封住其中全部」：
 * - 目录缓存冷（`freeModelIds` 为空）→ `undefined`（无读数，不附徽章、不猜）；
 * - 有免费模型且限流表为空/没封全 → `true`（some：封一个还有一个就算可用）；
 * - 全部免费模型都被该账号限流封住 → `false`（已知没有，与无读数区分开）。
 */
export function channelAccountFreeQuota(
  freeModelIds: readonly string[],
  rateLimits: Record<string, number> | undefined,
): boolean | undefined {
  if (freeModelIds.length === 0) return undefined
  const limited = new Set(Object.keys(rateLimits ?? {}))
  return freeModelIds.some(modelId => !limited.has(modelId))
}
