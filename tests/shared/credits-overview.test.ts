/**
 * 供应商卡片额度行的折叠规则：单位不换算、快照缺失不是 0、失败不是 0、
 * 免费徽章只在有免费模型且未被全部限流封死时亮。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  aggregateCreditLine,
  channelAccountFreeQuota,
  providerCreditLine,
  type ProviderCreditLine,
} from '../../src/shared/creditsOverview.ts'
import { summarizeChannelCredits } from '../../src/shared/channels.ts'

test('渠道行：启用账号余额之和带口径，token 与 credit 不相加', () => {
  const credits = summarizeChannelCredits([
    { accountId: 'a1', nickname: '积分账号', enabled: true, balance: { total: 100, unit: 'credit' } },
    { accountId: 'a2', nickname: 'Token 账号', enabled: true, balance: { total: 5_000_000, unit: 'token' } },
    { accountId: 'a3', nickname: '失败账号', enabled: true, error: '查询失败' },
  ])
  const line = providerCreditLine(credits)
  // 积分口径优先：remaining 只含积分账号，token 数单列进明细（卡片不显示明细），
  // mixedUnits 提示两种口径并存 —— 绝不把 100 与 500 万相加。
  assert.equal(line.remaining, 100)
  assert.equal(line.unit, 'credit')
  assert.equal(line.mixedUnits, true)
})

test('渠道行：整渠道 token 口径时单位跟随，不顶着积分标签', () => {
  const credits = summarizeChannelCredits([
    { accountId: 'a1', enabled: true, balance: { total: 4_545_965, unit: 'token' } },
  ])
  const line = providerCreditLine(credits)
  assert.equal(line.remaining, 4_545_965)
  assert.equal(line.unit, 'token')
})

test('渠道行：失败与「不支持」分开 —— 前者值得重试，后者是产品事实', () => {
  const failed = providerCreditLine({ reported: 0, accounts: [], error: 'worker down' })
  assert.equal(failed.error, 'worker down')
  assert.equal(failed.remaining, undefined)

  const unsupported = providerCreditLine({ reported: 0, accounts: [], unsupported: true })
  assert.equal(unsupported.unsupported, true)
  assert.equal(unsupported.error, undefined)
  assert.equal(unsupported.remaining, undefined)
})

test('聚合快照：缺失=未查询（空行），unlimited 折成可用，失败带原因，单位原样', () => {
  // 无快照 → 空行：渲染层显示「未查询」，不是 0，也不是编造的读数。
  assert.deepEqual(aggregateCreditLine(undefined), {})

  const unlimited = aggregateCreditLine({
    asOf: '2026-12-25T00:00:00Z', unit: 'USD', unlimited: true, ok: true, accounts: 2, skipped: 0,
  })
  assert.equal(unlimited.status, 'available')
  assert.equal(unlimited.remaining, undefined)

  const failed = aggregateCreditLine({
    asOf: '2026-12-25T00:00:00Z', unit: 'USD', unlimited: false, ok: false,
    reason: 'no_probe', accounts: 0, skipped: 0,
  })
  assert.equal(failed.error, 'no_probe')
  assert.equal(failed.remaining, undefined)

  const ok = aggregateCreditLine({
    asOf: '2026-12-25T00:00:00Z', unit: 'USD', unlimited: false, ok: true,
    remaining: 12, limit: 100, accounts: 2, skipped: 0,
  })
  assert.equal(ok.remaining, 12)
  assert.equal(ok.unit, 'USD') // 聚合口径原样，绝不折成积分
  assert.equal(ok.limit, undefined) // 卡片只显示剩余，上限留给详情页
})

test('freeQuota 只在 true 时透传，缺省不附', () => {
  const withFree: ProviderCreditLine = providerCreditLine({ reported: 1, accounts: [] }, true)
  assert.equal(withFree.freeQuota, true)
  const paid = providerCreditLine({ reported: 1, accounts: [] })
  assert.equal(paid.freeQuota, undefined)
  const aggregate = aggregateCreditLine(undefined, true)
  assert.equal(aggregate.freeQuota, true)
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
