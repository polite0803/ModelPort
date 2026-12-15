/**
 * Loomy 工作区域协议（2026-12-15 字段名更正）。
 *
 * ## 为什么重写这个测试
 *
 * 上一版测试用**臆造的字段名**（`permanentBalance` / `dailyBalance` /
 * `currentBalance` / `dailyQuota` / `dailyConsumed` / `alreadyProcessed`）
 * 造样本，把一个**真缺陷**锁死了：这些字段名在官方 2.0.0 客户端源码里
 * **全仓 0 命中**（官方读的是 `permanent` / `daily`）。于是
 * `readLoomyWorkspaceCredit` 永远读不到 → `?? 0` 把「读不到」写成 **0** →
 * 面板永远显示「剩余积分 0」，且选号器把有永久积分的号判成 `none` 档
 * **直接从候选里剔除**。
 *
 * 本版改用**真实响应形状**（2026-12-15 活体抓包）：
 * ```
 * GET https://loomy.xunfei.cn/api/workspace/auth/points-summary
 * {"success":true,"data":{"permanent":0,"daily":0,
 *  "dailyCheckIn":{"status":"available","amount":5000,
 *                  "businessDate":"2026-12-15","resetsAt":"2026-12-15T16:00:00.000Z"}}}
 * ```
 *
 * 判据放在零导入的 `loomy.ts`，可直接 import 真实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  LOOMY_CLIENT_VERSION,
  LOOMY_WORKSPACE_BASE,
  loomyBusinessHeaders,
  loomyChatHeaders,
  loomyIdentityHeaders,
  loomyUserAgent,
  loomyWorkspaceHeaders,
  parseLoomyEnvelope,
  parseLoomyWorkspaceEnvelope,
  readLoomyDailyCheckIn,
  readLoomyWorkspaceCredit,
} from '../../vendor/channel-pack/src/loomy.ts'

const ROOT = process.cwd()

/** 活体抓包原文（官方 2.0.0，2026-12-15）。 */
const OFFICIAL_SAMPLE = {
  success: true,
  data: {
    permanent: 0,
    daily: 0,
    dailyCheckIn: {
      status: 'available',
      amount: 5000,
      businessDate: '2026-12-15',
      resetsAt: '2026-12-15T16:00:00.000Z',
    },
  },
}

test('工作区域成功信封没有 code，必须按 success 判', () => {
  const parsed = parseLoomyWorkspaceEnvelope<Record<string, unknown>>(OFFICIAL_SAMPLE)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.code, '000000')
  assert.deepEqual(parsed.data, OFFICIAL_SAMPLE.data)
})

test('回归：旧信封解析器会把工作区域的每一次成功都判成失败', () => {
  // 这就是不能沿用 parseLoomyEnvelope 的原因：成功响应里没有 `code`。
  const legacy = parseLoomyEnvelope<Record<string, unknown>>(OFFICIAL_SAMPLE)
  assert.equal(legacy.ok, false)
  assert.match(legacy.message, /缺少 code/)
})

test('工作区域失败信封的文案在 error，不在 desc', () => {
  const parsed = parseLoomyWorkspaceEnvelope({
    success: false,
    code: '100002',
    error: '会话已失效',
  })
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, '100002')
  assert.equal(parsed.message, '会话已失效')
})

test('官方 0 分就是 0，但签到态要能读出来（今日 5000 可领取未领）', () => {
  assert.deepEqual(readLoomyWorkspaceCredit(OFFICIAL_SAMPLE.data), {
    permanent: 0,
    daily: 0,
    total: 0,
    dailyCheckInStatus: 'available',
    dailyQuota: 5000,
    dailyCycleDate: '2026-12-15',
    dailyResetsAt: '2026-12-15T16:00:00.000Z',
  })
})

test('有余额时两个池分开读，总分 = permanent + daily（服务端不返回总分）', () => {
  assert.deepEqual(
    readLoomyWorkspaceCredit({ permanent: 15000, daily: 4992 }),
    { permanent: 15000, daily: 4992, total: 19992 },
  )
})

test('两池都缺返回 null（不编造 0）', () => {
  assert.equal(readLoomyWorkspaceCredit({ permanent: 10, daily: 5 })?.total, 15)
  assert.equal(readLoomyWorkspaceCredit({ daily: 5 }), null)
  assert.equal(readLoomyWorkspaceCredit(null), null)
  assert.equal(readLoomyWorkspaceCredit([]), null)
})

test('回归：臆造的旧字段名（permanentBalance / currentBalance）读不到', () => {
  // 这些字段名在官方 2.0.0 源码里不存在（官方读 permanent / daily）。
  // 若实现又改回读它们，本用例必须失败。
  assert.equal(readLoomyWorkspaceCredit({ permanentBalance: 15000, currentBalance: 19992 }), null)
})

