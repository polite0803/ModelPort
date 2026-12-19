/**
 * pool 作用域的池内派发顺序：纯函数`applyPoolDispatch`与路由字段归一化。
 *
 * 判据不是「策略被写进配置」，而是候选数组被重排后仍满足不变量：
 * 数量不变、同模型账号簇相邻且保持原打分顺序、读数缺失不受惩罚、同分稳定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { applyPoolDispatch } from '../../src/main/proxy/autoRouting.ts'
import type { RankCandidate } from '../../src/main/proxy/autoRouting.ts'
import { normalizeModelRoutes } from '../../src/main/store/modelRoutes.ts'

function candidate(
  providerId: string,
  displayName: string,
  accountId: string,
  extra: Partial<RankCandidate> = {}
): RankCandidate {
  return {
    providerId,
    providerName: providerId,
    displayName,
    actualModelId: displayName,
    accountId,
    ...extra,
  }
}

const names = (rows: readonly RankCandidate[]) =>
  rows.map(row => `${row.displayName}/${row.accountId}`)

test('order（含缺省）原样返回同一数组引用', () => {
  const rows = [candidate('a', 'Alpha', '1'), candidate('b', 'Beta', '1')]
  assert.equal(applyPoolDispatch(rows, undefined), rows)
  assert.equal(applyPoolDispatch(rows, 'order'), rows)
})

test('least-used：按模型簇内最大派发次数排序，簇内账号保持原顺序', () => {
  const rows = [
    candidate('a', 'Alpha', '1', { dispatchCount: 8 }),
    candidate('b', 'Beta', '1', { dispatchCount: 3 }),
    candidate('a', 'Alpha', '2', { dispatchCount: 1 }),
    candidate('c', 'Gamma', '1', { dispatchCount: 5 }),
  ]
  const result = applyPoolDispatch(rows, 'least-used')
  assert.deepEqual(names(result), [
    'Beta/1', // 3，最冷
    'Gamma/1', // 5
    'Alpha/1', 'Alpha/2', // 8 最大，Alpha 簇整体退后；簇内仍按原打分
  ])
  assert.equal(result.length, rows.length)
})

test('pacing：按日限额占用率高的模型排后，缺日限额按 0 计', () => {
  const rows = [
    candidate('a', 'Alpha', '1', { dailyLimit: 100, todayUsed: 90 }),
    candidate('b', 'Beta', '1', { dailyLimit: 100, todayUsed: 10 }),
    candidate('c', 'Gamma', '1'), // 无读数，最冷
    candidate('a', 'Alpha', '2', { dailyLimit: 100, todayUsed: 20 }),
  ]
  const result = applyPoolDispatch(rows, 'pacing')
  assert.deepEqual(names(result), [
    'Gamma/1', 'Beta/1', 'Alpha/1', 'Alpha/2',
  ])
})

test('同分稳定：按首次出现次序，不抖动', () => {
  const rows = [
    candidate('a', 'Alpha', '1', { dispatchCount: 2 }),
    candidate('b', 'Beta', '1', { dispatchCount: 2 }),
    candidate('c', 'Gamma', '1', { dispatchCount: 2 }),
  ]
  assert.deepEqual(names(applyPoolDispatch(rows, 'least-used')), [
    'Alpha/1', 'Beta/1', 'Gamma/1',
  ])
})

test('归一化：合法值落键；怪值与缺省按没配，写侧拒绝怪值', () => {
  const normalized = normalizeModelRoutes({
    good: { modelScope: 'pool', poolDispatch: 'pacing' },
    bad: { modelScope: 'pool', poolDispatch: 'nonsense' },
    absent: { modelScope: 'pool' },
  })
  assert.equal(normalized.good?.poolDispatch, 'pacing')
  assert.equal(normalized.bad?.poolDispatch, undefined)
  assert.equal(normalized.absent?.poolDispatch, undefined)
})
