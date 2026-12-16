/**
 * Nuwax OpenApi 无头渠道（v1）回归测试。
 *
 * 钉住 2026-12 的通道实测结论：
 *   - 推理走 user key（ak-…）+ 云端 ChatAgent，`conversation/add` → `chat/{cid}`（POST 回 SSE）；
 *   - 平台把无头 agent 钉死默认模型 DeepSeek，v1 只公布单模型目录；
 *   - `fetchModels` 仅当凭据已自举（api_key + agent_id）才非空，否则 [] 让宿主如实停用渠道；
 *   - `stream()` 把 Nuwax `MESSAGE`（增量正文）/ `FINAL_RESULT`（成功 + token）转成最简
 *     `StreamChunk`；空 / 失败 / 缺资源各有明确处置（不吞异常、不编造 usage）。
 *
 * vendor 源码不能直接 import（虚拟 `@deepseek-ai/*` 模块 + `.js`→`.ts` 解析），
 * 按 `scripts/build-channel-pack.mjs` 的别名打临时 bundle 再加载（同 minimax-refresh 范式），
 * 模块级缓存使全部测试只构建一次。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

interface NuwaxBundle {
  NuwaxAuth: new (ctx: unknown, options: { fetcher: typeof fetch }) => {
    fetchModels(pool?: unknown): Promise<unknown[]>
    catalogFailure(): string | undefined
  }
  NuwaxAdapter: new (options: Record<string, unknown>) => {
    stream(options: unknown): AsyncIterable<Record<string, unknown>>
    listModels(provider: string): Promise<unknown[]>
    catalogFailure(): string | undefined
  }
  extractConversationId(payload: Record<string, unknown>): number | undefined
  safeJson(text: string): Record<string, unknown>
  fetchNuwaxCreditSummary(
    credential: { access_token: string },
    fetchImpl: typeof fetch,
    apiBase?: string
  ): Promise<unknown>
}

let nuwaxBundle: Promise<NuwaxBundle> | undefined
async function loadNuwax(): Promise<NuwaxBundle> {
  if (nuwaxBundle === undefined) {
    const esbuild = await import('esbuild')
    const dir = mkdtempSync(join(tmpdir(), 'nuwax-openapi-'))
    process.on('beforeExit', () => rmSync(dir, { recursive: true, force: true }))
    const outfile = join(dir, 'bundle.mjs')
    await esbuild.build({
      stdin: {
        contents: [
          `export { NuwaxAuth, extractConversationId, safeJson } from ${JSON.stringify(join(VENDOR_SRC, 'nuwax-auth.ts'))}`,
          `export { NuwaxAdapter, nuwaxOpenApiJsonHeaders } from ${JSON.stringify(join(VENDOR_SRC, 'nuwax-adapter.ts'))}`,
          `export { fetchNuwaxCreditSummary } from ${JSON.stringify(join(VENDOR_SRC, 'nuwax-credits.ts'))}`,
        ].join('\n'),
        resolveDir: ROOT,
        loader: 'ts',
      },
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: ['node20'],
      logLevel: 'silent',
      alias: {
        '@deepseek-ai/cordis': join(COMPAT, 'cordis.ts'),
        '@deepseek-ai/dsh-credentials': join(COMPAT, 'dshCredentials.ts'),
        '@deepseek-ai/dsh-llm': join(COMPAT, 'dshLlm.ts'),
        '@deepseek-ai/schemastery': join(COMPAT, 'schemastery.ts'),
        '@deepseek-ai/dsh-agent': join(COMPAT, 'dshAgent.ts'),
      },
      // 与 build-channel-pack.mjs 一致：vendor 越界导入的 `undici` / `image-pricing`
      // 分别换成 compat 垫片；CJS 依赖（undici）需要 banner 提供 `require`。
      plugins: [
        {
          name: 'channel-pack-compat',
          setup(build: {
            onResolve(opts: { filter: RegExp }, cb: (args: { importer: string; import: string }) => { path: string }): void
          }): void {
            const vendorRoot = join(ROOT, 'vendor')
            build.onResolve({ filter: /^undici$/ }, (args) => {
              if (!args.importer.startsWith(vendorRoot)) return undefined
              return { path: join(COMPAT, 'undici.ts') }
            })
            build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, (args) => {
              if (!args.importer.startsWith(vendorRoot)) return undefined
              return { path: join(COMPAT, 'imagePricing.ts') }
            })
          },
        },
      ],
      banner: {
        js: [
          "import { createRequire as __channelPackCreateRequire } from 'node:module'",
          'const require = __channelPackCreateRequire(import.meta.url)',
        ].join('\n'),
      },
    })
    nuwaxBundle = import(pathToFileURL(outfile).href) as Promise<NuwaxBundle>
  }
  return nuwaxBundle
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** body 为给定 SSE 行的 `text/event-stream` Response（Nuwax 帧：`data:{...}` 每行一条）。 */
function sseResponse(frames: Array<Record<string, unknown>>): Response {
  const text = frames.map((frame) => `data:${JSON.stringify(frame)}\n`).join('')
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/** 最小 ctx.credentials stub：`resolve(ref)` 返回固定凭据，`set` 记录写入。 */
function stubCtx(credential: Record<string, unknown> | undefined) {
  const ctx = {
    credentials: {
      resolve: async () => (credential === undefined ? undefined : { value: JSON.stringify(credential) }),
      set: async () => {},
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  }
  return ctx
}

async function collect(iter: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const item of iter) out.push(item)
  return out
}

function baseGenerateOptions() {
  return {
    model: 'deepseek-flash',
    system: '你是助手',
    messages: [{ role: 'user', content: '只回一个字：好' }],
  }
}

async function adapterWith(resolved: Record<string, unknown> | undefined, fetchImpl: typeof fetch, refreshed?: Record<string, unknown>) {
  const { NuwaxAdapter } = await loadNuwax()
  return new NuwaxAdapter({
    credentialRef: 'NUWAX_ACCESS_TOKEN',
    resolveCredential: async () => resolved,
    refresh: async () => refreshed,
    fetchImpl,
  })
}

test('fetchModels：凭据已自举（api_key + agent_id）→ 返回单模型目录', async () => {
  const { NuwaxAuth } = await loadNuwax()
  const auth = new NuwaxAuth(stubCtx({ access_token: 't', api_key: 'ak-1', agent_id: 33307191 }), { fetcher: fetch })
  const models = (await auth.fetchModels(undefined)) as Array<Record<string, unknown>>
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'deepseek-flash')
  assert.equal(models[0].name, 'DeepSeek Flash')
  assert.equal(models[0].contextWindow, 256_000)
  assert.equal(models[0].supportsImage, false)
  assert.equal(models[0].supportsThinking, false)
})

