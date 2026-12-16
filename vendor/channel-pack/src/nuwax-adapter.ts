import { withQueueAccountRotation } from './queue-rotation.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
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
   * 流程：`conversation/add`（建会话）→ `chat/{cid}`（该 POST 本身回 SSE）→
   * 逐帧解析 Nuwax `MESSAGE`（正文增量）/ `FINAL_RESULT`（成功 + token）。
   *
   * v1 是**纯文本**模型：不支持工具 / 图片 / 思考，故直接产最简
   * `StreamChunk` 序列（block-start → text-delta* → block-end → usage? →
   * finish），不套 `consumeOpenAiSse` 的完整 OpenAI 机器（见 zcode-anthropic.ts
   * 的同款手写范式）。
   *
   * ⚠️ 会话是**服务端有状态**（按 cid），但 v1 每发都新建会话（`conversation/add`），
   * 上下文靠**把整段历史折叠进单个 `message` 字符串**带过去，不靠持久 cid ——
   * 这是 v1 的显式取舍（多轮上下文「在内容里」而非「在服务端」）。
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 资源就绪检查：推理只需 api_key + agent_id（ukey 稳定不过期，**不**要求 ticket 新鲜）。
    let credential = await this.options.resolveCredential(options.model)
    const hasResources = (c: NuwaxCredential | undefined): boolean =>
      c !== undefined && c.api_key !== undefined && c.api_key.length > 0 && c.agent_id !== undefined
    if (!hasResources(credential)) {
      // 资源缺失（旧凭据 / 未自举）：让 refresh 补齐（ticket 有效时），补齐失败则如实报错。
      const refreshed = await this.options.refresh()
      if (refreshed !== undefined) credential = refreshed
    }
    if (!hasResources(credential)) {
      throw new LlmError(
        'nuwax: OpenApi 资源未就绪（缺 user key 或云端 agent），请先登录并完成自举',
        'MISSING_CREDENTIAL',
      )
    }
    let apiKey = credential!.api_key!
    let agentId = credential!.agent_id!

    // 1) 建会话（ukey）。
    let cid: number
    try {
      cid = await this.openConversation(apiKey, agentId, options.signal)
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (!(error instanceof LlmError) || (error.status !== 401 && error.status !== 403)) throw error
      // 鉴权失败（ukey 被服务端作废 / 失效）：换一次凭据（refresh 会重读 / 补齐），重试一次。
      const refreshed = await this.options.refresh()
      if (refreshed === undefined || !hasResources(refreshed)) throw error
      apiKey = refreshed.api_key!
      agentId = refreshed.agent_id!
      cid = await this.openConversation(apiKey, agentId, options.signal)
    }

    // 2) 发起推理（POST 本身回 SSE）并逐帧产出（用会话成功所用的 key）。
    yield* this.consumeChatSse(apiKey, cid, buildNuwaxMessageText(options), options)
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
 * 把整段会话折叠成 Nuwax 期望的**单个** `message` 字符串（v1 不靠持久 cid 带上下文，
 * 靠把系统 + 全部历史塞进这一发）。`contentToText` 展平字符串 / 块数组两种 content。
 */
function buildNuwaxMessageText(options: GenerateOptions): string {
  const lines: string[] = []
  if (typeof options.system === 'string' && options.system.length > 0) {
    lines.push(`[system]\n${options.system}\n[/system]`)
  }
  for (const message of options.messages) {
    const text = contentToText(message.content).trim()
    if (text.length === 0) continue
    // 用带闭合的显式分段而不是裸 `role: content`：云端 agent 会把后者当作
    // 待续写的对话脚本，顺着 user: 一路复读（DSH 连接 Nuwax 的现网事故：
    // 连续输出 user: user: user: 并把 system-reminder / 历史命令当正文吐回）。
    // 闭合标签把每一段框成「已结束的历史」，而不是待续写的 prompt。
    const role = message.role === 'tool' ? 'tool' : message.role
    lines.push(`[${role}]\n${text}\n[/${role}]`)
  }
  return lines.join('\n\n')
}

export function registerNuwaxLlm(ctx: Context, options: NuwaxAdapterOptions): NuwaxAdapter {
  const adapter = withQueueAccountRotation(product.id, options, scoped => new NuwaxAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}