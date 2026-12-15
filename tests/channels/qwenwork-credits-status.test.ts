/**
 * 千问办公积分卡片的口径守卫（2026-12-15 用户报障后重写）。
 *
 * ## 为什么重写这个测试
 *
 * 旧实现把「渠道包查不到积分数」说成「千问办公没有可用的余额查询端点」，
 * 并用 `status:'no-endpoint'` 把它**钉死**成「没有端点」。核实官方桌面客户端
 * （`qwenworkcn-linux-amd64.deb` → asar）后确认：**那个结论是错的** ——
 *
 * ```
 * GET /api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing
 *   → { quota: { user_quota: { total, used, remaining, percentage, unit }, … } }
 * GET /api/v1/adapter/user/wallets
 *   → { daily_credits: { total_balance }, monthly_credits: {…}, longterm_credits: {…} }
 * ```
 *
 * 端点一直存在，只是渠道包**从没实现过**。本版钉住新契约：
 * 1. 真的去读 `account-context`（不再有 `no-endpoint` 结论）；
 * 2. 剩余积分取 `quota.user_quota.remaining`，读不到时**不编造 0**、走 `error`；
 * 3. 明细分档（每日 / 月度 / 加购 / 其它）来自同一份响应。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { summarizeChannelCredits } from '../../src/shared/channels.ts'
import {
  parseQwenworkAccountQuota,
  parseQwenworkWallets,
} from '../../vendor/channel-pack/src/qwenwork-credits.ts'

const ROOT = process.cwd()
const RPC = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')
const AUTH = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'qwenwork-auth.ts'), 'utf8')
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

test('千问办公不再宣称「没有余额查询端点」', () => {
  assert.doesNotMatch(RPC, /千问办公没有可用的余额查询端点/)
  assert.doesNotMatch(RPC, /千问办公没有积分数查询接口/)
})

test('千问办公真的去读账户额度端点（account-context / wallets）', () => {
  const branch = qwenworkBalanceBranch()
  assert.match(branch, /parseQwenworkAccountQuota/)
  assert.match(branch, /qwenworkOpenApiGet/)
  assert.match(AUTH, /account-context/)
  assert.match(AUTH, /wallets/)
  // 旧结论 `status:'no-endpoint'` 不许再出现在这个分支里。
  assert.doesNotMatch(branch, /no-endpoint/)
})

test('剩余积分取 user_quota.remaining，读不到时不编 0', () => {
  const branch = qwenworkBalanceBranch()
  assert.match(branch, /userQuota\?\.remaining/)
  assert.match(branch, /balance:\s*null/)
  // 「读不到」必须走 error 字段（界面渲染成红色原因），而不是 status。
  assert.match(branch, /error:[\s\S]{0,80}'积分读取失败/)
})

test('余额读到了就报积分制 + 明细分档', () => {
  const branch = qwenworkBalanceBranch()
  assert.match(branch, /addPackage\('每日额度'/)
  assert.match(branch, /addPackage\('月度额度'/)
  assert.match(branch, /unit:\s*'credit'/)
  assert.match(branch, /积分/)
})

test('解析器：user_quota 的 remaining/total/used 都能读出来', () => {
  const quota = parseQwenworkAccountQuota({
    data: {
      plan: { name: '基础版', pid: 'qwen-office-basic', subscription_status: true },
      quota: {
        user_quota: { total: 500, used: 120, remaining: 380, percentage: 24, unit: 'credits' },
        daily_quota: { total: 100, used: 0, remaining: 100 },
        monthly_quota: { total: 300, used: 90, remaining: 210 },
      },
    },
  })
  assert.equal(quota?.userQuota?.remaining, 380)
  assert.equal(quota?.userQuota?.total, 500)
  assert.equal(quota?.userQuota?.used, 120)
  assert.equal(quota?.userQuota?.percentage, 24)
  assert.equal(quota?.dailyQuota?.remaining, 100)
  assert.equal(quota?.monthlyQuota?.remaining, 210)
  assert.equal(quota?.planName, '基础版')
})

test('解析器：camelCase 别名与 {data:…} 信封都认', () => {
  const quota = parseQwenworkAccountQuota({
    data: { quota: { userQuota: { total: 10, used: 4, remaining: 6 } } },
  })
  assert.equal(quota?.userQuota?.remaining, 6)

  const direct = parseQwenworkAccountQuota({ quota: { user_quota: { remaining: 7 } } })
  assert.equal(direct?.userQuota?.remaining, 7)
})

test('解析器：无 user_quota 子对象时把整个 quota 当桶（官方同款回退）', () => {
  // 用户真机报「上游没给出剩余积分数量」：响应有 quota/plan，但剩余积分
  // 直接在 `quota.remaining`，没有 user_quota 子对象。官方 `fetchQuotaUsage`
  // 用 `Ot.user_quota ?? Ot.userQuota ?? Ot` 兜底，本解析器必须同款。
  const flat = parseQwenworkAccountQuota({
    data: {
      quota: { total: 500, used: 120, remaining: 380, unit: 'credits' },
      plan: { name: '基础版' },
    },
  })
  assert.equal(flat?.userQuota?.remaining, 380)
  assert.equal(flat?.userQuota?.total, 500)

  // remaining 缺失时按官方算 total - used（clamp 到 0），不是编造。
  const derived = parseQwenworkAccountQuota({
    data: { quota: { total: 100, used: 130 } },
  })
  assert.equal(derived?.userQuota?.remaining, 0)
})

test('解析器：响应里没有额度数据时返回 undefined（不编造 0）', () => {
  assert.equal(parseQwenworkAccountQuota({ data: {} }), undefined)
  assert.equal(parseQwenworkAccountQuota(null), undefined)
  assert.equal(parseQwenworkAccountQuota('nope'), undefined)
})

test('解析器：钱包三档', () => {
  const wallets = parseQwenworkWallets({
    data: {
      daily_credits: { total_balance: 100 },
      monthly_credits: { total_balance: 500 },
      longterm_credits: { total_balance: 0 },
    },
  })
  assert.equal(wallets?.daily, 100)
  assert.equal(wallets?.monthly, 500)
  assert.equal(wallets?.longterm, 0)
  assert.equal(parseQwenworkWallets({ data: {} }), undefined)
})

test('面板把读到的积分当积分显示（不是百分比、不是「待确认」）', () => {
  const summary = summarizeChannelCredits([
    {
      accountId: 'qwenwork-1',
      nickname: '千问办公',
      enabled: true,
      balance: {
        total: 380,
        packages: [],
        expiredTotal: 0,
        unit: 'credit',
      },
      note: '基础版：剩余积分 380',
    },
  ], {
    status: 'available',
    note: '千问办公按积分计费；读的是账户额度里的剩余积分（个），每日/月度等明细分档显示。',
  })
  assert.equal(summary.reported, 1)
  assert.equal(summary.remaining, 380)
  assert.equal(summary.remainingUnit, undefined)
  // 渠道级状态是「有额度可用」；账号行不再挂 no-endpoint（那是旧的错误结论）。
  assert.equal(summary.status, 'available')
  assert.equal(summary.accounts[0]?.status, undefined)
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
})
