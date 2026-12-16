/**
 * 小米账号渠道积分读数口径守卫（2026-12-15 用户报障）。
 *
 * 用户报障两件事：
 * 1. 面板红字「凭据未配置或缺少 passToken」；
 * 2. 「小米Mimo也是采用积分制」——积分读数根本没出来。
 *
 * 核实官方产物后的结论：
 *
 * - `GET /api/user/usage` **只给百分比**（`percent` / `resetDate` / `resetAt`），
 *   官方桌面客户端自己的解析器也只读这三个字段。把它当积分数是**口径造假**，
 *   面板会汇总成「剩余积分 85.5」——数字是真的，口径是假的。
 * - 真正含**积分数（个）**的端点是官方 Studio 的
 *   `GET /open-apis/user/mimo-claw/tokenPlanUsage` →
 *   `creditUsed` / `creditTotal` / `creditRemaining`（本渠道此前一个都没用）。
 * - `passToken` 是 **host-only cookie**：浏览器登录走 `mimo.mi.com/studio`，
 *   签发的 passToken 属于 `mimo.mi.com`，而 API 在
 *   `mimo-server-cn.xiaomimimo.com` —— 两棵不同的域树，种错域等于没带，
 *   上游 401 被误报成「凭据未配置或缺少 passToken」。
 *
 * 本测试钉住：
 * 1. 百分比与积分**分属两个通道**，百分比绝不进 `unit:'credit'` 的余额；
 * 2. 积分走真正的积分数端点，读不到就是 null，绝不编 0；
 * 3. 凭据记下 cookie 的真实域，种到正确的域上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const RPC = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')
const MIMO = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'mimo.ts'), 'utf8')
const MIMO_AUTH = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'mimo-auth.ts'), 'utf8')
const MIMO_CREDITS = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'mimo-credits.ts'), 'utf8')
const LOGIN = readFileSync(join(ROOT, 'src', 'main', 'runtime', 'mimoLogin.ts'), 'utf8')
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

test('小米：百分比绝不进 credit 余额；积分数走真正的积分端点', () => {
  const branch = mimoBalanceBranch()
  // 走真正的积分数端点。
  assert.match(branch, /fetchTokenPlanUsage/)
  // 积分数（个）作为 credit 余额，单位如实标成 credit。
  assert.match(branch, /total:\s*remaining/)
  assert.match(branch, /unit:\s*'credit'/)
  // 百分比绝不冒充积分数：余额里不能塞 percent。
  assert.doesNotMatch(branch, /total:\s*percent/)
  assert.doesNotMatch(branch, /total:\s*percent[\s\S]*?unit:\s*['"]credit['"]/)
  // 百分比走独立通道。
  assert.match(branch, /remainingPercent/)
})

test('小米：积分数读不到就是 null，绝不编 0，也不当「待确认」', () => {
  const branch = mimoBalanceBranch()
  assert.match(branch, /balance:\s*remaining === undefined\s*\?\s*null/)
  // 「读不到」走 `error`，**不是**额度状态：塞进 status 会让面板显示「待确认」
  // （2026-12-15 用户报障：所有账号渠道的积分「待确认」全是错的）。
  // 旧凭据（无 studioCookies）是「还没重登」，不算查询失败红字。
  assert.match(branch, /error:\s*usage === undefined && percent === undefined[\s\S]*?credential\.studioCookies !== undefined/)
  assert.doesNotMatch(branch, /status:\s*percent === undefined/)
  // 旧凭据引导在原账号上重新授权，不再要求删号重登。
  assert.match(branch, /缺少 studio 域会话/)
  assert.match(branch, /该账号上点「重新授权」/)
  assert.doesNotMatch(branch, /删除后重新网页登录/)
})

test('小米：积分端点解析 creditUsed/creditTotal/creditRemaining', () => {
  assert.match(MIMO_CREDITS, /creditRemaining/)
  assert.match(MIMO_CREDITS, /creditTotal/)
  assert.match(MIMO_CREDITS, /creditUsed/)
  assert.match(MIMO_AUTH, /mimo-claw\/tokenPlanUsage/)
})

test('小米：passToken 两个域都种，旧凭据缺 cookieDomain 也能自愈', () => {
  // 凭据记 cookie 域。
  assert.match(MIMO, /cookieDomain/)
  assert.match(MIMO, /mimoSeedCookies/)
  // 会话建立走 API 域、积分端点走 studio 域 —— 两个域都种，不能只种一边。
  assert.match(MIMO, /const studioDomain = normalizeCookieDomain\(credential\.cookieDomain\) \?\? 'mimo\.mi\.com'/)
  assert.match(MIMO, /const apiDomain = new URL\(MIMO_SERVER\)\.hostname/)
  assert.match(MIMO, /return \{ \[studioDomain\]: studioCookies, \[apiDomain\]: coreCookies \}/)
  // 浏览器登录要采集 cookie 的真实域。
  assert.match(LOGIN, /domains\.get\('passToken'\)/)
  assert.match(LOGIN, /cookieDomain/)
})

test('面板把百分比当独立口径显示，不顶着剩余积分表头', () => {
  assert.match(UI, /statCreditsPercent/)
  assert.match(UI, /remainingUnit === 'percent'/)
  assert.match(UI, /account\.unit === 'percent'/)
  assert.match(UI, /%/)
})

test('渠道目录写明小米按积分计费且能读到积分数', () => {
  const start = CATALOGUE.indexOf("id: 'mimo'")
  assert.ok(start > 0)
  const end = CATALOGUE.indexOf('},\n  {', start)
  const entry = CATALOGUE.slice(start, end)
  assert.match(entry, /积分/)
  assert.match(entry, /Token Plan/)
})
