/** 小米 MiMo OpenAI 兼容适配器。 */
import { withQueueAccountRotation } from './queue-rotation.js'
import { checkQueuedResponse } from './model-queue.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { isAccountStoppedMessage, parkStoppedAccount } from './account-stop.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import {
  collectImages,
  consumeOpenAiSse,
  errorDetail,
  httpErrorCode,
  isTransportError,
  requiredArgsToolsOption,
  serializeMessages,
} from './openai-compat.js'
import { MIMO, type MimoFallbackModel, type MimoRemoteModel } from './mimo-product.js'
import { MIMO_SERVER, mimoChatHeaders, type MimoCredential } from './mimo.js'
import { MimoSession } from './mimo-session.js'

export const PROVIDER = 'mimo'

export interface MimoAdapterOptions {
  credentialRef: CredentialRef
  resolveCredential: (modelId?: string) => Promise<MimoCredential | undefined>
  refresh: (accountId?: string) => Promise<MimoCredential | void>
  nextAccount?: (modelId: string, tried: ReadonlySet<string>) => Promise<{ accountId: string; credential: MimoCredential } | undefined>
  fetchRemoteModels?: () => Promise<MimoRemoteModel[]>
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  accountPool?: AccountPool
  fetchImpl?: typeof fetch
}

/** 每个账号的会话缓存（serviceToken 不落盘，凭据轮换时按 id 废弃）。 */
const sessions = new Map<string, MimoSession>()

export class MimoAdapter extends LlmAdapter {
  private readonly fetchImpl: typeof fetch
  private readonly fallbackIndex: ReadonlyMap<string, MimoFallbackModel>
  private remoteModels: MimoRemoteModel[] | undefined
  private readonly catalogGate = new RemoteCatalogGate()

  constructor(private readonly options: MimoAdapterOptions) {
    super()
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(MIMO.fallbackModels.map((m) => [m.id, m]))
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : MIMO.id
    return { id, name: MIMO.displayName }
  }

  listAllModels(): readonly { id: string; name: string; supportsImage: boolean }[] {
    const source: readonly MimoRemoteModel[] = this.remoteModels ?? MIMO.fallbackModels
    return source.map((m) => ({ id: m.id, name: m.name, supportsImage: m.supportsImages }))
  }

