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
