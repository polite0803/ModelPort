/**
 * buddy 两条「全账号受限 / 全账号冷却」抛错路径的 status 透传回归。
 *
 * 背景：上游 429 被 buddy 适配器归一成 `QUOTA_EXCEEDED` 时漏了 `status: 429`
 * 与 `providerRetryAfterMs`，宿主 `forwarder.ts` 按 `failure.status ?? 502`
 * 落成 502；`index.ts::createBuddyAdapter` 的 `resolveCredential` 池空兜底
 * 同样漏了。两条路径都必须带 `status: 429`，能证明全部启用账号仍在模型
 * 限流期时还要带最早解禁时刻（`providerRetryAfterMs`）。
 *
 * 行为测试用 esbuild 按生产 alias 打包真实 `buddy-adapter.ts`、fake pool 与
 * fake fetch 驱动 `stream()`；`index.ts` 的工厂路径按既有做法做源码切片断言
 * （`createBuddyAdapter` 依赖完整 Cordis ctx，无法轻量实例化）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

async function loadAdapter(t) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-limited-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { BuddyAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-adapter.ts'))}`,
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
          if (!args.importer.startsWith(VENDOR_SRC + sep)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(VENDOR_SRC + sep)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
  return (await import(pathToFileURL(outfile).href)).BuddyAdapter
}

function textMessage(role, text) {
  return { role, content: [{ type: 'text', text }] }
}

/**
 * 假账号池：两条启用账号，按 `findAccountIdByCredential` 归属首个账号，
 * `updateModelRateLimit` 按真实池口径写入 `modelRateLimits`（`recordMarks: false`
 * 时不写，用于验证「无法证明全部受限」的安全兜底）。
 */
function makeFakePool({ recordMarks = true } = {}) {
  const entries = [
    {
      id: 'a1',
      provider: 'buddy',
      credentialRef: 'BUDDY_1',
      nickname: 'a1',
      enabled: true,
      modelRateLimits: {},
    },
    {
      id: 'a2',
      provider: 'buddy',
      credentialRef: 'BUDDY_2',
      nickname: 'a2',
      enabled: true,
      modelRateLimits: {},
    },
  ]
  const triedIds = []
  return {
    entries,
    triedIds,
    async findAccountIdByCredential(_provider, token) {
      return token === 'token-1' ? 'a1' : token === 'token-2' ? 'a2' : ''
    },
    listAccountsByProvider(provider) {
      return entries.filter(entry => entry.provider === provider)
    },
    async getAvailableAccount(_provider, _model, tried = new Set()) {
      const next = entries.find(entry => entry.enabled && !tried.has(entry.id))
      if (!next) return null
      triedIds.push(next.id)
      return {
        entry: next,
        credential: { access_token: `token-${next.id.slice(1)}`, expires_at: String(Date.now() + 3_600_000) },
      }
    },
    async updateModelRateLimit(accountId, modelId, resetAtMs) {
      if (!recordMarks) return
      const account = entries.find(entry => entry.id === accountId)
      if (account) account.modelRateLimits[modelId] = resetAtMs
    },
  }
}

function makeAdapter(BuddyAdapter, pool) {
  return new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    resolveCredential: async () => ({ access_token: 'token-1', expires_at: String(Date.now() + 3_600_000) }),
    refresh: async () => {},
    fetchImpl: async () => new Response('', { status: 429 }),
    accountPool: pool,
  })
}

async function collectError(adapter) {
  try {
    for await (const _chunk of adapter.stream({
      model: 'deepseek-v4.1-flash',
      messages: [textMessage('user', 'hi')],
    })) {
      // 不应产出任何内容块
    }
  } catch (error) {
    return error
  }
  assert.fail('全部账号受限时必须抛出 LlmError')
}

test('buddy 全账号限流：抛错带 status=429 与最早解禁时刻', async (t) => {
  const BuddyAdapter = await loadAdapter(t)
  const pool = makeFakePool()
  const startedAt = Date.now()
  const error = await collectError(makeAdapter(BuddyAdapter, pool))
  assert.equal(error.code, 'QUOTA_EXCEEDED')
  assert.equal(error.status, 429)
  assert.equal(error.failure?.status, 429)
  const retryAfterMs = error.failure?.providerRetryAfterMs
  assert.equal(typeof retryAfterMs, 'number', '全部启用账号均有在期限流标记时必须带 providerRetryAfterMs')
  // 空体 429 的兜底重置时刻是「写入时刻 + 1 小时」。
  const expected = 3_600_000 - (Date.now() - startedAt)
  assert.ok(retryAfterMs > expected - 5_000 && retryAfterMs <= 3_600_000, `retryAfterMs 应在 1 小时兜底附近，实际 ${retryAfterMs}`)
  assert.deepEqual(pool.triedIds, ['a2'], '两个账号各试一次（当前账号 a1 + 轮换上 a2）')
  assert.match(error.message, /所有账号均受限/)
})

