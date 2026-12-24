/**
 * PhanthyCode Token Plan 的流式推理适配器。
 *
 * 官方 CLI 的 `z26` 按模型名分两条线（见 `phanthy-product.ts::wireOfModel`）：
 * - `phana*` → `/v1/messages`（Anthropic Messages SSE）
 * - `phano*` / 其余 → `/v1/chat/completions`（OpenAI Chat Completions SSE）
 *
 * 两条线都用 `Authorization: Bearer <access_token>` + `X-Phanthy-Product:
 * phanthy_code` + `X-Phanthy-Client-Source: cli`，且**绝不发 `x-api-key`**
 * （官方 `nM4` 逐字）。这不是传统 API Key，凭据来自浏览器 OAuth 的账号池。
 *
 * 401 且错误码为 `expired_access_token` 时，只尝试一次刷新（经 `PhanthyAuth`
 * 在途去重）并重投；刷新失败或重投仍 401 就把上游错误如实抛出，由渠道包
 * 的换号循环切换候选账号。刷新绝不在本适配器直接打 `/oauth/token`。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { PHANTHY, wireOfModel } from './phanthy-product.ts'
import { PHANTHY_AUTH_HEADERS, type PhanthyCatalogEntry, type PhanthyCredential } from './phanthy.ts'
import { stripPhanthyApiKey } from './phanthy-client.ts'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { isAccountStoppedMessage, parkStoppedAccount } from './account-stop.js'
import { contentToText } from './openai-compat.js'

export interface PhanthyAdapterOptions {
  credentialRef: CredentialRef
  resolveCredential: (modelId?: string) => Promise<PhanthyCredential | undefined>
  refresh: (accountId?: string) => Promise<PhanthyCredential | void>
  listModelsOf: (modelId?: string) => Promise<PhanthyCatalogEntry[]>
  catalogFailure?: () => string | undefined
  accountPool?: AccountPool
  fetchImpl?: typeof fetch
}

function authHeaders(accessToken: string, sessionId: string, requestId: string): Record<string, string> {
  return stripPhanthyApiKey({
    ...PHANTHY_AUTH_HEADERS,
    Authorization: `Bearer ${accessToken}`,
    'x-phanthy-session': sessionId,
    'x-phanthy-request': requestId,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  })
}

function errorBodyMessage(raw: string): string {
  try {
    const data = JSON.parse(raw) as { error?: { message?: unknown; code?: unknown } | string }
    if (typeof data.error === 'string') return data.error
    if (data.error !== undefined) {
      const message = typeof data.error.message === 'string' ? data.error.message : ''
      const code = typeof data.error.code === 'string' ? data.error.code : ''
      return `${code}${code && message ? ': ' : ''}${message}`
    }
  } catch {
    // 非 JSON 错误体原样截断回显。
  }
  return raw.slice(0, 300)
}

async function isExpiredAccess(response: Response): Promise<boolean> {
  if (response.status !== 401) return false
  const text = await response.clone().text().catch(() => '')
  return /expired_access_token/.test(text)
}

/** 把一行 SSE `data:` 的 JSON 解出来；`[DONE]` / 非 JSON 返回 undefined。 */
function sseData(line: string): unknown {
  if (!line.startsWith('data:')) return undefined
  const payload = line.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return undefined
  try {
    return JSON.parse(payload)
  } catch {
    return undefined
  }
}

