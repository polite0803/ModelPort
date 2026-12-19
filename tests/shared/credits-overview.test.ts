/**
 * 全局额度总览的折叠规则：单位不换算、快照缺失不是 0、声明窗口过滤非法值。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  aggregateOverviewRow,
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
