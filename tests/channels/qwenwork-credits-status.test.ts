/**
 * 千问办公积分卡片的口径守卫（2026-12-15 用户报障）。
 *
 * 旧实现把「渠道包查不到积分数」说成「千问办公没有可用的余额查询端点」并以
 * 红字错误展示 —— 用户指出这是错的：千问办公是**积分制**（生成内容、处理
 * 文档、制作 PPT 消耗积分），而且有免费积分可领取。
 *
 * 判据：
 * 1. 不再出现那句错误文案；
 * 2. `credits.balances` 把千问办公报成「积分制 + 额度状态未知」，给账号与
 *    渠道都带说明，且 `balance` 仍是 null（绝不编造 0）；
 * 3. 账号行保留 `enabled`，沿用逐账号状态与渠道状态的既有上报通道。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { summarizeChannelCredits } from '../../src/shared/channels.ts'

const ROOT = process.cwd()
const RPC = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')
const CATALOGUE = readFileSync(
  join(ROOT, 'src', 'main', 'providers', 'accountChannels', 'catalogue.ts'),
  'utf8',
)

function qwenworkBalanceBranch(): string {
  const start = RPC.indexOf('if (req.provider === QWENWORK.id) {', RPC.indexOf('case \'credits.balances\':'))
  assert.ok(start > 0, '找不到 credits.balances 里的千问办公分支')
  const end = RPC.indexOf('if (req.provider === CODEBUDDY.id', start)
  assert.ok(end > start, '找不到千问办公余额分支的结束位置')
  return RPC.slice(start, end)
}

test('千问办公积分卡片不再显示「没有可用的余额查询端点」', () => {
  assert.doesNotMatch(RPC, /千问办公没有可用的余额查询端点/)
  const branch = qwenworkBalanceBranch()
  assert.match(branch, /req\.provider === QWENWORK\.id/)
  assert.doesNotMatch(branch, /error:\s*["']/)
})

test('千问办公按积分制上报未知额度状态，并说明有免费积分', () => {
  const branch = qwenworkBalanceBranch()
  assert.match(branch, /status:\s*'no-endpoint'/, '账号行与渠道级都要用额度状态，不写余额错误')
  assert.match(branch, /balance:\s*null/, '查不到积分数时绝不臆造 0')
  assert.match(branch, /enabled:\s*entry\.enabled/, '停用账号的启用状态要传给面板')
  assert.match(branch, /积分制/)
  assert.match(branch, /免费积分/)
})

test('面板把积分制说明作为「无余额端点」呈现，不计入已用尽，不再渲染成「待确认」', () => {
  const summary = summarizeChannelCredits([
    {
      accountId: 'qwenwork-1',
      nickname: '千问办公',
      enabled: true,
      balance: null,
      status: 'no-endpoint',
      note: '积分制，可领取免费积分；千问办公没有积分数查询接口，请到官方客户端/网页查看',
    },
  ], {
    status: 'no-endpoint',
    note: '千问办公按积分计费，支持领取免费积分；没有积分数查询接口，面板不显示猜测数字。',
  })
  assert.equal(summary.reported, 0)
  assert.equal(summary.remaining, undefined)
  assert.equal(summary.status, 'no-endpoint')
  assert.match(summary.note ?? '', /积分/)
  assert.equal(summary.accounts[0]?.status, 'no-endpoint')
  assert.equal(summary.accounts[0]?.error, undefined)
})

test('渠道目录描述写明积分制与免费积分', () => {
  const marker = "id: 'qwenwork'"
  const start = CATALOGUE.indexOf(marker)
  assert.ok(start > 0)
  const end = CATALOGUE.indexOf('},\n  {', start)
  const entry = CATALOGUE.slice(start, end)
  assert.match(entry, /积分/)
  assert.match(entry, /免费积分/)
  assert.match(entry, /积分/)
})