async function* readSseLines(response: Response): AsyncGenerator<string> {
  const reader = response.body?.getReader()
  if (reader === undefined) throw new LlmError('PhanthyCode 上游返回空响应体')
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        yield line
        newline = buffer.indexOf('\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function usageChunk(inputTokens: number, outputTokens: number): StreamChunk | undefined {
  if (inputTokens <= 0 && outputTokens <= 0) return undefined
  const usage: TokenUsage = { inputTokens, outputTokens }
  return { type: 'usage', usage }
}

function textChunk(text: string): StreamChunk | undefined {
  return text.length > 0 ? { type: 'text', text } : undefined
}

/** Anthropic Messages 线：消费 `content_block_delta` / `message_delta`。 */
async function* consumeMessagesSse(
  response: Response,
  inputTokens: number,
): AsyncGenerator<StreamChunk> {
  let outputTokens = 0
  for await (const line of readSseLines(response)) {
    const data = sseData(line) as {
      type?: string
      delta?: { type?: string; text?: string }
      usage?: { output_tokens?: number }
      message?: { usage?: { input_tokens?: number } }
      error?: { message?: string }
    } | undefined
    if (data?.type === 'error') {
      throw new LlmError(data.error?.message ?? 'PhanthyCode 上游流内错误')
    }
    if (data?.type === 'message_start' && data.message?.usage?.input_tokens !== undefined) {
      inputTokens = data.message.usage.input_tokens
    }
    if (data?.type === 'content_block_delta' && data.delta?.type === 'text_delta') {
      const chunk = textChunk(data.delta.text ?? '')
      if (chunk !== undefined) yield chunk
    }
    if (data?.type === 'message_delta' && data.usage?.output_tokens !== undefined) {
      outputTokens = data.usage.output_tokens
    }
  }
  const usage = usageChunk(inputTokens, outputTokens)
  if (usage !== undefined) yield usage
  yield { type: 'finish', reason: 'stop' }
}

/** OpenAI Chat Completions 线：消费 `choices[].delta.content` 与 `usage`。 */
async function* consumeChatSse(
  response: Response,
  inputTokens: number,
): AsyncGenerator<StreamChunk> {
  let outputTokens = 0
  for await (const line of readSseLines(response)) {
    const data = sseData(line) as {
      choices?: Array<{ delta?: { content?: string } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
      error?: { message?: string }
    } | undefined
    if (data?.error?.message) throw new LlmError(data.error.message)
    for (const choice of data?.choices ?? []) {
      const chunk = textChunk(choice.delta?.content ?? '')
      if (chunk !== undefined) yield chunk
    }
    if (data?.usage !== undefined) {
      inputTokens = data.usage.prompt_tokens ?? inputTokens
      outputTokens = data.usage.completion_tokens ?? outputTokens
    }
  }
  const usage = usageChunk(inputTokens, outputTokens)
  if (usage !== undefined) yield usage
  yield { type: 'finish', reason: 'stop' }
}

function buildRequestBody(options: GenerateOptions, wire: 'messages' | 'chat'): Record<string, unknown> {
  const system = options.system
  const messages = Array.isArray(options.messages) ? options.messages : []
  return {
    model: options.model,
    max_tokens: options.maxTokens ?? 4096,
    stream: true,
    ...(typeof system === 'string' && system !== '' ? { system } : {}),
    // 本适配器只承载纯文本对话；工具调用由渠道包内的其他适配器负责。
    messages: messages.map(message => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: contentToText(message.content),
    })),
    ...(wire === 'messages' ? { anthropic_version: '2023-06-01' } : {}),
  }
}

export class PhanthyAdapter extends LlmAdapter {
  private readonly fetchImpl: typeof fetch
  private models: PhanthyCatalogEntry[] = []

