/**
 * Nuwax 账号认证 + OpenApi 推理资源自举。
 *
 * 登录走短信（官方 /api/user/codeLogin），得 ticket（JWT，~72h）。凭据（ticket）
 * 写入 ctx.credentials，账号池只存引用，不依赖桌面端任何本地文件。
 *
 * 无头渠道（v1）推理走 OpenApi 通道（user key ak-…，稳定不过期）。登录成功后
 * 立即**自举**两份 OpenApi 资源并写回同一份凭据：
 *   1. 渠道专属 user key（按固定名 `ModelPort` 幂等列 / 建，targetType=OpenApi）；
 *   2. 渠道专属云端 ChatAgent（沿用已持久化 agent_id，没有才 add，名 `ModelPort-Nuwax`）。
 * 之后推理只用 api_key + agent_id，不再依赖 ticket 有效期。
 *
 * ticket 由服务端发放，无 refresh 端点；过期后需重新短信登录（登录即重新自举）。
 */

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  isNuwaxExpired,
  nuwaxBusinessHeaders,
  nuwaxOpenApiHeaders,
  nuwaxOpenApiJsonHeaders,
  NUWAX_CHANNEL_AGENT_NAME,
  NUWAX_CHANNEL_KEY_NAME,
  type NuwaxCredential,
  type NuwaxRemoteModel,
} from './nuwax.js'
import { channelModels, openApiPaths, NUWAX } from './nuwax-product.js'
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
  private readonly ctx: Context
  private readonly options: { fetcher: typeof fetch }
  /**
   * 最近一次目录拉取拿不到目录的原因（上游 code/message 原文、未自举说明、
   * 凭据无法解析）。成功拿到目录即清空。由 `NuwaxAdapter.catalogFailure()`
   * 透出到模型列表面板顶部（`model.list` 的 `note`），用户不必翻应用日志。
   */
  private catalogFailureNote: string | undefined

  constructor(ctx: Context, options: { fetcher: typeof fetch }) {
    this.ctx = ctx
    this.options = options
  }

  /** 最近一次目录拉取失败的原因；有值说明当前渠道模型列表为空且原因已知。 */
  catalogFailure(): string | undefined {
    return this.catalogFailureNote
  }

  private recordCatalogFailure(note: string): void {
    this.catalogFailureNote = note
  }

  private clearCatalogFailure(): void {
    this.catalogFailureNote = undefined
  }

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
   * 启动短信登录：立即返回 loginUrl，后台等表单提交后换 ticket、自举 OpenApi
   * 资源（user key + 云端 agent）并写入 ref。前端必须在用户手势窗口内拿到 loginUrl
   * 才能 window.open，故不能 await 完整流程。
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
      let stored = credential
      // 登录成功即自举 OpenApi 推理资源，与 ticket 一起落盘。自举失败**不**阻断
      // 登录本身（ticket 已可用，渠道可稍后由 refreshAccountCredential 补齐），
      // 但如实记日志，让用户知道 OpenApi 通道此刻不可用、原因是什么。
      try {
        stored = await this.ensureOpenApiBootstrap(refName, credential)
        this.clearCatalogFailure()
      } catch (error) {
        const detail = errorMessage(error)
        // 失败原因连同上游原文记入目录失败说明，模型面板直接可见。
        this.recordCatalogFailure(`OpenApi 自举失败（推理暂不可用，重新登录或刷新后可补齐）：${detail}`)
        this.ctx.logger?.warn?.(
          `[channel-pack] nuwax OpenApi 自举失败（推理暂不可用，稍后刷新可补齐）：${detail}`,
        )
      }
      await this.ctx.credentials.set(credentialRef(refName), JSON.stringify(stored))
      const access = JSON.stringify(stored)
      return { access, credential: stored }
    })
    result.catch(() => {})
    return { loginUrl: flow.loginUrl, result, close: flow.close }
  }

  async refresh(): Promise<NuwaxCredential | undefined> {
    return this.current()
  }

  /**
   * 续期指定账号凭据。Nuwax ticket 无 refresh 端点，故只能重读现有凭据并
   * 把有效期写回账号池（由调用方处理）；凭据仍在则视为成功。
   *
   * 顺带**幂等补齐** OpenApi 资源：若凭据还缺 api_key / agent_id 且 ticket
   * 未过期，就补跑自举（旧凭据 / 上次自举失败的场景）。补齐失败不判登录失败，
   * 只在 ticket 真过期时抛「需重新登录」。
   */
  async refreshAccountCredential(
    refName: string,
    _pool?: unknown,
    _accountId?: string,
  ): Promise<void> {
    let credential = await this.credential(refName)
    if (!credential) throw new Error('nuwax: 凭据不存在，请重新短信登录')
    const resourcesReady = credential.api_key !== undefined && credential.api_key.length > 0
      && credential.agent_id !== undefined
    if (!resourcesReady) {
      // 与 fetchModels 同一口径：已有 api_key 时缺 agent_id 也能用它补齐，
      // 不必等 ticket 新鲜度；两者皆缺才必须靠未过期的 ticket 解析 user key。
      const canBootstrap = !isNuwaxExpired(credential)
        || (credential.api_key !== undefined && credential.api_key.length > 0)
      if (canBootstrap) {
        try {
          credential = await this.ensureOpenApiBootstrap(refName, credential)
          await this.ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
        } catch (error) {
          this.ctx.logger?.warn?.(
            `[channel-pack] nuwax 补齐 OpenApi 资源失败（推理暂不可用）：${errorMessage(error)}`,
          )
        }
      }
    }
    // api_key 已就绪时推理只认 ukey，不再要求 ticket 新鲜：ticket 过期不判失败，
    // 否则一张已自举完成的凭据会在界面刷新时被误报「已过期」并挡住补齐后的目录。
    const hasUsableKey = credential.api_key !== undefined && credential.api_key.length > 0
    if (isNuwaxExpired(credential) && !hasUsableKey) {
      throw new Error('nuwax: 凭据已过期，请重新短信登录')
    }
  }

  async refreshAll(_pool: unknown): Promise<void> {
    // 无 refresh 端点，由各账号到期后重新短信登录（登录即重新自举）。
  }

  /**
   * 渠道模型目录。
   *
   * 平台把无头 ChatAgent 钉死在默认模型 DeepSeek，服务端无头拿不到其它模型，
   * 故 v1 只公布可稳定出字的那一个（见 `product.channelModels`）。只有当凭据
   * 已自举 OpenApi 资源（api_key + agent_id 齐备）时目录才非空，宿主据此启用
   * 渠道；未登录 / 未自举 → 返回 `[]`，宿主如实停用渠道，且这里写明原因，
   * 用户看到的不是「模型 0/0 无法启用」而无从排查。
   */
  async fetchModels(pool?: unknown): Promise<NuwaxRemoteModel[]> {
    // 每次拉取从零记账：上一轮的具体原因（上游 code/message 等）不跨轮残留。
    this.clearCatalogFailure()
    // 逐个账号找「资源已就绪」的那份凭据，而不是只认池里第一个：登录每次生成
    // 独立 ref（NUWAX_ACCOUNT_<随机后缀>），池中靠前的旧条目可能残留着一张从未
    // 自举完 / 已过期的凭据，只读 accounts[0] 会让新登录的完整凭据永远读不到，
    // 界面就表现为「账号 1/1、模型 0/0」。
    const refNames = resolveAllRefs(pool, NUWAX.id)
    if (!refNames.includes(NUWAX.defaultCredentialRef)) {
      refNames.push(NUWAX.defaultCredentialRef)
    }
    let firstCredential: NuwaxCredential | undefined
    let firstRefName = refNames[0]
    for (const refName of refNames) {
      const candidate = await this.credential(refName)
      if (candidate === undefined) continue
      if (firstCredential === undefined) {
        firstCredential = candidate
        firstRefName = refName
      }
      const ready = candidate.api_key !== undefined && candidate.api_key.length > 0
        && candidate.agent_id !== undefined
      if (ready) {
        this.clearCatalogFailure()
        return this.listCatalog()
      }
      // ticket 已过期但 api_key 在：用 api_key 补齐 agent_id（与 refresh 同口径）。
      const canBootstrap = !isNuwaxExpired(candidate)
        || (candidate.api_key !== undefined && candidate.api_key.length > 0)
      if (canBootstrap) {
        try {
          const completed = await this.ensureOpenApiBootstrap(refName, candidate)
          await this.ctx.credentials.set(credentialRef(refName), JSON.stringify(completed))
          this.clearCatalogFailure()
          return this.listCatalog()
        } catch (error) {
          // 上游原文进目录失败说明：面板顶部直接可见，不必翻应用日志。
          this.recordCatalogFailure(`账号 ${refName} 自动补齐 OpenApi 资源失败（推理暂不可用）：${errorMessage(error)}`)
          this.ctx.logger?.warn?.(
            `[channel-pack] nuwax 自动补齐 OpenApi 资源失败（推理暂不可用）：${errorMessage(error)}`,
          )
        }
      }
    }
    const credential = firstCredential
    if (credential === undefined) {
      this.recordCatalogFailure('凭据无法解析（未登录或登录态丢失），登录并完成 OpenApi 自举后渠道才会启用')
      this.ctx.logger?.warn?.(
        `[channel-pack] nuwax 模型目录为空：凭据无法解析（未登录或登录态丢失），登录并完成 OpenApi 自举后渠道才会启用`,
      )
      return []
    }
    // 逐个账号都没能补齐（ticket 真过期，或上游把登录态挤掉）：把第一份可解析
    // 凭据的 ref 写进日志，用户才有从查日志的角度。循环里已记下具体原因
    // （上游 code/message）时不覆盖成泛化行——面板要显示的是卡点本身。
    if (this.catalogFailureNote === undefined) {
      this.recordCatalogFailure(
        `凭据 ${firstRefName} 尚未自举 OpenApi 资源（缺 user key 或云端 agent），完成登录自举后渠道才会启用`,
      )
    }
    this.ctx.logger?.warn?.(
      `[channel-pack] nuwax 模型目录为空：凭据 ${firstRefName} 尚未自举 OpenApi 资源（缺 user key 或云端 agent），完成登录自举后渠道才会启用`,
    )
    return []
  }

  private listCatalog(): NuwaxRemoteModel[] {
    return channelModels.map((model): NuwaxRemoteModel => ({
      id: model.id,
      name: model.name,
      ...model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {},
      supportsImage: false,
      supportsThinking: false,
    }))
  }

  /**
   * 幂等补齐 OpenApi 推理资源：
   *   1. 用 ticket 列 / 建渠道专属 user key（固定名 `ModelPort`，targetType=OpenApi）；
   *   2. 用 user key 建 / 沿用渠道专属云端 ChatAgent（名 `ModelPort-Nuwax`）。
   *
   * 已持久化的 api_key / agent_id 直接沿用，不重复建（避免 key / agent 泛滥）。
   * 返回更新后的凭据（**不**落盘，落盘由调用方决定）。
   */
  private async ensureOpenApiBootstrap(refName: string, base: NuwaxCredential): Promise<NuwaxCredential> {
    // 若已持久化 api_key + agent_id，直接沿用。
    if (base.api_key !== undefined && base.api_key.length > 0 && base.agent_id !== undefined) {
      return base
    }
    // 若 api_key 已持久化但 agent_id 缺失，即使 ticket 已过期也可以用 api_key 直接创建 agent（ticket 只在无 user key 时才必需）。
    if (base.api_key !== undefined && base.api_key.length > 0 && base.agent_id === undefined) {
      const agentId = await this.ensureCloudAgent(base.api_key)
      return { ...base, agent_id: agentId }
    }
    // 否则：api_key 缺失，必须依赖 ticket 解析 user key（列 user key 或创建）。
    const ticket = base.access_token
    if (ticket.length === 0) {
      throw new Error('nuwax: 无登录 ticket，无法自举 OpenApi 资源，请重新短信登录')
    }
    if (isNuwaxExpired(base)) {
      throw new Error('nuwax: 登录 ticket 已过期，无法自举 OpenApi 资源，请重新短信登录')
    }

    let apiKey = base.api_key
    if (apiKey === undefined || apiKey.length === 0) {
      apiKey = await this.resolveUserKey(ticket)
    }

    let agentId = base.agent_id
    if (agentId === undefined) {
      agentId = await this.ensureCloudAgent(apiKey)
    }

    return { ...base, api_key: apiKey, agent_id: agentId }
  }

  /**
   * 列 / 建渠道专属 user key（ticket 通道）。按固定名 `ModelPort` 幂等复用；
   * 没有同名才 create。返回 accessKey（ak-…）。
   */
  private async resolveUserKey(ticket: string): Promise<string> {
    const listResp = await this.options.fetcher(`${NUWAX.apiBase}${openApiPaths.userKeyList}`, {
      headers: nuwaxBusinessHeaders(ticket),
      signal: AbortSignal.timeout(30_000),
    })
    if (!listResp.ok) {
      throw new Error(`nuwax: 列 user key 失败（HTTP ${listResp.status}），请确认登录态有效`)
    }
    const listPayload = safeJson(await listResp.text())
    // 软 200：HTTP 200 也可能是业务失败（4010 会话失效 / 4030 无权限），必须查 code。
    const listCode = listPayload.code
    if (listCode !== undefined && listCode !== '0000' && listCode !== 0 && listCode !== '0') {
      const detail = typeof listPayload.message === 'string' && listPayload.message.length > 0
        ? `：${listPayload.message}`
        : ''
      throw new Error(`nuwax: 列 user key 失败（code=${String(listCode)}${detail}）：登录态失效或被服务端挤掉，请重新短信登录`)
    }
    const rows = extractApiKeys(listPayload)
    const hit = rows.find((row) => row.name === NUWAX_CHANNEL_KEY_NAME)
    const hitKey = hit === undefined ? undefined : pickAccessKeyFromRow(hit)
    if (hitKey !== undefined) return hitKey

    const createResp = await this.options.fetcher(`${NUWAX.apiBase}${openApiPaths.userKeyCreate}`, {
      method: 'POST',
      headers: { ...nuwaxBusinessHeaders(ticket), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: NUWAX_CHANNEL_KEY_NAME, targetType: 'OpenApi' }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!createResp.ok) {
      const text = await createResp.text().catch(() => '')
      throw new Error(`nuwax: 创建 user key 失败（HTTP ${createResp.status}）：${errorDetail(text)}`)
    }
    const createPayload = safeJson(await createResp.text())
    // 软 200 的业务失败此前会被当成「响应缺 accessKey」吞掉真实原因（限额 / 无权限
    // 的 code + message 全丢），自举因此反复失败且无从排查。现在带上原文上抛。
    const createCode = createPayload.code
    if (createCode !== undefined && createCode !== '0000' && createCode !== 0 && createCode !== '0') {
      const detail = typeof createPayload.message === 'string' && createPayload.message.length > 0
        ? `：${createPayload.message}`
        : ''
      throw new Error(`nuwax: 创建 user key 失败（code=${String(createCode)}${detail}）`)
    }
    const accessKey = pickAccessKey(createPayload)
    if (accessKey === undefined) {
      throw new Error(`nuwax: user key 创建响应缺少 accessKey（原文：${JSON.stringify(createPayload).slice(0, 200)}）`)
    }
    return accessKey
  }

  /**
   * 建 / 沿用渠道专属云端 ChatAgent（ukey 通道）。沿用已持久化 agent_id 的情况由
   * 调用方提前判过；这里只处理「还没有 agent_id」→ POST agent/add。
   */
  private async ensureCloudAgent(apiKey: string): Promise<number> {
    const resp = await this.options.fetcher(`${NUWAX.apiBase}${openApiPaths.agentAdd}`, {
      method: 'POST',
      headers: nuwaxOpenApiJsonHeaders(apiKey),
      body: JSON.stringify({
        name: NUWAX_CHANNEL_AGENT_NAME,
        type: 'ChatAgent',
        subType: 'General',
        description: 'ModelPort 渠道专用无头推理 agent',
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      throw new Error(`nuwax: 创建云端 agent 失败（HTTP ${resp.status}）：${errorDetail(text)}`)
    }
    const payload = safeJson(await resp.text())
    const agentCode = payload.code
    if (agentCode !== undefined && agentCode !== '0000' && agentCode !== 0 && agentCode !== '0') {
      // 软 200：4030 = user key 无效 / 无权限，4040 = agent 不存在，5000 = 系统错误。
      // 上游 message 原文带上（此前全丢，自举反复失败时面板/日志里无从判断卡点）。
      const detail = typeof payload.message === 'string' && payload.message.length > 0
        ? `：${payload.message}`
        : ''
      throw new Error(`nuwax: 创建云端 agent 失败（code=${String(agentCode)}${detail}）：user key 失效或无权限，请重新短信登录重发自举`)
    }
    const agentId = extractAgentId(payload)
    if (agentId === undefined) {
      throw new Error(`nuwax: agent/add 响应缺少 agent id（原文：${JSON.stringify(payload).slice(0, 200)}）`)
    }
    return agentId
  }
}

// ── 解析辅助（上游「软 200」信封：成功 / 失败都是 HTTP 200，真正结果在正文 code 里）──

/** 安全解析 JSON；非 JSON / 空正文 → `{}`（调用方据 code / data 判成败，不吞异常到崩溃）。 */
export function safeJson(text: string): Record<string, unknown> {
  if (text.length === 0) return {}
  try {
    const parsed = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * user key 字段的字段名可能随上游改版漂移（实测 `accessKey`；个别形态
 * `apiKey` / `key`）。逐字段兜住：只影响「读不到 key」，不影响任何发送内容。
 */
const ACCESS_KEY_FIELDS = ['accessKey', 'apiKey', 'key', 'ak'] as const

function pickAccessKeyField(obj: Record<string, unknown>): string | undefined {
  for (const field of ACCESS_KEY_FIELDS) {
    const value = obj[field]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** 读 create 响应的 key：data 是 `{id, accessKey, …}`，个别形态 data 直接是 key 串。 */
function pickAccessKey(payload: Record<string, unknown>): string | undefined {
  const data = payload.data
  if (typeof data === 'string' && data.length > 0) return data
  if (typeof data === 'object' && data !== null) {
    return pickAccessKeyField(data as Record<string, unknown>)
  }
  return undefined
}

/** 读 list 行里的 key：行本身就是 `{name, accessKey, …}`（不包 `data` 层）。 */
function pickAccessKeyFromRow(row: Record<string, unknown>): string | undefined {
  return pickAccessKeyField(row)
}

/**
 * 列 user key 的 `data`：可能是**直接数组**，也可能包一层 `{ list | records | items: [...] }`。
 *
 * ⚠ 直接数组必须先判：数组本身 `typeof === 'object'`，若先走 wrapped 分支会把
 * `data` 当对象读 `.list/.records/.items` 全落空、返回 `[]`，从而漏掉已存在的
 * 同名 key，误走 create。
 */
function extractApiKeys(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const data = payload.data
  const pick = (value: unknown): Array<Record<string, unknown>> | undefined =>
    Array.isArray(value) ? value as Array<Record<string, unknown>> : undefined
  if (Array.isArray(data)) return data as Array<Record<string, unknown>>
  if (typeof data === 'object' && data !== null) {
    const wrapped = data as Record<string, unknown>
    return pick(wrapped.list) ?? pick(wrapped.records) ?? pick(wrapped.items) ?? []
  }
  return []
}

/** `agent/add` 的 `data` 即 agent id：实测为数字，个别形态为字符串数字或对象。 */
function extractAgentId(payload: Record<string, unknown>): number | undefined {
  const code = payload.code
  if (code !== undefined && code !== '0000' && code !== 0 && code !== '0') return undefined
  const data = payload.data
  if (typeof data === 'number') return data
  if (typeof data === 'string' && /^\d+$/.test(data)) return Number(data)
  if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>
    for (const key of ['id', 'agentId']) {
      const value = obj[key]
      if (typeof value === 'number') return value
      if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
    }
  }
  return undefined
}

/** conversation/add 的 `data` 即 cid（数字）；个别形态为对象。导出给 adapter 复用。 */
export function extractConversationId(payload: Record<string, unknown>): number | undefined {
  const code = payload.code
  if (code !== undefined && code !== '0000' && code !== 0 && code !== '0') return undefined
  const data = payload.data
  if (typeof data === 'number') return data
  if (typeof data === 'string' && /^\d+$/.test(data)) return Number(data)
  if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>
    for (const key of ['id', 'conversationId', 'cid', 'uid']) {
      const value = obj[key]
      if (typeof value === 'number') return value
      if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
    }
  }
  return undefined
}

/** 从错误体提取可读 detail（与 openai-compat 的 errorDetail 同一口径，vendor 内自足）。 */
function errorDetail(body: string): string {
  if (body.length === 0) return '（空响应体）'
  try {
    const data = JSON.parse(body) as Record<string, unknown>
    const parts = [
      typeof data.code === 'string' || typeof data.code === 'number' ? `code=${String(data.code)}` : undefined,
      typeof data.message === 'string' && data.message.length > 0 ? data.message : undefined,
      typeof data.msg === 'string' && data.msg.length > 0 ? data.msg : undefined,
    ].filter((part): part is string => part !== undefined)
    if (parts.length > 0) return parts.join(' ')
  } catch {
    // 非 JSON 错误体
  }
  return body.slice(0, 240)
}

/** 安全读取 unknown 的错误信息。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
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

/**
 * 从账号池取该 provider 的**全部**凭据 ref（按池顺序）。
 *
 * 目录查询要逐个试：池排第一的旧条目可能残留着一张没自举完 / 已过期的凭据，
 * 只认第一个会让后面新登录的完整凭据永远读不到（「账号在、模型恒 0」）。
 */
function resolveAllRefs(pool: unknown, provider: string): string[] {
  if (pool === null || typeof pool !== 'object') return []
  const candidate = pool as { listAccountsByProvider?: (id: string) => Array<{ credentialRef: string }> }
  if (typeof candidate.listAccountsByProvider !== 'function') return []
  return candidate.listAccountsByProvider(provider).map((account) => account.credentialRef)
}
