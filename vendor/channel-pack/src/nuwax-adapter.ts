import { withQueueAccountRotation } from './queue-rotation.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { isAccountStoppedMessage, parkStoppedAccount } from './account-stop.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { nuwaxOpenApiHeaders, nuwaxOpenApiJsonHeaders, type NuwaxCredential, type NuwaxRemoteModel, type NuwaxFallbackModel } from './nuwax.js'
import { chatPath, openApiPaths, product } from './nuwax-product.js'
import { extractConversationId, safeJson } from './nuwax-auth.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import {
  contentToText,
  errorDetail,
  httpErrorCode,
  isTransportError,
} from './openai-compat.js'

export const PROVIDER = 'nuwax'

export interface NuwaxAdapterOptions {
  credentialRef: CredentialRef
  resolveCredential: (modelId?: string) => Promise<NuwaxCredential | undefined>
  refresh: (accountId?: string) => Promise<NuwaxCredential | void>
  fetchRemoteModels?: () => Promise<NuwaxRemoteModel[]>
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  accountPool?: AccountPool
  fetchImpl?: typeof fetch
  /** 最近一次目录拉取拿不到目录的原因（`NuwaxAuth.catalogFailure()`）。 */
  catalogFailure?: () => string | undefined
}

export class NuwaxAdapter extends LlmAdapter {
  private readonly product = product
  private readonly fetchImpl: typeof fetch
  private readonly fallbackIndex: ReadonlyMap<string, NuwaxFallbackModel>
  private remoteModels: NuwaxRemoteModel[] | undefined
  private readonly catalogGate = new RemoteCatalogGate()
  private readonly options: NuwaxAdapterOptions

