import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sep } from 'node:path'

const ROOT = process.cwd()
const VENDOR = join(ROOT, 'vendor', 'channel-pack')
const VENDOR_SRC = join(VENDOR, 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

/** 与 scripts/build-channel-pack.mjs 同一套 alias/桩。 */
async function loadQwenwork(testContext: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'modelport-qwenwork-test-'))
  testContext.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export * from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork.ts'))}`,
        `export * from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-auth.ts'))}`,
        `export * from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-cosy.ts'))}`,
        `export * from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-sse.ts'))}`,
        `export * from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-adapter.ts'))}`,
        `export { QwenworkSignerSession } from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-session.ts'))}`,
        `export { qwenworkParseCatalog } from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-catalog.ts'))}`,
        // 连同 LlmAdapter 包装一起打包，验证「无 token 时构造不抛错」这一真实加载路径。
        `export { QwenworkLlmAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'qwenwork-llm.ts'))}`,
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
  return await import(pathToFileURL(outfile).href)
}

test('设备码登录使用 PKCE S256，machineId 由调用方显式给出', async (t) => {
  const mod = await loadQwenwork(t)
  const challenge = mod.qwenworkCreateLoginChallenge({ machineId: 'machine-abc' })
  assert.match(challenge.url, /challenge_method=S256/)
  assert.match(challenge.url, /machine_id=machine-abc/)
  assert.equal(challenge.machineId, 'machine-abc')
  assert.notEqual(challenge.verifier, challenge.challenge)
})

test('usage 只取 raw_usage；缺失时返回 null，不估算', async (t) => {
  const mod = await loadQwenwork(t)
  assert.equal(mod.qwenworkParseUsage(undefined), null)
  assert.deepEqual(mod.qwenworkParseUsage({
    data: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
  }), { inputTokens: 120, outputTokens: 30 })
  assert.deepEqual(mod.qwenworkParseUsage({
    data: {
      prompt_tokens: 120, completion_tokens: 30, total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 40 },
    },
  }), { inputTokens: 80, outputTokens: 30, cacheReadTokens: 40 })
})

test('COSY 签名头显式接收 machineId/uid/token，不读本机文件', async (t) => {
  const mod = await loadQwenwork(t)
  const encoded = mod.qwenworkEncodeBody('{"a":1}')
  assert.notEqual(encoded, '{"a":1}')
  assert.equal(mod.qwenworkDecodeBody(encoded), '{"a":1}')
  const headers = mod.qwenworkBuildCosyHeaders({
    url: 'https://gateway.qwenwork.cn/v1/chat',
    credential: { token: 'tok', machineId: 'machine-abc', user: { uid: 'u-1' } },
    machineId: 'machine-abc',
    cosyVersion: '1.1.32',
    mode: 'chat',
    body: encoded,
    modelKey: 'pro',
  })
  assert.match(headers.headers['Cosy-Version'], /1\.1\.32/)
  assert.match(headers.headers.Authorization, /Bearer COSY\./)
  assert.ok(headers.signature)
})

test('LlmAdapter 加载时不需要凭据：构造不再用空 token 触发校验', async (t) => {
  const mod = await loadQwenwork(t)
  const adapter = new mod.QwenworkLlmAdapter({
    credentialRef: { provider: 'qwenwork', id: 'QWENWORK_CREDENTIAL' },
    resolveCredential: async () => undefined,
    cosyVersion: '1.1.32',
  })
  assert.ok(adapter instanceof Object)
  assert.equal(Array.isArray(await adapter.listModels('qwenwork')), true)
})

