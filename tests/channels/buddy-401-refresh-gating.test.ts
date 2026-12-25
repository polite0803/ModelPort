/**
 * 401/403/11140 的「刷新门控」回归测试（2026-12-21，「账号被连续拉下线」
 * 代码侧触发器修复，另一半在 `buddy-auth-single-flight.test.ts`）。
 *
 * 背景：旧实现里 401/403/11140 一律先 `refresh()` 一次再换号。403/11140 是
 * **业务级拒绝**（额度 / 模型权限 / 安全策略拦截）——会话活着、凭据没坏；
 * 此时刷新只会白转一圈 refresh_token（轮换制下旧 token 立即作废），让同一
 * 会话的另一个持有方（例如桌面端客户端）手里的 refresh_token 变旧，它下次
 * 刷新就是重放，平台据此吊销整个会话。
 *
 * 契约：
 * 1. 401 ⇒ 刷新恰好一次（这是刷新唯一可能产出可用新凭据的情形）；
 * 2. 403（非 11140 业务拦截）⇒ **绝不**刷新，直接换号/收口报错；
 * 3. 11140（安全策略拦截）⇒ **绝不**刷新，按拦截口径收口。
 *
 * 用 esbuild 按生产别名打包真实 `buddy-adapter.ts`（与 `buddy-online-models.test.ts`
 * 同一套 harness），fake `fetchImpl` 模拟聊天端点回指定状态码，
 * `refresh` 是计数 spy。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR = join(ROOT, 'vendor', 'channel-pack')
const VENDOR_SRC = join(VENDOR, 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

async function loadHarness(t: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-401-refresh-gating-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export { BuddyAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-adapter.ts'))};`,
        `export { CODEBUDDY } from ${JSON.stringify(join(VENDOR_SRC, 'product.ts'))};`,
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    logLevel: 'warning',
    alias: {
      '@deepseek-ai/dsh-llm': join(COMPAT, 'dshLlm.ts'),
      '@deepseek-ai/dsh-credentials': join(COMPAT, 'dshCredentials.ts'),
      '@deepseek-ai/cordis': join(COMPAT, 'cordis.ts'),
      '@deepseek-ai/schemastery': join(COMPAT, 'schemastery.ts'),
      '@deepseek-ai/dsh-agent': join(COMPAT, 'dshAgent.ts'),
    },
    plugins: [{
      name: 'channel-pack-compat',
      setup(build) {
        build.onResolve({ filter: /^undici$/ }, args => {
          if (!args.importer.startsWith(VENDOR + sep)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(VENDOR + sep)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
  const mod = await import(pathToFileURL(outfile).href)
  return { BuddyAdapter: mod.BuddyAdapter, CODEBUDDY: mod.CODEBUDDY }
}

function makeAdapter(BuddyAdapter, CODEBUDDY, { status, body = '<html>edge</html>' }) {
  let refreshCalls = 0
  let chatCalls = 0
  const fetchImpl = async (url: unknown) => {
    if (String(url).includes('/v2/chat/completions')) {
      chatCalls += 1
      return new Response(body, { status, headers: { 'Content-Type': 'text/html' } })
    }
    // /v3/config 等：空目录即可（回退静态表）。
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const adapter = new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    product: CODEBUDDY,
    resolveCredential: async () => ({
      access_token: 'test-token',
      refresh_token: 'test-refresh',
      expires_at: String(Date.now() + 3_600_000),
    }),
    refresh: async () => {
      refreshCalls += 1
    },
    fetchRemoteModels: async () => [],
    fetchImpl,
  })
  return {
    adapter,
    refreshCalls: () => refreshCalls,
    chatCalls: () => chatCalls,
  }
}

async function streamOnce(adapter) {
  let error: unknown
  try {
    for await (const _chunk of adapter.stream({ model: 'buddy', messages: [{ role: 'user', content: 'hi' }] })) {
      // 消费到抛错为止
    }
  } catch (caught) {
    error = caught
  }
  return error
}

test('401 ⇒ 刷新恰好一次，重试后仍 401 ⇒ 收口报「所有账号均被拒绝」', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, { status: 401 })

  const error = await streamOnce(h.adapter)

  assert.ok(error !== undefined, '401 且刷新后仍 401 必须抛出可诊断错误')
  assert.equal(h.refreshCalls(), 1, '401 是刷新唯一可能产出可用凭据的情形，恰好刷一次')
  assert.equal(h.chatCalls(), 2, '刷新后重发一次')
  const message = String(error instanceof Error ? error.message : error)
  assert.match(message, /所有账号均被拒绝/, '收口报错必须保留「换号耗尽」口径')
  assert.match(message, /HTTP 401/)
})

test('403（非 11140）⇒ 绝不刷新，直接收口（旧实现会白转一圈 refresh_token）', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, { status: 403 })

  const error = await streamOnce(h.adapter)

  assert.ok(error !== undefined, '403 必须抛出可诊断错误')
  assert.equal(h.refreshCalls(), 0, '403 是业务级拒绝：会话活着，刷新只会白转 refresh_token')
  assert.equal(h.chatCalls(), 1, '不重发（无账号池可换）')
  const message = String(error instanceof Error ? error.message : error)
  assert.match(message, /HTTP 403/, '收口报错必须带上真实状态码')
})

test('11140 安全策略拦截 ⇒ 绝不刷新，按拦截口径收口', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, {
    status: 400,
    body: JSON.stringify({ code: 11140, message: '该账号已被安全策略拦截' }),
  })

  const error = await streamOnce(h.adapter)

  assert.ok(error !== undefined, '11140 必须抛出可诊断错误')
  assert.equal(h.refreshCalls(), 0, '11140 是账号级策略拦截：刷新无益且有害（白转 refresh_token）')
  const message = String(error instanceof Error ? error.message : error)
  assert.match(message, /11140|安全策略|策略拦截/, '收口必须按策略拦截口径而非认证失败')
})

test('401 但报文是 11140 安全策略拦截 ⇒ 绝不刷新（401 不能盖过业务拒绝判据）', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, {
    status: 401,
    body: JSON.stringify({ code: 11140, message: 'request illegal' }),
  })

  const error = await streamOnce(h.adapter)

  assert.ok(error !== undefined)
  assert.equal(h.refreshCalls(), 0, '401 外壳 + 11140 业务码属于内容级拦截，刷新只会白转 refresh_token')
  assert.equal(h.chatCalls(), 1, '不刷新也不重发')
})

test('401 但报文是 11128 渠道校验拦截 ⇒ 绝不刷新', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, {
    status: 401,
    body: JSON.stringify({ code: 11128, msg: 'request illegal', displayTips: '可能不是官方客户端发出的' }),
  })

  const error = await streamOnce(h.adapter)

  assert.ok(error !== undefined)
  assert.equal(h.refreshCalls(), 0, '11128 是渠道校验拦截，不是凭据过期')
  assert.equal(h.chatCalls(), 1)
})

test('401 但报文声明账号停止服务 ⇒ 绝不刷新（也不该被当成 token 失效去轮换）', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, {
    status: 401,
    body: JSON.stringify({ message: '账号已停止提供服务，请通过官方渠道使用' }),
  })

  const error = await streamOnce(h.adapter)

  assert.ok(error !== undefined)
  assert.equal(h.refreshCalls(), 0, '停服账号刷新无意义，且会消耗轮换制 refresh_token')
  assert.equal(h.chatCalls(), 1)
})