  constructor(private readonly options: PhanthyAdapterOptions) {
    super()
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider || PHANTHY.id, name: PHANTHY.displayName }
  }

  catalogFailure(): string | undefined {
    return this.options.catalogFailure?.()
  }

  listAllModels(): readonly { id: string; name: string }[] {
    return this.models.map(model => ({ id: model.id, name: model.name }))
  }

  private async loadModels(): Promise<PhanthyCatalogEntry[]> {
    this.models = await this.options.listModelsOf()
    return this.models
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    if (!await providerCatalogVisible(this.options.accountPool, PHANTHY.id)) return []
    const disabled = this.options.accountPool?.disabledModelsFor(PHANTHY.id)
    const models = await this.loadModels()
    return models
      .filter(model => disabled === undefined || !disabled.has(model.id))
      .map(model => ({
        provider: PHANTHY.id,
        id: model.id,
        name: model.name,
        inputModalities: ['text'] as const,
      }))
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const models = await this.loadModels()
    const entry = models.find(item => item.id === model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: ['text'],
    }
    if (entry?.contextWindow !== undefined && entry.contextWindow > 0) {
      resolved.context = { contextWindow: entry.contextWindow }
    }
    return resolved
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  private async open(
    credential: PhanthyCredential,
    body: Record<string, unknown>,
    sessionId: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<{ response: Response; accessToken: string }> {
    const path = wireOfModel(String(body.model ?? '')) === 'messages'
      ? '/messages'
      : '/chat/completions'
    const response = await this.fetchImpl(`${PHANTHY.apiBaseUrl}${path}`, {
      method: 'POST',
      headers: authHeaders(credential.access_token, sessionId, requestId),
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {}),
    })
    return { response, accessToken: credential.access_token }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 与官方 `ntB` 一致：每个请求带独立的 session / request 标识，
    // 刷新重投时沿用同一对标识，避免服务端把它当成两个会话。
    const sessionId = randomUUID()
    const requestId = randomUUID()
    const models = await this.loadModels()
    const entry = models.find(item => item.id === options.model)
    const wire = entry?.wire ?? wireOfModel(options.model)
    const body = buildRequestBody(options, wire)
    const credential = await this.options.resolveCredential(options.model)
    if (credential === undefined) {
      throw new LlmError('PhanthyCode 未登录或凭据不可用，请在渠道面板重新登录')
    }
    const signal = options.signal
    const pool = this.options.accountPool
    let accountId = await pool?.findAccountIdByIdentityField(
      PHANTHY.id,
      'access_token',
      credential.access_token,
    )
    if (accountId === '') accountId = undefined
    let stoppedError = async (error: unknown, status?: number): Promise<LlmError | undefined> => {
      const text = error instanceof Error ? error.message : String(error)
      if (!isAccountStoppedMessage(text)) return undefined
      await parkStoppedAccount(pool, accountId, text)
      return new LlmError(
        `PhanthyCode: 上游已停止为该账号服务（${text.slice(0, 200)}）`,
        'AUTH',
        {
          status: status !== undefined && status >= 400 ? status : 403,
          ...(error instanceof Error ? { cause: error } : {}),
        },
      )
    }
    let { response, accessToken } = await this.open(credential, body, sessionId, requestId, signal)
    if (!response.ok) {
      const initialText = await response.clone().text().catch(() => '')
      const stopped = await stoppedError(new LlmError(`PhanthyCode HTTP ${response.status}: ${errorBodyMessage(initialText)}`), response.status)
      if (stopped !== undefined) {
        await response.body?.cancel().catch(() => {})
        throw stopped
      }
    }
    if (await isExpiredAccess(response)) {
      // 只重试一次；刷新路径自带在途去重与失败负缓存（刷新端点轮换制，重放会吊销会话）。
      await response.body?.cancel().catch(() => {})
      const refreshed = await this.options.refresh(accountId)
      if (refreshed !== undefined && refreshed.access_token !== accessToken) {
        const retry = await this.open(refreshed, body, sessionId, requestId, signal)
        response = retry.response
        accessToken = retry.accessToken
        accountId = await pool?.findAccountIdByIdentityField(
          PHANTHY.id,
          'access_token',
          accessToken,
        )
        if (accountId === '') accountId = undefined
      }
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const error = new LlmError(`PhanthyCode HTTP ${response.status}: ${errorBodyMessage(text)}`, undefined, {
        status: response.status,
      })
      const stopped = await stoppedError(error, response.status)
      if (stopped !== undefined) throw stopped
      throw error
    }
    const inputTokens = options.messages.reduce(
      (sum, message) => sum + Math.ceil(contentToText(message.content).length / 2), 0,
    )
    try {
      if (wire === 'messages') {
        yield* consumeMessagesSse(response, inputTokens)
      } else {
        yield* consumeChatSse(response, inputTokens)
      }
    } catch (error) {
      const stopped = await stoppedError(error)
      if (stopped !== undefined) throw stopped
      throw error
    }
  }
}

export function registerPhanthyLlm(ctx: Context, options: PhanthyAdapterOptions): PhanthyAdapter {
  const adapter = new PhanthyAdapter(options)
  registerAdapterIdempotent(ctx.llm, [PHANTHY.id], adapter)
  return adapter
}
