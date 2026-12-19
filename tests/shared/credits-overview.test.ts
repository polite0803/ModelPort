/**
 * 全局额度总览的折叠规则：单位不换算、快照缺失不是 0、声明窗口过滤非法值。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  aggregateOverviewRow,
  channelAccountFreeQuota,
  channelOverviewRows,
  overviewWindowsOf,
} from '../../src/shared/creditsOverview.ts'

test('渠道行：逐账号保留原单位，不把 token 与 credit 相加', () => {
  const rows = channelOverviewRows('opencode', 'OpenCode', {
    reported: 2,
    remaining: 100,
    mixedUnits: true,
    accounts: [
      { accountId: 'a1', nickname: '积分账号', remaining: 100, unit: 'credit', enabled: true },
      { accountId: 'a2', nickname: 'Token 账号', remaining: 5_000_000, unit: 'token', enabled: false },
      { accountId: 'a3', nickname: '失败账号', error: '查询失败' },
    ],
  })
  assert.deepEqual(rows.map(row => [row.unit, row.remaining]), [
    ['credit', 100],
    ['token', 5_000_000],
    [undefined, undefined],
  ])
  assert.equal(rows[1]!.enabled, false)
  assert.equal(rows[2]!.error, '查询失败')
})

test('渠道无账号时仍给一行，错误如实带出', () => {
  const [row] = channelOverviewRows('x', 'X', { reported: 0, accounts: [], error: 'worker down' })
  assert.equal(row?.error, 'worker down')
  assert.equal(row?.remaining, undefined)
})

test('聚合快照：缺失=未查询，unlimited/失败/数字三种状态不能混', () => {
  const missing = aggregateOverviewRow('a', 'A', true, 2, undefined)
  assert.equal(missing.status, 'no-record')
  assert.equal(missing.remaining, undefined)

  const unlimited = aggregateOverviewRow('a', 'A', true, 2, {
    asOf: '2026-12-19T00:00:00Z', unit: 'credit', unlimited: true, ok: true, accounts: 2, skipped: 0,
  })
  assert.equal(unlimited.status, 'available')
  assert.equal(unlimited.remaining, undefined)

  const failed = aggregateOverviewRow('a', 'A', true, 2, {
    asOf: '2026-12-19T00:00:00Z', unit: 'credit', unlimited: false, ok: false,
    reason: 'no_probe', accounts: 0, skipped: 0,
  })
  assert.equal(failed.error, 'no_probe')
  assert.equal(failed.remaining, undefined)

  const ok = aggregateOverviewRow('a', 'A', true, 2, {
    asOf: '2026-12-19T00:00:00Z', unit: 'credit', unlimited: false, ok: true,
    remaining: 12, limit: 100, accounts: 2, skipped: 0,
  })
  assert.equal(ok.remaining, 12)
  assert.equal(ok.limit, 100)
})

test('声明窗口：非法上限与未知单位被丢弃，合法值原样保留', () => {
  const rows = overviewWindowsOf([
    { window: 'fiveHour', unit: 'requests', limit: 100 },
    { window: 'day', unit: 'tokens', limit: 0 },
    { window: 'week', unit: 'requests', limit: 1.5 },
    { window: 'month', unit: 'cny' as never, limit: 10 },
  ])
  assert.deepEqual(rows, [{ window: 'fiveHour', unit: 'requests', limit: 100 }])
})

test('渠道行：provider 恒为渠道名，昵称不再盖住归属', () => {
  const rows = channelOverviewRows('mimo', '小米 MiMo', {
    reported: 2,
    accounts: [
      { accountId: 'a1', nickname: '我的账号', remaining: 100, unit: 'credit', enabled: true },
      { accountId: 'a2', remaining: 50, unit: 'credit', enabled: true },
    ],
  })
  // 带昵称：name 是昵称，provider 是渠道名 —— 渲染层据此把渠道名显示成副标
  assert.equal(rows[0]!.name, '我的账号')
  assert.equal(rows[0]!.provider, '小米 MiMo')
  // 无昵称：name 回落渠道名，provider 与 name 相同（渲染层因相等而隐藏）
  assert.equal(rows[1]!.name, '小米 MiMo')
  assert.equal(rows[1]!.provider, '小米 MiMo')
})

test('聚合行：freeQuota 透传，缺省不附；isFreePool 的静态判据接进总览', () => {
  const withFree = aggregateOverviewRow('g1', 'G1', true, 1, undefined, undefined, true)
  assert.equal(withFree.freeQuota, true)
  const paid = aggregateOverviewRow('g2', 'G2', true, 1, undefined)
  assert.equal(paid.freeQuota, undefined)
})

test('渠道账号免费模型判定：有免费模型且未被全限流才算可用', () => {
  // 渠道无免费模型（或目录缓存冷）→ 无读数，不附徽章（限流表有没有都无所谓）
  assert.equal(channelAccountFreeQuota([], { m1: 1 }), undefined)
  assert.equal(channelAccountFreeQuota([], undefined), undefined)
  // 有免费模型、账号无限流 → 可用
  assert.equal(channelAccountFreeQuota(['m1', 'm2'], undefined), true)
  assert.equal(channelAccountFreeQuota(['m1', 'm2'], {}), true)
  // 免费模型被限流表封住其中部分（m1 封、m2 放）→ 仍可用（some 即可）
  assert.equal(channelAccountFreeQuota(['m1', 'm2'], { m1: Date.now() + 60_000 }), true)
  // 全部免费模型都被该账号限流封住 → 已知没有（false，区别于 undefined）
  assert.equal(channelAccountFreeQuota(['m1', 'm2'], { m1: 1, m2: 2 }), false)
})

test('渠道行：freeQuota 逐账号透传，不在表里的账号不挂', () => {
  const rows = channelOverviewRows('mimo', '小米 MiMo', {
    reported: 2,
    accounts: [
      { accountId: 'a1', nickname: '有免费', remaining: 100, unit: 'credit', enabled: true },
      { accountId: 'a2', nickname: '全限流', remaining: 0, unit: 'credit', enabled: true },
      { accountId: 'a3', nickname: '无读数', remaining: 10, unit: 'credit', enabled: true },
    ],
  }, { a1: true, a2: false })
  assert.equal(rows[0]!.freeQuota, true)   // 可用 → 徽章
  assert.equal(rows[1]!.freeQuota, false)  // 已知全限流 → 不渲染但语义保留
  assert.equal(rows[2]!.freeQuota, undefined) // 不在表里 → 不挂
  // 不传 freeQuotaByAccount 时一律不挂
  const plain = channelOverviewRows('mimo', '小米 MiMo', {
    reported: 1,
    accounts: [{ accountId: 'a1', remaining: 100, unit: 'credit', enabled: true }],
  })
  assert.equal(plain[0]!.freeQuota, undefined)
})
