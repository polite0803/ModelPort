/**
 * 聚合详情把逐模型「本应用账本实测」带过去，且不因估算数字影响任何判定。
 * 用真实 store harness：账号 / 账本都落在临时目录，避免替身掩盖接线错误。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const KEY = 'sk-opencode-go-000000000000000000'

await bootstrapStore({
  initialData: {
    providers: [{
      id: 'opencode_go',
      name: 'OpenCode Go',
      type: 'aggregate',
      authType: 'token',
      apiEndpoint: 'https://opencode.ai/zen/go/v1',
      chatPath: '/chat/completions',
      headers: {},
      enabled: true,
      createdAt: 1,
      updatedAt: 2,
      supportedModels: ['opencode_go/kimi-k3'],
      modelMappings: { 'opencode_go/kimi-k3': 'kimi-k3' },
    }],
    accounts: [{
      id: 'acct-go',
      providerId: 'opencode_go',
      name: 'go key',
      credentials: { apiKey: KEY },
      status: 'active',
      createdAt: 1,
      updatedAt: 2,
    }],
  },
})

const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')
const { storeManager } = await loadModule('main/store/store.ts')

test('detail carries per-model ledger readings only for models with official estimates', () => {
  const ledger = storeManager.getQuotaLedger()
  const now = Date.now()
  ledger.record('opencode_go', 'acct-go', 'kimi-k3', { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, now - 1000)
  ledger.record('opencode_go', 'acct-go', 'kimi-k3', { promptTokens: 20, completionTokens: 10, totalTokens: 30 }, now - 500)
  ledger.record('opencode_go', 'acct-go', 'not-in-catalog', { promptTokens: 99, completionTokens: 0, totalTokens: 99 }, now)

  const detail = aggregateProviderManager.detail('opencode_go')
  assert.ok(detail)
  const kimi = detail.estimatedUsage?.find(row => row.modelId === 'kimi-k3')
  assert.ok(kimi)
  assert.ok(kimi.fiveHour.requests >= 2)
  assert.ok(kimi.month.requests >= 2)
  assert.ok(kimi.fiveHour.tokens >= 45)
  assert.ok(!detail.estimatedUsage?.some(row => row.modelId === 'not-in-catalog'))
  assert.ok(!Object.keys(detail).some(key => /estimat|usd/i.test(key) && key !== 'estimatedUsage'))
})

test('without a configured entry the detail path is still safe', () => {
  assert.equal(aggregateProviderManager.detail('does-not-exist'), null)
})
