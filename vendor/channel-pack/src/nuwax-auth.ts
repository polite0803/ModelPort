/**
 * Nuwax 设备码登录。
 *
 * 流程：
 *   1. 调用 /api/user/code/send 发送验证码到手机号
 *   2. 调用 /api/user/codeLogin 验证验证码并获取 token
 *   3. 桌面端持久化 token 到 SQLite / IndexedDB
 *
 * 本适配器不实现完整的设备码轮询，而是依赖桌面端的登录状态。
 * 账号池由桌面端登录后的 ctx.credentials 提供。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { isNuwaxExpired, type NuwaxCredential } from './nuwax.js'

export class NuwaxAuth {
  constructor(
    private readonly ctx: Context,
    private readonly options: { fetcher: typeof fetch },
  ) {}

  async current(): Promise<NuwaxCredential | undefined> {
    // 从 ctx.credentials 读取 NUWAX_ACCESS_TOKEN
    const resolved = await this.ctx.credentials.resolve('NUWAX_ACCESS_TOKEN' as unknown as CredentialRef)
    if (!resolved) return undefined
    try {
      return JSON.parse(resolved.value) as NuwaxCredential
    } catch {
      return undefined
    }
  }

  async refresh(): Promise<NuwaxCredential | undefined> {
    // Nuwax token 不可续期（桌面端管理），直接重新读取。
    return this.current()
  }

  async refreshAll(pool: { listAccountsByProvider: (id: string) => { id: string; credentialRef: string }[]; refreshAccountCredential: (ref: string, pool: unknown, id: string) => Promise<void> }): Promise<void> {
    // 由桌面端登录态管理，不主动续期。
  }

  async fetchModels(_pool: unknown): Promise<NuwaxRemoteModel[]> {
    return []
  }
}

export type NuwaxRemoteModel = import('./nuwax.js').NuwaxRemoteModel