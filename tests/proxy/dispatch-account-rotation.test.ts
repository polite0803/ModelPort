/**
 * 同 provider + 模型的多把 Key 必须在账本里各记一份。
 *
 * 旧账本键不含 accountId：同一条通道每轮都被算成「刚派过」，公平轮转与
 * 加权份额都无法把冷 Key 推上来；配合宿主粘性，请求就永久压在一把 Key 上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatCompletionRequest } from '../../src/main/proxy/types.ts'
import type { ModelRoute } from '../../src/shared/types.ts'
import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const harness = await bootstrapStore({
  initialData: {
    providers: [], accounts: [],
    config: { routes: {}, autoRouting: { enabled: true, maxAttempts: 2, stickyMinutes: 30, prefer: 'balanced' } },
  },
})
const { accountDispatchKeyOf, dispatchKeyOf, dispatchLedger } =
  await loadModule('main/proxy/dispatchLedger.ts')
harness.storeManager.addProvider({
  id: 'multi', name: 'Multi Key', type: 'custom', authType: 'token',
  apiEndpoint: 'http://127.0.0.1:1/v1', chatPath: '/chat/completions',
  headers: {}, enabled: true, createdAt: 1, updatedAt: 2,
  supportedModels: ['Shared'], modelMappings: { Shared: 'shared-upstream' },
  modelCapabilities: { Shared: { tier: 'balanced' } },
} as never)
for (const id of ['key-a', 'key-b']) {
  harness.storeManager.addAccount({
    id, providerId: 'multi', name: id, credentials: { token: `t-${id}` },
    status: 'active', createdAt: 1, updatedAt: 2, supportedModels: ['Shared'],
  } as never)
}
const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')
test('账本按 (provider, model, account) 分别计数，兼容原模型级键', () => {
  dispatchLedger.reset()
  const now = Date.now()
  dispatchLedger.record('pool', 'model-x', now, undefined, 'key-a')
  dispatchLedger.record('pool', 'model-x', now, undefined, 'key-a')
  dispatchLedger.record('pool', 'model-x', now, undefined, 'key-b')
  const snapshot = dispatchLedger.snapshot(now)
  assert.equal(snapshot.counts.get(dispatchKeyOf('pool', 'model-x')), 3)
  assert.equal(snapshot.counts.get(accountDispatchKeyOf('pool', 'model-x', 'key-a')), 2)
  assert.equal(snapshot.counts.get(accountDispatchKeyOf('pool', 'model-x', 'key-b')), 1)
  dispatchLedger.reset()
})

const route = harness.storeManager.createRoute({
  name: 'multi-route', enabled: true, strategy: 'round-robin', prefer: 'balanced',
  maxAttempts: 2, modelScope: 'single', stickyMinutes: 30,
}) as { ok: boolean; route?: ModelRoute }
assert.equal(route.ok, true)
const request = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] } as ChatCompletionRequest

test('自动路由在同模型多 Key 间按账号派发数轮转，粘性不把账号钉死', () => {
  dispatchLedger.reset()
  autoRouter.reset()
  const picked = []
  for (let index = 0; index < 4; index += 1) {
    const decision = autoRouter.select(request, 'round-robin', undefined, route.route)
    const first = decision.candidates[0]!
    picked.push(first.account.id)
    // 真实转发器在成功尝试后把这一跳记进账本；测试必须模拟同一次写入，
    // 否则路由看不到派发欠债，当然会把所有请求压回账号 a。
    dispatchLedger.record('multi', 'shared-upstream', Date.now(), route.route?.name, first.account.id)
  }
  assert.deepEqual(picked, ['key-a', 'key-b', 'key-a', 'key-b'], JSON.stringify(picked))
  dispatchLedger.reset()
})