test('上游错误帧的 code/status 必须传到 LlmError，不能降级成无状态 502', async (t) => {
  const mod = await loadQwenwork(t)
  const credential = {
    token: 'tok',
    machineId: 'machine-abc',
    user: { uid: 'u-1' },
  }
  const sse = ['data: ' + JSON.stringify({
    statusCodeValue: 400,
    body: JSON.stringify({ code: 400, message: 'Error in upstream response' }),
  }), '', 'data: [DONE]', ''].join('\n')
  const fetchImpl = async () => new Response(sse, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  const adapter = new mod.QwenworkProtocolAdapter({
    credential,
    machineId: credential.machineId,
    cosyVersion: '1.1.32',
    endpoint: 'https://example.test/v1/chat',
    fetchImpl: fetchImpl as typeof fetch,
  })

  await assert.rejects(
    adapter.stream({
      messages: [{ role: 'user', content: 'hi' }],
      modelKey: 'pro',
      system: [],
      maxOutputTokens: 16,
    }).next(),
    (error: unknown) => {
      const upstream = error as { code?: unknown; status?: unknown; message?: string }
      assert.equal(upstream.code, 'UPSTREAM')
      assert.equal(upstream.status, 400)
      assert.match(String(upstream.message), /Error in upstream response/)
      return true
    },
  )

  const llm = new mod.QwenworkLlmAdapter({
    credentialRef: { provider: 'qwenwork', id: 'QWENWORK_CREDENTIAL' },
    resolveCredential: async () => credential,
    cosyVersion: '1.1.32',
    fetchImpl: fetchImpl as typeof fetch,
  })
  await assert.rejects(
    llm.stream({ model: 'pro', messages: [{ role: 'user', content: 'hi' }] }).next(),
    (error: unknown) => {
      const failure = error as { code?: unknown; status?: unknown; failure?: { status?: number }; message?: string }
      assert.equal(failure.code, 'UPSTREAM')
      assert.equal(failure.status, 400)
      assert.equal(failure.failure?.status, 400)
      assert.match(String(failure.message), /Error in upstream response/)
      return true
    },
  )
})


test('推理请求体按官方 SDK 构造：不伪造成立思考/上下文，也不塞多余业务字段', async (t) => {
  const mod = await loadQwenwork(t)
  const session = new mod.QwenworkSignerSession({
    credential: { token: 'tok', machineId: 'machine-abc', user: { uid: 'u-1' } },
    machineId: 'machine-abc',
    cosyVersion: '1.1.32',
    endpoint: 'https://example.test',
  })
  const body = JSON.parse(session.buildInferBody({
    messages: [{ role: 'user', content: 'hi' }],
    modelKey: 'pro',
    requestId: 'req-1',
    sessionId: 'sess-1',
    maxOutputTokens: 4096,
    isReasoning: true,
  })) as Record<string, any>

  // 官方 `Z4e()` 顶层字段：custom_model 恒在，可选字段缺省不出现。
  assert.deepEqual(body.parameters, { max_tokens: 4096 })
  assert.deepEqual(body.chat_context.extra.modelConfig, { key: 'pro', is_reasoning: true })
  assert.equal(body.custom_model, null)
  assert.equal('enable_thinking' in body.parameters, false)
  assert.equal('context_length' in body.parameters, false)
  assert.equal('business' in body, false)
  assert.equal('custom_context' in body, false)
  assert.equal('source_session_id' in body, false)
  assert.equal('patches' in body, false)
  assert.equal(body.model_config.source, 'system')
  assert.equal('source' in body.chat_context.extra.modelConfig, false)

  // 真正给出思考档位/上下文窗口时，官方字段才出现。
  const explicit = JSON.parse(session.buildInferBody({
    messages: [{ role: 'user', content: 'hi' }],
    modelKey: 'pro',
    requestId: 'req-2',
    reasoningEffort: 'none',
    contextWindow: 128_000,
    business: { type: 'agent' },
  })) as Record<string, any>
  assert.deepEqual(explicit.parameters, {
    max_tokens: 32_000,
    reasoning_effort: 'none',
    enable_thinking: false,
    context_length: 128_000,
  })
  assert.deepEqual(explicit.business, { type: 'agent' })
})

test('目录解析保留官方 model_config 需要的 source/format/is_reasoning/server_scene', async (t) => {
  const mod = await loadQwenwork(t)
  const models = mod.qwenworkParseCatalog({
    qwork: [{
      key: 'qwen3.8-flash',
      display_name: 'Qwen3.8-Flash',
      max_input_tokens: 1_000_000,
      is_vl: true,
      is_reasoning: true,
      source: 'system',
      format: 'openai',
      server_scene: 'qwork',
    }],
  })
  assert.equal(models.length, 1)
  assert.equal(models[0].isReasoning, true)
  assert.equal(models[0].source, 'system')
  assert.equal(models[0].format, 'openai')
  assert.equal(models[0].serverScene, 'qwork')
})

// ── 多账号限流换号（2026-12-15 现网：一条限速就把整条渠道断掉） ──────────────

/**
 * 两把 Key + 假池：第一把返回现网中文限速文案，第二把正常返回 SSE。
 * 关键断言：限流只记在第一把账号上，第二把仍能服务；没有把「一个账号受限」
 * 放大成「整模型限流」的 429。
 */
test('中文额度限速时标记当前账号并换到下一把 Key', async (t) => {
  const mod = await loadQwenwork(t)
  const credential = (token) => ({ token, machineId: 'machine-abc', user: { uid: `u-${token}` } })
  const limitedMessage = '今日文本额度已用完，当前处于限速模式：每 5 分钟可请求 1 次，请于 21:27:06 后重试。'
  const limitedSse = ['data: ' + JSON.stringify({
    statusCodeValue: 429,
    body: JSON.stringify({ code: 429, message: limitedMessage }),
  }), '', 'data: [DONE]', ''].join('\n')
  const okSse = ['data: ' + JSON.stringify({
    statusCodeValue: 200,
    body: JSON.stringify({
      choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
    }),
  }), '', 'data: [DONE]', ''].join('\n')
  const seen = []
  const fetchImpl = async (_url, init) => {
    seen.push(JSON.parse(mod.qwenworkDecodeBody(init.body)))
    return new Response(seen.length === 1 ? limitedSse : okSse, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  }
  const entries = [
    { id: 'qw-a', provider: 'qwenwork', enabled: true, credentialRef: 'QW_A', modelRateLimits: {} },
    { id: 'qw-b', provider: 'qwenwork', enabled: true, credentialRef: 'QW_B', modelRateLimits: {} },
  ]
  const marks = []
  const pool = {
    getAvailableAccount: async (provider, modelId, tried) => {
      const next = entries.find(e => !tried?.has(e.id))
      return next ? { entry: next, credential: credential(next.id) } : null
    },
    updateModelRateLimit: async (accountId, modelId, resetAtMs) => {
      marks.push({ accountId, modelId, resetAtMs })
      const entry = entries.find(e => e.id === accountId)
      if (entry) entry.modelRateLimits = { ...entry.modelRateLimits, [modelId]: resetAtMs }
    },
    listAccountsByProvider: () => entries,
  }
  const adapter = new mod.QwenworkLlmAdapter({
    credentialRef: { provider: 'qwenwork', id: 'QWENWORK_CREDENTIAL' },
    resolveCredential: async () => credential('qw-a'),
    currentAccountId: async (_model, cred) => cred.token,
    nextAccount: async (modelId, tried) => {
      const next = await pool.getAvailableAccount('qwenwork', modelId, tried)
      return next ? { accountId: next.entry.id, credential: next.credential } : undefined
    },
    accountPool: pool,
    cosyVersion: '1.1.32',
    fetchImpl,
  })
  const events = []
  for await (const event of adapter.stream({ model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] })) {
    events.push(event)
  }
  assert.deepEqual(events.filter(e => e.type === 'text-delta').map(e => e.text), ['ok'])
  assert.equal(seen.length, 2, '第一把 Key 限速后必须重发一次')
  assert.equal(marks.length, 1, '只标记真实撞限流的账号')
  assert.equal(marks[0].accountId, 'qw-a')
  assert.ok(marks[0].resetAtMs > Date.now(), '解禁时刻必须在未来')
})

test('全部账号都限速时抛 429 QUOTA_EXCEEDED 并带最早解禁时刻', async (t) => {
  const mod = await loadQwenwork(t)
  const limited = '今日文本额度已用完，当前处于限速模式：每 5 分钟可请求 1 次，请于 21:27:06 后重试。'
  const sse = ['data: ' + JSON.stringify({
    statusCodeValue: 429, body: JSON.stringify({ code: 429, message: limited }),
  }), '', 'data: [DONE]', ''].join('\n')
  const entries = [
    { id: 'qw-a', provider: 'qwenwork', enabled: true, modelRateLimits: {} },
    { id: 'qw-b', provider: 'qwenwork', enabled: true, modelRateLimits: {} },
  ]
  const pool = {
    getAvailableAccount: async (_p, _m, tried) => {
      const next = entries.find(e => !tried?.has(e.id))
      return next ? { entry: next, credential: { token: next.id, machineId: 'm', user: { uid: 'u' } } } : undefined
    },
    updateModelRateLimit: async (accountId, modelId, resetAtMs) => {
      const entry = entries.find(e => e.id === accountId)
      if (entry) entry.modelRateLimits = { ...entry.modelRateLimits, [modelId]: resetAtMs }
    },
    listAccountsByProvider: () => entries,
  }
  const adapter = new mod.QwenworkLlmAdapter({
    credentialRef: { provider: 'qwenwork', id: 'QWENWORK_CREDENTIAL' },
    resolveCredential: async () => ({ token: 'qw-a', machineId: 'm', user: { uid: 'u' } }),
    currentAccountId: async (_m, cred) => cred.token,
    nextAccount: async (modelId, tried) => {
      const next = await pool.getAvailableAccount('qwenwork', modelId, tried)
      return next ? { accountId: next.entry.id, credential: next.credential } : undefined
    },
    accountPool: pool,
    cosyVersion: '1.1.32',
    fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  let error
  try {
    for await (const _event of adapter.stream({ model: 'qwen3.8-flash', messages: [] })) { /* drain */ }
  } catch (caught) { error = caught }
  assert.ok(error, '全账号限流必须报错')
  assert.equal(error.code, 'QUOTA_EXCEEDED')
  assert.equal(error.status, 429)
  assert.ok(error.failure?.providerRetryAfterMs > 0, '必须把最早解禁时刻交给宿主，客户端才能正确等待')
})
