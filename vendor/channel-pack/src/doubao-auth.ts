/**
 * 豆包工作认证与账号服务。
 *
 * 加账号走表单粘贴 cookie（浏览器跳转 CDP 在 WSL 无头环境不需要，也不实现）：
 * `normalizeDoubaoCredential()` 校验粘贴串，`DoubaoAuth.probe()` 用
 * `/passport/account/info/v2/` 探测登录态，`fetchQuota()/fetchModels()` 读余额与目录。
 *
 * 本文件不写任何 gateway-authored text；所有错误文案都是给人看的日志/UI 文本，
 * 不进模型对话。
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { isAccountIsolated } from './account-risk.js'
import type { AccountPool } from './account-pool.js'
import { DOUBAO, type DoubaoProduct } from './doubao-product.js'
import {
  DOUBAO_ENDPOINTS,
  assertDoubaoOk,
  buildDoubaoHeaders,
  buildDoubaoQuery,
  doubaoIdentityOf,
  hasDoubaoSession,
  parseDoubaoAccountInfo,
  parseDoubaoCookieText,
  parseDoubaoCredential,
  parseDoubaoModels,
  parseDoubaoQuota,
  uidFromDoubaoCookie,
  type DoubaoAccountInfo,
  type DoubaoCredential,
  type DoubaoQuota,
  type DoubaoRemoteModel,
} from './doubao.js'

export const DOUBAO_CREDENTIAL_REF = DOUBAO.credentialRef

/** 表单粘贴 cookie → 结构化凭据；校验失败抛错并在 error.code 上给出机器码。 */
export function normalizeDoubaoCredential(
  input: string,
  meta: { uid?: string; source?: string } = {},
): DoubaoCredential {
  const cookieHeader = parseDoubaoCookieText(input)
  if (cookieHeader === '' || !hasDoubaoSession(cookieHeader)) {
    throw Object.assign(new Error('cookie 里没有 sessionid，请粘贴完整的一串'), { code: 'NO_SESSION' })
  }
  return {
    cookieHeader,
    uid: meta.uid ?? uidFromDoubaoCookie(cookieHeader),
    source: meta.source ?? 'manual',
    savedAtMs: Date.now(),
  }
}

/** JSON 凭据反序列化（供 credential ref / 账号池使用）。 */
export async function resolveDoubaoCredential(
  ctx: Context,
  refName: string,
): Promise<DoubaoCredential | undefined> {
  const credentials = ctx.credentials as
    | { resolve?: (ref: string) => Promise<{ value?: string } | undefined> }
    | undefined
  const resolved = await credentials?.resolve?.(credentialRef(refName))
  return resolved?.value === undefined ? undefined : parseDoubaoCredential(resolved.value)
}

export function isDoubaoCredentialUsable(credential: DoubaoCredential | undefined): boolean {
  return credential !== undefined && hasDoubaoSession(credential.cookieHeader)
}

/** 机器可读的短错误（只给 UI/日志，不进对话）。 */
export function doubaoShortError(error: unknown): { code: string; message: string } {
  const code = error !== null && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '') : ''
  const message = String(error instanceof Error ? error.message : String(error)).slice(0, 200)
  return { code, message }
}

export interface DoubaoRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

/** 通用 POST：带动态 query/header，解析业务码，401 映射为登录态过期。 */
export async function doubaoPost(
  path: string,
  credential: DoubaoCredential,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  options: DoubaoRequestOptions = {},
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 20_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('豆包请求超时')), timeoutMs)
  const forward = (): void => { try { controller.abort(options.signal?.reason) } catch { /* 已断开 */ } }
  if (options.signal?.aborted) forward()
  else options.signal?.addEventListener('abort', forward, { once: true })
  try {
    const url = `${'https://www.doubao.com'}${path}?${buildDoubaoQuery(credential.cookieHeader)}`
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: buildDoubaoHeaders(credential.cookieHeader),
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    })
    const text = await response.text()
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw Object.assign(new Error(`上游返回的不是 JSON（HTTP ${response.status}）`), {
        code: 'BAD_PAYLOAD',
        status: response.status,
      })
    }
    return assertDoubaoOk(payload, response.status)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forward)
  }
}

export class DoubaoAuth extends Service {
  private readonly fetchImpl: typeof fetch

  constructor(ctx: Context, options: { fetcher?: typeof fetch } = {}) {
    super(ctx, 'doubaoAuth')
    this.fetchImpl = options.fetcher ?? fetch
  }

  async current(): Promise<DoubaoCredential | undefined> {
    return resolveDoubaoCredential(this.ctx, DOUBAO_CREDENTIAL_REF)
  }

  /** 豆包 cookie 没有续期端点：refresh 只做逐账号重读 + 探测。 */
  async refresh(): Promise<DoubaoCredential | undefined> {
    const credential = await this.current()
    if (credential !== undefined) await this.probe(credential)
    return credential
  }

  async probe(
    credential: DoubaoCredential,
    options: DoubaoRequestOptions = {},
  ): Promise<DoubaoAccountInfo> {
    const data = await doubaoPost(
      DOUBAO_ENDPOINTS.accountInfo,
      credential,
      {},
      this.fetchImpl,
      options,
    )
    return parseDoubaoAccountInfo(data)
  }

  async fetchQuota(
    credential: DoubaoCredential,
    options: DoubaoRequestOptions = {},
  ): Promise<DoubaoQuota> {
    const data = await doubaoPost(
      DOUBAO_ENDPOINTS.quota,
      credential,
      { product_line: 'membership' },
      this.fetchImpl,
      options,
    )
    return parseDoubaoQuota(data)
  }

  async fetchModels(
    credential: DoubaoCredential,
    botId = '7338286299411103781',
    options: DoubaoRequestOptions = {},
  ): Promise<DoubaoRemoteModel[]> {
    const data = await doubaoPost(
      DOUBAO_ENDPOINTS.models,
      credential,
      { language_code: 'zh', bot_id: botId },
      this.fetchImpl,
      options,
    )
    return parseDoubaoModels(data)
  }
}

/** 刷新池内所有账号：逐账号重读并探测，探测失败只记日志，不改账号可用性。 */
export async function refreshAllDoubao(
  ctx: Context,
  pool: AccountPool,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const auth = new DoubaoAuth(ctx, { fetcher })
  for (const entry of await pool.listAccounts(DOUBAO.id)) {
    if (isAccountIsolated(entry)) continue
    const credential = await resolveDoubaoCredential(ctx, entry.credentialRef)
    if (!isDoubaoCredentialUsable(credential)) {
      if (entry.refreshable) await pool.updateAccount(entry.id, { refreshable: false })
      continue
    }
    try {
      await auth.probe(credential!)
    } catch {
      const logger = ctx.logger as { warn?: (message: string) => void } | undefined
      logger?.warn?.(`[doubao] 账号 ${entry.id} 登录态探测失败`)
    }
  }
}

/** 账号展示名：只暴露 uid，不回显 cookie。 */
export function doubaoDisplayName(credential: DoubaoCredential, fallback: string): string {
  const id = credential.uid ?? uidFromDoubaoCookie(credential.cookieHeader)
  return id !== '' ? `${fallback} ${doubaoIdentityOf(credential)}` : fallback
}

/** 导出供接线层登记产品常量（本文件不改 catalogue.ts）。 */
export const DOUBAO_PRODUCT: DoubaoProduct = DOUBAO