test('dailyCheckIn 四个字段缺一即视为无有效签到态（与官方判据一致）', () => {
  assert.equal(readLoomyDailyCheckIn(OFFICIAL_SAMPLE.data.dailyCheckIn)?.status, 'available')
  assert.equal(readLoomyDailyCheckIn({ ...OFFICIAL_SAMPLE.data.dailyCheckIn, status: 'weird' }), null)
  assert.equal(readLoomyDailyCheckIn({ ...OFFICIAL_SAMPLE.data.dailyCheckIn, amount: -1 }), null)
  assert.equal(readLoomyDailyCheckIn({ ...OFFICIAL_SAMPLE.data.dailyCheckIn, amount: 1.5 }), null)
  assert.equal(readLoomyDailyCheckIn({ ...OFFICIAL_SAMPLE.data.dailyCheckIn, businessDate: '2026/12/15' }), null)
  assert.equal(readLoomyDailyCheckIn({ ...OFFICIAL_SAMPLE.data.dailyCheckIn, resetsAt: 'not-a-date' }), null)
  assert.equal(readLoomyDailyCheckIn(undefined), null)
})

test('工作区域与业务域的鉴权头：工作区域两个都发，业务域只发 token', () => {
  const workspace = loomyWorkspaceHeaders('abc')
  // 官方 2.0.0 的工作区取数走 `headers.set('token', account.session)`（小写 token）。
  assert.equal(workspace.token, 'abc')
  assert.equal(workspace.Authorization, 'Bearer abc')

  const business = loomyBusinessHeaders('abc')
  assert.equal(business.token, 'abc')
  assert.equal(business.Authorization, undefined, '业务域带 Bearer 会被判「缺少 token」')

  for (const headers of [workspace, business, loomyChatHeaders('abc')]) {
    assert.equal(headers['x-loomy-client'], `loomy-desktop/${LOOMY_CLIENT_VERSION}`)
    assert.match(headers['User-Agent']!, /Loomy\/2\.0\.0 Chrome\/144\.0\.7559\.236 Electron\/40\.8\.2/)
    assert.match(headers['User-Agent']!, /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\)/)
  }
})

test('UA 与 x-loomy-client 的版本永远是同一段', () => {
  const identity = loomyIdentityHeaders('2.3.1')
  assert.match(identity['User-Agent']!, /Loomy\/2.3\.1 /)
  assert.equal(identity['x-loomy-client'], 'loomy-desktop/2.3.1')

  const previous = process.env.MODELPORT_LOOMY_VERSION
  process.env.MODELPORT_LOOMY_VERSION = '2.5.0'
  try {
    assert.match(loomyUserAgent(), /Loomy\/2\.5\.0 /)
    // 非法值不生效，回落到默认版本。
    process.env.MODELPORT_LOOMY_VERSION = 'not-a-version'
    assert.match(loomyUserAgent(), /Loomy\/2\.0\.0 /)
  } finally {
    if (previous === undefined) delete process.env.MODELPORT_LOOMY_VERSION
    else process.env.MODELPORT_LOOMY_VERSION = previous
  }
})

test('余额链路真的切到工作区域：不再用 loomyad 的 points/records', () => {
  const source = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'loomy-credits.ts'),
    'utf8',
  )
  assert.match(source, /'\/auth\/points-summary'/)
  assert.match(source, /fetcher,\s*'workspace'/)
  assert.doesNotMatch(
    source,
    /'\/points\/records\?pageNo=1&pageSize=1&recordType=all'/,
    '余额又读回旧账本（会显示官方已不存在的 5000）',
  )
  assert.equal(LOOMY_WORKSPACE_BASE, 'https://loomy.xunfei.cn/api/workspace')
})

test('签到端点必须是工作区的 points/daily-check-in（业务域 first-login 已 404）', () => {
  const source = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'loomy-credits.ts'),
    'utf8',
  )
  assert.match(source, /'\/points\/daily-check-in'/)
  assert.doesNotMatch(source, /'\/points\/first-login'/)
  // 写端点必须走工作区域作用域。
  assert.match(source, /businessDate: detail\.dailyCycleDate/)
})

test('选号分档的字段名与上游一致（permanent / daily，不是 permanentBalance / dailyBalance）', () => {
  const rank = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'loomy-balance-rank.ts'),
    'utf8',
  )
  assert.match(rank, /balance\.daily/)
  assert.match(rank, /balance\.permanent/)
  assert.doesNotMatch(rank, /balance\.dailyBalance/)
  assert.doesNotMatch(rank, /balance\.permanentBalance/)
})
