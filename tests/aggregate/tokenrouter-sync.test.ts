/**
 * TokenRouter 的「同步模型」回归。
 *
 * 真实现场：`/v1/models` 需要有效 Key（匿名/错误 Key 401），而公开
 * `/api/pricing` 匿名返回 183 条模型、含免费条目。这里用回环替身同时扮演
 * 两个端点，钉住三件事：
 * 1. `syncModels('tokenrouter')` 走公开 pricing，并过滤到 openai-chat 文本模型；
 * 2. 已下架模型按上游清单移除，免费模型被正确同步进来；
 * 3. `addKey` / `validateKey` 仍打 `/v1/models`，不会因为公开 pricing 200 就
 *    把任意错误 Key 判为有效。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import axios from 'axios'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

let server: Server
let port = 0
let seen: Array<{ url: string; auth: string }> = []

const harness = await bootstrapStore({})
const registry = await loadModule('main/providers/aggregate/registry.ts')
const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')

const pricingPayload = {
  success: true,
  data: [
    { model_name: 'deepseek/deepseek-v4.1-flash-1214-free', tags: 'Text', supported_endpoint_types: ['openai', 'openai-response'] },
    { model_name: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', tags: 'Text', supported_endpoint_types: ['openai'] },
    { model_name: 'anthropic/claude-sonnet-5-6-os', supported_endpoint_types: ['anthropic', 'openai'] },
    { model_name: 'dreamina-seedance-2-0-eva', tags: 'Video', supported_endpoint_types: ['openai', 'video-generation'] },
    { model_name: 'openai/gpt-5-image-mini', tags: ' Image', supported_endpoint_types: ['openai'] },
    { model_name: 'google/gemini-3-pro', tags: 'Text', supported_endpoint_types: ['gemini'] },
  ],
}

before(async () => {
  // 阻断 models.dev 兜底，避免外部目录漂移掩盖 pricing 解析结果。
  axios.interceptors.request.use(config => {
    if (String(config.url ?? '').startsWith('https://models.dev/')) {
      return Promise.reject(new axios.CanceledError('stubbed in test: models.dev unreachable'))
    }
    return config
  })
  server = createServer((req, res) => {
    const url = req.url ?? ''
    const auth = req.headers.authorization ?? ''
    seen.push({ url, auth })
    if (url === '/api/pricing') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(pricingPayload))
      return
    }
    if (url === '/v1/models') {
      if (auth !== 'Bearer valid-tokenrouter-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'deepseek/deepseek-v4.1-flash-1214-free' }] }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port

  const entry = registry.getAggregateEntry('tokenrouter')!
  entry.modelsUrl = `http://127.0.0.1:${port}/api/pricing`
  entry.keyProbeUrl = `http://127.0.0.1:${port}/v1/models`
  aggregateProviderManager.save({
    id: 'tokenrouter',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKeys: ['valid-tokenrouter-key'],
    models: ['retired/old-model', 'deepseek/deepseek-v4.1-flash-1214-free'],
  })
})

after(() => {
  server?.close()
  harness.dispose()
})

test('syncModels reads the public pricing catalogue and drops non-chat rows', async () => {
  seen = []
  const result = await aggregateProviderManager.syncModels('tokenrouter')
  assert.equal(result.success, true, result.detail)
  assert.equal(result.modelSource, 'upstream')
  assert.equal(result.addedCount, 2)
  assert.equal(result.removedCount, 1)
  assert.equal(result.modelCount, 3)

  const provider = harness.storeManager.getProviderById('tokenrouter')!
  const ids = Object.values(provider.modelMappings ?? {})
  assert.deepEqual(ids, [
    'deepseek/deepseek-v4.1-flash-1214-free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'anthropic/claude-sonnet-5-6-os',
  ])
  assert.ok(seen.some(row => row.url === '/api/pricing'))
  assert.ok(!seen.some(row => row.url === '/v1/models'), 'sync must not depend on the authenticated /v1/models list')
})

test('addKey and validateKey still hit /v1/models so public pricing cannot validate bogus keys', async () => {
  seen = []
  const added = await aggregateProviderManager.addKey('tokenrouter', 'not-a-real-key')
  assert.equal(added.success, false)
  assert.equal(added.reason, 'invalid_api_key')
  assert.ok(seen.some(row => row.url === '/v1/models' && row.auth === 'Bearer not-a-real-key'))

  const detail = aggregateProviderManager.detail('tokenrouter')!
  const accountId = detail.keys[0]!.id
  seen = []
  const validated = await aggregateProviderManager.validateKey('tokenrouter', accountId)
  assert.equal(validated.success, true)
  assert.ok(seen.some(row => row.url === '/v1/models' && row.auth === 'Bearer valid-tokenrouter-key'))
})
