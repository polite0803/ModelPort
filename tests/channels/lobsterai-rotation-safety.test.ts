/**
 * LobsterAI 适配器级风控防护集成测试。
 *
 * 单元测试只验证了分类函数与排除表；本测试直接驱动适配器的 `stream()`，
 * 用注入的 fetch 与账号池模拟真实请求序列，验证：
 * 1. 账号级风控（HTTP 200 流内错误帧）**不换号、不重放正文**，当前账号被停用；
 * 2. 普通限流仍换号，且两次请求之间有可观测的限速间隔；
 * 3. 被处置账号在终态冷却期内即使被重新启用，也不会在后续请求中被派发。
 *
 * 与 lobsterai-credits.test.ts 同款：vendor 源码经 esbuild bundle 后加载。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')
const COMPAT_LLM = join(COMPAT, 'dshLlm.ts')

async function loadAdapter(t) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'channel-pack-lobsterai-rotation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { LobsteraiAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'lobsterai-adapter.ts'))}`,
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
      '@deepseek-ai/dsh-llm': COMPAT_LLM,
      '@deepseek-ai/dsh-credentials': join(COMPAT, 'dshCredentials.ts'),
      '@deepseek-ai/cordis': join(COMPAT, 'cordis.ts'),
      '@deepseek-ai/schemastery': join(COMPAT, 'schemastery.ts'),
    },
    plugins: [{
      name: 'vendor-compat-shims',
      setup(build) {
        build.onResolve({ filter: /^undici$/ }, args => {
          if (!args.importer.startsWith(join(ROOT, 'vendor', 'channel-pack') + sep)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(join(ROOT, 'vendor', 'channel-pack') + sep)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
  })
  return await import(pathToFileURL(outfile).href)
}

const CREDENTIAL = { access_token: 'token-1', refresh_token: 'refresh-1' }

function sse(body) {
  return new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function creditErrorStream(message) {
  return new Response(
    `data: ${JSON.stringify({ error: { message } })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

/** 建一个假账号池：按给定账号列表顺序派发，记录停用与限流写入。 */
function fakePool(accounts) {
  const entries = accounts.map((a, i) => ({
    id: a.id,
    credential: a.credential ?? CREDENTIAL,
    enabled: true,
    ...(a.extra ?? {}),
  }))
  const disabled = []
  const rateLimits = []
  return {
    entries,
    disabled,
    rateLimits,
    async findAccountIdByCredential(_provider, token) {
      const found = entries.find(a => a.credential.access_token === token)
      return found?.id ?? ''
    },
    async getAvailableAccount(_provider, _model, excluded = new Set()) {
      const next = entries.find(a => a.enabled && !excluded.has(a.id))
      return next ? { entry: next, credential: next.credential } : null
    },
    async updateAccount(id, patch) {
      const idx = entries.findIndex(a => a.id === id)
      if (idx >= 0 && patch.enabled !== undefined) entries[idx].enabled = patch.enabled
      disabled.push({ id, patch })
    },
    async updateModelRateLimit(id, model, until) {
      rateLimits.push({ id, model, until })
    },
  }
}

function makeOptions(pool, fetchImpl) {
  return {
    credentialRef: 'LOBSTERAI_ACCESS_TOKEN',
    resolveCredential: async () => pool.entries[0].credential,
    refresh: async () => {},
    fetchImpl,
    accountPool: pool,
    resolveClientVersion: async () => '2026.9.4',
  }
}

const STREAM_OPTIONS = {
  model: 'test-model',
  messages: [{ role: 'user', content: '同一段对话正文' }],
  system: '',
}

async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

test('HTTP 200 流内账号级风控：不换号、不重放正文、当前账号被停用', async (t) => {
  const { LobsteraiAdapter } = await loadAdapter(t)
  const pool = fakePool([
    { id: 'acct-1', credential: CREDENTIAL },
    { id: 'acct-2', credential: { access_token: 'token-2', refresh_token: 'r2' } },
  ])
  const urls = []
  const fetchImpl = async (url, _init) => {
    urls.push(url)
    return creditErrorStream('账号存在异常行为，已被限制使用')
  }
  const adapter = new LobsteraiAdapter(makeOptions(pool, fetchImpl))

  await assert.rejects(async () => { await collect(adapter.stream(STREAM_OPTIONS)) }, /账号级风控/)
  assert.equal(urls.length, 1, '账号级风控后不得发第二个请求（换号重放正文）')
  assert.equal(pool.disabled.length, 1)
  assert.equal(pool.disabled[0].id, 'acct-1')
  assert.equal(pool.disabled[0].patch.enabled, false)
  assert.ok(pool.disabled[0].patch.serviceStopped?.text.includes('账号存在异常行为'))
})

test('普通积分不足仍换号，且换号之间有可观测限速间隔', async (t) => {
  const { LobsteraiAdapter } = await loadAdapter(t)
  const pool = fakePool([
    { id: 'acct-1', credential: CREDENTIAL },
    { id: 'acct-2', credential: { access_token: 'token-2', refresh_token: 'r2' } },
  ])
  const times = []
  let n = 0
  const fetchImpl = async () => {
    times.push(Date.now())
    n++
    return n === 1
      ? creditErrorStream('免费额度已用完，请升级套餐')
      : sse({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })
  }
  const previous = process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS
  process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS = '120'
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS
    else process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS = previous
  })
  const adapter = new LobsteraiAdapter(makeOptions(pool, fetchImpl))

  const chunks = await collect(adapter.stream(STREAM_OPTIONS))
  assert.ok(chunks.length > 0, '换号后应正常产出内容')
  assert.equal(times.length, 2, '积分不足应换一个账号')
  assert.ok(times[1] - times[0] >= 100, `换号限速未生效: ${times[1] - times[0]}ms`)
  assert.equal(pool.rateLimits.length, 1, '额度耗尽仍应记限流徽章')
})

test('终态冷却：被处置账号重新启用后，后续请求仍跳过它', async (t) => {
  const { LobsteraiAdapter } = await loadAdapter(t)
  const pool = fakePool([
    { id: 'acct-1', credential: CREDENTIAL },
    { id: 'acct-2', credential: { access_token: 'token-2', refresh_token: 'r2' } },
  ])
  const sendTokens = []
  const fetchImpl = async (_url, init) => {
    const token = init.headers.get('authorization')
    sendTokens.push(token)
    if (token === 'Bearer token-1') return creditErrorStream('账号异常，已被限制')
    return sse({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })
  }
  const previous = process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS
  process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS = '0'
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS
    else process.env.DSH_LOBSTERAI_ROTATE_DELAY_MS = previous
  })
  const adapter = new LobsteraiAdapter(makeOptions(pool, fetchImpl))

  // 第一发命中终态，停号
  await assert.rejects(async () => { await collect(adapter.stream(STREAM_OPTIONS)) }, /账号级风控/)
  // 用户手动重新启用被停的号
  await pool.updateAccount('acct-1', { enabled: true })
  // 第二发应直接派发给 acct-2，不再碰 acct-1
  const before = sendTokens.length
  await collect(adapter.stream(STREAM_OPTIONS))
  const newTokens = sendTokens.slice(before)
  assert.equal(newTokens[0], 'Bearer token-2', '终态冷却期内不得再把请求发给被处置账号')
})
