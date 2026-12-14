/**
 * Nuwax 账号认证。
 *
 * 登录走短信验证码（官方 /api/user/code/send + /api/user/codeLogin），
 * 由本地承载页 `nuwax-login-page.ts` 承载两步表单；凭据（token）写入
 * ctx.credentials，账号池只存引用，不依赖桌面端任何本地文件。
 *
 * token 由服务端发放，无 refresh 端点；过期后需重新短信登录。
 */

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  isNuwaxExpired,
  nuwaxBusinessHeaders,
  type NuwaxCredential,
  type NuwaxRemoteModel,
} from './nuwax.js'
import { NUWAX } from './nuwax-product.js'
import { startNuwaxLoginFlow, type StartedNuwaxLoginFlow } from './nuwax-login-page.js'

/** 启动一次短信登录。 */
export interface NuwaxStartedLogin {
  /** 本地承载页地址（供前端 window.open）。 */
  loginUrl: string
  /** 后台登录结果（凭据字符串，写入凭据库后 resolve）。 */
  result: Promise<{ access: string; credential: NuwaxCredential }>
  /** 主动关闭承载页服务器。 */
  close: () => Promise<void>
}

export class NuwaxAuth {
  constructor(
    private readonly ctx: Context,
    private readonly options: { fetcher: typeof fetch },
  ) {}

  /** 解析指定 ref 的凭据。 */
  async credential(refName: string): Promise<NuwaxCredential | undefined> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value) as NuwaxCredential
    } catch {
      return undefined
    }
  }

  /** 默认单凭据（兼容旧路径）。 */
  async current(): Promise<NuwaxCredential | undefined> {
    return this.credential(NUWAX.defaultCredentialRef)
  }

  /**
   * 启动短信登录：立即返回 loginUrl，后台等表单提交后换 token 并写入 ref。
   * 前端必须在用户手势窗口内拿到 loginUrl 才能 window.open，故不能 await 完整流程。
   */
  async startLogin(refName: string): Promise<NuwaxStartedLogin> {
    const flow: StartedNuwaxLoginFlow = await startNuwaxLoginFlow({ fetcher: this.options.fetcher })
    const result = flow.result.then(async (login) => {
      const expiresAt = parseExpireDate(login.expireDate)
      const credential: NuwaxCredential = {
        access_token: login.token,
        token_type: 'Bearer',
        ...expiresAt === undefined ? {} : { expires_at: expiresAt },
      }
      const access = JSON.stringify(credential)
      await this.ctx.credentials.set(credentialRef(refName), access)
      return { access, credential }
    })
    result.catch(() => {})
    return { loginUrl: flow.loginUrl, result, close: flow.close }
  }

  async refresh(): Promise<NuwaxCredential | undefined> {
    return this.current()
  }

  /**
   * 续期指定账号凭据。Nuwax token 无 refresh 端点，故只能重读现有凭据并
   * 把有效期写回账号池（由调用方处理）；凭据仍在则视为成功。
   */
  async refreshAccountCredential(
    refName: string,
    _pool?: unknown,
    _accountId?: string,
  ): Promise<void> {
    const credential = await this.credential(refName)
    if (!credential) throw new Error('nuwax: 凭据不存在，请重新短信登录')
    if (isNuwaxExpired(credential)) throw new Error('nuwax: 凭据已过期，请重新短信登录')
  }

  async refreshAll(_pool: unknown): Promise<void> {
    // 无 refresh 端点，由各账号到期后重新短信登录。
  }

  /**
   * 从上游拉取模型目录（GET /api/v1/models，Bearer 鉴权）。
   *
   * ⚠️ 失败时**如实写明原因**（凭据缺失 / 登录过期 / HTTP 状态 / 无条目 / 网络异常），
   * 不再静默返回 `[]`：Nuwax 无兜底模型表（`fallbackModels` 为空），远端目录一旦
   * 拉空，宿主就会把渠道强制停用（`applyChannel` 对 0 模型关渠道）。若这里不记原因，
   * 用户只会看到「模型 0/0、无法启用」而无从排查。
   */
  async fetchModels(pool?: unknown): Promise<NuwaxRemoteModel[]> {
    const refName = resolveFirstRef(pool, NUWAX.id) ?? NUWAX.defaultCredentialRef
    const credential = await this.credential(refName)
    if (!credential) {
      this.ctx.logger?.warn?.(
        `[channel-pack] nuwax 模型目录为空：凭据 ${refName} 无法解析（未登录或登录态丢失），渠道将因 0 模型被停用`,
      )
      return []
    }
    try {
      if (isNuwaxExpired(credential)) {
        this.ctx.logger?.warn?.(
          '[channel-pack] nuwax 模型目录为空：登录 token 已过期（Nuwax 无刷新端点），请重新短信登录',
        )
        return []
      }
      const response = await this.options.fetcher(`${NUWAX.apiBase}/api/v1/models`, {
        headers: nuwaxBusinessHeaders(credential.access_token),
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        this.ctx.logger?.warn?.(
          `[channel-pack] nuwax 模型目录为空：GET /api/v1/models 返回 HTTP ${response.status}（token 可能失效或网络异常）`,
        )
        return []
      }
      const payload = await response.json() as {
        data?: Array<Record<string, unknown>>
        models?: Array<Record<string, unknown>>
      }
      const rows = payload.data ?? payload.models ?? []
      if (rows.length === 0) {
        this.ctx.logger?.warn?.(
          '[channel-pack] nuwax 模型目录为空：/api/v1/models 响应里既无 data 也无 models 条目',
        )
      }
      return rows.flatMap((row): NuwaxRemoteModel[] => {
        const id = typeof row.id === 'string' ? row.id : undefined
        if (id === undefined) return []
        const contextWindow = typeof row.context_window === 'number'
          ? row.context_window
          : typeof row.contextWindow === 'number' ? row.contextWindow : 0
        return [{
          id,
          name: typeof row.name === 'string' ? row.name : id,
          contextWindow,
          supportsImage: false,
          supportsThinking: false,
        }]
      })
    } catch (error) {
      this.ctx.logger?.warn?.(
        `[channel-pack] nuwax 模型目录为空：请求 /api/v1/models 网络异常：${error instanceof Error ? error.message : String(error)}`,
      )
      return []
    }
  }
}

/** 把服务端 expireDate 解析成毫秒时间戳。 */
function parseExpireDate(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? numeric * 1000 : numeric
  }
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

/** 从账号池取该 provider 的第一个凭据 ref（用于无显式 ref 的查询路径）。 */
function resolveFirstRef(pool: unknown, provider: string): string | undefined {
  if (pool === null || typeof pool !== 'object') return undefined
  const candidate = pool as { listAccountsByProvider?: (id: string) => Array<{ credentialRef: string }> }
  if (typeof candidate.listAccountsByProvider !== 'function') return undefined
  const accounts = candidate.listAccountsByProvider(provider)
  return accounts[0]?.credentialRef
}
