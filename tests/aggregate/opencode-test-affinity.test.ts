/**
 * 聚合模型测试路径的 OpenCode 会话亲和头门。
 *
 * OpenCode 上游（`opencode.ai`）在鉴权之前先查会话亲和头：缺了直接 400
 * `MissingSessionID`，Key 都轮不到检查 —— 2026-11-11 受控探测的结论（见
 * `src/main/proxy/utils/opencodeAffinity.ts` 模块头）。转发路径
 * （`forwarder.ts::buildHeaders`）早已发头；聚合页「测试」按钮走的
 * `aggregateProviderManager.testModel` 没发，35 个模型全部死在同一个 400 上。
 * 这里钉住：测试请求也发同一组四同值头（账号级派生值），非 OpenCode 上游
 * 一个头都不加。
 *
 * `src/main/**` 一律经 harness 的 resolve 钩子动态加载（见
 * `tests/routes/loader-hooks.mjs`）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import dns from 'node:dns'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const { getAggregateEntry } = await loadModule('main/providers/aggregate/registry.ts')
const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')
const { requestForwarder } = await loadModule('main/proxy/forwarder.ts')

const AFFINITY_HEADERS = [
  'x-opencode-session',
  'x-opencode-session-id',
  'x-session-affinity',
  'x-session-id',
]

interface SeenPost {
  url: string
  headers: IncomingHttpHeaders
}

let server: Server
let port = 0
let seenPosts: SeenPost[] = []

const harness = await bootstrapStore({})

// 亲和头按**解析后的主机名**判（isOpencodeUpstream），测试必须保留 opencode.ai
// 这个名字，同时让连接落到本地替身上：进程级补丁 dns.lookup，把 opencode.ai
// 解析到 127.0.0.1。baseUrl 里带端口（http://opencode.ai:<port>/...），连接就
// 有了明确的落点。与 endpoint-vars.test 的「127.0.0.1 直接命中」路线互补 ——
// 那条验变量展开，这条验主机名判定。
const realLookup = dns.lookup
before(async () => {
  const patched = (
    hostname: string,
    options: dns.LookupOneOptions | dns.LookupAllOptions | dns.LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
  ): void => {
    if (hostname === 'opencode.ai') {
      // axios 的 Agent 走 opts.all 形式；两种签名都要接住。
      if ('all' in options && options.all) {
        ;(callback as unknown as (err: null, addresses: { address: string; family: number }[]) => void)(
          null,
          [{ address: '127.0.0.1', family: 4 }],
        )
        return
      }
      callback(null, '127.0.0.1', 4)
      return
    }
    realLookup(hostname, options, callback)
  }
  dns.lookup = patched as typeof dns.lookup

  server = createServer((req, res) => {
    if (req.method === 'POST') {
      seenPosts.push({ url: req.url ?? '', headers: req.headers })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"id":"cmpl-1","choices":[{"message":{"role":"assistant","content":"ok"}}]}')
      return
    }
    // GET /models：给 404，让 opencode_go 的 save 不触发在线同步也能落库。
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{"error":{"message":"no list here"}}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

after(() => {
  dns.lookup = realLookup
  server?.close()
  harness.dispose()
})

const chatModel = getAggregateEntry('opencode_go')!.models[0].id
/** opencode_go 的测试基址：真主机名 + 本地端口，靠上面的 dns 补丁落地。 */
const ocBaseAt = (suffix: string) => `http://opencode.ai:${port}${suffix}`
/** 非 OpenCode 上游的测试基址：直接回环。 */
const baseAt = (suffix: string) => `http://127.0.0.1:${port}${suffix}`

/** 四个头都在且同值；返回那个值供进一步断言。 */
function affinityValueOf(headers: IncomingHttpHeaders): string | null {
  const values = AFFINITY_HEADERS.map(name => headers[name])
  assert.ok(
    values.every(value => typeof value === 'string' && value !== ''),
    `affinity headers missing or blank: ${AFFINITY_HEADERS.map((name, i) => `${name}=${String(values[i])}`).join(', ')}`,
  )
  const [first, ...rest] = values as string[]
  for (const value of rest) {
    assert.equal(value, first, 'the four affinity headers must carry the same value')
  }
  return first
}

