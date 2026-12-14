/**
 * 反重力（Gemini / Cloud Code Assist）的端点表与配额失败文案（2026-12-10）。
 *
 * 事故形态：面板显示「配额查询被拒（HTTP 403）：<!DOCTYPE html>…」—— 配额请求
 * 固定打 sandbox，而 sandbox 对没有沙箱授权的账号在 uberproxy 层回 403 + HTML
 * 拒绝页；同一 token 的推理请求走 daily / prod 却正常。修复是把配额改成逐端点
 * 轮换，并把 HTML 拒绝页裁成一行能读的话。
 *
 * 判据放在零导入的 `gemini-endpoints.ts`，所以这里可以直接 import 真实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  GEMINI_ENDPOINT_DAILY,
  GEMINI_ENDPOINT_PROD,
  GEMINI_ENDPOINT_SANDBOX,
  GEMINI_QUOTA_ENDPOINTS,
  describeQuotaFailures,
  quotaEndpointHost,
  quotaRejectionHint,
} from '../../vendor/channel-pack/src/gemini-endpoints.ts'

const ROOT = process.cwd()

test('配额端点按 sandbox → daily → prod 轮换，三个 host 都在', () => {
  // 与 `resolveGeminiProject` 的探测顺序一致：免费档仍先打 sandbox，
  // 没有沙箱授权的账号在一次 403 后自动落到 daily / prod。
  assert.deepEqual([...GEMINI_QUOTA_ENDPOINTS], [
    GEMINI_ENDPOINT_SANDBOX,
    GEMINI_ENDPOINT_DAILY,
    GEMINI_ENDPOINT_PROD,
  ])
  assert.equal(GEMINI_QUOTA_ENDPOINTS.length, 3, '只有一个端点就等于没有轮换')
})

test('host 取自 URL，不把整条 URL 塞进错误文案', () => {
  assert.equal(
    quotaEndpointHost('https://daily-cloudcode-pa.sandbox.googleapis.com'),
    'daily-cloudcode-pa.sandbox.googleapis.com',
  )
  // 解析不了也不抛：原样透出（诊断优先于整洁）。
  assert.equal(quotaEndpointHost('not a url'), 'not a url')
})

test('HTML 拒绝页只取标题，不把整页 <head> 灌进面板', () => {
  // 与用户 2026-12-10 截图同形（sandbox 的 uberproxy 拒绝页）。
  const html = [
    '<!DOCTYPE html>',
    '<html lang=en>',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width,height=device-height,initial-scale=1.0">',
    '  <title>403 Forbidden</title>',
    '</head>',
    '<body><h1>403. That’s an error.</h1></body>',
    '</html>',
  ].join('\n')
  const hint = quotaRejectionHint(html)
  assert.match(hint, /HTML/)
  assert.match(hint, /403 Forbidden/)
  assert.doesNotMatch(hint, /<meta|<head|<!DOCTYPE/, '标签不许进文案')
  assert.ok(hint.length < 80, `文案过长（${hint.length} 字）：${hint}`)
})

test('HTML 页没有 title 时退到 h1，再没有就只说不 JSON', () => {
  assert.match(quotaRejectionHint('<html><body><h1>Method Not Allowed</h1></body></html>'), /Method Not Allowed/)
  const bare = quotaRejectionHint('<html><body>nope</body></html>')
  assert.equal(bare, '：上游返回 HTML 页面而不是 JSON 错误体')
})

test('JSON 错误体仍按 reason 透出（回归：SUBSCRIPTION_REQUIRED 不能被吞）', () => {
  const body = JSON.stringify({
    error: {
      status: 'PERMISSION_DENIED',
      message: 'You do not have a valid license of this product.',
      details: [{ reason: 'SUBSCRIPTION_REQUIRED' }],
    },
  })
  assert.equal(
    quotaRejectionHint(body),
    '（SUBSCRIPTION_REQUIRED）：You do not have a valid license of this product.',
  )
  // 空正文不制造半句话。
  assert.equal(quotaRejectionHint(''), '')
})

test('多端点全失败时列全每个 host，不再把首个 sandbox 403 当结论', () => {
  const message = describeQuotaFailures([
    { host: 'daily-cloudcode-pa.sandbox.googleapis.com', status: 403, hint: '：上游返回 HTML 页面而不是 JSON 错误体（403 Forbidden）' },
    { host: 'daily-cloudcode-pa.googleapis.com', status: 500, hint: '：boom' },
    { host: 'cloudcode-pa.googleapis.com', status: 401, hint: '（UNAUTHENTICATED）：bad token' },
  ])
  assert.match(message, /^配额查询被拒：/)
  assert.match(message, /daily-cloudcode-pa\.sandbox\.googleapis\.com（HTTP 403）/)
  assert.match(message, /daily-cloudcode-pa\.googleapis\.com（HTTP 500）/)
  assert.match(message, /cloudcode-pa\.googleapis\.com（HTTP 401）/)
  assert.match(message, /HTML/)
})

test('没有 401/403 时仍列全失败端点；纯网络失败用「网络失败」措辞', () => {
  assert.equal(
    describeQuotaFailures([
      { host: 'a', status: 404, hint: '：nope' },
      { host: 'b', status: 200, hint: '：配额响应里没有 Gemini 配额桶' },
    ]),
    '配额查询失败：a（HTTP 404）：nope；b（HTTP 200）：配额响应里没有 Gemini 配额桶',
  )
  assert.equal(
    describeQuotaFailures([{ host: 'c', hint: '：fetch failed' }]),
    '配额查询失败：c（网络失败）：fetch failed',
  )
  assert.equal(describeQuotaFailures([]), '配额查询失败：没有可用的端点')
})

test('配额链路真的在轮换：不再把 sandbox 写死在请求里', () => {
  const source = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'gemini-credits.ts'),
    'utf8',
  )
  assert.match(source, /for \(const endpoint of GEMINI_QUOTA_ENDPOINTS\)/)
  assert.doesNotMatch(
    source,
    /\$\{GEMINI_ENDPOINT_SANDBOX\}\$\{GEMINI_QUOTA_PATH\}/,
    '固定 sandbox 的写法又回来了',
  )
  // 档位查询同源，否则「账号规格」那一行对无沙箱授权的账号永远缺席。
  assert.doesNotMatch(source, /\$\{GEMINI_ENDPOINT_SANDBOX\}\$\{GEMINI_LOAD_CODE_ASSIST_PATH\}/)
})
