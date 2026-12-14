/**
 * 天翼云星辰 TokenHub 的「添加 Key」回归。
 *
 * 用户报「HTTP 401」却看不出根因：旧 `probeKey()` 丢掉上游正文，而天翼对
 * Key 类型错误、服务组失效与地址用错都只回一句 401。用户核对的官方地址是
 * https://api-maas.teleai.com.cn/v1，旧目录里的 ai.ctaigw.cn 不能当本条目默认值。
 * 这里用回环替身驱动真 `addKey()`，钉住两件事：
 * 1. 401/403 的详情带上脱敏后的上游错误码/文案；
 * 2. 目录条目把官方 baseUrl、AppKey（在线推理）与 cp_ Key（编程 Token Plan）讲清楚，
 *    `authUrl` 指向 API Key 管理而不是体验中心，探测仍走官方 `/v1/models`。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'
import axios from 'axios'

const KEY = 'cp-secret-key-abcdefgh'
let server: Server
let port = 0
let probePath = ''
let probeAuth = ''
let probeCalls = 0

const harness = await bootstrapStore({})
const registry = await loadModule('main/providers/aggregate/registry.ts')
const ctyunEntry = registry.getAggregateEntry('ctyun_token')!
// before() 会把 modelsUrl 改到回环替身；先留下目录原值供断言。
const catalogueModelsUrl = ctyunEntry.modelsUrl
const catalogueBaseUrl = ctyunEntry.baseUrl
const { getAggregateEntry } = registry
const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')

before(async () => {
  // 先挡住 models.dev 兜底：这条测试只认替身返回的 401 正文，不能让外部目录漂移
  // 把「探测失败」变成「同步模型成功」而绕过 addKey 的鉴权判定。
  axios.interceptors.request.use(config => {
    if (String(config.url ?? '').startsWith('https://models.dev/')) {
      return Promise.reject(new axios.CanceledError('stubbed in test: models.dev unreachable'))
    }
    return config
  })
  server = createServer((req, res) => {
    probePath = req.url ?? ''
    probeCalls += 1
    probeAuth = req.headers.authorization ?? ''
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ code: '10011022', errorType: 'REQUEST_REJECTED', message: `协议入口 API Key 无效 (${KEY})` }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}/v1`
  // 目录声明的 modelsUrl 是绝对地址，这里按真实用户操作把记录和 modelsUrl
  // 一并改到回环，验证的仍是同一条 buildProbeHeaders → GET 模型清单链路。
  // save() 需要至少一把 Key；这把是占位记录，addKey() 用的是另一个 KEY。
  aggregateProviderManager.save({
    id: 'ctyun_token',
    baseUrl: base,
    apiKeys: ['ctyun-placeholder-key'],
    models: [],
  })
  // modelsUrl 是目录常量：只在测试进程里改这一个条目的字段，把探测落到回环替身；
  // 目录文件与其他条目不受影响。
  const ctyun = registry.getAggregateEntry('ctyun_token')!
  ctyun.modelsUrl = `${base}/models`
})

after(() => {
  server?.close()
  harness.dispose()
})

test('目录把在线推理 AppKey 与编程 Token Plan cp_ Key 分开说明', () => {
  const entry = getAggregateEntry('ctyun_token')
  assert.ok(entry)
  assert.equal(entry!.authUrl, 'https://ctxirang.ctyun.cn/maas/apiKeyManage')
  assert.equal(catalogueModelsUrl, 'https://api-maas.teleai.com.cn/v1/models')
  assert.equal(catalogueBaseUrl, 'https://api-maas.teleai.com.cn/v1')
  assert.match(entry!.notes, /AppKey/)
  assert.match(entry!.notes, /10011022|api_key_not_found/)
  assert.match(entry!.notes, /cp_/)
  assert.match(entry!.notes, /编程 Token Plan/)
})

test('401 详情带上上游正文，且绝不回显用户粘贴的 Key', async () => {
  probeCalls = 0
  probePath = ''
  probeAuth = ''
  const result = await aggregateProviderManager.addKey('ctyun_token', KEY)
  assert.equal(result.success, false)
  assert.equal(result.reason, 'invalid_api_key')
  assert.match(result.message!, /HTTP 401/)
  // 真实接入先发生的错误可能是「协议入口 API Key 无效」，正文摘要必须抵达界面。
  assert.match(result.message!, /协议入口 API Key 无效/)
  assert.ok(!result.message!.includes(KEY), '上游反射出来的 Key 必须被脱敏')
  assert.match(probePath, /\/v1\/models$/)
  assert.equal(probeAuth, `Bearer ${KEY}`)
})
