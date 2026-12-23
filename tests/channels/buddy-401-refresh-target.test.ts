/**
 * 「多账号不离线」回归测试（2026-12-24）：刷新必须只点名**刚用的那个账号**。
 *
 * 背景：刷新端点是**轮换**制。多账号场景下，若 401 / 预发刷新去刷「池里任一
 * 可用账号」而不是**刚 401 / 刚解析出凭据的那个账号**，就会白转被刷账号的
 * refresh_token（旧 token 立即作废）—— 该账号的另一持有方（官方桌面端）手里
 * 的 refresh_token 随即变旧，它下次刷新即成重放，平台按重放吊销**整个会话**
 * （access + refresh 一起失效）：多账号使用中被逐个拉下线。
 *
 * 契约（`buddy-adapter.ts` + `buddy-auth.ts::createPoolRefresh`）：
 * 1. 401 ⇒ 刷新恰好一次，且点名**刚 401 的那个账号**；
 * 2. 预发（凭据本地已过期）⇒ 刷新恰好一次，且点名**刚解析出凭据的那个账号**；
 * 3. 无账号池（单凭据回退）⇒ 传 undefined，退回默认 ref 路径；
 * 4. createPoolRefresh 点名账号 ⇒ 只刷该账号的 ref，池里其他账号一个不碰；
 * 5. createPoolRefresh 未点名 / 点名账号已删 ⇒ 退回「任一可用账号」旧行为。
 *
 * vendor 源码不能直接 import（虚拟模块 + `.js`→`.ts` 解析），按
 * `buddy-401-refresh-gating.test.ts` 同一套 esbuild 别名打临时 bundle。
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

const PAST = String(Date.now() - 60_000)
const FUTURE = String(Date.now() + 3_600_000)
async function loadHarness(t: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-401-refresh-target-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export { BuddyAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-adapter.ts'))};`,
        `export { CODEBUDDY } from ${JSON.stringify(join(VENDOR_SRC, 'product.ts'))};`,
        `export { createPoolRefresh } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-auth.ts'))};`,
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
  return { BuddyAdapter: mod.BuddyAdapter, CODEBUDDY: mod.CODEBUDDY, createPoolRefresh: mod.createPoolRefresh }
}
function sseResponse() {
  const nl = String.fromCharCode(10)
  const frames = [
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }) + nl + nl,
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + nl + nl,
    'data: [DONE]' + nl + nl,
  ]
  return new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function makeFakePool(entries) {
  return {
    findAccountIdByCredential: async (_provider, identity) => {
      const hit = entries.find(e => e.access_token === identity)
      return hit === undefined ? "" : hit.id
    },
    findAccount: id => entries.find(e => e.id === id),
    getAvailableAccount: async () => {
      const first = entries[0]
      if (first === undefined) return null
      return { entry: first, credential: { access_token: first.access_token, refresh_token: "r-" + first.id, expires_at: FUTURE } }
    },
  }
}

function makeAdapter(BuddyAdapter, CODEBUDDY, { pool, resolve, chat }) {
  const refreshArgs = []
  let chatCalls = 0
  const fetchImpl = async url => {
    if (String(url).includes("/v2/chat/completions")) {
      chatCalls += 1
      const step = chat.length >= chatCalls ? chat[chatCalls - 1] : chat[chat.length - 1]
      if (step.ok === true) return sseResponse()
      return new Response(step.body, { status: step.status, headers: { "Content-Type": "application/json" } })
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } })
  }
  const options = {
    credentialRef: "BUDDY_ACCESS_TOKEN",
    product: CODEBUDDY,
    resolveCredential: resolve,
    refresh: async accountId => { refreshArgs.push(accountId) },
    fetchRemoteModels: async () => [],
    fetchImpl,
  }
  if (pool !== undefined) options.accountPool = pool
  const adapter = new BuddyAdapter(options)
  return { adapter, refreshArgs, chatCalls: () => chatCalls }
}

async function drainStream(adapter) {
  let error
  try {
    for await (const chunk of adapter.stream({ model: "buddy", messages: [{ role: "user", content: "hi" }] })) {
      void chunk
    }
  } catch (caught) {
    error = caught
  }
  return error
}

test('401 ⇒ 刷新恰好一次，且点名刚 401 的那个账号', async t => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const entries = [
    { id: 'acct-a', provider: 'buddy', credentialRef: 'REF_acct-a', access_token: 'A-access' },
    { id: 'acct-b', provider: 'buddy', credentialRef: 'REF_acct-b', access_token: 'B-access' },
  ]
  let resolveCalls = 0
  const resolve = async () => {
    resolveCalls += 1
    const token = resolveCalls === 1 ? "A-access" : "A-access-2"
    return { access_token: token, refresh_token: "r", expires_at: FUTURE }
  }
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, {
    pool: makeFakePool(entries),
    resolve,
    chat: [{ status: 401, body: "unauthorized" }, { ok: true }],
  })

  const error = await drainStream(h.adapter)

  assert.equal(error, undefined, "401 后刷新点名账号并重发成功，整流不应抛错")
  assert.deepEqual(h.refreshArgs, ["acct-a"], "刷新必须恰好一次且点名刚 401 的账号")
  assert.equal(h.chatCalls(), 2, "刷新后重发一次")
})

test('预发过期 ⇒ 刷新点名刚解析出凭据的那个账号', async t => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const entries = [
    { id: 'acct-a', provider: 'buddy', credentialRef: 'REF_acct-a', access_token: 'A-access' },
  ]
  let resolveCalls = 0
  const resolve = async () => {
    resolveCalls += 1
    return resolveCalls === 1
      ? { access_token: "A-access", refresh_token: "r", expires_at: PAST }
      : { access_token: "A-access-2", refresh_token: "r", expires_at: FUTURE }
  }
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, {
    pool: makeFakePool(entries),
    resolve,
    chat: [{ ok: true }],
  })

  const error = await drainStream(h.adapter)

  assert.equal(error, undefined)
  assert.deepEqual(h.refreshArgs, ["acct-a"], "预发刷新必须点名凭据所属账号，绝不白刷池里其他账号")
  assert.equal(h.chatCalls(), 1, "刷新后直接成功，无需换号")
})

test('无账号池（单凭据回退）⇒ refresh 收到 undefined', async t => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  let resolveCalls = 0
  const resolve = async () => {
    resolveCalls += 1
    return resolveCalls === 1
      ? { access_token: "solo", refresh_token: "r", expires_at: PAST }
      : { access_token: "solo-2", refresh_token: "r", expires_at: FUTURE }
  }
  const h = makeAdapter(BuddyAdapter, CODEBUDDY, { resolve, chat: [{ ok: true }] })

  const error = await drainStream(h.adapter)

  assert.equal(error, undefined)
  assert.deepEqual(h.refreshArgs, [undefined], "无池可查时退回默认凭据路径")
  assert.equal(h.chatCalls(), 1)
})

test('createPoolRefresh 点名 ⇒ 只刷该账号的 ref，池里其他账号一个不碰', async () => {
  const { createPoolRefresh } = await loadHarness({ after: () => {} })
  const pool = {
    findAccount: id => (id === "acct-a"
      ? { id: "acct-a", provider: "buddy", credentialRef: "REF_acct-a" }
      : undefined),
    getAvailableAccount: async () => ({ entry: { id: "acct-b", credentialRef: "REF_acct-b" } }),
  }
  const refs = []
  let defaultRefresh = 0
  const auth = {
    refreshAccountCredential: async ref => { refs.push(ref) },
    refresh: async () => { defaultRefresh += 1 },
  }
  const refresh = createPoolRefresh(pool, "buddy", auth)

  await refresh("acct-a")

  assert.deepEqual(refs, ["REF_acct-a"], "点名账号只刷它自己的凭据 ref")
})

test('createPoolRefresh 点名已删账号 ⇒ 退回任一可用账号；空池 ⇒ 默认刷新', async () => {
  const { createPoolRefresh } = await loadHarness({ after: () => {} })
  const emptyPool = { findAccount: () => undefined, getAvailableAccount: async () => null }
  const refs = []
  let defaultRefresh = 0
  const auth = {
    refreshAccountCredential: async ref => { refs.push(ref) },
    refresh: async () => { defaultRefresh += 1 },
  }
  const refresh = createPoolRefresh(emptyPool, "buddy", auth)

  await refresh("ghost-id")
  await refresh()

  assert.equal(defaultRefresh, 2, "两次调用都因池空退回默认凭据刷新（点名已删账号一次、未点名一次）")
  assert.deepEqual(refs, [], "点名已删账号且池空：绝不误刷其他产品的 ref")
})
