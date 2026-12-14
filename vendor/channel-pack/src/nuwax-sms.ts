/**
 * Nuwax 短信验证码登录协议层。
 *
 * 端点来源：官方桌面端 bundle `umi.5928b696.js`（services 模块 855287）与
 * `p__VerifyCode__index.11162b92.async.js`（验证码页）。实测 `code/send`
 * 用 `{type:'LOGIN_OR_REGISTER', phone}` 即返回 `code:'0000'`（成功）。
 *
 * 流程：
 *   1. POST /api/user/code/send  { type:'LOGIN_OR_REGISTER', phone, captchaVerifyParam? }
 *   2. POST /api/user/codeLogin  { code, phoneOrEmail, type:'LOGIN_OR_REGISTER', phone }
 *      → data: { token, expireDate, resetPass, redirect }
 *
 * 成功码是字符串 `"0000"`（见 umi 模块 307560：`Gh = "0000"`）。
 * 客户端身份头：X-Client-Type: nuwax-desktop（官网 web 用 web，这里按桌面端）。
 */

// 客户端身份头。内联字面量（而非 import './nuwax.js'）让本模块可被 Node 原生
// 剥 TS 直接 import 做单测——见 tests/channels/nuwax-sms.test.ts。
const NUWAX_CLIENT_TYPE = 'nuwax-desktop'
const SUCCESS_CODE = '0000'

export interface NuwaxLoginResult {
  /** Bearer token，用于 /api/v1/* 与 /api/credit/summary。 */
  token: string
  /** 过期日期字符串（RFC3339 或时间戳），可能是空串。 */
  expireDate?: string
  /** 是否需要设置密码。 */
  resetPass?: boolean
  /** 登录后的跳转地址（仅展示用）。 */
  redirect?: string
}

interface NuwaxApiResponse<T> {
  code?: string | number
  message?: string
  success?: boolean
  data?: T
}

/** 发送短信验证码。失败时抛出带服务端 message 的 Error。 */
export async function sendNuwaxSmsCode(
  phone: string,
  fetchImpl: typeof fetch,
  apiBase: string,
  captchaVerifyParam?: string,
): Promise<void> {
  const body: Record<string, unknown> = {
    type: 'LOGIN_OR_REGISTER',
    phone,
  }
  if (captchaVerifyParam !== undefined && captchaVerifyParam.length > 0) {
    body.captchaVerifyParam = captchaVerifyParam
  }
  const response = await fetchImpl(`${apiBase}/api/user/code/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Client-Type': NUWAX_CLIENT_TYPE,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`发送验证码失败：HTTP ${response.status}`)
  const payload = await response.json() as NuwaxApiResponse<unknown>
  if (String(payload.code) !== SUCCESS_CODE && payload.success !== true) {
    throw new Error(payload.message ?? '发送验证码失败')
  }
}

/** 用验证码登录，换取 token。失败时抛出带服务端 message 的 Error。 */
export async function loginNuwaxWithSmsCode(
  phone: string,
  code: string,
  fetchImpl: typeof fetch,
  apiBase: string,
): Promise<NuwaxLoginResult> {
  const response = await fetchImpl(`${apiBase}/api/user/codeLogin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Client-Type': NUWAX_CLIENT_TYPE,
    },
    // 官方 VerifyCode 页提交形状只有 { code, phoneOrEmail }（bundle:
    // `Be({code:a, phoneOrEmail:l})`），不多传字段，避免服务端严格校验失败。
    body: JSON.stringify({
      code: code.trim(),
      phoneOrEmail: phone,
    }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`登录失败：HTTP ${response.status}`)
  const payload = await response.json() as NuwaxApiResponse<Record<string, unknown>>
  if (String(payload.code) !== SUCCESS_CODE && payload.success !== true) {
    throw new Error(payload.message ?? '验证码错误或已过期')
  }
  const data = payload.data ?? {}
  const token = typeof data.token === 'string' ? data.token : ''
  if (token.length === 0) throw new Error('登录响应缺少 token')
  return {
    token,
    expireDate: typeof data.expireDate === 'string' ? data.expireDate : undefined,
    resetPass: typeof data.resetPass === 'boolean' ? data.resetPass : undefined,
    redirect: typeof data.redirect === 'string' ? data.redirect : undefined,
  }
}
