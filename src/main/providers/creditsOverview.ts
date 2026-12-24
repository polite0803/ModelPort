/**
 * 供应商卡片额度行的主进程装配：只读、零轮询。
 *
 * 数据来源两路：
 * - 渠道账号（`type: 'account'`）：`usage.badge` 的宿主 TTL 缓存读数（缓存冷才逐账号
 *   顺序打上游，10 分钟 TTL / 整批失败 15 秒），进页一次调用即画完整张表；
 * - 聚合条目（`type: 'aggregate'`）：store 里的 `aggregateCreditSnapshots`（上次
 *   用户手点查询的快照，这里绝不重发 GET —— 「一次点击 = 每个 key 一次 GET」）。
 *
 * 内置 / 自定义 Key 供应商没有「余额」概念，不进返回表 —— 卡片不显示这一行，
 * 而不是显示一个编造的 0。
 */
import { getChannelDefinition } from './accountChannels/catalogue.ts'
import { AGGREGATE_REGISTRY } from './aggregate/registry.ts'
import { storeManager } from '../store/store.ts'
import { bareChannelModelId } from './accountChannels/modelCatalog.ts'
import {
  aggregateCreditLine,
  channelAccountFreeQuota,
  providerCreditLine,
  type ProviderCreditLine,
} from '../../shared/creditsOverview.ts'
import { isFreePool } from '../../shared/aggregateQuotaView.ts'
import type { ChannelAccountView, ChannelCredits } from '../../shared/channels.ts'

export interface ProviderCreditSummaryInput {
  /** 渠道 id → `usage.badge` 折出的余额行（调用方经 worker RPC 取得）。 */
  readonly channelCredits: Readonly<Record<string, ChannelCredits>>
  /** 渠道 id → 免费徽章判定结果（调用方已用模型目录 × 活跃限流算好，只有 `true` 才有键）。 */
  readonly freeQuotaByChannel: Readonly<Record<string, boolean>>
}

/**
 * 渠道账号视图的限流键归一成裸模型名（包上报可能带 `<channel>/` 前缀），与目录的
 * 裸 `freeModelIds` 同命名空间，否则查不到、徽章会误报「可用」。
 */
export function normalizedRateLimits(
  channelId: string,
  account: ChannelAccountView,
): Record<string, number> | undefined {
  if (account.rateLimits === undefined) return undefined
  return Object.fromEntries(
    Object.entries(account.rateLimits).map(([modelId, at]) => [bareChannelModelId(channelId, modelId), at]),
  )
}

/**
 * 渠道的免费徽章：任一启用账号的活跃限流没有封住全部免费模型即可用。
 * 目录缓存冷（无已知免费模型）→ `undefined`（无读数，不猜）；已知全限流
 * 与无读数在渲染上等价（都不出徽章），这里统一返回 `undefined`，不再区分。
 */
export function channelFreeQuotaOf(
  channelId: string,
  freeModels: readonly string[],
  accounts: readonly ChannelAccountView[],
): boolean | undefined {
  if (freeModels.length === 0) return undefined
  return accounts.some(account =>
    channelAccountFreeQuota(freeModels, normalizedRateLimits(channelId, account)) === true)
    ? true
    : undefined
}

/** 把两路来源折成 `providers:creditSummary` 的 `lines` 表。纯装配，不做任何 IO。 */
export function assembleProviderCreditLines(
  input: ProviderCreditSummaryInput,
): Record<string, ProviderCreditLine> {
  const lines: Record<string, ProviderCreditLine> = {}

  // 渠道（`type: 'account'`）：余额行已折好，免费徽章按渠道级判定挂上。
  for (const [channelId, credits] of Object.entries(input.channelCredits)) {
    if (getChannelDefinition(channelId) === undefined) continue
    lines[channelId] = providerCreditLine(credits, input.freeQuotaByChannel[channelId])
  }

  // 聚合（`type: 'aggregate'`）：只读上次手点快照 + 目录静态判据（`isFreePool`）。
  for (const entry of AGGREGATE_REGISTRY) {
    const provider = storeManager.getProviderById(entry.id)
    if (provider === undefined || provider.type !== 'aggregate') continue
    lines[entry.id] = aggregateCreditLine(
      storeManager.getAggregateCreditSnapshot(entry.id),
      isFreePool(entry),
    )
  }
  return lines
}