  constructor(options: NuwaxAdapterOptions) {
    super()
    this.options = options
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(this.product.fallbackModels.map((m) => [m.id, m]))
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /**
   * 最近一次目录拉取失败的原因（`model.list` 的 `note`，模型列表面板顶部显示）。
   *
   * 目录非空就不报（成功即清，见 `NuwaxAuth`）；凭据未自举 / ticket 过期 / 上游
   * 自举报错各归因。只进界面面板，不进任何模型请求。
   */
  catalogFailure(): string | undefined {
    if (this.remoteModels !== undefined && this.remoteModels.length > 0) return undefined
    return this.options.catalogFailure?.()
  }

  listAllModels(): readonly { id: string; name: string; supportsImage?: boolean }[] {
    const source = this.remoteModels ?? this.product.fallbackModels.map((m) => ({
      id: m.id, name: m.name, contextWindow: m.contextWindow, supportsImage: false, supportsThinking: true,
    }))
    const known = this.remoteModels !== undefined
    return source.map((model) => ({
      id: model.id,
      name: model.name,
      ...known ? { supportsImage: model.supportsImage } : {},
    }))
  }

  private async loadModels(): Promise<NuwaxRemoteModel[]> {
    if (this.remoteModels !== undefined) return this.remoteModels
    const fetchRemote = this.options.fetchRemoteModels
    if (fetchRemote !== undefined) {
      await this.catalogGate.run(async () => {
        const fetched = await fetchRemote()
        if (fetched.length === 0) return false
        this.remoteModels = fetched
        return true
      })
      if (this.remoteModels !== undefined) return this.remoteModels
    }
    return this.product.fallbackModels.map((m) => ({
      id: m.id, name: m.name, contextWindow: m.contextWindow, supportsImage: false, supportsThinking: true,
    }))
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []
    const all = await this.loadModels()
    const disabled = this.options.accountPool?.disabledModelsFor(this.product.id)
    const listed = disabled === undefined || disabled.size === 0
      ? all
      : all.filter((model) => !disabled.has(model.id))
    return listed.map((model) => ({
      provider: this.product.id,
      id: model.id,
      name: model.name,
      inputModalities: model.supportsImage ? ['text', 'image'] : ['text'],
    }))
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const all = await this.loadModels()
    const entry = all.find((item) => item.id === model)
    const fallback = this.fallbackIndex.get(model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry !== undefined ? entry.name : model,
      inputModalities: entry?.supportsImage === true ? ['text', 'image'] : ['text'],
    }
    const contextWindow = entry?.contextWindow ?? fallback?.contextWindow
    if (contextWindow !== undefined && contextWindow > 0) {
      resolved.context = { contextWindow }
    }
    return resolved
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /**
   * 无头推理（v1，单模型）：OpenApi 通道，用 user key + 云端 agent。
   *
   * 流程：按会话键取（或新建）服务端会话 cid → `chat/{cid}`（POST 本身回 SSE）→
   * 逐帧解析 Nuwax `MESSAGE`（正文增量）/ `FINAL_RESULT`（成功 + token）。
   *
   * v1 是**纯文本**模型：不支持工具 / 图片 / 思考，故直接产最简
   * `StreamChunk` 序列（block-start → text-delta* → block-end → usage? →
   * finish），不套 `consumeOpenAiSse` 的完整 OpenAI 机器。
   *
   * ⚠️ 历史必须留在服务端会话里。旧实现每次新建 cid、把整段多轮历史折叠成一个
   * `message` 字段，云端 agent 把 `user:` / `[assistant]` 这些分段当待续写脚本，
   * 现网持续复读 `user: user: user:` 并把 `system-reminder` 当正文吐回；闭合标签也
   * 失败。这里改为复用 cid，每轮只发客户端新增的消息；缓存是模块级（适配器经
   * `withQueueAccountRotation` 的 Proxy 每次取 `stream` 都会重新绑定），按会话键 +
   * 凭据身份隔离，避免把不同账号 / 不同客户端会话串进同一个 cid。
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 资源就绪检查：推理只需 api_key + agent_id（ukey 稳定不过期，**不**要求 ticket 新鲜）。
    let credential = await this.options.resolveCredential(options.model)
    const accountIdOf = async (c: NuwaxCredential | undefined): Promise<string | undefined> => {
      const pool = this.options.accountPool
      if (pool === undefined || c === undefined) return undefined
      if (c.access_token.length > 0) {
        const id = await pool.findAccountIdByIdentityField(NUWAX.id, 'access_token', c.access_token)
        if (id.length > 0) return id
      }
      if (c.api_key !== undefined && c.api_key.length > 0) {
        const id = await pool.findAccountIdByIdentityField(NUWAX.id, 'api_key', c.api_key)
        if (id.length > 0) return id
      }
      return undefined
    }
    let accountId = await accountIdOf(credential)
    const stoppedError = async (error: unknown, status?: number): Promise<LlmError | undefined> => {
      const text = error instanceof Error ? error.message : String(error)
      if (!isAccountStoppedMessage(text)) return undefined
      await parkStoppedAccount(this.options.accountPool, accountId, text)
      return new LlmError(
        `nuwax: 上游已停止为该账号服务（${text.slice(0, 200)}）`,
        'AUTH',
        {
          status: status !== undefined && status >= 400 ? status : 403,
          ...(error instanceof Error ? { cause: error } : {}),
        },
      )
    }
    const hasResources = (c: NuwaxCredential | undefined): boolean =>
      c !== undefined && c.api_key !== undefined && c.api_key.length > 0 && c.agent_id !== undefined
    if (!hasResources(credential)) {
      // 资源缺失（旧凭据 / 未自举）：让 refresh 补齐（ticket 有效时），补齐失败则如实报错。
      const refreshed = await this.options.refresh(accountId)
      if (refreshed !== undefined) {
        credential = refreshed
        accountId = await accountIdOf(credential) ?? accountId
      }
    }
    if (!hasResources(credential)) {
      throw new LlmError(
        'nuwax: OpenApi 资源未就绪（缺 user key 或云端 agent），请先登录并完成自举',
        'MISSING_CREDENTIAL',
      )
    }
    let apiKey = credential!.api_key!
    let agentId = credential!.agent_id!

    const messages = options.messages ?? []
    const key = conversationKey(options.sessionId, options.system, options.model, apiKey, agentId, messages)
    const fresh = pruneConversations(key.key)
    let state = fresh?.state
    // `seen` 为空说明会话建了却没成功发过消息：它不是真正的历史，下一轮按首轮处理。
    const hadState = state !== undefined && state.seen.length > 0
    let messageText = ''
    let isNew = false

    if (!hadState) {
      // 首轮：发完整的当前消息序列（含客户端 system，绝不自造提示词）。
      messageText = buildInitialMessage(options.system, messages, key.systemFingerprint)
      if (messageText.length === 0) {
        throw new LlmError('nuwax: 没有可发送的消息', 'INVALID_REQUEST')
      }
      isNew = true
      state = undefined
    } else {
      const start = continuationStart(messages, state!.seen)
      if (start === -1) {
        // 历史分叉 / 回滚：旧 cid 里存的是另一段对话，不能接着用。
        forgetConversation(key, state!.cid)
        state = undefined
        messageText = buildInitialMessage(options.system, messages, key.systemFingerprint)
        isNew = true
      } else {
        // 无论 cid 是否还有效，续轮都只发新增的最后一条用户消息 —— 这正是
        // 避免云端 agent 把整段历史当对话脚本续写的关键。cid 失效时只换新 cid。
        messageText = buildTurnMessage(messages.slice(start))
        isNew = state!.gone === true
      }
      if (messageText.length === 0) {
        throw new LlmError('nuwax: 没有可发送的新消息', 'INVALID_REQUEST')
      }
    }

    let cid = state?.gone === true ? undefined : state?.cid
    if (cid === undefined) {
      try {
        cid = await this.openConversation(apiKey, agentId, options.signal)
      } catch (error) {
        if (options.signal?.aborted) throw error
        const stopped = await stoppedError(error, error instanceof LlmError ? error.status : undefined)
        if (stopped !== undefined) throw stopped
        if (!(error instanceof LlmError) || (error.status !== 401 && error.status !== 403)) throw error
        // 鉴权失败（ukey 被服务端作废 / 失效）：换一次凭据（refresh 会重读 / 补齐），重试一次。
        const refreshed = await this.options.refresh(accountId)
        if (refreshed === undefined || !hasResources(refreshed)) throw error
        credential = refreshed
        accountId = await accountIdOf(credential) ?? accountId
        apiKey = refreshed.api_key!
        agentId = refreshed.agent_id!
        cid = await this.openConversation(apiKey, agentId, options.signal)
      }
    }

    // 先在内部消费完整流再向调用方让出控制权：`rememberConversation` 必须在本轮
    // generator 的 finally 之前落好，否则调用方提前 break / 下一轮重入时会看见空缓存。
    let chunks: StreamChunk[]
    try {
      chunks = []
      for await (const chunk of this.consumeChatSse(apiKey, cid, messageText, options)) {
        chunks.push(chunk)
      }
      rememberConversation(key, {
        cid,
        accountKey: key.accountKey,
        seen: messageFingerprints(messages),
        updatedAt: Date.now(),
        systemFingerprint: key.systemFingerprint,
      })
    } catch (error) {
      const stopped = await stoppedError(error, error instanceof LlmError ? error.status : undefined)
      if (stopped !== undefined) {
        forgetConversation(key, cid)
        throw stopped
      }
      // 会话本身失效 / 被服务端清理时忘掉它；下一次请求会新建 cid，只发当轮消息，
      // 不会把整段历史重放成续写脚本。传输中断、限流与业务失败不动会话缓存。
      if (isNew && !hadState) forgetConversation(key, cid)
      else if (error instanceof LlmError && isConversationGone(error)) markConversationGone(key, cid)
      throw error
    }
    yield* chunks
  }

  /** `conversation/add`（ukey）→ cid。401/403 抛带 status 的 LlmError（供调用方重试）。 */
  private async openConversation(apiKey: string, agentId: number, signal?: AbortSignal): Promise<number> {
    let resp: Response
    try {
      resp = await this.fetchImpl(`${this.product.apiBase}${openApiPaths.conversationAdd}`, {
        method: 'POST',
        headers: nuwaxOpenApiJsonHeaders(apiKey),
        body: JSON.stringify({ agentId }),
        ...signal !== undefined ? { signal } : {},
      })
    } catch (error) {
      if (signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError(`nuwax: 创建会话传输错误：${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', { cause: error as Error })
      }
      throw error
    }
    const text = await resp.text().catch(() => '')
    if (resp.status === 401 || resp.status === 403) {
      throw new LlmError(`nuwax: 创建会话被拒（HTTP ${resp.status}）：${errorDetail(text)}`, httpErrorCode(resp.status), { status: resp.status })
    }
    if (!resp.ok) {
      throw new LlmError(`nuwax: 创建会话失败（HTTP ${resp.status}）：${errorDetail(text)}`, httpErrorCode(resp.status), { status: resp.status })
    }
    const cid = extractConversationId(safeJson(text))
    if (cid === undefined) {
      throw new LlmError(`nuwax: 创建会话响应缺少 cid：${errorDetail(text)}`, 'SERVER', { status: resp.status })
    }
    return cid
  }

  /**
   * `chat/{cid}`（ukey，POST 回 SSE）逐帧产出 `StreamChunk`。
   *
   * 帧语义（实测）：多条 `MESSAGE`（`data.text` 增量正文）+ 收尾 `FINAL_RESULT`
   * （`success` / `error` / `promptTokens` / `completionTokens` / `totalTokens`）。
   */
  private async *consumeChatSse(
    apiKey: string,
    cid: number,
    messageText: string,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    let resp: Response
    try {
      resp = await this.fetchImpl(`${this.product.apiBase}${chatPath(cid)}`, {
        method: 'POST',
        headers: nuwaxOpenApiHeaders(apiKey),
        body: JSON.stringify({ conversationId: cid, message: messageText, agentMode: 'yolo' }),
        ...options.signal !== undefined ? { signal: options.signal } : {},
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError(`nuwax: 推理传输错误：${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', { cause: error as Error })
      }
      throw error
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      throw new LlmError(`nuwax: 推理失败（HTTP ${resp.status}）：${errorDetail(text)}`, httpErrorCode(resp.status), { status: resp.status })
    }
    const reader = resp.body?.getReader()
    if (reader === undefined) {
      throw new LlmError('nuwax: 推理响应没有 body', 'EMPTY_RESPONSE')
    }

    const decoder = new TextDecoder()
    let buffer = ''
    let textBlock = '' // 累积正文（block-end 的权威文本）
    let textStarted = false
    let finalResult: NuwaxFinalResult | undefined
    let sawFrame = false
    const processLine = (line: string): StreamChunk[] => {
      if (!line.startsWith('data:')) return []
      const payload = line.slice(5).trim()
      let frame: Record<string, unknown>
      try { frame = JSON.parse(payload) } catch { return [] }
      sawFrame = true
      const chunks: StreamChunk[] = []
      const data = (typeof frame.data === 'object' && frame.data !== null ? frame.data : undefined) as Record<string, unknown> | undefined
      if (frame.eventType === 'MESSAGE') {
        const text = data?.text
        if (typeof text === 'string' && text.length > 0) {
          if (!textStarted) {
            textStarted = true
            chunks.push({ type: 'block-start', index: 0, blockType: 'text' })
          }
          textBlock += text
          chunks.push({ type: 'text-delta', index: 0, text })
        }
      } else if (frame.eventType === 'FINAL_RESULT') {
        finalResult = data as NuwaxFinalResult | undefined
      }
      return chunks
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          for (const chunk of processLine(buffer.slice(0, newline).trim())) yield chunk
          buffer = buffer.slice(newline + 1)
          if (finalResult !== undefined) break
        }
        if (finalResult !== undefined) break
      }
      // flush：上游若省略末尾换行，最后一行仍要解析（Nuwax 实测每行 data: 自带 \n，此处纯防御）。
      for (const chunk of processLine(buffer.trim())) yield chunk
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }

    // 正文 block-end（权威文本；空则不发，避免污染会话）。
    if (textBlock.trim().length > 0) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: textBlock } }
    }

