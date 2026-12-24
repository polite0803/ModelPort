/**
 * 账号级风控隔离（buddy 11140 等安全策略拦截）的纯判据与账号池集成回归。
 *
 * 现实问题：同一账号被 11140 拦截后只冷却「当前模型」30 分钟，网关下一笔换个
 * 模型还会继续选中它；`modelId === ''` 的选号入口更是完全绕过限流过滤，
 * 后台刷新 / 签到 / 成长任务 / 余额查询也会继续触达已经出事的账号。
 *
 * 本文件钉住：
 * 1. 7 天窗口内逐次升级：30 分钟 → 2 小时 → 24 小时且第 3 次自动停用；
 * 2. 风控冷却跨模型生效，空 modelId 也不能绕过；
 * 3. 用户显式重置 / 重新启用会清除隔离记录；
 * 4. 后台自动触达路径与 buddy 刷新路径都跳过已隔离账号；
 * 5. 签到/成长/余额请求响应里的 11140 类文本会登记账号级风控，11128 不会。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

const risk = await import(pathToFileURL(join(VENDOR_SRC, 'account-risk.ts')).href)

test('纯判据：7 天窗口逐次升级，第三次自动停用，过期窗口重新计数', () => {
  const t0 = 1_800_000_000_000
  const first = risk.nextAccountRiskState(undefined, t0, '11140')
  assert.equal(first.hits, 1)
  assert.equal(first.until - t0, 30 * 60_000)
  assert.equal(first.parked, false)

  const second = risk.nextAccountRiskState(first, t0 + 1_000, '11140')
  assert.equal(second.hits, 2)
  assert.equal(second.until - (t0 + 1_000), 2 * 60 * 60_000)
  assert.equal(second.parked, false)

  const third = risk.nextAccountRiskState(second, t0 + 2_000, '11140')
  assert.equal(third.hits, 3)
  assert.equal(third.until - (t0 + 2_000), 24 * 60 * 60_000)
  assert.equal(third.parked, true)
  assert.equal(risk.isAccountRiskBlocked({ riskControl: third }, t0 + 2_001), true)
  assert.equal(risk.isAccountRiskBlocked({ riskControl: third }, third.until), false)

  // 超过 7 天窗口：重新从第 1 次开始，不把很久以前的一次拦截算进来。
  const afterWindow = risk.nextAccountRiskState(third, third.windowStartedAt + risk.ACCOUNT_RISK_WINDOW_MS, '11140')
  assert.equal(afterWindow.hits, 1)
  assert.equal(afterWindow.parked, false)

  // 后台自动触达：风控冷却期内暂停；到期恢复；被自动停用或上游停服则一直暂停到显式重新启用。
  assert.equal(risk.isAccountIsolated({ enabled: true, riskControl: first }, t0 + 1), true)
  assert.equal(risk.isAccountIsolated({ enabled: true, riskControl: first }, first.until), false)
  assert.equal(risk.isAccountIsolated({ enabled: false, riskControl: third }, third.until + 1), true)
  assert.equal(risk.isAccountIsolated({ enabled: false }), false)
  assert.equal(
    risk.isAccountIsolated({ enabled: false, serviceStopped: { at: t0, text: '账号已停止提供服务' } }),
    true,
  )
  assert.equal(
    risk.isAccountIsolated({ enabled: true, serviceStopped: { at: t0, text: '账号已停止提供服务' } }),
    true,
  )
})

test('纯判据：后台响应命中账号级风控才登记，11128 与普通文本不命中', async () => {
  assert.equal(risk.isAccountPolicyBlockMessage('{"code":11140,"message":"request illegal"}'), true)
  assert.equal(risk.isAccountPolicyBlockMessage('请求被拦截'), true)
  assert.equal(risk.isAccountPolicyBlockMessage('safety review failed'), true)
  assert.equal(risk.isAccountPolicyBlockMessage('{"code":11128,"message":"request illegal"}'), false)
  assert.equal(risk.isAccountPolicyBlockMessage('rate limit exceeded'), false)
  assert.equal(risk.isAccountPolicyBlockMessage(''), false)

  const seen: string[] = []
  await risk.reportAccountPolicyBlock(async (text) => { seen.push(text) }, '{"code":11140}')
  await risk.reportAccountPolicyBlock(async (text) => { seen.push(text) }, '{"code":11128,"message":"request illegal"}')
  await risk.reportAccountPolicyBlock(undefined, '{"code":11140}')
  assert.deepEqual(seen, ['{"code":11140}'])

  let errors = 0
  await risk.reportAccountPolicyBlock(async () => { throw new Error('boom') }, '{"code":11140}', () => { errors += 1 })
  assert.equal(errors, 1)
})

test('纯判据：清洗损坏的落盘记录，不把坏数据当成有效风控', () => {
  assert.equal(risk.sanitizeAccountRiskControl({ hits: 'x' }), undefined)
  assert.equal(risk.sanitizeAccountRiskControl({ hits: 1, windowStartedAt: 0, lastAt: 0, until: NaN }), undefined)
  const clean = risk.sanitizeAccountRiskControl({
    hits: 2, windowStartedAt: 1, lastAt: 2, until: 3, parked: false, text: 'x'.repeat(600),
  })
  assert.equal(clean.hits, 2)
  assert.ok(clean.text.length <= 401)
})

/**
 * 把 vendor 源码打成单个 worker 风格 bundle（.js 导入在原生 TS 里解析）。
 *
 * 这里用 esbuild 的 stdin 入口，不依赖任何子进程，任何机器都能跑。
 */
