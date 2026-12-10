/**
 * Loomy 工作区域协议（2026-12-10 抓包修正）。
 *
 * 事故形态：官方 Loomy 2.0 客户端显示积分 **0**，而 ModelPort 账号渠道显示
 * **5000**。原因是两边读的是两套账：
 * - 官方 2.0：`GET https://loomy.xunfei.cn/api/workspace/auth/points-summary`
 *   （Bearer session，响应 `{"success":true,"data":{…}}`）
 * - 我们：`GET https://loomyad.xunfei.cn/api/v1/points/records`
 *   （`{"code":"000000","data":{…}}`，仍回注册奖励 5000）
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
  readLoomyWorkspaceCredit,
} from '../../vendor/channel-pack/src/loomy.ts'

const ROOT = process.cwd()

/** 抓包原文（官方 2.0，2026-12-10 23:08:05）。 */
const OFFICIAL_SAMPLE = {
  success: true,
  data: {
    alreadyProcessed: true,
    currentBalance: 0,
    permanentBalance: 0,
    dailyBalance: 0,
    dailyQuota: 0,
    dailyConsumed: 0,
    dailyCycleDate: '2026-12-10',
    registerReward: 0,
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

test('官方 0 分就是 0，不是「读不到」', () => {
  assert.deepEqual(readLoomyWorkspaceCredit(OFFICIAL_SAMPLE.data), {
    permanent: 0,
    daily: 0,
    total: 0,
    dailyQuota: 0,
    dailyConsumed: 0,
    dailyCycleDate: '2026-12-10',
  })
})

test('有余额时两个池分开读，总分取 currentBalance', () => {
  assert.deepEqual(
    readLoomyWorkspaceCredit({ permanentBalance: 15000, dailyBalance: 4992, currentBalance: 19992, dailyQuota: 5000 }),
    { permanent: 15000, daily: 4992, total: 19992, dailyQuota: 5000, dailyConsumed: undefined, dailyCycleDate: undefined },
  )
})

test('总分缺失时用两池之和；两池都缺返回 null（不编造 0）', () => {
  assert.equal(readLoomyWorkspaceCredit({ permanentBalance: 10, dailyBalance: 5 })?.total, 15)
  assert.equal(readLoomyWorkspaceCredit({ dailyBalance: 5 }), null)
  assert.equal(readLoomyWorkspaceCredit(null), null)
  assert.equal(readLoomyWorkspaceCredit([]), null)
})

test('工作区域用 Bearer、业务域用 token，两者都带官方身份头', () => {
  const workspace = loomyWorkspaceHeaders('abc')
  assert.equal(workspace.Authorization, 'Bearer abc')
  assert.equal(workspace.token, undefined, '工作区域不认小写 token')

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
  assert.match(identity['User-Agent']!, /Loomy\/2\.3\.1 /)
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
