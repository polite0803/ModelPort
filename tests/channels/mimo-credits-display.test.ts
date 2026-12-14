/**
 * 小米账号渠道积分读数口径守卫（2026-12-15 用户报障）。
 *
 * 小米官方 Token Plan 按积分计费，但账号渠道的 `passToken` 会话里只有
 * `GET /api/user/usage` 给的「额度剩余百分比」。旧实现把 percent 包成
 * `unit:'credit'` 的 balance，面板于是把它汇总成「剩余积分 85.5」——
 * 数字是真的，口径是假的。
 *
 * 用户明确要求不能停显积分/额度，故修复方向是：
 * 1. 百分比仍照常展示，但走独立的 `remainingPercent` 通道与 `%` 单位；
 * 2. 文案说明小米是积分制，精确积分到 Token Plan 控制台查看；
 * 3. 凭据失败仍是 `balance:null` + 原因，绝不编造 0；
 * 4. 目录描述与 worker 分支保持一致。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const RPC = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')
const CATALOGUE = readFileSync(
  join(ROOT, 'src', 'main', 'providers', 'accountChannels', 'catalogue.ts'),
  'utf8',
)
const UI = readFileSync(join(ROOT, 'src', 'renderer', 'src', 'pages', 'Channels.tsx'), 'utf8')

function mimoBalanceBranch(): string {
  const start = RPC.indexOf('if (req.provider === MIMO.id) {', RPC.indexOf("case 'credits.balances':"))
  assert.ok(start > 0, '找不到 credits.balances 里的小米分支')
  const end = RPC.indexOf('if (req.provider === DOUBAO.id)', start)
  assert.ok(end > start, '找不到小米余额分支的结束位置')
  return RPC.slice(start, end)
}

test('小米 /api/user/usage 的百分比不再标成 credit 余额', () => {
  const branch = mimoBalanceBranch()
  assert.match(branch, /remainingPercent:\s*percent/)
  assert.doesNotMatch(branch, /total:\s*percent/)
  assert.doesNotMatch(branch, /total:\s*percent[\s\S]*?unit:\s*['"]credit['"]/)
  assert.match(branch, /balance:\s*null/)
})

test('小米分支保留额度读数并说明积分制与精确积分入口', () => {
  const branch = mimoBalanceBranch()
  assert.match(branch, /积分/)
  assert.match(branch, /百分比/)
  assert.match(branch, /Token Plan/)
  assert.match(branch, /status:\s*percent === undefined \? 'unknown'/)
  assert.match(branch, /error:\s*percent === undefined \? '额度读取失败'/)
})

test('面板把百分比当独立口径显示，不顶着剩余积分表头', () => {
  assert.match(UI, /statCreditsPercent/)
  assert.match(UI, /remainingUnit === 'percent'/)
  assert.match(UI, /account\.unit === 'percent'/)
  assert.match(UI, /%/)
})

test('渠道目录写明小米按积分计费且只能读到百分比', () => {
  const start = CATALOGUE.indexOf("id: 'mimo'")
  assert.ok(start > 0)
  const end = CATALOGUE.indexOf('},\n  {', start)
  const entry = CATALOGUE.slice(start, end)
  assert.match(entry, /积分/)
  assert.match(entry, /百分比/)
  assert.match(entry, /Token Plan/)
})
