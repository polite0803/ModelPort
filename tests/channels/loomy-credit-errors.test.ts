/**
 * Loomy 积分查询失败原因（用户报障「积分查询失败（凭据失效或响应异常）」）。
 *
 * 原实现把工作区端点的所有失败都压成 null，调用方只能给一句笼统文案；
 * 这里直接加载真实 loomy-credits.ts，证明会话失效、网络失败、响应异常各有原因。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')

/** vendor 源码用 `.js` 扩展名指向同目录 `.ts`，必须经 esbuild 打包成单文件。 */
async function loadCredits(t: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'loomy-credit-errors-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { fetchLoomyCreditDetailResult } from ${JSON.stringify(join(VENDOR_SRC, 'loomy-credits.ts'))}`,
      resolveDir: ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    logLevel: 'warning',
    banner: {
      js: "import { createRequire as __testCreateRequire } from 'node:module'; const require = __testCreateRequire(import.meta.url);",
    },
  })
  return await import(pathToFileURL(outfile).href)
}

const CREDENTIAL = {
  access_token: 'session-abc',
  userid: 'u1',
  phone: '13800000000',
}

const PRODUCT = {
  id: 'loomy',
  apiBase: 'https://loomyad.xunfei.cn/api/v1',
}

function fetcherOf(payload: unknown, status: number = 200) {
  return async (_url: string) => new Response(
    typeof payload === 'string' ? payload : JSON.stringify(payload),
    { status, headers: { 'Content-Type': 'application/json' } },
  )
}

test('成功响应仍返回两池明细，0 分不是查询失败', async (t) => {
  const { fetchLoomyCreditDetailResult } = await loadCredits(t)
  const result = await fetchLoomyCreditDetailResult(CREDENTIAL, PRODUCT, fetcherOf({
    success: true,
    // 真实字段名（官方 2.0.0 读 `permanent` / `daily`）。
    data: { permanent: 0, daily: 0 },
  }))
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.deepEqual(result.detail, { permanent: 0, daily: 0, total: 0 })
  }
})

test('回归：上游字段读不到时是「读不到」，不是 0', async (t) => {
  const { fetchLoomyCreditDetailResult } = await loadCredits(t)
  const result = await fetchLoomyCreditDetailResult(CREDENTIAL, PRODUCT, fetcherOf({
    success: true,
    // 臆造的旧字段名 —— 官方响应里没有这些。
    data: { permanentBalance: 15000, dailyBalance: 4992, currentBalance: 19992 },
  }))
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.message, /格式无法识别/)
  }
})

test('100002 会话失效给出可行动的重新登录提示', async (t) => {
  const { fetchLoomyCreditDetailResult } = await loadCredits(t)
  const result = await fetchLoomyCreditDetailResult(CREDENTIAL, PRODUCT, fetcherOf({
    success: false, code: '100002', error: '会话已失效',
  }))
  assert.equal(result.ok, false)
  assert.match(result.message, /凭据已失效，请重新登录/)
  assert.doesNotMatch(result.message, /响应异常/)
})

test('非认证业务失败与网络失败都给出具体原因', async (t) => {
  const { fetchLoomyCreditDetailResult } = await loadCredits(t)
  const failed = await fetchLoomyCreditDetailResult(CREDENTIAL, PRODUCT, fetcherOf({
    success: false, code: '500001', error: '服务暂不可用',
  }))
  assert.equal(failed.ok, false)
  assert.match(failed.message, /积分查询失败：服务暂不可用/)

  const network = await fetchLoomyCreditDetailResult(CREDENTIAL, PRODUCT, async () => {
    throw new Error('ETIMEDOUT')
  })
  assert.equal(network.ok, false)
  assert.match(network.message, /ETIMEDOUT/)
})

test('成功信封但积分字段无法识别时，不编造成 0', async (t) => {
  const { fetchLoomyCreditDetailResult } = await loadCredits(t)
  const result = await fetchLoomyCreditDetailResult(CREDENTIAL, PRODUCT, fetcherOf({ success: true, data: {} }))
  assert.equal(result.ok, false)
  assert.match(result.message, /积分格式无法识别/)
})

test('RPC 讯飞分支透传详细原因，不再写死笼统文案', async () => {
  const { readFileSync } = await import('node:fs')
  const rpc = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')
  const start = rpc.indexOf('if (req.provider === LOOMY.id) {', rpc.indexOf("case 'credits.balances':"))
  assert.ok(start > 0, '找不到 credits.balances 里的 Loomy 分支')
  const chunk = rpc.slice(start, start + 1800)
  assert.match(chunk, /fetchLoomyCreditDetailResult/)
  assert.match(chunk, /error: result\.message/)
  assert.doesNotMatch(chunk, /'积分查询失败（凭据失效或响应异常）'/)
})
