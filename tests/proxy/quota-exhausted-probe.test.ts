/**
 * 「充值后空池试探」回归测试（opencode_go 充值一把 Key 仍报无配额）：
 * 全部候选被「上游亲口拒」额度标记（liveExhaustion）挡空时，标记足够老之后
 * 允许带节流地放回一次，让充值的 Key 立刻被试到；新鲜标记仍保持空池 429 语义。
 */
import { test, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'
import { QUOTA_EXHAUSTION_TTL_MS } from '../../src/shared/aggregateQuotaExhaustion.ts'

const PROVIDER = {
  id: 'open_router',
  name: 'OpenRouter',
  type: 'aggregate',
  authType: 'token',
  apiEndpoint: 'https://openrouter.invalid/api/v1',
  chatPath: '/chat/completions',
  headers: {},
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
  supportedModels: ['open_router/openrouter/free'],
  modelMappings: { 'open_router/openrouter/free': 'openrouter/free' },
}
const ACCOUNTS = [1, 2, 3].map(n => ({
  id: `open_router-acct-${n}`,
  providerId: 'open_router',
  name: `key ${n}`,
  credentials: { apiKey: `sk-or-test-${n}` },
  status: 'active',
  createdAt: 1,
  updatedAt: 2,
}))

const harness = await bootstrapStore({ initialData: { providers: [PROVIDER], accounts: ACCOUNTS } })
const sm = harness.storeManager
const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')
const { loadBalancer } = await loadModule('main/proxy/loadbalancer.ts')
const gate = await loadModule('main/proxy/quota/gate.ts')
const probe = await loadModule('main/proxy/quota/exhaustionProbe.ts')
const failover = await loadModule('main/proxy/failover.ts')
const { accountRuntime } = await loadModule('main/proxy/accountRuntime.ts')
const manager = await loadModule('main/providers/aggregate/manager.ts')

const MODEL = 'openrouter/free'
const request = { model: 'auto', messages: [{ role: 'user', content: 'ping' }] }
const iso = (ms: number): string => new Date(ms).toISOString()

afterEach(() => {
  probe.resetQuotaExhaustedProbeState()
  manager.aggregateProviderManager.clearQuotaExhaustions('open_router')
  autoRouter.reset()
})
after(() => harness.dispose())

function markAll(asOfMs: number, untilMs: number): void {
  for (const account of ACCOUNTS) {
    sm.recordAggregateQuotaExhaustion('open_router', {
      accountId: account.id,
      accountName: account.name,
      modelId: MODEL,
      reason: 'quota-exhausted',
      status: 429,
      message: 'insufficient quota',
      asOf: iso(asOfMs),
      until: iso(untilMs),
    })
  }
}

test('admitQuotaExhaustedProbe: 新鲜不放行、老化后放行、15s 窗口内换 Key 仍放行、60s 间隔内节流', () => {
  const T0 = 1_700_000_000_000
  const rec = (accountId: string, asOf: number) => ({
    accountId,
    accountName: accountId,
    modelId: 'm',
    reason: 'quota-exhausted' as const,
    status: 429,
    message: 'quota',
    asOf: iso(asOf),
    until: iso(asOf + QUOTA_EXHAUSTION_TTL_MS),
  })

  assert.equal(probe.admitQuotaExhaustedProbe('p', 'm', [rec('a', T0 - 10_000)], ['a'], T0), false,
    '刚被拒的标记（<60s）不试探，保住新鲜标记的空池 429 语义')
  assert.equal(probe.admitQuotaExhaustedProbe('p', 'm', [rec('a', T0 - 120_000)], [], T0), false,
    '没有可试账号')
  assert.equal(probe.admitQuotaExhaustedProbe('p', 'other', [rec('a', T0 - 120_000)], ['a'], T0), false,
    '别的模型不沾光')

  // 有老有新：取最老那条 asOf，够老就允许试一次
  assert.equal(
    probe.admitQuotaExhaustedProbe('p', 'm', [rec('a', T0 - 120_000), rec('b', T0 - 5_000)], ['a', 'b'], T0),
    true,
    '最老标记已过 60s ⇒ 允许一次试探',
  )
  // 同一轮换 Key：15s 窗口内即使标记的新鲜度不足也放行（看到同一批被标账号）
  assert.equal(probe.admitQuotaExhaustedProbe('p', 'm', [rec('b', T0 - 5_000)], ['b'], T0 + 5_000), true,
    '窗口内同一轮的另一个被标 Key 也能进候选')
  // 15s~60s 之间节流
  assert.equal(probe.admitQuotaExhaustedProbe('p', 'm', [rec('a', T0 - 120_000)], ['a'], T0 + 30_000), false,
    '两次试探间隔不足 60s ⇒ 不放行')
  // 过了间隔、标记仍老：再次放行
  assert.equal(probe.admitQuotaExhaustedProbe('p', 'm', [rec('a', T0 - 120_000)], ['a'], T0 + 61_000), true,
    '满 60s 后允许下一次试探')
})

test('新鲜标记：gate 照挡、auto 空池 429、具名选号返回 null', async () => {
  const now = Date.now()
  markAll(now - 5_000, now + 10 * 60_000)

  const entry = { id: 'open_router', type: 'aggregate' }
  assert.equal(gate.quotaBlockReason(entry, ACCOUNTS[0].id, MODEL), 'quota-exhausted')
  const decision = autoRouter.select(request)
  assert.equal(decision.candidates.length, 0, '新鲜标记不试探')
  assert.equal(decision.transientUnavailable?.cause, 'quota')
  assert.equal(loadBalancer.selectAccount('open_router/openrouter/free'), null)
})

test('标记老化后：gate 旁路放行、auto 重新选到被标账号、具名同家换 Key 在窗口内看到其余账号', async () => {
  const now = Date.now()
  markAll(now - 5 * 60_000, now + 10 * 60_000)

  // gate：只有显式允许试探的上下文才跳过 liveExhaustion 这一层
  const entry = { id: 'open_router', type: 'aggregate' }
  const plain = gate.createQuotaGateContext()
  assert.equal(gate.quotaBlockReason(entry, ACCOUNTS[0].id, MODEL, plain), 'quota-exhausted')
  const probeCtx = gate.createQuotaGateContext({ allowLiveExhaustionProbe: () => true })
  assert.equal(gate.quotaBlockReason(entry, ACCOUNTS[0].id, MODEL, probeCtx), undefined,
    '获准试探时 liveExhaustion 不再挡人')

  // auto 路径：空池 → 探针放行 → 重新采集，候选重新进池
  const decision = autoRouter.select(request)
  assert.ok(decision.candidates.length > 0, '充值后（标记老化）auto 应把被标账号重新纳入候选')
  assert.equal(decision.transientUnavailable, undefined)

  // 具名路径：同家换 Key 在窗口内能看到其余被标账号（充值的那把可以排在后面）
  const first = loadBalancer.selectSameProviderCandidates('open_router/openrouter/free', 'open_router')[0]
  assert.ok(first, '同家轮换候选在窗口内非空')
  const siblings = loadBalancer.selectSameProviderCandidates('open_router/openrouter/free', 'open_router', first.account.id)
  assert.ok(siblings.length >= 2, '窗口内换 Key 能看到同一批被标账号里的其余 Key')
})

test('额度标记老化后，账号运行时冷却（额度窗 1h/终止档）也在试探窗口内让路', async () => {
  const now = Date.now()
  markAll(now - 5 * 60_000, now + 10 * 60_000)
  // 上一轮额度拒绝同时留下了 accountRuntime 的长冷却：auto 采集会在这层再挡一次。
  for (const account of ACCOUNTS) {
    autoRouter.markAccountCooldown(account.id, 429, MODEL, {
      message: 'usage limit reached',
      retryAfterMs: 60 * 60_000,
    })
  }

  const decision = autoRouter.select(request)
  assert.ok(
    decision.candidates.length > 0,
    '充值后试探必须同时越过 liveExhaustion 与运行时冷却，否则被标账号永远进不了 rankInputs'
  )
  assert.equal(decision.pinCooling, undefined)
  assert.equal(decision.transientUnavailable, undefined)
})

test('额度标记过期/清除后，残留的运行时额度冷却老化后仍可试探恢复', async () => {
  const now = Date.now()
  // 标记已经不在了（过期或被清），但上一轮 429 额度拒绝留下的 1h 运行时冷却还在。
  for (const account of ACCOUNTS) {
    accountRuntime.recordFailure(account.id, 429, now - 5 * 60_000, MODEL, 60 * 60_000, {
      permanentTtlMs: 60 * 60_000,
      refusal: true,
    })
  }
  assert.ok(accountRuntime.snapshot(ACCOUNTS[0].id, now, MODEL).coolingUntil! > now)
  assert.equal(accountRuntime.snapshot(ACCOUNTS[0].id, now, MODEL).refusalSince, now - 5 * 60_000)

  const decision = autoRouter.select(request)
  assert.ok(decision.candidates.length > 0, '残留额度冷却老化后必须能被充值试探带回候选，不能死锁到 1h/6h 冷却结束')
  assert.equal(decision.transientUnavailable, undefined)
})

test('部分池子：两把 Key 有旧额度标记、一把未标时，auto 与具名换 Key 都能看到已充值的被标 Key', async () => {
  const now = Date.now()
  for (const account of ACCOUNTS.slice(1)) {
    sm.recordAggregateQuotaExhaustion('open_router', {
      accountId: account.id,
      accountName: account.name,
      modelId: MODEL,
      reason: 'quota-exhausted',
      status: 429,
      message: 'insufficient quota',
      asOf: iso(now - 5 * 60_000),
      until: iso(now + 10 * 60_000),
    })
  }

  const decision = autoRouter.select(request)
  const accounts = new Set(decision.candidates.map(c => c.account.id))
  assert.equal(accounts.size, 3, '未标账号不能把已充值的被标账号永远挡在候选池外')

  const siblings = loadBalancer.selectSameProviderCandidates(
    'open_router/openrouter/free',
    'open_router',
    ACCOUNTS[0].id
  )
  assert.deepEqual(
    new Set(siblings.map(s => s.account.id)),
    new Set(ACCOUNTS.slice(1).map(a => a.id)),
    '具名同家换 Key 的非空池也要带出被标账号'
  )
})

test('clearQuotaExhaustedProbeForProvider 只清这一家的探针节流', () => {
  const T0 = 1_700_000_000_000
  const rec = {
    accountId: 'a',
    accountName: 'a',
    modelId: 'm',
    reason: 'quota-exhausted' as const,
    status: 429,
    message: 'quota',
    asOf: iso(T0 - 120_000),
    until: iso(T0 + QUOTA_EXHAUSTION_TTL_MS),
  }
  assert.equal(probe.admitQuotaExhaustedProbe('p1', 'm', [rec], ['a'], T0), true)
  assert.equal(probe.admitQuotaExhaustedProbe('p2', 'm', [rec], ['a'], T0 + 1_000), true)
  assert.equal(probe.admitQuotaExhaustedProbe('p1', 'm', [rec], ['a'], T0 + 30_000), false)
  probe.clearQuotaExhaustedProbeForProvider('p1')
  assert.equal(probe.admitQuotaExhaustedProbe('p1', 'm', [rec], ['a'], T0 + 30_000), true,
    '清掉这家的节流后，用户刚点清除的下一轮立刻可探')
  assert.equal(probe.admitQuotaExhaustedProbe('p2', 'm', [rec], ['a'], T0 + 30_000), false,
    '别家的节流不被顺手清掉')
})

test('402 与欠费 400 也触发同家换 Key（isSameProviderRotationStatus）', () => {
  assert.equal(failover.isSameProviderRotationStatus(402, undefined), true, '402 余额不足按 Key 计')
  assert.equal(failover.isSameProviderRotationStatus(400, '账户欠费，请处理'), true, '欠费 400 也应换 Key')
  assert.equal(failover.isSameProviderRotationStatus(400, 'invalid request body'), false, '普通 400 仍终结')
  assert.equal(failover.isSameProviderRotationStatus(404, undefined), false)
})
