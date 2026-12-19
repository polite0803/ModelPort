/**
 * pool 分配策略（`poolDispatch`）接进选路：集成层证明。
 *
 * 纯函数 `applyPoolDispatch` 的行为与字段归一化由 `tests/proxy/pool-dispatch.test.ts`
 * 锁死（含 `pacing` 分支）；这里证明的是**真 `autoRouter.select()` 在 pool 作用域确实
 * 调用它**——判据是「候选顺序变了」，不是「策略被写进配置」。
 *
 * 两组对照：
 * 1. pool + `least-used`：唯一没派发过（dispatchCount 0）的模型领前；`order`/缺省即便
 *    账本有读数也不扰动自然队首 —— 用同一份账本做差分，坐实「重排来自策略而非读数」。
 * 2. single + `least-used`：策略不越作用域 —— single 仍只留自然队首那一个模型。
 */
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { bootstrapStore, loadModule } from './harness.mjs'
import type { ChatCompletionRequest } from '../../src/main/proxy/types.ts'
import type { ModelRoute } from '../../src/shared/types.ts'

const harness = await bootstrapStore({
  initialData: {
    providers: [],
    accounts: [],
    sessions: [],
    logs: [],
    requestLogs: [],
    statistics: {},
    userModelOverrides: {},
    config: {
      proxyPort: 8080,
      proxyHost: '127.0.0.1',
      loadBalanceStrategy: 'round-robin',
      routes: {},
      autoRouting: {
        enabled: true,
        maxAttempts: 2,
        stickyMinutes: 0,
        prefer: 'fast',
        poolStrategies: [],
      },
    },
  },
})
const sm = harness.storeManager

const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')
const { dispatchLedger } = await loadModule('main/proxy/dispatchLedger.ts')

function providerFixture(id: string, displayName: string, capabilities: Record<string, unknown>) {
  return {
    id,
    name: `Dispatch Provider ${id}`,
    type: 'custom',
    authType: 'token',
    apiEndpoint: 'http://127.0.0.1:1/v1',
    chatPath: '/chat/completions',
    headers: {},
    enabled: true,
    createdAt: 1,
    updatedAt: 2,
    supportedModels: [displayName],
    modelMappings: { [displayName]: `${id}-upstream` },
    modelCapabilities: { [displayName]: capabilities },
  }
}

// 四家各一个模型：只有 Alpha-Flash 标 `free`（`prefer:'fast'` 下成本档领先 0.1），
// 所以「自然队首」是它 —— 后面拿它做「策略不该扰动」的对照组。
sm.addProvider(providerFixture('pa', 'Alpha-Flash', { tier: 'fast', free: true }) as never)
sm.addProvider(providerFixture('pb', 'Beta-Lite', { tier: 'fast' }) as never)
sm.addProvider(providerFixture('pc', 'Gamma-Mini', { tier: 'fast' }) as never)
sm.addProvider(providerFixture('pf', 'Vertex/Alpha-Flash', { tier: 'fast' }) as never)

function accountFixture(providerId: string, index = 1) {
  return {
    id: `${providerId}-acct${index}`,
    providerId,
    name: `${providerId} account ${index}`,
    credentials: { token: 'test-token' },
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
  }
}
for (const id of ['pa', 'pb', 'pc', 'pf']) sm.addAccount(accountFixture(id) as never)

const REQUEST = {
  model: 'auto',
  messages: [{ role: 'user', content: 'dispatch scope probe' }],
} as ChatCompletionRequest

let routeCounter = 0
function makeRoute(overrides: Record<string, unknown> = {}): ModelRoute {
  const name = `pd${routeCounter++}`
  const created = sm.createRoute({
    name,
    enabled: true,
    strategy: 'round-robin',
    prefer: 'fast',
    maxAttempts: 3,
    stickyMinutes: 0,
    ...overrides,
  })
  assert.equal(created.ok, true, JSON.stringify(created.error))
  return created.route as ModelRoute
}

const select = (route: ModelRoute) => autoRouter.select(REQUEST, 'round-robin', undefined, route)

/** 记一次真实派发（账号级全局键）：`select()` 的 dispatchCount 就从这里读。 */
function seedDispatch(providerId: string, accountId: string) {
  dispatchLedger.record(providerId, `${providerId}-upstream`, undefined, undefined, accountId)
}

beforeEach(() => {
  autoRouter.reset()
  dispatchLedger.reset()
})

after(() => {
  autoRouter.reset()
  dispatchLedger.reset()
  harness.dispose()
})

test('pool + least-used：唯一冷模型领前；order/缺省不扰动自然队首', () => {
  const leastUsed = makeRoute({ modelScope: 'pool', poolDispatch: 'least-used' })
  const order = makeRoute({ modelScope: 'pool' })

  // 账本全局共享：记 Beta-Lite 之外的三家，pb 保持 dispatchCount 0（最冷）。
  seedDispatch('pa', 'pa-acct1')
  seedDispatch('pc', 'pc-acct1')
  seedDispatch('pf', 'pf-acct1')

  assert.equal(
    select(order).candidates[0].displayName,
    'Alpha-Flash',
    'order（缺省）即便账本有读数也原样保自然打分序（免费那家领先）',
  )
  assert.equal(
    select(leastUsed).candidates[0].displayName,
    'Beta-Lite',
    'least-used 把唯一没派发过的簇拉到队首 —— 坐实 select() 真调了 applyPoolDispatch',
  )
})

test('single 作用域：配了 least-used 也不越作用域，仍只留自然队首那一个模型', () => {
  const single = makeRoute({ modelScope: 'single', poolDispatch: 'least-used' })
  seedDispatch('pa', 'pa-acct1')
  seedDispatch('pc', 'pc-acct1')
  seedDispatch('pf', 'pf-acct1')

  const decision = select(single)
  assert.equal(decision.candidates[0].displayName, 'Alpha-Flash',
    'single 裁到自然队首模型，策略不把它换掉（若越作用域会变成 Beta-Lite）')
  assert.deepEqual(
    [...new Set(decision.candidates.map(candidate => candidate.displayName))],
    ['Alpha-Flash'],
    'single 一轮只服务一个模型',
  )
})