  private async loadModels(): Promise<readonly MimoRemoteModel[]> {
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
    return MIMO.fallbackModels
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    if (!await providerCatalogVisible(this.options.accountPool, MIMO.id)) return []
    const all = await this.loadModels()
    const disabled = this.options.accountPool?.disabledModelsFor(MIMO.id)
    const listed = disabled === undefined || disabled.size === 0
      ? all
      : all.filter((m) => !disabled.has(m.id))
    return listed.map((m) => ({
      provider: MIMO.id,
      id: m.id,
      name: m.name,
      inputModalities: m.supportsImages ? ['text', 'image'] : ['text'],
    }))
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const all = await this.loadModels()
    const entry = all.find((m) => m.id === model)
    const fallback = this.fallbackIndex.get(model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry?.name.replace(/ · .*$/, '') ?? fallback?.name.replace(/ · .*$/, '') ?? model,
      inputModalities: entry?.supportsImages === true ? ['text', 'image'] : ['text'],
    }
    const contextWindow = entry?.contextWindow ?? fallback?.contextWindow
    if (contextWindow !== undefined && contextWindow > 0) resolved.context = { contextWindow }
    return resolved
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    let credential = await this.options.resolveCredential(options.model)
    let accountId = credential === undefined ? undefined
      : await this.options.accountPool?.findAccountIdByCredential(MIMO.id, credential.passToken)
    if (credential === undefined || credential.passToken.length === 0) {
      credential = await this.options.refresh(accountId || undefined) ?? await this.options.resolveCredential(options.model)
    }
    if (credential === undefined || credential.passToken.length === 0) {
      throw new LlmError('mimo: no usable credential; 请先添加小米 MiMo 账号', 'MISSING_CREDENTIAL')
    }

    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    const all = await this.loadModels()
    const entry = all.find((m) => m.id === options.model)
    if (imageRefs.size > 0 && entry?.supportsImages !== true) {
      throw new LlmError(`mimo: 模型 "${options.model}" 不支持图片输入`, 'UNSUPPORTED_CONTENT')
    }
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (this.options.readImage === undefined) {
        throw new LlmError('mimo: 图片输入需要附件服务', 'UNSUPPORTED_CONTENT')
      }
      imageUrls = new Map()
      for (const [id, ref] of imageRefs) {
        const image = await this.options.readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    const messages = serializeMessages(options.messages, imageUrls)
    const wireMessages = options.system !== undefined && options.system.length > 0
      ? [{ role: 'system', content: options.system }, ...messages]
      : messages
    const body = JSON.stringify({
      model: options.model,
      messages: wireMessages,
      stream: true,
      ...options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {},
    })

    const consume = async function* (response: Response): AsyncIterable<StreamChunk> {
      try {
        for await (const chunk of consumeOpenAiSse(response, { signal: options.signal }, {
          label: 'mimo',
          firstTokenTimeoutMs: 120_000,
          chunkTimeoutMs: 120_000,
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
          ...requiredArgsToolsOption(options.tools),
        })) {
          yield chunk
        }
      } catch (error) {
        if (isTransportError(error) && !options.signal?.aborted) {
          throw new LlmError(`mimo: transport error: ${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', { cause: error as Error })
        }
        throw error
      }
    }

    const tried = new Set<string>()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (accountId) tried.add(accountId)
      let emitted = false
      const sessionKey = accountId ?? 'default'
      let session = sessions.get(sessionKey)
      if (session === undefined) {
        session = new MimoSession(credential, this.fetchImpl)
        sessions.set(sessionKey, session)
      }
      try {
        const serviceToken = await session.ensureSession(options.signal)
        const baseCookie = session.cookieHeader()
        const cookieHeader = `${baseCookie}${baseCookie.length > 0 ? '; ' : ''}serviceToken=${serviceToken}`
        const send = (cookie: string): Promise<Response> => this.fetchImpl(`${MIMO_SERVER}/api/route/chat/completions`, {
          method: 'POST',
          headers: { ...mimoChatHeaders(cookie), 'Cookie': cookie },
          body,
          signal: options.signal,
        }).then(checkQueuedResponse)

        let response = await send(cookieHeader)
        if (response.status === 401 || response.status === 403) {
          const authText = await response.text().catch(() => '')
          if (isAccountStoppedMessage(authText)) {
            await parkStoppedAccount(this.options.accountPool, accountId, authText)
            throw new LlmError(
              `mimo: 上游已停止为该账号服务（${authText.slice(0, 200)}）`,
              'AUTH',
              { status: response.status },
            )
          }
          session.clearServiceToken()
          await session.ensureSession(options.signal)
          const retryCookie = `${session.cookieHeader()}; serviceToken=${session.serviceToken() ?? ''}`
          response = await send(retryCookie)
        }
        if (!response.ok) {
          const errorText = await response.text().catch(() => '')
          if (isAccountStoppedMessage(errorText)) {
            await parkStoppedAccount(this.options.accountPool, accountId, errorText)
            throw new LlmError(
              `mimo: 上游已停止为该账号服务（${errorText.slice(0, 200)}）`,
              'AUTH',
              { status: response.status },
            )
          }
          throw new LlmError(`mimo: ${errorDetail(errorText)}`, httpErrorCode(response.status), { status: response.status })
        }
        for await (const chunk of consume(response)) {
          emitted = true
          yield chunk
        }
        return
      } catch (error) {
        if (options.signal?.aborted) throw error
        const message = error instanceof Error ? error.message : String(error)
        if (isAccountStoppedMessage(message)) {
          await parkStoppedAccount(this.options.accountPool, accountId, message)
          throw new LlmError(
            `mimo: 上游已停止为该账号服务（${message.slice(0, 200)}）`,
            'AUTH',
            {
              status: error instanceof LlmError && error.status !== undefined ? error.status : 403,
              ...(error instanceof Error ? { cause: error } : {}),
            },
          )
        }
        if (!(error instanceof LlmError)) throw error
        if (emitted || error.code !== 'QUOTA_EXCEEDED' || attempt === 2 || this.options.nextAccount === undefined) throw error
        const next = await this.options.nextAccount(options.model, tried)
        if (next === undefined || tried.has(next.accountId)) throw error
        accountId = next.accountId
        credential = next.credential
        sessions.delete(accountId)
      }
    }
  }
}

export function registerMimoLlm(ctx: Context, options: MimoAdapterOptions): MimoAdapter {
  const adapter = withQueueAccountRotation(MIMO.id, options, scoped => new MimoAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [MIMO.id], adapter)
  return adapter
}
