/**
 * auto 路由下同一家多把 Key 被上游 429 后，下一轮仍应轮到另一把 Key。
 *
 * 这个用例复现的是现网 Agnes 四把 Key 的请求历史：队首一直打到限流，
 * 但下一笔请求仍从同一把 Key 开始。判据不是「有没有换家」，而是同一模型
 * 同家账号池里是否真的看到了不同的 accountId。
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
      autoRouting: { enabled: true, maxAttempts: 4, stickyMinutes: 30, prefer: 'balanced' },
    },
  },
})
harness.storeManager.addProvider({
  id: 'agnes', name: 'Agnes CN', type: 'aggregate', authType: 'token',
  apiEndpoint: 'http://127.0.0.1:1/v1', chatPath: '/chat/completions',
  headers: {}, enabled: true, createdAt: 1, updatedAt: 2,
  supportedModels: ['agnes-3.0-flash'], modelMappings: { 'agnes-3.0-flash': 'agnes-3.0-flash' },
  modelCapabilities: { 'agnes-3.0-flash': { tier: 'balanced' } },
} as never)
for (const id of ['key-1', 'key-2', 'key-3', 'key-4']) {
  harness.storeManager.addAccount({
    id, providerId: 'agnes', name: id, credentials: { token: `t-${id}` },
    status: 'active', createdAt: 1, updatedAt: 2, supportedModels: ['agnes-3.0-flash'],
  } as never)
}
const route = harness.storeManager.createRoute({
  name: 'auto', enabled: true, strategy: 'round-robin', prefer: 'balanced',
  maxAttempts: 4, modelScope: 'single', stickyMinutes: 30,
}) as { ok: boolean; route?: import('../../src/shared/types.ts').ModelRoute }
assert.equal(route.ok, true)

const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')
const { dispatchLedger } = await loadModule('main/proxy/dispatchLedger.ts')
const request = {
  model: 'auto',
  messages: [{ role: 'user', content: 'hi' }],
} as ChatCompletionRequest

test('429 限流后下一轮换到另一把 Key，粘性不把会话钉在被限流的 Key 上', () => {
  dispatchLedger.reset()
  autoRouter.reset()
  const picks: string[] = []
  for (let index = 0; index < 4; index += 1) {
    const decision = autoRouter.select(request, 'round-robin', undefined, route.route)
    const chosen = decision.candidates[0]!
    picks.push(chosen.account.id)
    // 模拟转发链：这次选中的 Key 被 429 后链内其余 Key 顶上，最终成功者是链尾。
    autoRouter.rememberRoute(decision.conversationKey, decision.candidates[decision.candidates.length - 1]!, decision.route)
    dispatchLedger.record(chosen.provider.id, chosen.actualModel, Date.now(), route.route!.name, chosen.account.id)
    harness.storeManager.recordAggregateQuotaExhaustion('agnes', {
      accountId: chosen.account.id, accountName: chosen.account.name,
      modelId: chosen.actualModel, reason: 'quota-exhausted', status: 429,
      message: 'daily quota exhausted', asOf: new Date().toISOString(),
    })
  }
  assert.equal(picks[0], 'key-1')
  assert.equal(new Set(picks).size, 4, `四把 Key 都该被轮到：${JSON.stringify(picks)}`)
  dispatchLedger.reset()
  autoRouter.reset()
})
