import { withQueueAccountRotation } from './queue-rotation.js'
import { checkQueuedResponse } from './model-queue.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { settingsNamespaceFor } from './settings-compat.js'
import { isNuwaxExpired, nuwaxChatHeaders, nuwaxBusinessHeaders, type NuwaxCredential, type NuwaxRemoteModel, type NuwaxFallbackModel } from './nuwax.js'
import { product } from './nuwax-product.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import {
  collectImages,
  consumeOpenAiSse,
  errorDetail,
  httpErrorCode,
  isTransportError,
  requiredArgsToolsOption,
  serializeMessages,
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
}

export class NuwaxAdapter extends LlmAdapter {
  private readonly product = product
  private readonly fetchImpl: typeof fetch
  private readonly fallbackIndex: ReadonlyMap<string, NuwaxFallbackModel>
  private remoteModels: NuwaxRemoteModel[] | undefined
  private readonly catalogGate = new RemoteCatalogGate()

  constructor(private readonly options: NuwaxAdapterOptions) {
    super()
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(this.product.fallbackModels.map((m) => [m.id, m]))
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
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

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    const all = await this.loadModels()
    const entry = all.find((item) => item.id === options.model)
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (entry?.supportsImage !== true) {
        throw new LlmError(`nuwax: 模型 "${options.model}" 不支持图片输入`, 'UNSUPPORTED_CONTENT')
      }
      if (this.options.readImage === undefined) {
        throw new LlmError('nuwax: 图片输入需要附件服务', 'UNSUPPORTED_CONTENT')
      }
      imageUrls = new Map()
      for (const [id, ref] of imageRefs) {
        const image = await this.options.readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    let credential = await this.options.resolveCredential(options.model)
    let accountId = credential === undefined ? undefined
      : await this.options.accountPool?.findAccountIdByCredential(this.product.id, credential.access_token)
    if (credential === undefined || isNuwaxExpired(credential)) {
      credential = await this.options.refresh(accountId || undefined) ?? await this.options.resolveCredential(options.model)
    }
    if (credential === undefined || credential.access_token.length === 0) {
      throw new LlmError('nuwax: no usable credential; log in first', 'MISSING_CREDENTIAL')
    }

    const messages = serializeMessages(options.messages, imageUrls)
    const wireMessages = options.system !== undefined && options.system.length > 0
      ? [{ role: 'system', content: options.system }, ...messages]
      : messages

    const buildBody = (): string => JSON.stringify({
      model: options.model,
      messages: wireMessages,
      stream: true,
      ...options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {},
      ...options.temperature !== undefined ? { temperature: options.temperature } : {},
      ...options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {},
      ...options.tools !== undefined && options.tools.length > 0
        ? { tools: options.tools.map((tool) => ({ type: 'function', function: { name: tool.name, ...tool.description.length > 0 ? { description: tool.description } : {}, ...tool.parameters === undefined ? {} : { parameters: tool.parameters } } })) }
        : {},
    })

    const send = async (token: string): Promise<Response> => {
      try {
        return await this.fetchImpl(`${this.product.apiBase}/api/v1/chat/completions`, {
          method: 'POST',
          headers: nuwaxChatHeaders(token),
          body: buildBody(),
          signal: options.signal,
        }).then(checkQueuedResponse)
      } catch (error) {
        if (options.signal?.aborted) throw error
        if (isTransportError(error)) {
          throw new LlmError(`nuwax: transport error: ${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', { cause: error as Error })
        }
        throw error
      }
    }

    const tried = new Set<string>()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (accountId) tried.add(accountId)
      let emitted = false
      try {
        let response = await send(credential.access_token)
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel()
          credential = await this.options.refresh(accountId || undefined) ?? await this.options.resolveCredential(options.model)
          if (credential === undefined || credential.access_token.length === 0) {
            throw new LlmError('nuwax: credential expired and refresh failed', 'AUTH', { status: response.status })
          }
          response = await send(credential.access_token)
        }
        if (!response.ok) {
          const errorText = await response.text().catch(() => '')
          throw new LlmError(`nuwax: ${errorDetail(errorText)}`, httpErrorCode(response.status), { status: response.status })
        }
        for await (const chunk of consumeOpenAiSse(response, { signal: options.signal }, {
          label: 'nuwax',
          firstTokenTimeoutMs: 120_000,
          chunkTimeoutMs: 120_000,
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
          ...requiredArgsToolsOption(options.tools),
        })) {
          emitted = true
          yield chunk
        }
        return
      } catch (error) {
        if (options.signal?.aborted || !(error instanceof LlmError) || error.code !== 'QUOTA_EXCEEDED') throw error
        if (emitted || attempt === 2 || this.options.nextAccount === undefined) throw error
        const next = await (this.options.nextAccount?.(options.model, tried))
        if (next === undefined || tried.has(next.accountId)) throw error
        accountId = next.accountId
        credential = next.credential
        if (isNuwaxExpired(credential)) credential = await this.options.refresh(accountId) ?? credential
      }
    }
  }
}

function errorDetail(text: string): string {
  try {
    const data = JSON.parse(text) as Record<string, unknown>
    const error = typeof data.error === 'object' && data.error !== null ? data.error as Record<string, unknown> : data
    return String(error.message ?? error.msg ?? text)
  } catch {
    return text || 'unknown error'
  }
}

export function registerNuwaxLlm(ctx: Context, options: NuwaxAdapterOptions): NuwaxAdapter {
  const adapter = withQueueAccountRotation(product.id, options, scoped => new NuwaxAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}