/**
 * 钉的名字匹配口径（用户报障 2026-12-02）：钉的池收窄、提升、归因必须与
 * `applyModelNamePin` / `applyManualModelSelection` 同一口径 —— 两侧 trim、
 * 大小写不敏感。
 *
 * 缺陷形态：`pinScopeFilter` 曾用 `===` 精确比较。同一条钉引用在 `pinModels` /
 * `includeModels` 里认（`keyOf` 小写不敏感），在钉的池收窄里却不认 —— 收窄后
 * 空池 + 钉「拒绝并保留」处置 = 持续 503，且钉永远不被清。真实触发路径：
 * 路由 `includeModels` 里留存的旧大小写变体（如 `Loomy (讯飞) / qwen 3.8 flash`，
 * 目录规范名是 `Qwen 3.8 Flash`）被控制台菜单按原样落钉，从此每一轮都失配。
 *
 * fixture：mp 家两颗模型（Pin-A / Pin-B，对应上游 mp-a / mp-b）+ mq 家一颗。
 */
import { test, after } from 'node:test'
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
        stickyMinutes: 30,
        prefer: 'balanced',
        poolStrategies: [],
      },
    },
  },
})
const sm = harness.storeManager

const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')

after(() => {
  harness.dispose()
})

sm.addProvider({
  id: 'mp',
  name: 'Case Pin Provider',
  type: 'custom',
  authType: 'token',
  apiEndpoint: 'http://127.0.0.1:1/v1',
  chatPath: '/chat/completions',
  headers: {},
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
  supportedModels: ['Pin-A', 'Pin-B'],
  modelMappings: { 'Pin-A': 'mp-a', 'Pin-B': 'mp-b' },
} as never)
sm.addAccount({
  id: 'mp-acct',
  providerId: 'mp',
  name: 'mp account',
  credentials: { token: 'test-token' },
  status: 'active',
  createdAt: 1,
  updatedAt: 2,
} as never)

const REQUEST = {
  model: 'auto',
  messages: [{ role: 'user', content: 'one line question' }],
} as ChatCompletionRequest

let routeCounter = 0
function makeRoute(overrides: Record<string, unknown> = {}): ModelRoute {
  const name = `case${routeCounter++}`
  const created = sm.createRoute({
    name,
    enabled: true,
    strategy: 'round-robin',
    prefer: 'balanced',
    maxAttempts: 3,
    stickyMinutes: 30,
    modelScope: 'pool',
    ...overrides,
  })
  assert.equal(created.ok, true, JSON.stringify(created.error))
  return created.route as ModelRoute
}

const select = (route: ModelRoute) => autoRouter.select(REQUEST, 'round-robin', undefined, route)

test('钉的大小写变体仍命中：pin = 「pin-a」→ 服务 Pin-A，不 pin_stale', () => {
  // 旧实现：pinScopeFilter 用 `===`，`pin-a` ≠ `Pin-A` → 空池 → 503 pin_stale 保钉。
  const route = makeRoute({ preferredModel: { providerId: 'mp', displayName: 'pin-a' } })
  const decision = select(route)
  assert.equal(decision.reason, 'pin')
  assert.equal(decision.pinStale, undefined, '大小写不同不是失效')
  assert.ok(decision.candidates.length > 0, '钉按规范名命中候选')
  assert.deepEqual([...new Set(decision.candidates.map(c => c.displayName))], ['Pin-A'])
})

test('钉名带首尾空白仍命中：pin = 「 Pin-A 」→ 服务 Pin-A', () => {
  const route = makeRoute({ preferredModel: { providerId: 'mp', displayName: ' Pin-A ' } })
  const decision = select(route)
  assert.equal(decision.reason, 'pin')
  assert.equal(decision.pinStale, undefined)
  assert.ok(decision.candidates.length > 0)
})

test('includeModels 里的旧大小写变体仍能取回模型', () => {
  // 配置漂移形态：目录规范名是 Pin-A，include 里写的是 pin-a。旧实现下 include
  // 的 keyOf 认它（小写不敏感），但 pin 独占的池收窄先把它筛掉 —— 现在两者同口径。
  const route = makeRoute({
    preferredModel: { providerId: 'mp', displayName: 'Pin-B' },
    includeModels: [{ providerId: 'mp', displayName: 'pin-a' }],
  })
  const decision = select(route)
  // 钉仍独占（裁定 2026-11-15）：收窄后只剩被钉的那颗 —— include 越不过钉。
  assert.deepEqual([...new Set(decision.candidates.map(c => c.displayName))], ['Pin-B'])
  assert.equal(decision.reason, 'pin')
})

test('钉真的不在目录时仍报 pin_stale（大小写修复不放宽失效判据）', () => {
  const route = makeRoute({ preferredModel: { providerId: 'mp', displayName: 'Pin-Z' } })
  const decision = select(route)
  assert.notEqual(decision.pinStale, undefined, '不存在的名字必须仍是失效，不是命中')
  assert.deepEqual(decision.candidates, [])
})

test('菜单的 pinned 标记按同一口径投影：小写钉名仍标在规范名行上', async () => {
  const route = makeRoute({ preferredModel: { providerId: 'mp', displayName: 'pin-a' } })
  const menu = autoRouter.routeMenu(route, 10, Date.now())
  const entry = menu.models.find(m => m.displayName === 'Pin-A')
  assert.notEqual(entry, undefined)
  assert.equal(entry!.pinned, true, 'pin-a 与 Pin-A 是同一颗钉')
})

test('switchModel 的大小写变体点名仍命中：switch 到「pin-b」成功', () => {
  const route = makeRoute()
  const result = autoRouter.switchModel({ route: route.name, model: 'pin-b' }, [route])
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.model, 'Pin-B')
})
