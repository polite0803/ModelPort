/**
 * 渠道额度归并的口径测试（`summarizeChannelCredits`，2026-11-11 华为云码道）。
 *
 * 面板表头写的是「剩余积分」，而同一渠道里可能既有积分账号又有 token 配额账号
 * （实测 4428.19 与 4,545,965 并存）。原实现把所有账号的 `balance.total` 无脑相加，
 * 得到 4,550,393.19 这个「既不是积分也不是 token」的数 —— 两个计数域差三个数量级，
 * 相加没有任何含义，却顶着「剩余积分」的标签显示，是最容易被误读的一种错。
 *
 * 契约：
 * 1. 积分桶优先作为渠道总额；整渠道只有 token 时改报 token 并带 `remainingUnit`；
 * 2. 两桶都有 → `mixedUnits: true`，界面必须说明「不折算、不相加，分行显示」；
 * 3. 停用账号不进任何桶，但读数仍在明细行里（启停要看得见变化，2026-10-30）；
 * 4. 查询失败的行只带 `error`，不计入 `reported`（「拿不到」≠「为 0」）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { summarizeChannelCredits } from '../../src/shared/channels.ts'

const creditRow = {
  accountId: 'codearts-626463a1',
  nickname: 'hw086287662933786',
  balance: { total: 4428.19 },
}
const tokenRow = {
  accountId: 'codearts-8900729b',
  nickname: 'GT-weixin_51024015',
  balance: { total: 4545965, unit: 'token' },
}

test('积分与 token 并存：总额只含积分，另一桶留在明细行并标记混计', () => {
  const summary = summarizeChannelCredits([creditRow, tokenRow])
  assert.equal(summary.reported, 2, '两个账号都真的拿到了读数')
  assert.equal(summary.remaining, 4428.19, '绝不把 4545965 加进积分总额')
  assert.equal(summary.remainingUnit, undefined, '表头仍是「剩余积分」')
  assert.equal(summary.mixedUnits, true, '界面要说明另一桶去哪了')
  assert.deepEqual(
    summary.accounts.map(account => [account.nickname, account.remaining, account.unit]),
    [
      ['hw086287662933786', 4428.19, 'credit'],
      ['GT-weixin_51024015', 4545965, 'token'],
    ],
  )
})

test('整渠道只有 token 账号：总额改报 token 并带单位', () => {
  const summary = summarizeChannelCredits([tokenRow])
  assert.equal(summary.remaining, 4545965)
  assert.equal(summary.remainingUnit, 'token')
  assert.equal(summary.mixedUnits, undefined, '只有一个口径时不需要解释混计')
})

test('停用的 token 账号不进桶，但读数照常列出', () => {
  const summary = summarizeChannelCredits([
    creditRow,
    { ...tokenRow, enabled: false },
  ])
  assert.equal(summary.remaining, 4428.19)
  assert.equal(summary.mixedUnits, undefined, '停用账号没参与总额，不该谎称混计')
  assert.equal(summary.reported, 2, '有读数就是 2/2，与启停无关')
  assert.equal(summary.accounts[1].enabled, false)
  assert.equal(summary.accounts[1].unit, 'token')
})

test('全部停用：不出总额（显示为空），而不是 0', () => {
  const summary = summarizeChannelCredits([
    { ...creditRow, enabled: false },
    { ...tokenRow, enabled: false },
  ])
  assert.equal(summary.remaining, undefined, '0 会被读成「积分用光了」')
  assert.equal(summary.reported, 2)
})

test('查询失败的行不计读数、保留原因；没有数字余额时才落额度状态', () => {
  const summary = summarizeChannelCredits(
    [
      creditRow,
      { accountId: 'codearts-x', nickname: '坏的', balance: null, error: '账户信息查询失败：HTTP 401' },
      { accountId: 'comate-y', nickname: '只有状态', balance: null, status: 'available', lastAt: 1_700_000_000_000 },
    ],
    { status: 'available', note: '按小时重置' },
  )
  assert.equal(summary.reported, 1, '只有真给出数字的账号算读数')
  assert.equal(summary.remaining, 4428.19)
  assert.equal(summary.accounts[1].error, '账户信息查询失败：HTTP 401')
  assert.equal(summary.accounts[1].unit, undefined, '没有读数就不标口径')
  assert.equal(summary.accounts[2].status, 'available')
  assert.equal(summary.accounts[2].lastAt, 1_700_000_000_000)
  assert.equal(summary.status, 'available', '渠道级状态要一路带到界面')
  assert.equal(summary.note, '按小时重置')
})

test('旧 worker 不带 unit 时按积分处理（向后兼容）', () => {
  const summary = summarizeChannelCredits([creditRow, { ...creditRow, accountId: 'other' }])
  assert.equal(summary.remaining, 8856.38, '同口径才允许相加')
  assert.equal(summary.mixedUnits, undefined)
})

const percentRow = {
  accountId: 'mimo-1',
  nickname: '小米',
  balance: null,
  remainingPercent: 85.5,
  note: '小米按积分计费；这是额度剩余百分比，不是积分数量',
}

test('小米额度百分比单独显示，绝不汇总成剩余积分', () => {
  const summary = summarizeChannelCredits([percentRow, creditRow])
  assert.equal(summary.reported, 2)
  assert.equal(summary.remaining, 4428.19, '百分比不能进积分总额')
  assert.equal(summary.remainingUnit, undefined, '仍有真实积分时表头不该变成百分比')
  assert.equal(summary.mixedUnits, true, '两种口径并存时必须说明不折算')
  assert.equal(summary.accounts[0].unit, 'percent')
  assert.equal(summary.accounts[0].remaining, 85.5)
  assert.match(summary.accounts[0].note ?? '', /积分/)
})

test('整渠道只有百分比：表头改口径，数字不冒充积分', () => {
  const summary = summarizeChannelCredits([percentRow])
  assert.equal(summary.remaining, 85.5)
  assert.equal(summary.remainingUnit, 'percent')
  assert.equal(summary.mixedUnits, undefined)
})

test('越界百分比不进读数；缺省百分比行仍按余额口径兼容', () => {
  const summary = summarizeChannelCredits([
    { ...percentRow, remainingPercent: 101 },
    { ...percentRow, accountId: 'mimo-2', balance: { total: 12 }, remainingPercent: undefined },
  ])
  assert.equal(summary.reported, 1)
  assert.equal(summary.remaining, 12)
  assert.equal(summary.accounts[0].remaining, undefined)
  assert.equal(summary.accounts[0].unit, undefined)
})

test('两个小米账号的百分比取最小值，不相加成 200%', () => {
  const summary = summarizeChannelCredits([
    percentRow,
    { ...percentRow, accountId: 'mimo-2', remainingPercent: 35 },
  ])
  assert.equal(summary.remaining, 35)
  assert.equal(summary.remainingUnit, 'percent')
})

test('文心快码人民币额度单列，绝不折算或相加进积分', () => {
  const cnyRow = {
    accountId: 'comate-1',
    nickname: 'polite0803',
    balance: { total: 1270.84, unit: 'cny' },
  }
  const onlyCny = summarizeChannelCredits([cnyRow])
  assert.equal(onlyCny.remaining, 1270.84)
  assert.equal(onlyCny.remainingUnit, 'cny')
  assert.equal(onlyCny.accounts[0].unit, 'cny')

  // 积分与人民币并存：总额只含积分，cny 留在明细行，标记混计。
  const mixed = summarizeChannelCredits([cnyRow, creditRow])
  assert.equal(mixed.remaining, 4428.19)
  assert.equal(mixed.mixedUnits, true)
  assert.equal(mixed.accounts.find(a => a.accountId === 'comate-1')?.unit, 'cny')
})