test('fetchModels：凭据缺 OpenApi 资源 → 返回空（宿主据此停用渠道）', async () => {
  const { NuwaxAuth } = await loadNuwax()
  const auth = new NuwaxAuth(stubCtx({ access_token: 't' }), { fetcher: fetch })
  assert.deepEqual(await auth.fetchModels(undefined), [])
})

test('fetchModels：凭据缺失（未登录）→ 返回空', async () => {
  const { NuwaxAuth } = await loadNuwax()
  const auth = new NuwaxAuth(stubCtx(undefined), { fetcher: fetch })
  assert.deepEqual(await auth.fetchModels(undefined), [])
  // 未登录的原因同样要能透出（面板顶部可见，不必翻应用日志）。
  assert.match(auth.catalogFailure() ?? '', /凭据无法解析/)
})

test('fetchModels：user key 创建软 200 业务失败 → 空目录且 catalogFailure 带上游 code/message', async () => {
  const { NuwaxAuth } = await loadNuwax()
  let created = false
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/user/api-key/list')) return jsonResponse({ code: '0000', data: [] })
    if (u.endsWith('/api/user/api-key/create')) {
      created = true
      return jsonResponse({ code: '4001', message: 'api key quota exhausted', data: null, success: false })
    }
    throw new Error(`unexpected url ${u}`)
  }
  const auth = new NuwaxAuth(stubCtx({ access_token: 't' }), { fetcher: fetchImpl })
  assert.deepEqual(await auth.fetchModels(undefined), [])
  assert.equal(created, true)
  // 具体原因（含上游原文）不得被循环后的泛化「尚未自举」行覆盖。
  const failure = auth.catalogFailure() ?? ''
  assert.match(failure, /4001/)
  assert.match(failure, /quota exhausted/)
  assert.match(failure, /NUWAX_ACCESS_TOKEN/)
})

