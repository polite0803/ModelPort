/**
 * 积分「待确认」的语义守卫（2026-12-15 用户报障）。
 *
 * 用户报障：**所有账号渠道出现的积分「待确认」都是错的**。
 *
 * 根因不是标签写错，而是**三类不同的事实被塞进了同一个额度状态**：
 *
 * | 事实 | 旧表现 | 正确表现 |
 * |---|---|---|
 * | 凭据没配 / 没登录 | `status:'unknown'` → 「待确认」 | `error` → 红色原因，用户知道要去登录 |
 * | 从没发过请求，没有可观测记录 | `status:'unknown'` → 「待确认」 | `status:'no-record'` → 「尚无记录」 |
 * | 余额查询真的失败 | `status:'unknown'` → 「待确认」 | `error` → 红色原因 |
 *
 * 「待确认」既不是可用也不是不可用，对用户毫无信息量，且把「要动手修的错」
 * 说成「等一下会好」。该词在状态机里退休。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { summarizeChannelCredits } from '../../src/shared/channels.ts'

const ROOT = process.cwd()
const RPC = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')
const COMATE = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'comate.ts'), 'utf8')
const PAGE = readFileSync(join(ROOT, 'src', 'renderer', 'src', 'pages', 'Channels.tsx'), 'utf8')

function branchBetween(start: string, end: string, startFrom = 0): string {
  const from = RPC.indexOf(start, startFrom)
  assert.ok(from > 0, `找不到 ${start}`)
  const to = RPC.indexOf(end, from)
  assert.ok(to > from, `找不到 ${end}`)
  return RPC.slice(from, to)
}

/** `credits.balances` 里有多个 COMATE 分支（签到/领取/余额），余额分支带这个注释。 */
function comateBalancesBranch(): string {
  const balancesStart = RPC.indexOf("'credits.balances':")
  assert.ok(balancesStart > 0, '找不到 credits.balances 分支')
  return branchBetween('if (req.provider === COMATE.id) {', "if (req.provider === 'codearts') {", balancesStart)
}

test('状态机里没有 unknown：只保留可用/用尽/尚无记录/无端点', () => {
  const summary = summarizeChannelCredits([
    { accountId: 'a', nickname: 'a', balance: null, status: 'unknown' },
  ])
  assert.equal(summary.accounts[0].status, undefined, 'unknown 不再是合法状态')
  assert.equal(summary.status, undefined)
})

test('凭据缺失走 error，不占额度状态（否则面板显示「待确认」）', () => {
  const comate = comateBalancesBranch()
  assert.match(comate, /error: '凭据未配置，请在渠道页重新登录文心快码'/)
  assert.doesNotMatch(comate, /status: 'unknown'/)
})

test('Comate 从无可观测记录是 no-record，不是 unknown', () => {
  assert.match(COMATE, /ComateFreeQuotaStatus = 'available' \| 'limited' \| 'no-record'/)
  assert.match(COMATE, /status: 'no-record'/)
  // 状态值本身不再出现 unknown（注释里说明「没有 unknown」不算）。
  assert.doesNotMatch(COMATE, /status: 'unknown'/)
})

test('小米查询失败走 error，不占额度状态', () => {
  const mimo = branchBetween(
    'if (req.provider === MIMO.id) {\n          const values: RpcCreditsBalanceAccount[] = []',
    'if (req.provider === DOUBAO.id) {',
  )
  // 小米已改成优先读真正的积分数，查询失败走 error（不再占额度状态、不显示“待确认”）。
  // 旧凭据（无 studioCookies）不算查询失败：积分读不到只说明还没重登，
  // 红字只给「有 studio 域会话却仍读不到」的真失败（2026-12-16 积分修复）。
  assert.match(mimo, /error: usage === undefined && percent === undefined[\s\S]*?credential\.studioCookies !== undefined \? '积分读取失败'/)
  assert.doesNotMatch(mimo, /请在渠道页删除后重新网页登录/)
  assert.doesNotMatch(mimo, /status: percent === undefined/)
})

test('文心快码必须主动查上游额度端点，不能只读进程内记录', () => {
  const comate = comateBalancesBranch()
  // 主动查上游（autoModelCheck + daily_cost）：用户没发过消息也能读到额度数字/状态。
  assert.match(comate, /await fetchComateFreeQuota\(credential/)
  // 查询失败有独立通道，且回落到进程内记录而不是「待确认」。
  assert.match(comate, /'error' in queried/)
  assert.match(comate, /readComateFreeQuota\(credential\.license\)/)
  // 旧的错误归因（「daily_cost 对试用账号返回 null」→ 没有额度端点）已作废。
  assert.doesNotMatch(comate, /daily_cost 对试用账号返回 null/)
  // 也不能再有「只读记录、从不请求」的旧形态。
  assert.doesNotMatch(comate, /这里只读、不请求/)
})

test('Comate 主动查询成功必须写 lastAt（面板的「最近一次 Auto-Free」不能永远显示 —）', () => {
  const comate = comateBalancesBranch()
  // 主动查询分支自己落地时间戳；只有 fallback 分支写 lastAt 是旧形态。
  assert.match(comate, /lastAt: Date\.now\(\)/)
})

test('面板不再有任何 unknown 分支；「待确认」文案已退休', () => {
  assert.doesNotMatch(PAGE, /status === 'unknown'/)
  assert.match(PAGE, /status === 'no-record'/)
  for (const locale of ['zh-CN', 'en-US']) {
    const json = JSON.parse(
      readFileSync(join(ROOT, 'src', 'renderer', 'src', 'i18n', 'locales', `${locale}.json`), 'utf8'),
    )
    assert.ok(
      (json.channels?.creditsUnknown ?? '').length > 0,
      `${locale} 缺少 channels.creditsUnknown`,
    )
    assert.doesNotMatch(
      json.channels?.creditsUnknown ?? '',
      /待确认|Unknown/,
      `${locale} 的 creditsUnknown 不能再叫「待确认」`,
    )
  }
})