test('buddy 全账号限流：无法证明全部受限时仍带 status=429、不带伪造时间', async (t) => {
  const BuddyAdapter = await loadAdapter(t)
  const pool = makeFakePool({ recordMarks: false })
  const error = await collectError(makeAdapter(BuddyAdapter, pool))
  assert.equal(error.code, 'QUOTA_EXCEEDED')
  assert.equal(error.status, 429)
  assert.equal(error.failure?.status, 429)
  assert.equal('providerRetryAfterMs' in (error.failure ?? {}), false)
})

test('index.ts 池内启用账号全冷却的 resolveCredential 抛错带 status=429 与解禁时刻', () => {
  const index = readFileSync(join(VENDOR_SRC, 'index.ts'), 'utf8')
  const start = index.indexOf('const createBuddyAdapter')
  assert.ok(start > 0)
  const factory = index.slice(start, index.indexOf('const buddyAdapter =', start))
  assert.match(factory, /所有账号|全部启用账号|账号池中的账号当前均不可用/)
  assert.match(
    factory,
    /allAccountsRateLimitedForModel\([\s\S]{0,400}?'QUOTA_EXCEEDED',\s*\{\s*status: 429,[\s\S]{0,200}providerRetryAfterMs/,
    '全冷却抛错必须带 429 与可得的解禁时刻',
  )
})

test('buddy-adapter.ts 全账号受限抛错带 status=429 与解禁时刻', () => {
  const source = readFileSync(join(VENDOR_SRC, 'buddy-adapter.ts'), 'utf8')
  assert.match(
    source,
    /allAccountsRateLimitedForModel\([\s\S]{0,400}?'QUOTA_EXCEEDED',\s*\{\s*status: 429,[\s\S]{0,200}providerRetryAfterMs/,
  )
})

test('11140 安全策略拦截走账号级风控标记（不是旧 updateModelRateLimit），并换号重试', async (t) => {
  const BuddyAdapter = await loadAdapter(t)
  const entries = [
    { id: 'a1', provider: 'buddy', credentialRef: 'BUDDY_1', nickname: 'a1', enabled: true, access_token: 'token-1' },
    { id: 'a2', provider: 'buddy', credentialRef: 'BUDDY_2', nickname: 'a2', enabled: true, access_token: 'token-2' },
  ]
  const riskCalls = []
  const legacyCalls = []
  const triedIds = []
  const pool = {
    async findAccountIdByCredential(_provider, token) {
      return entries.find(e => e.access_token === token)?.id ?? ''
    },
    listAccountsByProvider(provider) {
      return entries.filter(e => e.provider === provider)
    },
    async getAvailableAccount(_provider, _model, tried = new Set()) {
      const next = entries.find(e => e.enabled && !tried.has(e.id))
      if (!next) return null
      triedIds.push(next.id)
      return {
        entry: next,
        credential: { access_token: next.access_token, expires_at: String(Date.now() + 3_600_000) },
      }
    },
    async recordAccountPolicyBlock(accountId, modelId, body) {
      riskCalls.push({ accountId, modelId, body })
      return { hits: 1, parked: false }
    },
    async updateModelRateLimit(accountId, modelId, resetAtMs) {
      legacyCalls.push({ accountId, modelId, resetAtMs })
    },
  }
  let fetchCalls = 0
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ].join('')
  const adapter = new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    resolveCredential: async () => ({ access_token: 'token-1', expires_at: String(Date.now() + 3_600_000) }),
    refresh: async () => {},
    accountPool: pool,
    fetchImpl: async () => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        return new Response(JSON.stringify({
          code: 11140,
          msg: 'request illegal',
          displayMsg: { zh: '请求被安全审核拦截' },
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  for await (const _chunk of adapter.stream({
    model: 'deepseek-v4.1-flash',
    messages: [textMessage('user', 'hi')],
  })) {
    // 消费完成即可；下方断言换号与风控账本。
  }
  assert.equal(fetchCalls, 2)
  assert.deepEqual(triedIds, ['a2'])
  assert.equal(riskCalls.length, 1)
  assert.equal(riskCalls[0].accountId, 'a1')
  assert.equal(riskCalls[0].modelId, 'deepseek-v4.1-flash')
  assert.match(riskCalls[0].body, /11140/)
  assert.deepEqual(legacyCalls, [], '池支持账号级风控时不得退回旧模型级标记')
})