test('fetchModels：list 行用 `apiKey` 字段（上游改形）→ 免 create 直接复用', async () => {
  const { NuwaxAuth } = await loadNuwax()
  let created = false
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/user/api-key/list')) {
      return jsonResponse({ code: '0000', data: [{ name: 'ModelPort', apiKey: 'ak-777', status: 1 }] })
    }
    if (u.endsWith('/api/user/api-key/create')) {
      created = true
      return jsonResponse({ code: '0000', data: { id: 1, accessKey: 'ak-777' } })
    }
    if (u.endsWith('/api/v1/agent/add')) return jsonResponse({ code: '0000', data: 555 })
    throw new Error(`unexpected url ${u}`)
  }
  const auth = new NuwaxAuth(stubCtx({ access_token: 't' }), { fetcher: fetchImpl })
  const models = await auth.fetchModels(undefined)
  assert.equal(models.length, 1)
  assert.equal((models[0] as { id: string }).id, 'deepseek-flash')
  assert.equal(created, false, 'list 已能按名字命中时不得再走 create')
  assert.equal(auth.catalogFailure(), undefined)
})

test('NuwaxAdapter.catalogFailure：目录空时透出原因，非空时不回显旧原因', async () => {
  const { NuwaxAdapter } = await loadNuwax()
  const empty: NuwaxBundle['NuwaxAdapter'] = new NuwaxAdapter({
    fetchRemoteModels: async () => [] as unknown[],
    catalogFailure: () => '账号 NUWAX_ACCOUNT_x 尚未自举 OpenApi 资源',
  })
  await empty.listModels('nuwax')
  assert.match(empty.catalogFailure() ?? '', /尚未自举 OpenApi 资源/)
  const ok: NuwaxBundle['NuwaxAdapter'] = new NuwaxAdapter({
    fetchRemoteModels: async () => [
      { id: 'deepseek-flash', name: 'DeepSeek Flash', supportsImage: false, supportsThinking: false },
    ],
    catalogFailure: () => '上一轮旧原因',
  })
  const listed = await ok.listModels('nuwax')
  assert.equal((listed as unknown[]).length, 1)
  assert.equal(ok.catalogFailure(), undefined, '目录非空时不得再回显失败原因')
})

test('extractConversationId：兼容数字 / 字符串 / 对象 / 失败码', async () => {
  const { extractConversationId, safeJson } = await loadNuwax()
  assert.equal(extractConversationId(safeJson(JSON.stringify({ code: '0000', data: 1769231 }))), 1769231)
  assert.equal(extractConversationId(safeJson(JSON.stringify({ code: '0000', data: '1769231' }))), 1769231)
  assert.equal(extractConversationId(safeJson(JSON.stringify({ code: '0000', data: { id: 42 } }))), 42)
  assert.equal(extractConversationId(safeJson(JSON.stringify({ code: '0000', data: { conversationId: 43 } }))), 43)
  assert.equal(extractConversationId(safeJson(JSON.stringify({ code: '4030', message: '缺少 API Key', data: null }))), undefined)
})

test('safeJson：非 JSON / 空正文 → {}，不抛', async () => {
  const { safeJson } = await loadNuwax()
  assert.deepEqual(safeJson(''), {})
  assert.deepEqual(safeJson('not-json'), {})
  assert.deepEqual(safeJson(JSON.stringify({ code: '0000' })), { code: '0000' })
})

test('stream：MESSAGE 增量 + FINAL_RESULT → text-delta + usage + finish(stop)', async () => {
  const resolved = { access_token: 't', api_key: 'ak-1', agent_id: 33307191 }
  const sessionId = 'case-message-usage'
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) return jsonResponse({ code: '0000', data: 1769231 })
    if (/\/api\/v1\/chat\/\d+$/.test(u)) {
      return sseResponse([
        { requestId: 'r1', eventType: 'MESSAGE', data: { role: 'ASSISTANT', type: 'CHAT', text: '好', finished: false }, completed: false },
        { requestId: 'r1', eventType: 'MESSAGE', data: { role: 'ASSISTANT', type: 'CHAT', text: '，', finished: true }, completed: false },
        { eventType: 'FINAL_RESULT', data: { success: true, error: null, promptTokens: 193, completionTokens: 1, totalTokens: 194, outputText: '好，' }, completed: true },
      ])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  const chunks = await collect(adapter.stream({ ...baseGenerateOptions(), sessionId }))
  const types = (chunks as Array<Record<string, unknown>>).map((c) => c.type)
  assert.deepEqual(types, ['block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish'])
  const usage = (chunks[4] as { usage: Record<string, number> }).usage
  assert.equal(usage.inputTokens, 193)
  assert.equal(usage.outputTokens, 1)
  assert.equal(usage.totalTokens, 194)
  assert.equal((chunks[5] as { reason: { kind: string } }).reason.kind, 'stop')
})

