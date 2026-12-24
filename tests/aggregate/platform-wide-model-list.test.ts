/**
 * 平台全量目录条目（`platformWideModelList`）的同步门。
 *
 * 京东云的 plan 端点（tokenPlan / coding）的 `/models` 返回的是**整个平台的模型存货**
 * （392 条 `cl-*` 目录），不是套餐的调用权限：逐个调用套餐未覆盖的目录模型一律
 * 403 No permission，套餐模型调用值（`maas-token-latest`）才通。把那份目录同步进
 * 模型账本，等于往路由池里灌几百个注定 403 的模型。
 *
 * 这里钉住三件事：
 * 1. 目录把两个 JD 条目都标了 `platformWideModelList`，且没有别的条目被误标；
 * 2. 这类条目的 `syncModels` **不出网**：把账本对齐回目录基线，此前同步进来的
 *    目录模型全部移除、缺的基线补回来，`modelSource` 按 `catalog` 上报；
 * 3. 对照：没旗标的条目仍走上游 /models 探测（出网那一步确实发生）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const { AGGREGATE_REGISTRY, getAggregateEntry } = await loadModule('main/providers/aggregate/registry.ts')

test('the platform-wide entries are marked and nobody else is', () => {
  for (const id of ['jd_token_plan', 'jd_coding_plan', 'modelscope']) {
    const entry = getAggregateEntry(id)
    assert.ok(entry, `${id} must be in the catalogue`)
    assert.equal(
      entry!.platformWideModelList,
      true,
      `${id}: /models is the platform catalogue, sync must not align to it`,
    )
    assert.ok(entry!.models.length > 0, `${id}: the baseline is the only trusted ledger`)
  }
  // 没有别的条目被误标。
  const marked = AGGREGATE_REGISTRY.filter(entry => entry.platformWideModelList)
  assert.deepEqual(
    marked.map(entry => entry.id).sort(),
    ['jd_coding_plan', 'jd_token_plan', 'modelscope'],
  )
})

/* ------------------------------------------------------------------ */
/* 管理器层：账本被平台目录污染后，同步把账本对齐回基线、且全程不出网    */
/* ------------------------------------------------------------------ */

interface SeenRequest {
  method: string
  url: string
}

let server: Server
let port = 0
let seen: SeenRequest[] = []

const harness = await bootstrapStore({})
const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')

before(async () => {
  // 替身清单端点：OpenAI 形状回一条目录模型。旗标条目不会请求它——
  // 真被请求到就断言失败（seen 非空）。
  server = createServer((_req, res) => {
    seen.push({ method: _req.method ?? 'GET', url: _req.url ?? '' })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"data":[{"id":"cl-hk-4-5-c"}]}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

after(() => {
  server?.close()
  harness.dispose()
})

const baseAt = (suffix: string) => `http://127.0.0.1:${port}${suffix}`

const ledgerIds = (providerId: string): string[] => {
  const provider = harness.storeManager.getProviderById(providerId)!
  return Object.values(provider.modelMappings ?? {})
}

test('syncing a platform-wide entry realigns the ledger to the baseline without network', async () => {
  aggregateProviderManager.save({
    id: 'jd_token_plan',
    baseUrl: baseAt('/tokenPlan/openai/v1'),
    apiKeys: ['jd-token-plan-key'],
    // 模拟一次普通同步灌进来的污染：基线 + 三个平台目录模型。
    models: ['maas-token-latest', 'cl-hk-4-5-c', 'cl-fa-5-1-c', 'cl-op-5-5-a'],
  })
  assert.deepEqual(ledgerIds('jd_token_plan'), ['maas-token-latest', 'cl-hk-4-5-c', 'cl-fa-5-1-c', 'cl-op-5-5-a'])

  seen = []
  const result = await aggregateProviderManager.syncModels('jd_token_plan')

  assert.equal(result.success, true, result.detail)
  assert.equal(result.modelSource, 'catalog')
  assert.equal(result.addedCount, 0)
  assert.equal(result.removedCount, 3)
  assert.equal(result.modelCount, 1)
  assert.deepEqual(ledgerIds('jd_token_plan'), ['maas-token-latest'])
  // 全程零请求：平台目录条目不出网。
  assert.deepEqual(seen, [])
})

test('a polluted ledger missing the baseline model is restored on sync', async () => {
  // 账本里只剩目录模型（基线被某次对账删掉的极端情形）：同步把基线补回来。
  aggregateProviderManager.save({
    id: 'jd_coding_plan',
    baseUrl: baseAt('/coding/openai/v1'),
    apiKeys: ['jd-coding-key'],
    models: ['cl-hk-4-5-zl-jy', 'cl-sn-5-5-b'],
  })

  seen = []
  const result = await aggregateProviderManager.syncModels('jd_coding_plan')

  const baseline = getAggregateEntry('jd_coding_plan')!.models.map(model => model.id)
  assert.equal(result.success, true, result.detail)
  assert.equal(result.modelSource, 'catalog')
  assert.equal(result.removedCount, 2)
  assert.equal(result.addedCount, baseline.length)
  assert.equal(result.modelCount, baseline.length)
  assert.deepEqual(
    [...ledgerIds('jd_coding_plan')].sort(),
    [...baseline].sort(),
  )
  assert.deepEqual(seen, [])
})

test('an unflagged entry still probes upstream', async () => {
  // 对照：没旗标的条目照旧出网探测 /models（回环替身接住），清单按上游答案对齐。
  const cloudflare = getAggregateEntry('cloudflare')!
  aggregateProviderManager.save({
    id: 'cloudflare',
    baseUrl: baseAt('/client/v4/accounts/{account_id}/ai/v1'),
    apiKeys: ['sk-test-pw'],
    pathVars: { account_id: 'acct-pw' },
    models: [cloudflare.models[0].id],
  })

  seen = []
  const result = await aggregateProviderManager.syncModels('cloudflare')

  assert.equal(result.success, true, result.detail)
  assert.equal(result.modelSource, 'upstream')
  assert.ok(
    seen.some(row => row.method === 'GET' && row.url.endsWith('/models')),
    'an ordinary entry must still probe its /models endpoint',
  )
  assert.deepEqual(ledgerIds('cloudflare'), ['cl-hk-4-5-c'])
})
