/**
 * 全局额度总览的主进程装配：只读聚合，零网络。
 *
 * 数据来源三路，全部是现成的同步读数：
 * - 渠道账号：`accountChannelManager.creditsAll()`（调用方传入，避免本模块反向依赖宿主）；
 * - 聚合条目：store 里的 `aggregateCreditSnapshots`（上次用户手点查询的快照，不重发 GET）；
 * - 用户声明窗口：`Account.declaredQuota`（第五层证据，只展示上限与单位）。
 *
 * 调用方把结果注册成 `credits:overview` handler，经统一 handler 表同时获得 Electron IPC
 * 与无头 `/v1/management/rpc` 两条传输。
 */
import { AccountManager } from '../store/accounts.ts'
import { getChannelDefinition } from './accountChannels/catalogue.ts'
import { AGGREGATE_REGISTRY } from './aggregate/registry.ts'
import { storeManager } from '../store/store.ts'
import {
  aggregateOverviewRow,
  channelOverviewRows,
  overviewWindowsOf,
  type CreditOverviewGroup,
  type CreditOverviewResult,
  type CreditOverviewRow,
} from '../../shared/creditsOverview.ts'
import { isFreePool } from '../../shared/aggregateQuotaView.ts'
import type { ChannelCredits } from '../../shared/channels.ts'

/** 聚合条目里已配置（provider 记录存在）的条目才有资格出现在总览里。 */
function configuredAggregateRows(): CreditOverviewRow[] {
  const rows: CreditOverviewRow[] = []
  for (const entry of AGGREGATE_REGISTRY) {
    const provider = storeManager.getProviderById(entry.id)
    if (provider === undefined || provider.type !== 'aggregate') continue
    const accounts = AccountManager.getByProviderId(entry.id, true)
    const declared = accounts.flatMap(account => account.declaredQuota ?? [])
    const snapshot = storeManager.getAggregateCreditSnapshot(entry.id)
    rows.push(aggregateOverviewRow(
      entry.id,
      entry.name || entry.id,
      provider.enabled !== false,
      accounts.length,
      snapshot,
      overviewWindowsOf(declared),
      isFreePool(entry),
    ))
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name))
}

export function buildCreditsOverview(
  channelCredits: Record<string, ChannelCredits>,
  channelError?: string,
  channelFreeQuota?: Record<string, Record<string, boolean>>,
): CreditOverviewResult {
  const channelRows: CreditOverviewRow[] = []
  for (const id of Object.keys(channelCredits).sort()) {
    const definition = getChannelDefinition(id)
    if (definition === undefined) continue
    channelRows.push(...channelOverviewRows(id, definition.name, channelCredits[id]!, channelFreeQuota?.[id]))
  }

  const groups: CreditOverviewGroup[] = [
    { kind: 'channel', label: '账号渠道', rows: channelRows },
    { kind: 'aggregate', label: '聚合供应商', rows: configuredAggregateRows() },
  ]
  return { groups, ...(channelError === undefined ? {} : { error: channelError }) }
}
