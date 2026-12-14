/**
 * Nuwax 短信登录协议层的契约测试。
 *
 * 钉住从官方桌面端 bundle 逆向出的形状（2026-12-14）：
 *   - 成功码是字符串 "0000"（umi 模块 307560: Gh = "0000"）
 *   - code/send 提交 { type:'LOGIN_OR_REGISTER', phone }
 *   - codeLogin 提交 { code, phoneOrEmail }，返回 data:{ token, expireDate }
 *
 * 任何一端改动导致字段缺失或成功码判断失效，都应在这里先红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loginNuwaxWithSmsCode, sendNuwaxSmsCode } from '../../vendor/channel-pack/src/nuwax-sms.ts'

const API = 'https://agent.nuwax.com'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('code/send 提交形状与成功码 "0000"', async () => {
  let seen: Record<string, unknown> | undefined
  const fetcher: typeof fetch = async (_url, init) => {
    seen = JSON.parse(String(init?.body)) as Record<string, unknown>
    return jsonResponse({ code: '0000', success: true, data: null })
  }
  await sendNuwaxSmsCode('13397183711', fetcher, API)
  assert.deepEqual(seen, { type: 'LOGIN_OR_REGISTER', phone: '13397183711' })
})

test('code/send 业务失败（code 非 0000）抛服务端 message', async () => {
  const fetcher: typeof fetch = async () =>
    jsonResponse({ code: '0001', message: '发送过于频繁' })
  await assert.rejects(
    sendNuwaxSmsCode('13397183711', fetcher, API),
    /发送过于频繁/,
  )
})

test('codeLogin 只提交 { code, phoneOrEmail }，并解析 token/expireDate', async () => {
  let seen: Record<string, unknown> | undefined
  const fetcher: typeof fetch = async (_url, init) => {
    seen = JSON.parse(String(init?.body)) as Record<string, unknown>
    return jsonResponse({
      code: '0000',
      success: true,
      data: { token: 'jwt-abc', expireDate: '2026-12-15T00:00:00.000Z' },
    })
  }
  const result = await loginNuwaxWithSmsCode('13397183711', '  123456  ', fetcher, API)
  assert.deepEqual(seen, { code: '123456', phoneOrEmail: '13397183711' })
  assert.equal(result.token, 'jwt-abc')
  assert.equal(result.expireDate, '2026-12-15T00:00:00.000Z')
})

test('codeLogin 缺 token 视为失败，不返回空凭据', async () => {
  const fetcher: typeof fetch = async () => jsonResponse({ code: '0000', success: true, data: {} })
  await assert.rejects(
    loginNuwaxWithSmsCode('13397183711', '123456', fetcher, API),
    /缺少 token/,
  )
})

test('captchaVerifyParam 仅在给出时附带', async () => {
  let seen: Record<string, unknown> | undefined
  const fetcher: typeof fetch = async (_url, init) => {
    seen = JSON.parse(String(init?.body)) as Record<string, unknown>
    return jsonResponse({ code: '0000', success: true })
  }
  await sendNuwaxSmsCode('13397183711', fetcher, API, '')
  assert.equal('captchaVerifyParam' in (seen ?? {}), false)
  await sendNuwaxSmsCode('13397183711', fetcher, API, 'captcha-token')
  assert.equal((seen ?? {}).captchaVerifyParam, 'captcha-token')
})