test('stream：缺 OpenApi 资源且 refresh 补不齐 → MISSING_CREDENTIAL', async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({})
  const adapter = await adapterWith({ access_token: 't' }, fetchImpl, undefined) // refresh 返回 undefined
  await assert.rejects(
    collect(adapter.stream(baseGenerateOptions())),
    (error: unknown) => /OpenApi 资源未就绪/.test((error as { message?: string })?.message ?? ''),
  )
})

test('stream：FINAL_RESULT success=false → 抛服务端错误（不吞、不报 finish）', async () => {
  const resolved = { access_token: 't', api_key: 'ak-1', agent_id: 33307191 }
  const sessionId = 'case-final-failure'
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) return jsonResponse({ code: '0000', data: 1769231 })
    if (/\/api\/v1\/chat\/\d+$/.test(u)) {
      return sseResponse([{ eventType: 'FINAL_RESULT', data: { success: false, error: 'quota exhausted' } }])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  await assert.rejects(
    collect(adapter.stream({ ...baseGenerateOptions(), sessionId })),
    (error: unknown) => /上游推理失败：quota exhausted/.test((error as { message?: string })?.message ?? ''),
  )
})

test('stream：无帧无内容 → 空响应报错（不静默 finish）', async () => {
  const resolved = { access_token: 't', api_key: 'ak-1', agent_id: 33307191 }
  const sessionId = 'case-empty-response'
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) return jsonResponse({ code: '0000', data: 1769231 })
    if (/\/api\/v1\/chat\/\d+$/.test(u)) return sseResponse([])
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  await assert.rejects(
    collect(adapter.stream({ ...baseGenerateOptions(), sessionId })),
    (error: unknown) => /空响应/.test((error as { message?: string })?.message ?? ''),
  )
})