    // usage：只在拿到任一 token 时发（缺则省略，绝不写 0 冒充「无数据」）。
    const fin = finalResult
    const inputTokens = fin?.promptTokens
    const outputTokens = fin?.completionTokens
    const totalTokens = fin?.totalTokens
    if (typeof inputTokens === 'number' || typeof outputTokens === 'number' || typeof totalTokens === 'number') {
      const usage: TokenUsage = { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 }
      if (typeof totalTokens === 'number') usage.totalTokens = totalTokens
      yield { type: 'usage', usage }
    }

    if (finalResult !== undefined) {
      if (finalResult.success === false) {
        const detail = typeof finalResult.error === 'string' && finalResult.error.length > 0
          ? finalResult.error
          : '（上游未给出错误详情）'
        throw new LlmError(`nuwax: 上游推理失败：${detail}`, 'SERVER')
      }
      // success === true（或 success 缺省但已出字 / 出过 FINAL_RESULT）→ 正常收场。
      yield { type: 'finish', reason: { kind: 'stop' } }
    } else if (sawFrame || textBlock.length > 0) {
      // 收到过帧但没有 FINAL_RESULT → 流被掐断，报不完整（harness 可重试）。
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    } else {
      // 完全没有帧 / 没有内容 → 空响应，显式报错（harness 会重试）。
      throw new LlmError('nuwax: 模型返回了空响应（无任何推理帧）', 'EMPTY_RESPONSE')
    }
  }
}

