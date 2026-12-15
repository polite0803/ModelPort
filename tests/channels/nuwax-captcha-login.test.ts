/**
 * Nuwax 短信登录验证码回归（2026-12-15 用户报「发送验证码 → 校验参数异常」）。
 *
 * 根因：上游 `code/send` 现在强校验阿里云无痕验证码，不带 `captchaVerifyParam`
 * 一律 `code:0001 校验参数异常`。本地登录页此前是纯表单，没有验证码组件。
 * sceneId / prefix 来自官方公开 `GET /api/tenant/config`（匿名可读），这里钉住：
 * 1. `captcha-config` 端点只暴露这两个字段，且上游未启用验证码时返回 enabled:false；
 * 2. 页面加载阿里云 SDK，发送时把验证码 token 作为 captchaVerifyParam 带到后端。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** 用 esbuild 把 vendor 的 .js→.ts 引用 bundle 成一个可 import 的 ESM。 */
async function loadLoginPage(): Promise<{
  startNuwaxLoginFlow: (options: Record<string, unknown>) => Promise<{
    loginUrl: string
    result: Promise<unknown>
    close: () => Promise<void>
  }>
  NUWAX_LOGIN_PAGE_PATHS: Record<string, string>
}> {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'nuwax-captcha-'))
  process.on('beforeExit', () => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export { startNuwaxLoginFlow, NUWAX_LOGIN_PAGE_PATHS } from ${JSON.stringify(join(VENDOR_SRC, 'nuwax-login-page.ts'))}`,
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
  })
  return import(pathToFileURL(outfile).href) as Promise<{
    startNuwaxLoginFlow: (options: Record<string, unknown>) => Promise<{
      loginUrl: string
      result: Promise<unknown>
      close: () => Promise<void>
    }>
    NUWAX_LOGIN_PAGE_PATHS: Record<string, string>
  }>
}

test('captcha-config 只返回 sceneId/prefix，上游未启用验证码时 enabled:false', async () => {
  const { startNuwaxLoginFlow, NUWAX_LOGIN_PAGE_PATHS } = await loadLoginPage()
  const fetcher: typeof fetch = async (url) => {
    if (String(url).endsWith('/api/tenant/config')) {
      // 故意带上敏感字段：端点绝不能把它们透出去。
      return jsonResponse({ code: '0000', success: true, data: {
        openCaptcha: 1,
        captchaSceneId: 'scene-abc',
        captchaPrefix: 'prefix-xyz',
        smsAccessKeySecret: 'MUST-NOT-LEAK',
      } })
    }
    throw new Error(`unexpected ${url}`)
  }
  const flow = await startNuwaxLoginFlow({ apiBase: 'https://stub.example', fetcher })
  try {
    const url = new URL(flow.loginUrl)
    url.pathname = NUWAX_LOGIN_PAGE_PATHS.captchaConfig!
    const resp = await fetch(url)
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { enabled: true, sceneId: 'scene-abc', prefix: 'prefix-xyz' })
  } finally {
    await flow.close()
  }
})

test('页面加载阿里云验证码 SDK，并把 token 作为 captchaVerifyParam 发送', () => {
  const html = readFileSync(join(VENDOR_SRC, 'nuwax-login-page.ts'), 'utf8')
  assert.match(html, /o\.alicdn\.com\/captcha-frontend\/aliyunCaptcha\/AliyunCaptcha\.js/)
  assert.match(html, /initAliyunCaptcha/)
  assert.match(html, /captchaVerifyParam:captchaToken/)
  assert.match(html, /SceneId:captchaCfg\.sceneId/)
  assert.match(html, /prefix:captchaCfg\.prefix/)
})

test('验证码失败/超时必须有明确落地，按钮不得永久卡在「正在发送…」', () => {
  const html = readFileSync(join(VENDOR_SRC, 'nuwax-login-page.ts'), 'utf8')
  // SDK 的失败回调名（不是 error）
  assert.match(html, /fail:function\(\)/)
  assert.match(html, /onError:function\(\)/)
  // 初始化与验证两条路径都有硬超时
  assert.match(html, /验证码初始化超时/)
  assert.match(html, /验证码验证超时/)
  // 发送阶段与验证阶段分开提示
  assert.match(html, /say\('正在验证…',true\)/)
  assert.match(html, /say\('正在发送…',true\)/)
  // 用户粘贴 +86 前缀时规范化为 11 位手机号
  assert.match(html, /function normalizePhone\(raw\)/)
  assert.match(html, /\+86/)
})

test('上游未启用验证码时端点返回 enabled:false，页面仍可尝试发送', async () => {
  const { startNuwaxLoginFlow, NUWAX_LOGIN_PAGE_PATHS } = await loadLoginPage()
  const fetcher: typeof fetch = async () =>
    jsonResponse({ code: '0000', success: true, data: { openCaptcha: 0, captchaSceneId: '', captchaPrefix: '' } })
  const flow = await startNuwaxLoginFlow({ apiBase: 'https://stub.example', fetcher })
  try {
    const url = new URL(flow.loginUrl)
    url.pathname = NUWAX_LOGIN_PAGE_PATHS.captchaConfig!
    assert.deepEqual(await (await fetch(url)).json(), { enabled: false })
  } finally {
    await flow.close()
  }
})
