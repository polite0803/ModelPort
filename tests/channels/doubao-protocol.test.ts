import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = process.cwd()
const dir = mkdtempSync(join(tmpdir(), 'modelport-doubao-test-'))
const entry = join(dir, 'entry.ts')
writeFileSync(entry, [
  `export * from ${JSON.stringify(resolve(ROOT, 'vendor/channel-pack/src/doubao.ts').replace(/\\/g, '/'))}`,
  `export * from ${JSON.stringify(resolve(ROOT, 'vendor/channel-pack/src/doubao-product.ts').replace(/\\/g, '/'))}`,
].join('\n'))
execFileSync(resolve(ROOT, 'node_modules/.bin/esbuild'), [
  entry, '--bundle', '--platform=node', '--format=esm', `--outfile=${join(dir, 'bundle.mjs')}`,
], { cwd: ROOT, stdio: 'pipe' })
const mod = await import(`file://${join(dir, 'bundle.mjs')}`)

test('豆包 prompt 只拼接客户端原文，不写角色标签或 gateway 文本', () => {
  const prompt = mod.toDoubaoPrompt([
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在吗' },
    { role: 'user', content: '继续' },
  ], undefined)
  assert.equal(prompt, '你是助手\n\n你好\n\n在吗\n\n继续')
})

test('豆包确定性错误不会原地重试', () => {
  assert.equal(mod.doubaoFailureKind('710010702'), 'deterministic')
  assert.equal(mod.doubaoFailureKind('710020202'), 'deterministic')
  assert.equal(mod.doubaoFailureKind('710020702'), 'system')
  assert.equal(mod.doubaoFailureKind('710022004'), 'retryable')
  assert.equal(mod.doubaoFailureKind('TM.00001041'), 'retryable')
  assert.equal(mod.isDoubaoRetryable('710010702'), false)
})

test('豆包 cookie 必须含 sessionid，动态头只从 cookie 派生', () => {
  assert.equal(mod.hasDoubaoSession(mod.parseDoubaoCookieText('foo=bar')), false)
  assert.equal(mod.hasDoubaoSession(mod.parseDoubaoCookieText('sessionid=abc; ttwid=def')), true)
  const header = mod.buildDoubaoHeaders('sessionid=abc; msToken=xyz')
  assert.match(header.Cookie, /sessionid=abc/)
  assert.match(header['User-Agent'], /豆包|Mozilla/)
  const query = mod.buildDoubaoQuery('sessionid=abc; msToken=xyz')
  assert.match(query, /web_id=/)
  assert.match(query, /device_platform=web/)
})