/** Nuwax `FINAL_RESULT.data`（只声明本层读取的字段）。 */
interface NuwaxFinalResult {
  success?: boolean
  error?: string | null
  outputText?: string
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  startTime?: number
  endTime?: number
}

/**
 * Nuwax 会话缓存（模块级）。适配器被 `withQueueAccountRotation` 的 Proxy 包装后，
 * 每次取 `stream` 都重新绑定方法；实例字段会在账号轮换 / 重试时丢掉会话。
 * 模块级 Map 是唯一能跨这些边界复用 cid 的地方；键里带账号与客户端会话，绝不串号。
 */
const NUWAX_CONVERSATION_TTL_MS = 30 * 60 * 1_000
const NUWAX_CONVERSATION_CACHE_MAX = 128
const nuwaxConversations = new Map<string, NuwaxConversationState[]>()

interface NuwaxConversationState {
  cid: number
  accountKey: string
  /** 已经成功下发过的消息指纹；下一轮据此只发增量。 */
  seen: string[]
  systemFingerprint: string
  updatedAt: number
  /**
   * 服务端已宣告该 cid 不存在。保留 `seen` 是为了下一轮继续只发增量：
   * 删掉状态会让重开会话时重放整段历史，正是复读事故的复发路径。
   */
  gone?: boolean
}