test('stream：conversation/add 请求头使用 application/json（不再是 text/event-stream，避免 406）', async () => {
  const resolved = { access_token: 't', api_key: 'ak-1', agent_id: 33307191 }
  const sessionId = 'case-conversation-accept'
  let convAccept = ''
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) {
      convAccept = String((init?.headers as Record<string, string> | undefined)?.Accept ?? '')
      return jsonResponse({ code: '0000', data: 1769231 })
    }
    if (/\/api\/v1\/chat\/\d+$/.test(u)) {
      return sseResponse([
        { eventType: 'MESSAGE', data: { text: '好' } },
        { eventType: 'FINAL_RESULT', data: { success: true, error: null, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
      ])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  await collect(adapter.stream({ ...baseGenerateOptions(), sessionId }))
  assert.equal(convAccept, 'application/json')
})

test('stream：conversation/add 401 → refresh 补齐资源后重试成功', async () => {
  const refreshed = { access_token: 't', api_key: 'ak-2', agent_id: 33307191 }
  const sessionId = 'case-conversation-refresh'
  let convCalls = 0
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) {
      convCalls += 1
      if (convCalls === 1) return jsonResponse({ code: '4030', message: '缺少 API Key' }, 401)
      return jsonResponse({ code: '0000', data: 1769231 })
    }
    if (/\/api\/v1\/chat\/\d+$/.test(u)) {
      return sseResponse([
        { eventType: 'MESSAGE', data: { text: '好' } },
        { eventType: 'FINAL_RESULT', data: { success: true, error: null, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
      ])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith({ access_token: 't', api_key: 'ak-1', agent_id: 33307191 }, fetchImpl, refreshed)
  const chunks = await collect(adapter.stream({ ...baseGenerateOptions(), sessionId }))
  assert.equal(convCalls, 2)
  assert.deepEqual(
    (chunks as Array<Record<string, unknown>>).map((c) => c.type),
    ['block-start', 'text-delta', 'block-end', 'usage', 'finish'],
  )
})

test('fetchModels：ticket 已过期但 api_key 存在、agent_id 缺失 → 可用 api_key 补齐 agent_id 后返回目录', async () => {
  const { NuwaxAuth } = await loadNuwax()
  let agentCalls = 0
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/v1/agent/add')) {
      agentCalls += 1
      return jsonResponse({ code: '0000', data: 999 })
    }
    throw new Error(`unexpected url ${u}`)
  }
  const auth = new NuwaxAuth(
    stubCtx({ access_token: 'expired-ticket', expires_at: Date.now() - 1000, api_key: 'ak-1', agent_id: undefined }),
    { fetcher: fetchImpl }
  )
  const models = (await auth.fetchModels(undefined)) as Array<Record<string, unknown>>
  assert.equal(agentCalls, 1)
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'deepseek-flash')
})

test('fetchModels：池首条是未自举旧凭据、后面新登录条目已就绪 → 仍能读到目录（不再只认第一个账号）', async () => {
  const { NuwaxAuth } = await loadNuwax()
  // 登录每次生成独立 ref（NUWAX_ACCOUNT_<随机>），池顺序靠前的旧条目可能残留
  // 一张没自举完的凭据。目录查询只认 accounts[0] 时，新登录的完整凭据永远读不到，
  // 界面上就是「账号 1/1、模型 0/0」。
  const creds: Record<string, unknown> = {
    NUWAX_ACCOUNT_OLD: { access_token: 'old-ticket', expires_at: Date.now() - 1000 },
    NUWAX_ACCOUNT_NEW: { access_token: 't', api_key: 'ak-1', agent_id: 33307191 },
  }
  const ctx = {
    credentials: {
      resolve: async (ref: unknown) => {
        const value = creds[String(ref).replace('credential:', '')] ?? creds[String(ref)]
        return value === undefined ? undefined : { value: JSON.stringify(value) }
      },
      set: async () => {},
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  }
  const pool = {
    listAccountsByProvider: (provider: string) => provider === 'nuwax'
      ? [{ credentialRef: 'NUWAX_ACCOUNT_OLD' }, { credentialRef: 'NUWAX_ACCOUNT_NEW' }]
      : [],
  }
  const auth = new NuwaxAuth(ctx, { fetcher: fetch })
  const models = (await auth.fetchModels(pool)) as Array<Record<string, unknown>>
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'deepseek-flash')
})

test('refreshAccountCredential：ticket 已过期但 api_key 就绪 → 不误报「需重新登录」', async () => {
  const { NuwaxAuth } = await loadNuwax()
  // 推理只认 ukey：已自举完成的凭据即使 ticket 过期也仍然可用，界面刷新不该把它判死。
  const stored: Record<string, unknown> = {
    access_token: 'expired-ticket',
    expires_at: Date.now() - 1000,
    api_key: 'ak-1',
    agent_id: 33307191,
  }
  const ctx = {
    credentials: {
      resolve: async () => ({ value: JSON.stringify(stored) }),
      set: async () => {},
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  }
  const auth = new NuwaxAuth(ctx, { fetcher: fetch })
  await auth.refreshAccountCredential('NUWAX_ACCOUNT_X', undefined, 'acct-1')
})

test('refreshAccountCredential：ticket 过期且无 api_key → 如实抛「需重新短信登录」', async () => {
  const { NuwaxAuth } = await loadNuwax()
  const stored = { access_token: 'expired-ticket', expires_at: Date.now() - 1000 }
  const ctx = {
    credentials: {
      resolve: async () => ({ value: JSON.stringify(stored) }),
      set: async () => {},
    },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  }
  const auth = new NuwaxAuth(ctx, { fetcher: fetch })
  await assert.rejects(
    auth.refreshAccountCredential('NUWAX_ACCOUNT_X', undefined, 'acct-1'),
    (error: unknown) => /已过期，请重新短信登录/.test((error as { message?: string })?.message ?? ''),
  )
})

test('fetchNuwaxCreditSummary：HTTP 200 + code 4010 → null，不伪造余额', async () => {
  const { fetchNuwaxCreditSummary } = await loadNuwax()
  const summary = await fetchNuwaxCreditSummary(
    { access_token: 'bad-token' },
    async () => jsonResponse({ code: '4010', message: 'Not signed in or session expired.', data: null, success: false }, 200)
  )
  assert.equal(summary, null)
})

test('stream：同一会话复用 cid，第二轮只发新增消息，不重放整段历史', async () => {
  const resolved = { access_token: 't', api_key: 'ak-session-reuse', agent_id: 33307191 }
  let conversationAdds = 0
  const sent: Array<{ cid: string; message: string }> = []
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) {
      conversationAdds += 1
      return jsonResponse({ code: '0000', data: 77001 + conversationAdds })
    }
    const match = /\/api\/v1\/chat\/(\d+)$/.exec(u)
    if (match) {
      const body = JSON.parse(String(init?.body)) as { conversationId?: number; message?: string }
      sent.push({ cid: match[1], message: String(body.message ?? '') })
      return sseResponse([
        { eventType: 'MESSAGE', data: { text: '好' } },
        { eventType: 'FINAL_RESULT', data: { success: true, promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
      ])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  const first = {
    model: 'deepseek-flash',
    system: '你是助手',
    sessionId: 'dsh-session-reuse-first',
    messages: [{ role: 'user', content: '第一轮' }],
  }
  await collect(adapter.stream(first))
  await collect(adapter.stream({
    ...first,
    messages: [
      ...first.messages,
      { role: 'assistant', content: '回答' },
      { role: 'user', content: '第二轮' },
    ],
  }))

  assert.equal(conversationAdds, 1, '同一会话不能每轮都新建 cid')
  assert.equal(sent.length, 2)
  assert.equal(sent[0].cid, sent[1].cid)
  assert.match(sent[0].message, /\[system\]\n你是助手\n\[\/system\]/)
  assert.match(sent[0].message, /\[user\]\n第一轮\n\[\/user\]/)
  // 续轮只发新增的最后一条用户消息；绝不再把第一轮 / assistant 回复拼进去。
  assert.equal(sent[1].message, '[user]\n第二轮\n[/user]')
  assert.doesNotMatch(sent[1].message, /第一轮|回答|\[system\]|user: user:/)
})

test('stream：不同会话不共用 cid', async () => {
  const resolved = { access_token: 't', api_key: 'ak-session-isolation', agent_id: 33307191 }
  let conversationAdds = 0
  const cids: string[] = []
  const fetchImpl: typeof fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) {
      conversationAdds += 1
      return jsonResponse({ code: '0000', data: 88000 + conversationAdds })
    }
    const match = /\/api\/v1\/chat\/(\d+)$/.exec(u)
    if (match) {
      cids.push(match[1])
      return sseResponse([
        { eventType: 'FINAL_RESULT', data: { success: true, promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
      ])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  const base = { model: 'deepseek-flash', system: '你是助手' }
  await collect(adapter.stream({ ...base, sessionId: 'dsh-a', messages: [{ role: 'user', content: '会话 A' }] }))
  await collect(adapter.stream({ ...base, sessionId: 'dsh-b', messages: [{ role: 'user', content: '会话 B' }] }))
  assert.equal(conversationAdds, 2)
  assert.equal(cids.length, 2)
  assert.notEqual(cids[0], cids[1])
})

test('stream：会话失效后重建 cid，只发当轮消息，不重放历史', async () => {
  const resolved = { access_token: 't', api_key: 'ak-session-gone', agent_id: 33307191 }
  let conversationAdds = 0
  let chatCalls = 0
  const sent: string[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/api/v1/chat/conversation/add')) {
      conversationAdds += 1
      return jsonResponse({ code: '0000', data: 99000 + conversationAdds })
    }
    if (/\/api\/v1\/chat\/\d+$/.test(u)) {
      chatCalls += 1
      sent.push(String((JSON.parse(String(init?.body)) as { message?: string }).message ?? ''))
      if (chatCalls === 2) return jsonResponse({ message: 'conversation not found' }, 404)
      return sseResponse([
        { eventType: 'MESSAGE', data: { text: '好' } },
        { eventType: 'FINAL_RESULT', data: { success: true, promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
      ])
    }
    throw new Error(`unexpected url ${u}`)
  }
  const adapter = await adapterWith(resolved, fetchImpl)
  const base = { model: 'deepseek-flash', system: '你是助手', sessionId: 'dsh-gone' }
  const firstMessages = [{ role: 'user', content: '第一轮' }]
  await collect(adapter.stream({ ...base, messages: firstMessages }))
  await assert.rejects(
    collect(adapter.stream({
      ...base,
      messages: [...firstMessages, { role: 'assistant', content: '回答' }, { role: 'user', content: '第二轮' }],
    })),
    (error: unknown) => /推理失败（HTTP 404）/.test((error as { message?: string })?.message ?? ''),
  )
  await collect(adapter.stream({
    ...base,
    messages: [...firstMessages, { role: 'assistant', content: '回答' }, { role: 'user', content: '第二轮' }],
  }))
  assert.equal(conversationAdds, 2, '404 后必须重建 cid')
  assert.equal(sent[2], '[user]\n第二轮\n[/user]', '重建后只发当轮消息，绝不重放第一轮与 system')
  assert.doesNotMatch(sent[2], /第一轮|回答|\[system\]/)
})
