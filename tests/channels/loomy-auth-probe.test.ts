/**
 * Loomy 登录态探测的账本口径（2026-12-14 修复）。
 *
 * 事故形态：余额面板已按官方 2.0 切到工作区账本（`/api/workspace/auth/points-summary`），
 * 而账号的「刷新凭据」探测仍打业务域 `/points/records`。后者与工作区是两套账，
 * 会在工作区已要求重新登录时继续回 200 + 旧注册奖励，把失效账号误判为有效。
 *
 * 这里用最小 bundle 加载真实的 LoomyAuth（vendor 源码带虚拟模块，不能直接 import），
 * 只验两件事：探测端点/认证头正确；业务认证码 100002 是不可续期的终态错误。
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

async function loadLoomyAuth(t: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'loomy-auth-probe-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { LoomyAuth, RefreshTokenExpiredError } from ${JSON.stringify(join(VENDOR_SRC, 'loomy-auth.ts'))}`,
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
          if (!args.importer.startsWith(VENDOR_SRC)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(VENDOR_SRC)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
    banner: {
      js: [
        "import { createRequire as __testCreateRequire } from 'node:module'",
        'const require = __testCreateRequire(import.meta.url)',
      ].join('\n'),
    },
  })
  return await import(pathToFileURL(outfile).href)
}

const REF = 'LOOMY_ACCESS_TOKEN'

function makeHarness(success: boolean) {
  const value = JSON.stringify({
    access_token: 'session-abc',
    userid: 'u1',
    phone: '13800000000',
    expires_at: String(Date.now() + 3_600_000),
  })
  const credentials = new Map<string, string>([[REF, value]])
  const calls: Array<{ url: string; init: RequestInit }> = []
  const ctx = {
    credentials: {
      resolve: async (ref: string) => {
        const stored = credentials.get(ref)
        return stored === undefined ? undefined : { value: stored }
      },
      set: async (ref: string, next: string) => { credentials.set(ref, next) },
    },
    logger: { warn: () => {}, info: () => {} },
  }
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(success
      ? { success: true, data: { currentBalance: 0, permanentBalance: 0, dailyBalance: 0 } }
      : { success: false, code: '100002', error: '会话已失效' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return { ctx, calls, fetcher }
}

test('Loomy 凭据探测走工作区账本与 Bearer，不再读业务域的旧 5000', async (t) => {
  const api = await loadLoomyAuth(t)
  const { ctx, calls, fetcher } = makeHarness(true)
  const auth = new api.LoomyAuth(ctx, { fetcher })
  await auth.refresh()

  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, 'https://loomy.xunfei.cn/api/workspace/auth/points-summary')
  const headers = new Headers(calls[0]!.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer session-abc')
  assert.equal(headers.get('token'), null, '工作区不认小写 token 头')
  assert.equal(headers.get('x-loomy-client')?.startsWith('loomy-desktop/'), true)
})

test('工作区回 100002 时是不可续期终态，不能当普通网络失败重试', async (t) => {
  const api = await loadLoomyAuth(t)
  const { ctx, calls, fetcher } = makeHarness(false)
  const auth = new api.LoomyAuth(ctx, { fetcher })
  await assert.rejects(
    () => auth.refresh(),
    (error: unknown) => {
      assert.equal((error as Error).name, 'RefreshTokenExpiredError')
      assert.match((error as Error).message, /重新登录/)
      assert.match((error as Error).message, /会话已失效/)
      return true
    },
  )
  assert.equal(calls.length, 1)
})