interface NuwaxConversationKey {
  key: string
  accountKey: string
  systemFingerprint: string
}

function hashKey(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

function messageFingerprint(message: { role?: unknown; content?: unknown }): string {
  const content = Array.isArray(message.content)
    ? JSON.stringify(message.content)
    : contentToText(message.content)
  return `${String(message.role ?? '')}\u0000${content}`
}

function messageFingerprints(messages: readonly { role?: unknown; content?: unknown }[]): string[] {
  return messages.map(messageFingerprint)
}

function firstUserText(messages: readonly { role?: unknown; content?: unknown }[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = contentToText(message.content).trim()
    if (text.length > 0) return text
  }
  return ''
}

function conversationKey(
  sessionId: unknown,
  systemText: string | undefined,
  model: string,
  apiKey: string,
  agentId: number,
  messages: readonly { role?: unknown; content?: unknown }[],
): NuwaxConversationKey {
  const systemFingerprint = hashKey(systemText ?? '')
  // 客户端自己给的会话标识优先（DSH / Codex 的 session_id）；没有则沿用 comate
  // 的口径：system + 第一条用户文本。绝不把整段历史哈希进去 —— 那会每轮换 cid。
  const session = typeof sessionId === 'string' && sessionId.length > 0
    ? sessionId
    : hashKey(`${systemText ?? ''}\u0001${firstUserText(messages)}`)
  // apiKey 只进哈希，不进明文缓存键，避免把 ukey 留在内存键里。
  const accountKey = hashKey(`${apiKey}\u0001${agentId}`)
  return {
    key: hashKey(`${model}\u0001${accountKey}\u0001${session}`),
    accountKey,
    systemFingerprint,
  }
}

function isPrefix(prefix: readonly string[], values: readonly string[]): boolean {
  return prefix.length <= values.length && prefix.every((item, index) => item === values[index])
}

function continuationStart(messages: readonly { role?: unknown; content?: unknown }[], seen: readonly string[]): number {
  if (seen.length === 0 || messages.length === 0) return -1
  const fingerprints = messageFingerprints(messages)
  if (!isPrefix(seen, fingerprints)) return -1
  return lastUserStart(messages)
}

function lastUserStart(messages: readonly { role?: unknown; content?: unknown }[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') return index
  }
  return -1
}

function pruneConversations(key: string): { states: NuwaxConversationState[]; state?: NuwaxConversationState } | undefined {
  const states = nuwaxConversations.get(key)
  if (states === undefined || states.length === 0) return undefined
  const now = Date.now()
  const fresh = states.filter(state => now - state.updatedAt <= NUWAX_CONVERSATION_TTL_MS)
  if (fresh.length === 0) {
    nuwaxConversations.delete(key)
    return undefined
  }
  if (fresh.length !== states.length) nuwaxConversations.set(key, fresh)
  return { states: fresh, state: fresh[fresh.length - 1] }
}

function rememberConversation(key: NuwaxConversationKey, state: NuwaxConversationState): void {
  const states = (nuwaxConversations.get(key.key) ?? []).filter(item =>
    item.cid !== state.cid && item.accountKey !== state.accountKey,
  )
  states.push(state)
  states.sort((left, right) => left.updatedAt - right.updatedAt)
  while (states.length > 8) states.shift()
  nuwaxConversations.set(key.key, states)

  if (nuwaxConversations.size <= NUWAX_CONVERSATION_CACHE_MAX) return
  let oldestKey: string | undefined
  let oldestAt = Number.POSITIVE_INFINITY
  for (const [candidateKey, candidates] of nuwaxConversations) {
    const latest = candidates.reduce((max, candidate) => Math.max(max, candidate.updatedAt), 0)
    if (latest < oldestAt) {
      oldestAt = latest
      oldestKey = candidateKey
    }
  }
  if (oldestKey !== undefined && oldestKey !== key.key) nuwaxConversations.delete(oldestKey)
}

function forgetConversation(key: NuwaxConversationKey, cid: number): void {
  const states = nuwaxConversations.get(key.key)
  if (states === undefined) return
  const remaining = states.filter(state => state.cid !== cid)
  if (remaining.length === 0) nuwaxConversations.delete(key.key)
  else nuwaxConversations.set(key.key, remaining)
}

function markConversationGone(key: NuwaxConversationKey, cid: number): void {
  const states = nuwaxConversations.get(key.key)
  if (states === undefined) return
  const state = states.find(item => item.cid === cid)
  if (state === undefined) return
  state.gone = true
  state.updatedAt = Date.now()
}

function isConversationGone(error: LlmError): boolean {
  const status = error.status ?? error.failure?.status
  return status === 400 || status === 401 || status === 403 || status === 404
}

function renderTurn(messages: readonly { role?: unknown; content?: unknown }[]): string {
  const rendered: string[] = []
  for (const message of messages) {
    const text = contentToText(message.content).trim()
    if (text.length === 0) continue
    // 首轮 / 新会话仍需把角色信息带过去；后续轮次只发新增的用户消息，
    // 让服务端 cid 记住 assistant 回复与工具结果。
    const role = message.role === 'tool' ? 'tool' : message.role
    rendered.push(`[${String(role ?? 'user')}]\n${text}\n[/${String(role ?? 'user')}]`)
  }
  return rendered.join('\n\n')
}

function buildInitialMessage(
  systemText: string | undefined,
  messages: readonly { role?: unknown; content?: unknown }[],
  systemFingerprint: string,
): string {
  const rendered = renderTurn(messages)
  if (systemText === undefined || systemText.trim().length === 0 || systemFingerprint === hashKey('')) {
    return rendered
  }
  // 系统提示只在新建会话时发一次；它是客户端自己的 system，不是网关自造文本。
  const system = `[system]\n${systemText.trim()}\n[/system]`
  return rendered.length === 0 ? system : `${system}\n\n${rendered}`
}

function buildTurnMessage(messages: readonly { role?: unknown; content?: unknown }[]): string {
  return renderTurn(messages)
}

export function registerNuwaxLlm(ctx: Context, options: NuwaxAdapterOptions): NuwaxAdapter {
  const adapter = withQueueAccountRotation(product.id, options, scoped => new NuwaxAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}