async function loadPoolBundle(t) {
  return await loadBundle(t, 'account-pool.ts', 'AccountPool, allAccountsRateLimitedForModel')
}

async function loadBundle(t, entry: string, exports: string) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'account-risk-bundle-'))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { ${exports} } from ${JSON.stringify(join(VENDOR_SRC, entry))}`,
      resolveDir: ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    logLevel: 'warning',
    alias: {
      '@deepseek-ai/dsh-llm': join(COMPAT, 'dshLlm.ts'),
      '@deepseek-ai/dsh-credentials': join(COMPAT, 'dshCredentials.ts'),
      '@deepseek-ai/cordis': join(COMPAT, 'cordis.ts'),
      '@deepseek-ai/schemastery': join(COMPAT, 'schemastery.ts'),
      '@deepseek-ai/dsh-agent': join(COMPAT, 'dshAgent.ts'),
    },
  })
  return await import(pathToFileURL(outfile).href)
}

const stateDirs = []
after(() => {
  for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true })
})

/** 每个池独占一个状态目录，避免用例间账号/风控记录串台。 */
function newPool(AccountPool) {
  const dir = mkdtempSync(join(tmpdir(), 'account-risk-state-'))
  stateDirs.push(dir)
  process.env.DSH_CHANNEL_PACK_STATE_DIR = dir
  return new AccountPool(makeCtx())
}

function makeCtx(logs = []) {
  return {
    logger: {
      warn: message => logs.push(['warn', String(message)]),
      info: message => logs.push(['info', String(message)]),
      error: message => logs.push(['error', String(message)]),
    },
    credentials: {
      resolve: async ref => ({ value: JSON.stringify({ token: String(ref) }) }),
      describe: async ref => ({ ref: String(ref) }),
      set: async () => {},
      unset: async () => {},
    },
  }
}

const entry = id => ({
  id,
  provider: 'buddy',
  nickname: id,
  enabled: true,
  credentialRef: id,
  createdAt: 1,
  refreshable: false,
})

test('账号池：风控隔离跨模型生效，空 modelId 不能绕过', async t => {
  const { AccountPool, allAccountsRateLimitedForModel } = await loadPoolBundle(t)
  const pool = newPool(AccountPool)
  await pool.addAccount(entry('a1'))
  await pool.addAccount(entry('a2'))
  const now = Date.now()
  const state = await pool.recordAccountPolicyBlock('a1', 'model-a', '{"code":11140}', now)
  assert.equal(state.hits, 1)
  assert.equal(state.until - now, 30 * 60_000)

  const blank = await pool.getAvailableAccount('buddy', '')
  assert.equal(blank.entry.id, 'a2', '空 modelId 入口必须同样避开处于风控冷却的账号')
  const otherModel = await pool.getAvailableAccount('buddy', 'model-b')
  assert.equal(otherModel.entry.id, 'a2', '同账号换模型也必须避开')
  const sameModel = await pool.getAvailableAccount('buddy', 'model-a')
  assert.equal(sameModel.entry.id, 'a2')

  // 同日模型级限流标记也同步写入，供既有模型冷却判断与 UI 徽章复用。
  const marked = pool.findAccount('a1')
  assert.ok(marked.modelRateLimits['model-a'] > now)
  const entries = pool.listAccountsByProvider('buddy').filter(a => a.enabled)
  assert.equal(allAccountsRateLimitedForModel(entries, 'model-a', now + 1), undefined,
    '仍有未受限的 a2 时，全池受限判断不能成立')

  // 30 分钟到期后自动回到候选；把记录时刻挪到 31 分钟前验证到期路径。
  const past = Date.now() - 31 * 60_000
  const pool2 = newPool(AccountPool)
  await pool2.addAccount(entry('b1'))
  await pool2.addAccount(entry('b2'))
  await pool2.recordAccountPolicyBlock('b1', 'model-a', '11140', past)
  const picked = await pool2.getAvailableAccount('buddy', 'model-x')
  assert.equal(picked.entry.id, 'b1', '冷却到期后按手动顺序重新可用')
})

test('账号池：第三次命中自动停用，重复并发回包不继续升级或顺延', async t => {
  const { AccountPool } = await loadPoolBundle(t)
  const pool = newPool(AccountPool)
  await pool.addAccount(entry('a1'))
  const now = Date.now()
  const one = await pool.recordAccountPolicyBlock('a1', 'm1', '11140', now)
  const two = await pool.recordAccountPolicyBlock('a1', 'm2', '11140', now + 1)
  assert.equal(two.hits, 2)
  assert.equal(two.until - (now + 1), 2 * 60 * 60_000)
  const three = await pool.recordAccountPolicyBlock('a1', 'm3', '11140', now + 2)
  assert.equal(three.hits, 3)
  assert.equal(three.parked, true)
  assert.equal(one.hits, 1)

  const saved = pool.findAccount('a1')
  assert.equal(saved.enabled, false, '第三次命中后账号必须退出自动选号')
  assert.equal(saved.riskControl.parked, true)
  assert.ok(saved.modelRateLimits.m3 > now + 2 + 23 * 60 * 60_000)

  const replay = await pool.recordAccountPolicyBlock('a1', 'm4', '11140', now + 3)
  assert.equal(replay.hits, 3, '已停用账号的在途回包不得继续累加')
  assert.equal(replay.until, three.until, '也不得顺延解禁时刻')
  assert.equal(await pool.getAvailableAccount('buddy', 'm4'), null)
})

test('账号池：手动重置或重新启用清除隔离记录；按模型清理保留账号级历史', async t => {
  const { AccountPool } = await loadPoolBundle(t)
  const pool = newPool(AccountPool)
  await pool.addAccount(entry('a1'))
  await pool.addAccount(entry('a2'))
  const now = Date.now()
  await pool.recordAccountPolicyBlock('a1', 'm1', '11140', now)

  // 只清 m1 的模型限流：账号级风控仍应跨模型拦住它。
  await pool.clearModelRateLimits('a1', ['m1'])
  assert.equal((await pool.getAvailableAccount('buddy', 'm2')).entry.id, 'a2')

  // 全量重置清除风控记录，a1 回到手动顺序首位。
  await pool.clearModelRateLimits('a1')
  assert.equal(pool.findAccount('a1').riskControl, undefined)
  assert.equal((await pool.getAvailableAccount('buddy', 'm2')).entry.id, 'a1')

  await pool.recordAccountPolicyBlock('a1', 'm1', '11140', now + 1)
  await pool.recordAccountPolicyBlock('a1', 'm2', '11140', now + 2)
  await pool.recordAccountPolicyBlock('a1', 'm3', '11140', now + 3)
  assert.equal(pool.findAccount('a1').enabled, false)
  await pool.updateAccount('a1', { enabled: true })
  assert.equal(pool.findAccount('a1').riskControl, undefined, '用户显式启用 = 明确再试一次')
  assert.equal((await pool.getAvailableAccount('buddy', 'm9')).entry.id, 'a1')
})

test('接线：buddy 适配器/选号/刷新与 RPC 自动触达都接入账号级风控隔离', async t => {
  const adapter = readFileSync(join(VENDOR_SRC, 'buddy-adapter.ts'), 'utf8')
  assert.match(adapter, /recordAccountPolicyBlock\(accountId, modelId, body\)/)
  assert.match(adapter, /typeof \(pool as Partial<AccountPool>\)\.recordAccountPolicyBlock === 'function'/)
  assert.equal((adapter.match(/markPolicyBlockedAccount\(/g) ?? []).length >= 5, true)

  const index = readFileSync(join(VENDOR_SRC, 'index.ts'), 'utf8')
  const pickStart = index.indexOf('const pickBuddyCredential')
  assert.ok(pickStart > 0)
  const pick = index.slice(pickStart, index.indexOf('const createBuddyAdapter', pickStart))
  assert.match(pick, /\.filter\(a => !isAccountRiskBlocked\(a\)\)/)
  const factory = index.slice(index.indexOf('const createBuddyAdapter'))
  assert.match(factory, /riskParked/)
  assert.match(factory, /earliestAccountRiskUntil/)

  const auth = readFileSync(join(VENDOR_SRC, 'buddy-auth.ts'), 'utf8')
  assert.match(auth, /if \(isAccountIsolated\(entry\)\) continue/)

  const rpc = readFileSync(join(VENDOR_SRC, 'channel-pack-rpc.ts'), 'utf8')
  assert.equal(
    (rpc.match(/if \(isAccountIsolated\(entry\)\)/g) ?? []).length,
    5,
    '签到状态 / 一键领取 / 成长领取 / 成长接单 / 积分余额五条自动触达都要跳过隔离账号',
  )
  // onboarding.status 拿的是单个 account 而不是 entry，走同一判据。
  assert.match(rpc, /if \(isAccountIsolated\(account\)\)/)

  // 后台 buddy 请求在响应层钉住：11140 会回传原文，11128 不会。
  // 直接 import 源码在原生 TS 下行不通（buddy.ts 用 .js 导入），故用同一条 bundle 路。
  const growth = await loadBundle(t, 'buddy-growth.ts', 'fetchGrowthTasks')
  const credited = await loadBundle(t, 'buddy-credits.ts', 'claimDailyCheckin')
  const credential = { access_token: 'jwt-token-value', user_id: 'u-1', enterprise_id: 'e-1' } as never
  const product = { endpoint: 'https://copilot.tencent.com', userAgent: 'test' } as never

  const policySeen: string[] = []
  const policyBlock = (text: string) => { policySeen.push(text) }
  // 假 response 必须有 text()：getJson/claimDailyCheckin 都先 `await response.text()`。
  const jsonResponse = (body: string) => ({ status: 200, text: async () => body })
  const okResponse = jsonResponse(JSON.stringify({
    code: 0,
    msg: 'OK',
    data: { tasks: [{ task_code: 'x', accept_status: 'completed', progress: { current: 1, target: 1 }, reward_credit: 1 }] },
  }))
  assert.ok(await growth.fetchGrowthTasks(credential, product, async () => okResponse, policyBlock),
    '清单应成功解析并返回任务')
  assert.equal(policySeen.length, 0)

  const policyText = '{"code":11140,"message":"request illegal","data":null}'
  const blockedResponse = jsonResponse(policyText)
  assert.equal(await growth.fetchGrowthTasks(credential, product, async () => blockedResponse, policyBlock), null)
  assert.deepEqual(policySeen, [policyText])

  const policySeenCredits: string[] = []
  const policyBlockCredits = (text: string) => { policySeenCredits.push(text) }
  const checkin = await credited.claimDailyCheckin(credential, product, async () => blockedResponse, policyBlockCredits)
  assert.equal(checkin.kind, 'failed', '11140 不应被当成「已领取」或「无资格」')
  // 响应体里没有 msg 字段时按「领取失败」回报；风控证据走 observer，不进用户文案。
  assert.equal(checkin.message, '领取失败')
  assert.deepEqual(policySeenCredits, [policyText], '11140 原文必须交给 observer 登记')
  // 11128 只说「官方客户端引导」，不是风控：不登记，也不算成功。
  assert.equal(
    (await credited.claimDailyCheckin(credential, product,
      async () => jsonResponse('{"code":11128,"msg":"please use official client"}'), policyBlockCredits)).kind,
    'failed',
    '11128 是失败，但不得被当成风控登记',
  )
  assert.equal(policySeenCredits.length, 1)
})
