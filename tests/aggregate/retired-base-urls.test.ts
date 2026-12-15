/**
 * 退役 baseUrl 的启动迁移回归（2026-12-15 用户报「天翼 5 个模型测试全部失败」）。
 *
 * 根因：记录里的 `apiEndpoint` 仍指旧文档示例地址 `ai.ctaigw.cn/v1`，而 Key 是
 * 在线推理服务组在 `api-maas.teleai.com.cn` 上签发的——地址与凭据不同套，chat
 * 端点全 401「ApiKey不正确」。目录条目早已钉新地址，但 `repairRetiredBaseUrls()`
 * 的退役表里没有天翼旧地址，启动时永远不修，测试每次撞旧地址。
 *
 * 用 axios 拦截器把所有出网请求按 host stub 掉（不出网），断言：
 * 1. `testModel()` 对指向旧地址的记录先迁移再发请求——请求命中的是新地址的 host；
 * 2. 迁移写回存储，后续读取看到的是新地址；
 * 3. 用户自己改过的地址（非退役表精确匹配）一律不动。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import axios from 'axios'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const KEY = 'ctyun-regression-key-0123456789'
const OLD_HOST = 'ai.ctaigw.cn'
const NEW_HOST = 'api-maas.teleai.com.cn'

const harness = await bootstrapStore({})
const registry = await loadModule('main/providers/aggregate/registry.ts')
const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')
const { storeManager } = await loadModule('main/store/store.ts')

const ctyunEntry = registry.getAggregateEntry('ctyun_token')!
const NEW_BASE = ctyunEntry.baseUrl
const OLD_BASE = 'https://ai.ctaigw.cn/v1'

/** 拦截到的每个请求 host（按顺序），以及按 host 归类的假响应。 */
const hostsSeen: string[] = []
let defaultAdapter: typeof axios.defaults.adapter | undefined

/** 测试适配器：不出网，按 config.url 的 host 假答。 */
function stubAdapter(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const url = String(config.url ?? '')
  const host = new URL(url).hostname
  hostsSeen.push(host)
  const payload = url.includes('/models')
    ? { data: [{ id: 'teleai-stub-model' }] }
    : { id: 'chatcmpl-stub', choices: [{ message: { role: 'assistant', content: 'pong' } }] }
  return Promise.resolve({
    data: payload,
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    config,
  })
}

before(async () => {
  // 不出网：换掉默认适配器，凡打到两个真实 host 的请求就地假答。
  defaultAdapter = axios.defaults.adapter
  axios.defaults.adapter = stubAdapter as typeof axios.defaults.adapter

  // 记录按用户现场的形状落库：地址 = 旧文档示例，Key 已经存在。
  // 模型清单给一个真实 id，testModel 的 unknown_model 前置检查才有东西可过。
  aggregateProviderManager.save({
    id: 'ctyun_token',
    baseUrl: OLD_BASE,
    apiKeys: [KEY],
    models: ['teleai-stub-model'],
  })
})

after(() => {
  axios.defaults.adapter = defaultAdapter
  harness.dispose()
})

test('记录指向旧地址时，testModel 先迁移再请求（新 host 被命中、旧 host 一次都没去）', async () => {
  hostsSeen.length = 0
  const result = await aggregateProviderManager.testModel('ctyun_token', 'ctyun_token/teleai-stub-model')
  assert.equal(result.success, true, `测试应通过：${JSON.stringify(result)}`)
  assert.deepEqual(hostsSeen, [NEW_HOST], '请求必须落到新地址，绝不发往旧地址')
})

test('迁移写回存储：记录的 apiEndpoint 变成目录钉的新地址', () => {
  const provider = storeManager.getProviderById('ctyun_token')
  assert.ok(provider)
  assert.equal(provider!.apiEndpoint, NEW_BASE)
})

test('用户自己改过的地址不在退役表精确匹配内，一律不动', async () => {
  // 形状不同的变体（带尾斜杠 / 不同的旧域）都不在精确匹配内：落到替身里应保持原样。
  const untouched = 'https://ai.ctaigw.cn/v1/custom'
  aggregateProviderManager.save({
    id: 'ctyun_token',
    baseUrl: untouched,
    apiKeys: [KEY],
    models: ['teleai-stub-model'],
  })
  hostsSeen.length = 0
  await aggregateProviderManager.testModel('ctyun_token', 'ctyun_token/teleai-stub-model')
  const provider = storeManager.getProviderById('ctyun_token')
  assert.equal(provider!.apiEndpoint, untouched, '非精确匹配的地址不能被迁移改写')
  assert.ok(hostsSeen.every(h => h === OLD_HOST))
})