test('testModel against an opencode upstream sends the four same-value affinity headers', async () => {
  aggregateProviderManager.save({
    id: 'opencode_go',
    baseUrl: ocBaseAt('/zen/go/v1'),
    apiKeys: ['sk-oc-test'],
    models: [chatModel],
  })

  seenPosts = []
  const tested = await aggregateProviderManager.testModel('opencode_go', chatModel)
  assert.equal(tested.success, true)

  assert.equal(seenPosts.length, 1)
  const post = seenPosts[0]
  assert.equal(post.url, '/zen/go/v1/chat/completions')

  const value = affinityValueOf(post.headers)
  assert.ok(value!.startsWith('mp-'), `affinity value should be mp-<hex>, got ${value}`)
  // 亲和头之外不多发身份声明：project / client / request 是 v1 专用或冒充行，
  // 过闸不需要（模块头注释的受控探测结论）。
  for (const forbidden of ['x-opencode-project', 'x-opencode-client', 'x-opencode-request']) {
    assert.equal(post.headers[forbidden], undefined, `${forbidden} must not be sent`)
  }
  assert.equal(post.headers.authorization, 'Bearer sk-oc-test')
  assert.match(
    String(post.headers['user-agent'] ?? ''),
    /^ModelPort(\/|$)/,
    'OpenCode test requests must identify with a non-generic UA, not axios/…',
  )
})

test('the affinity value is stable for the same account across calls', async () => {
  seenPosts = []
  await aggregateProviderManager.testModel('opencode_go', chatModel)
  await aggregateProviderManager.testModel('opencode_go', chatModel)

  assert.equal(seenPosts.length, 2)
  const first = affinityValueOf(seenPosts[0].headers)
  assert.equal(affinityValueOf(seenPosts[1].headers), first)
})

test('testModel against a non-opencode upstream sends no affinity headers', async () => {
  const cloudflareModel = getAggregateEntry('cloudflare')!.models[0].id
  aggregateProviderManager.save({
    id: 'cloudflare',
    baseUrl: baseAt('/client/v4/accounts/acct-1/ai/v1'),
    apiKeys: ['sk-cf-test'],
    pathVars: { account_id: 'acct-1' },
    models: [cloudflareModel],
  })

  seenPosts = []
  const tested = await aggregateProviderManager.testModel('cloudflare', cloudflareModel)
  assert.equal(tested.success, true)

  assert.equal(seenPosts.length, 1)
  for (const name of AFFINITY_HEADERS) {
    assert.equal(seenPosts[0].headers[name], undefined, `${name} must not be sent to a non-opencode upstream`)
  }
})

test('the forwarder sends the affinity headers and a compliant UA on OpenCode hosts', async () => {
  const provider = {
    id: 'oc-forward-test',
    name: 'OpenCode Go Forward Test',
    type: 'aggregate',
    aggregateId: 'opencode_go',
    authType: 'token',
    apiEndpoint: ocBaseAt('/zen/go/v1'),
    chatPath: '/chat/completions',
    headers: {},
    enabled: true,
    createdAt: 1,
    updatedAt: 2,
    supportedModels: [chatModel],
    modelMappings: {},
  } as never
  const account = {
    id: 'oc-forward-acct',
    providerId: 'oc-forward-test',
    name: 'oc forward key',
    credentials: { apiKey: 'sk-oc-test' },
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
  } as never
  const request = {
    model: chatModel,
    messages: [{ role: 'user', content: 'ping' }],
    stream: false,
    requestId: 'oc-forward-test',
  } as never
  const contextWith = (clientUserAgent?: string) => ({
    requestId: 'oc-forward-test',
    providerId: 'oc-forward-test',
    accountId: 'oc-forward-acct',
    model: chatModel,
    actualModel: chatModel,
    startTime: Date.now(),
    isStream: false,
    ...(clientUserAgent === undefined ? {} : { clientUserAgent }),
  })

  seenPosts = []
  await requestForwarder.forwardChatCompletion(
    request, account, provider, chatModel, contextWith(), { maxRetries: 0 },
  )
  assert.equal(seenPosts.length, 1)
  affinityValueOf(seenPosts[0].headers)
  assert.match(String(seenPosts[0].headers['user-agent'] ?? ''), /^ModelPort(\/|$)/)

  seenPosts = []
  await requestForwarder.forwardChatCompletion(
    request, account, provider, chatModel, contextWith('Python-urllib/3.13'), { maxRetries: 0 },
  )
  assert.equal(seenPosts.length, 1)
  assert.match(
    String(seenPosts[0].headers['user-agent'] ?? ''),
    /^ModelPort(\/|$)/,
    'a generic library UA must not be forwarded to OpenCode',
  )

  seenPosts = []
  await requestForwarder.forwardChatCompletion(
    request, account, provider, chatModel, contextWith('claude-cli/2.1.4 (external, cli)'), { maxRetries: 0 },
  )
  assert.equal(seenPosts.length, 1)
  assert.equal(
    seenPosts[0].headers['user-agent'],
    'claude-cli/2.1.4 (external, cli)',
    'a real coding-agent UA must be preserved',
  )
})
