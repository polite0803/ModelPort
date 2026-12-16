import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()

/** 用 esbuild 的 Node API 打包协议纯函数；不要启动 .bin 里的无扩展名 shim（Windows 上 spawn 会 ENOENT）。 */
async function loadDoubao(t: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'modelport-doubao-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export * from ${JSON.stringify(resolve(ROOT, 'vendor/channel-pack/src/doubao.ts'))}`,
        `export * from ${JSON.stringify(resolve(ROOT, 'vendor/channel-pack/src/doubao-product.ts'))}`,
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
  })
  return await import(pathToFileURL(outfile).href)
}

test('豆包 prompt 只拼接客户端原文，不写角色标签或 gateway 文本', async (t) => {
  const mod = await loadDoubao(t)
  const prompt = mod.toDoubaoPrompt([
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在吗' },
    { role: 'user', content: '继续' },
  ], undefined)
  assert.equal(prompt, '你是助手\n\n你好\n\n在吗\n\n继续')
})

test('豆包确定性错误不会原地重试', async (t) => {
  const mod = await loadDoubao(t)
  assert.equal(mod.doubaoFailureKind('710010702'), 'deterministic')
  assert.equal(mod.doubaoFailureKind('710020202'), 'deterministic')
  assert.equal(mod.doubaoFailureKind('710020702'), 'system')
  assert.equal(mod.doubaoFailureKind('710022004'), 'retryable')
  assert.equal(mod.doubaoFailureKind('TM.00001041'), 'retryable')
  assert.equal(mod.isDoubaoRetryable('710010702'), false)
})

test('豆包 cookie 必须含 sessionid，动态头只从 cookie 派生', async (t) => {
  const mod = await loadDoubao(t)
  assert.equal(mod.hasDoubaoSession(mod.parseDoubaoCookieText('foo=bar')), false)
  assert.equal(mod.hasDoubaoSession(mod.parseDoubaoCookieText('sessionid=abc; ttwid=def')), true)
  const header = mod.buildDoubaoHeaders('sessionid=abc; msToken=xyz')
  assert.match(header.Cookie, /sessionid=abc/)
  assert.match(header['User-Agent'], /豆包|Mozilla/)
  const query = mod.buildDoubaoQuery('sessionid=abc; msToken=xyz')
  assert.match(query, /web_id=/)
  assert.match(query, /device_platform=web/)
})

test('豆包额度：顶层可用额度优先于空窗口，不把空数据说成没会员', async (t) => {
  const mod = await loadDoubao(t)
  const quota = mod.parseDoubaoQuota({
    code: 0,
    data: {
      quota_remaining_amount: '1234.5',
      member_info: { hasActiveSubscription: true },
      window_limit_section: { window_limit_groups: [] },
    },
  })
  assert.equal(quota.remainingAmount, 1234.5)
  assert.deepEqual(quota.windows, [])

  const RPC = readFileSync(join(ROOT, 'vendor/channel-pack/src/channel-pack-rpc.ts'), 'utf8')
  assert.match(RPC, /quota\.remainingAmount \?\? window\?\.left/)
  assert.doesNotMatch(RPC, /豆包余额响应没有可用会员窗口/)
  assert.match(RPC, /豆包额度响应未提供可用额度/)
})
