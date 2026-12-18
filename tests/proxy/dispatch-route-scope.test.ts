/**
 * 从真实 auto 路由请求回来的一份派发数，必须能被下一次选路读到。
 *
 * 账本键此前读过 `route.name`、写过 `undefined`：同一条路由里账号级轮转
 * （dispatchCount）永远看到 0，同模型多把 Key 按 accountId 固定排序，
 * 连续命中的那把被限流后仍反复成为队首。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatCompletionRequest } from '../../src/main/proxy/types.ts'
import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const harness = await bootstrapStore({
  initialData: {
    providers: [], accounts: [],
    config: {
      routes: {},
      autoRouting: { enabled: true, maxAttempts: 3, stickyMinutes: 0, prefer: 'balanced' },
    },
  },
})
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
const route = harness.storeManager.createRoute({
  name: 'multi-route', enabled: true, strategy: 'round-robin', prefer: 'balanced',
  maxAttempts: 3, modelScope: 'single', stickyMinutes: 0,
}) as { ok: boolean; route?: { name: string } }
assert.equal(route.ok, true)
const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')
const { accountDispatchKeyOf, dispatchLedger } = await loadModule('main/proxy/dispatchLedger.ts')
const { requestForwarder } = await loadModule('main/proxy/forwarder.ts')
const request = {
  model: 'auto',
  messages: [{ role: 'user', content: 'hi' }],
  requestId: 'dispatch-scope-probe',
} as ChatCompletionRequest

test('转发器记下的派发数能被同一条路由的选路读到，冷 Key 被推到队首', async () => {
  dispatchLedger.reset()
  autoRouter.reset()
  const decision = autoRouter.select(request, 'round-robin', undefined, route.route)
  const chosen = decision.candidates[0]!
  assert.equal(chosen.account.id, 'key-a')

  const context = {
    requestId: request.requestId,
    providerId: chosen.provider.id,
    accountId: chosen.account.id,
    model: 'auto',
    actualModel: chosen.actualModel,
    startTime: Date.now(),
    isStream: false,
    routeName: route.route!.name,
  }
  // 真转发器在发上游之前记账；这里用本地连不上的端口让调用立刻返回，
  // 不需要替身服务，也不给任何账号记冷却/故障（测试内不读最终响应）。
  await requestForwarder.forwardChatCompletion(
    request, chosen.account, chosen.provider, chosen.actualModel, context, { maxRetries: 0 }
  )

  const snapshot = dispatchLedger.snapshot(Date.now(), route.route!.name)
  assert.equal(snapshot.total, 1, '路由作用域里应读到刚发出的那一发')
  const global = dispatchLedger.snapshot(Date.now())
  assert.equal(global.counts.get(accountDispatchKeyOf('multi', 'shared-upstream', 'key-a')), 1, '全局账号账也必须有这一发，账号轮转才读得到')
  const next = autoRouter.select(request, 'round-robin', undefined, route.route)
  assert.equal(next.candidates[0]!.account.id, 'key-b', '刚派过的 Key 必须让位给冷 Key')
  dispatchLedger.reset()
  autoRouter.reset()
})
