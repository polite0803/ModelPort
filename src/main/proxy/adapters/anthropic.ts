/**
 * Anthropic Messages wire adapter.
 *
 * Three aggregate endpoints speak `anthropic-messages` (anthropic, z.ai's
 * /api/anthropic, minimax-cn). The proxy contract is OpenAI chat completions,
 * so this adapter converts the request into messages/system/tool_use blocks and
 * turns the SSE event stream back into OpenAI chunks. It emits complete SSE
 * frames itself, which is why the forward result carries `skipTransform`.
 */

import { PassThrough } from 'node:stream'
import axios from 'axios'
import type { Account, Provider } from '../../store/types'
import { resolveAggregateEndpoint, aggregateEndpointMissingMessage } from '../../providers/aggregate/endpoint.ts'
import {
  type PromptCacheCapability,
  type PromptCachingConfig,
} from '../../../shared/promptCache.ts'
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../utils/outputCap.ts'
import {
  pickUpstreamErrorDetails,
  readUpstreamErrorData,
  summarizeUpstreamErrorBody,
} from '../upstreamErrorBody.ts'
import {
  anthropicSafeguardsCapable,
  hasSafeguardResults,
  withSafeguardsBeta,
} from '../../../shared/anthropicSafeguards.ts'
import { getAggregateEntry } from '../../providers/aggregate/registry.ts'
import type {
  ChatCompletionMessageToolCall,
  ChatCompletionRequest,
  ChatMessage,
  ForwardResult,
} from '../types'

const ANTHROPIC_VERSION = '2023-06-01'
/**
 * Anthropic requires `max_tokens` even when the client omits it. The live value
 * normally arrives already filled in by `ensureAnthropicOutputCap` (client cap,
 * per-model parameter, then the `defaultMaxOutputTokens` setting); this constant
 * is only the last resort for callers that build a request bypassing the forwarder.
 */
const DEFAULT_MAX_TOKENS = DEFAULT_MAX_OUTPUT_TOKENS

interface AnthropicCacheControl {
  type: 'ephemeral'
  /** Omitted means the upstream default (5 minutes). */
  ttl?: '1h'
}

type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: AnthropicCacheControl }
  | { type: 'image'; source: Record<string, unknown>; cache_control?: AnthropicCacheControl }
  | { type: 'tool_use'; id: string; name: string; input: unknown; cache_control?: AnthropicCacheControl }
  | { type: 'tool_result'; tool_use_id: string; content: string; cache_control?: AnthropicCacheControl }

type AnthropicSystemBlock = { type: 'text'; text: string; cache_control?: AnthropicCacheControl }

type AnthropicMessage = { role: 'user' | 'assistant'; content: AnthropicBlock[] }

interface AnthropicTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
  cache_control?: AnthropicCacheControl
}

interface AnthropicRequest {
  model: string
  max_tokens: number
  messages: AnthropicMessage[]
  system?: string | AnthropicSystemBlock[]
  stream?: boolean
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  tools?: AnthropicTool[]
  service_tier?: 'auto' | 'standard_only'
  cache_control?: AnthropicCacheControl
  tool_choice?:
    | { type: 'auto'; disable_parallel_tool_use?: boolean }
    | { type: 'any'; disable_parallel_tool_use?: boolean }
    | { type: 'tool'; name: string; disable_parallel_tool_use?: boolean }
  /**
   * Auto mode 的服务端审核现场，原样搬运、不解释结构（见 `shared/anthropicSafeguards.ts`）。
   *
   * 与 `anthropic-beta: dangerous-tool-use-2026-09-03` 成对出现：只发一个，上游不认，
   * 客户端也永远等不到判决表。
   */
  safeguards?: unknown
}

export interface AnthropicPromptCacheOptions {
  capability?: PromptCacheCapability
  config?: PromptCachingConfig
  /** 入站客户端的形状头（转发 UA，见 `utils/clientShape.ts`）；provider 配置头优先于它。 */
  clientShape?: Record<string, string>
}

export class AnthropicAdapter {
  private provider: Provider
  private account: Account

  constructor(provider: Provider, account: Account) {
    this.provider = provider
    this.account = account
  }

  /**
   * 这条链路能不能把 Auto mode 的审核送到真正执行审核的一方。
   *
   * 判据只在 `shared/anthropicSafeguards.ts` 实现一份，这里只是把 provider 与
   * 它对应的目录条目配好递进去 —— 两处各判一次就会在下一个条目上分叉。
   */
  private forwardsSafeguards(): boolean {
    const entry = this.provider.aggregateId
      ? getAggregateEntry(this.provider.aggregateId)
      : undefined
    return anthropicSafeguardsCapable(this.provider, entry)
  }

  static isAnthropicProvider(provider: Provider): boolean {
    return provider.type === 'aggregate' && provider.wire === 'anthropic-messages'
  }

  private buildUrl(): string {
    // 聚合端点的路径里可能带账号（`{account_id}`），按这把 Key 的凭据展开。
    const endpoint = resolveAggregateEndpoint(this.provider, this.account.credentials)
    if (endpoint.missing.length > 0) throw new Error(aggregateEndpointMissingMessage(endpoint.missing))
    const base = (endpoint.url || '').replace(/\/+$/, '')
    const path = this.provider.chatPath || '/messages'
    return `${base}${path.startsWith('/') ? '' : '/'}${path}`
  }

  private buildHeaders(
    promptCache?: AnthropicPromptCacheOptions,
    forwardsSafeguards = false
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      ...promptCache?.clientShape,
      ...this.provider.headers,
    }

    // 审核的 beta 值必须与 body 里的 `safeguards` 成对发出，所以由同一个判据
    // （`forwardsSafeguards`）控制，绝不各判各的 —— 半对发送是上游最不认的形状。
    if (forwardsSafeguards) {
      headers['anthropic-beta'] = withSafeguardsBeta(headers['anthropic-beta'])
    }
    const credentials = this.account.credentials
    const key = credentials.apiKey || credentials.token
    if (key) {
      const headerName = this.provider.authHeader || 'x-api-key'
      const prefix = this.provider.authPrefix ?? ''
      headers[headerName] = `${prefix}${key}`
    }

    // The 1-hour cache tier is a beta-gated header on the Anthropic wire. Only
    // send it for an endpoint that actually gets explicit breakpoints: an
    // unrelated provider must not receive a header it never asked for.
    const config = promptCache?.config
    if (
      config?.enabled
      && config.anthropicTtl === '1h'
      && promptCache?.capability?.mode === 'explicit-breakpoints'
    ) {
      const existing = headers['anthropic-beta']
      const flag = 'extended-cache-ttl-2025-04-11'
      headers['anthropic-beta'] = existing ? `${existing},${flag}` : flag
    }

    return headers
  }

  async chatCompletion(
    request: ChatCompletionRequest,
    actualModel: string,
    promptCache?: AnthropicPromptCacheOptions
  ): Promise<ForwardResult> {
    const startTime = Date.now()
    // 「成对」在这里落地：只有这一发真的带上了 `safeguards`，才把 beta 值写进请求头。
    // 反过来（头带了、body 没有）在原生上游是非法形状，而 chat 线根本没有这一格。
    const body = buildAnthropicRequest(request, actualModel, promptCache, this.forwardsSafeguards())
    const forwardsSafeguards = body.safeguards !== undefined

    try {
      const response = await axios.request({
        method: 'POST',
        url: this.buildUrl(),
        headers: this.buildHeaders(promptCache, forwardsSafeguards),
        data: body,
        timeout: 120000,
        responseType: request.stream ? 'stream' : 'json',
        validateStatus: () => true,
        signal: request.signal,
      })

      if (response.status >= 400) {
        const data = await readUpstreamErrorData(response.data)
        const details = pickUpstreamErrorDetails(data, response.status)
        const body = summarizeUpstreamErrorBody(data)
        return {
          success: false,
          status: response.status,
          error: details.message,
          errorDetails: details,
          ...(body === undefined ? {} : { errorBody: body }),
          upstreamRequestId: upstreamRequestIdOf(response.headers),
          latency: Date.now() - startTime,
        }
      }

      if (request.stream) {
        return {
          success: true,
          status: response.status,
          headers: { 'Content-Type': 'text/event-stream' },
          upstreamRequestId: upstreamRequestIdOf(response.headers),
          stream: convertAnthropicStream(
            response.data as NodeJS.ReadableStream,
            request.model,
            response.headers as Record<string, string>,
            forwardsSafeguards
          ) as never,
          skipTransform: true,
          latency: Date.now() - startTime,
        }
      }

      return {
        success: true,
        status: response.status,
        body: convertAnthropicResponse(response.data, request.model, forwardsSafeguards),
        upstreamRequestId: upstreamRequestIdOf(response.headers),
        latency: Date.now() - startTime,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        success: false,
        error: message,
        errorDetails: { message },
        latency: Date.now() - startTime,
      }
    }
  }
}

function toText(blocks: AnthropicBlock[]): string {
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function imageBlock(url: string): AnthropicBlock | null {
  const dataUrl = /^data:([^;]+);base64,(.*)$/i.exec(url)
  if (dataUrl) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] },
    }
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: 'image', source: { type: 'url', url } }
  }
  return null
}

function convertContent(content: ChatMessage['content']): AnthropicBlock[] {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []

  const blocks: AnthropicBlock[] = []
  for (const part of content) {
    if (part.type === 'text' && part.text) {
      blocks.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url' && part.image_url?.url) {
      const block = imageBlock(part.image_url.url)
      if (block) blocks.push(block)
    }
  }
  return blocks
}

function toolUseBlock(call: ChatCompletionMessageToolCall): AnthropicBlock {
  let input: unknown = {}
  try {
    input = call.function.arguments ? JSON.parse(call.function.arguments) : {}
  } catch {
    // Incomplete JSON means the upstream cannot read it as a tool_use input;
    // keeping it as a raw string is the least surprising degradation.
    input = { input: call.function.arguments }
  }
  return { type: 'tool_use', id: call.id, name: call.function.name, input }
}

function topLevelCacheControlOf(value: unknown): AnthropicCacheControl | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.type !== 'ephemeral') return undefined
  const ttl = record.ttl
  if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') return undefined
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
}

export function buildAnthropicRequest(
  request: ChatCompletionRequest,
  actualModel: string,
  promptCache?: { capability?: PromptCacheCapability; config?: PromptCachingConfig },
  /** 这条链路能不能搬 `safeguards`；判据由调用方按 `anthropicSafeguardsCapable` 给出。 */
  forwardsSafeguards = false
): AnthropicRequest {
  const messages: AnthropicMessage[] = []
  const systemParts: string[] = []

  for (const message of request.messages) {
    if (message.role === 'system') {
      const text = typeof message.content === 'string'
        ? message.content
        : toText(convertContent(message.content))
      if (text) systemParts.push(text)
      continue
    }

    if (message.role === 'tool') {
      const result: AnthropicBlock = {
        type: 'tool_result',
        tool_use_id: message.tool_call_id || '',
        content: typeof message.content === 'string'
          ? message.content
          : toText(convertContent(message.content)),
      }
      const last = messages[messages.length - 1]
      if (last && last.role === 'user' && last.content.some(block => block.type === 'tool_result')) {
        last.content.push(result)
      } else {
        messages.push({ role: 'user', content: [result] })
      }
      continue
    }

    if (message.role === 'assistant') {
      const content = convertContent(message.content)
      for (const call of message.tool_calls || []) {
        content.push(toolUseBlock(call))
      }
      if (content.length > 0) {
        messages.push({ role: 'assistant', content })
      }
      continue
    }

    messages.push({ role: 'user', content: convertContent(message.content) })
  }

  const body: AnthropicRequest = {
    model: actualModel,
    max_tokens: request.max_tokens && request.max_tokens > 0 ? request.max_tokens : DEFAULT_MAX_TOKENS,
    messages,
  }

  // 审核现场原样搬到 anthropic 的原生位置。读的是 `ChatCompletionRequest` 的未声明
  // 字段（与 `stream_options`/`response_format` 同一种承载方式）：翻译层把它搬进 chat
  // 请求后，只有这里会再把它送回上游。
  const safeguards = (request as ChatCompletionRequest & { safeguards?: unknown }).safeguards
  if (forwardsSafeguards && safeguards !== undefined && safeguards !== null) {
    body.safeguards = safeguards
  }

  if (systemParts.length > 0) body.system = systemParts.join('\n\n')
  if (request.stream) body.stream = true
  if (typeof request.temperature === 'number') body.temperature = Math.min(request.temperature, 1)
  if (typeof request.top_p === 'number') body.top_p = request.top_p
  if (request.stop) body.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop]

  if (request.service_tier === 'auto') {
    body.service_tier = 'auto'
  } else if (
    request.service_tier === 'default'
    || request.service_tier === 'standard_only'
    || request.service_tier === 'standard'
  ) {
    body.service_tier = 'standard_only'
  }
  const topLevelCacheControl = topLevelCacheControlOf(request.cache_control)
  if (topLevelCacheControl !== undefined) body.cache_control = topLevelCacheControl

  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map(tool => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters ?? { type: 'object', properties: {} },
    }))
    const disableParallel = request.parallel_tool_calls === false
    const choice = request.tool_choice
    if (choice === 'none') {
      // Anthropic has no "none"; omitting tools is the only way to forbid them.
      delete body.tools
    } else if (choice === 'required') {
      body.tool_choice = { type: 'any', disable_parallel_tool_use: disableParallel }
    } else if (choice && typeof choice === 'object' && choice.type === 'function') {
      body.tool_choice = { type: 'tool', name: choice.function.name, disable_parallel_tool_use: disableParallel }
    } else if (disableParallel) {
      body.tool_choice = { type: 'auto', disable_parallel_tool_use: true }
    }
  }

  applyCacheBreakpoints(body, promptCache?.capability, promptCache?.config)

  return body
}

function cacheControlOf(config: PromptCachingConfig): AnthropicCacheControl {
  return config.anthropicTtl === '1h'
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' }
}

/** Rough prompt size, only used to skip breakpoints below the documented floor. */
function estimatePromptTokens(body: AnthropicRequest): number {
  const text = JSON.stringify({ system: body.system, tools: body.tools, messages: body.messages })
  return Math.ceil(text.length / 4)
}

/**
 * Place explicit cache breakpoints on the Anthropic wire.
 *
 * Two boundaries are stable across turns — the end of the tool list and the end
 * of the system prompt — and one is the end of the **previous** turn: the next
 * request resends exactly those bytes, so that is the marker that turns into a
 * cache read instead of another write.
 *
 * Everything here is metadata: no text, no ordering and no message content is
 * touched. A capability that is not `explicit-breakpoints` is left alone, and a
 * too-short prompt gets no markers because the upstream would not cache it.
 */
export function applyCacheBreakpoints(
  body: AnthropicRequest,
  capability: PromptCacheCapability | undefined,
  config: PromptCachingConfig | undefined
): void {
  if (!config?.enabled) return
  if (capability?.mode !== 'explicit-breakpoints') return

  const max = capability.maxBreakpoints ?? 4
  if (max <= 0) return

  const minimum = capability.minCacheableTokens ?? 0
  if (minimum > 0 && estimatePromptTokens(body) < minimum) return

  const cacheControl = cacheControlOf(config)
  let used = 0

  if (Array.isArray(body.tools) && body.tools.length > 0 && used < max) {
    const index = body.tools.length - 1
    body.tools[index] = { ...body.tools[index]!, cache_control: cacheControl }
    used += 1
  }

  if (body.system !== undefined && used < max) {
    const blocks = typeof body.system === 'string'
      ? [{ type: 'text' as const, text: body.system }]
      : body.system
    if (blocks.length > 0) {
      body.system = blocks.map((block, index) =>
        index === blocks.length - 1 ? { ...block, cache_control: cacheControl } : block
      )
      used += 1
    }
  }

  const previousIndex = body.messages.length - 2
  if (previousIndex >= 0 && used < max) {
    const previous = body.messages[previousIndex]
    if (previous && previous.content.length > 0) {
      const blocks = previous.content.slice()
      const last = blocks[blocks.length - 1]!
      blocks[blocks.length - 1] = { ...last, cache_control: cacheControl }
      body.messages[previousIndex] = { ...previous, content: blocks }
      used += 1
    }
  }
}

/** Same evidence list as the main forwarder; Anthropic gateways expose all of these. */
function upstreamRequestIdOf(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const names = new Set([
    'x-request-id',
    'request-id',
    'x-openai-request-id',
    'cf-ray',
    'x-amzn-requestid',
    'x-amzn-request-id',
  ])
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (!names.has(key.toLowerCase())) continue
    const text = Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : ''
    if (text.trim() !== '') return text.trim()
  }
  return undefined
}

function mapStopReason(reason: string | null | undefined): 'stop' | 'length' | 'tool_calls' | 'content_filter' {
  switch (reason) {
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool_calls'
    case 'refusal':
      return 'content_filter'
    default:
      return 'stop'
  }
}

function openAiUsage(usage: {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
} | undefined) {
  if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') {
    return undefined
  }
  const cached = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0
  const created = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0
  // Anthropic 的 input_tokens 不含缓存读写；OpenAI 的 prompt_tokens 含。加回去，
  // 回环里的 anthropicWire 再拆出来，两边语义才对得上。
  const promptTokens = usage.input_tokens + cached + created
  return {
    prompt_tokens: promptTokens,
    completion_tokens: usage.output_tokens,
    total_tokens: promptTokens + usage.output_tokens,
    ...(cached > 0 || created > 0
      ? {
          prompt_tokens_details: {
            ...(cached > 0 ? { cached_tokens: cached } : {}),
            ...(created > 0 ? { cache_creation_tokens: created } : {}),
          },
        }
      : {}),
  }
}

export function convertAnthropicResponse(
  payload: any,
  displayModel: string,
  /** 这条链路能不能搬判决；与出站的 `forwardsSafeguards` 同一个判据。 */
  carriesSafeguards = false
): Record<string, unknown> {
  const blocks: AnthropicBlock[] = Array.isArray(payload?.content) ? payload.content : []
  const text = toText(blocks)
  const toolCalls = blocks
    .filter((block): block is Extract<AnthropicBlock, { type: 'tool_use' }> => block.type === 'tool_use')
    .map((block, index) => ({
      index,
      id: block.id,
      type: 'function',
      function: {
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      },
    }))

  const message: Record<string, unknown> = { role: 'assistant', content: text || null }
  if (toolCalls.length > 0) message.tool_calls = toolCalls

  const usage = openAiUsage(payload?.usage)
  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: displayModel,
    choices: [{
      index: 0,
      message,
      finish_reason: toolCalls.length > 0 ? 'tool_calls' : mapStopReason(payload?.stop_reason),
    }],
    ...(usage ? { usage } : {}),
    // 非流式响应里判决在顶层（与 usage 同层），原样搬运。
    ...(carriesSafeguards && hasSafeguardResults(payload?.safeguard_results)
      ? { safeguard_results: payload.safeguard_results }
      : {}),
  }
}

/** True when accumulated tool arguments parse as a complete JSON object (empty string counts as {}). */
function isCompleteJson(args: string): boolean {
  const trimmed = args.trim()
  if (trimmed === '') return true
  try {
    const parsed = JSON.parse(trimmed)
    return typeof parsed === 'object' && parsed !== null
  } catch {
    return false
  }
}

/**
 * Turns the Anthropic SSE stream into OpenAI chat.completion.chunk frames and
 * terminates with exactly one `[DONE]`.
 *
 * `carriesSafeguards` 为真时，上游 `message_delta` 里的 `delta.safeguard_results`
 * 会被原样搬到 chat chunk 顶层的 `safeguard_results` 上（见 `shared/anthropicSafeguards.ts`）。
 * 那个位置是本网关与 `/v1/messages` 入站翻译层之间的约定，客户端看不到它：
 * 入站层收到后再放回 `message_delta.delta`，形状与 Anthropic 原生一致。
 */
export function convertAnthropicStream(
  source: NodeJS.ReadableStream,
  displayModel: string,
  responseHeaders?: Record<string, string>,
  carriesSafeguards = false
): NodeJS.ReadableStream {
  const output = new PassThrough()
  const id = `chatcmpl-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)

  let buffer = ''
  let roleSent = false
  let finishSent = false
  let finishReason: ReturnType<typeof mapStopReason> = 'stop'
  let usage: ReturnType<typeof openAiUsage>
  let startedUsage: { input_tokens?: number; output_tokens?: number } = {}
  let toolCalls = 0
  let activeToolIndex: number | null = null
  // 2026-10-31 audit (same disease as the channel-pack projection): tool-call
  // fragments are staged, not written immediately. Truncation — upstream cut
  // before stop_reason, max_tokens landing mid-call, partial JSON args — can
  // only be decided at finish time, and a half-emitted tool call makes strict
  // clients (Qoder StreamAdapter) abort the whole turn as malformed.
  let sawStopReason = false
  const stagedToolFrames: string[] = []
  const toolArgs = new Map<number, string>()

  const write = (
    delta: Record<string, unknown>,
    finish: string | null = null,
    includeUsage = false,
    safeguards?: unknown
  ) => {
    if (finishSent) return
    const payload: Record<string, unknown> = {
      id,
      object: 'chat.completion.chunk',
      created,
      model: displayModel,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }
    if (includeUsage && usage) payload.usage = usage
    // 判决表挂在 chunk 顶层，与 `usage` 同一层：chat 的 `delta` 是给模型输出的
    // 位置，塞进去会被客户端当成内容。入站层认得这个键，其它客户端看不到它。
    if (safeguards !== undefined) payload.safeguard_results = safeguards
    output.write(`data: ${JSON.stringify(payload)}\n\n`)
  }

  // Serialize a tool fragment into the staging buffer; flushed at finish.
  const stageTool = (delta: Record<string, unknown>) => {
    if (finishSent) return
    stagedToolFrames.push(`data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: displayModel,
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`)
  }

  const handleEvent = (event: string, data: string) => {
    if (!data || data === '[DONE]') return
    let parsed: any
    try {
      parsed = JSON.parse(data)
    } catch {
      return
    }

    if (event === 'message_start') {
      startedUsage = parsed?.message?.usage ?? startedUsage
      if (!roleSent) {
        roleSent = true
        write({ role: 'assistant', content: '' })
      }
      return
    }

    if (event === 'content_block_start') {
      const block = parsed?.content_block
      if (block?.type === 'tool_use') {
        activeToolIndex = toolCalls
        toolCalls += 1
        toolArgs.set(activeToolIndex, '')
        stageTool({
          tool_calls: [{
            index: activeToolIndex,
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: '' },
          }],
        })
      } else {
        activeToolIndex = null
      }
      return
    }

    if (event === 'content_block_delta') {
      const delta = parsed?.delta
      if (delta?.type === 'text_delta' && delta.text) {
        write({ content: delta.text })
      } else if (delta?.type === 'thinking_delta' && delta.thinking) {
        write({ reasoning_content: delta.thinking })
      } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
        const index = activeToolIndex ?? Math.max(toolCalls - 1, 0)
        toolArgs.set(index, (toolArgs.get(index) ?? '') + delta.partial_json)
        stageTool({
          tool_calls: [{ index, function: { arguments: delta.partial_json } }],
        })
      }
      return
    }

    if (event === 'message_delta') {
      if (parsed?.delta?.stop_reason) {
        sawStopReason = true
        finishReason = mapStopReason(parsed.delta.stop_reason)
      }
      if (parsed?.usage) startedUsage = { ...startedUsage, ...parsed.usage }
      usage = openAiUsage(startedUsage)
      // 判决表带外传回：`message_delta` 之后还要等 `content_block_stop`/`message_stop`
      // 才收尾，所以这里当场发一帧——拖到 finish 会和收尾帧抢同一个位置，而那一帧
      // 已经带着 `finish_reason` 与 usage，混在一起会让「判决」看起来像模型输出。
      if (
        carriesSafeguards
        && hasSafeguardResults(parsed?.delta?.safeguard_results)
      ) {
        write({}, null, false, parsed.delta.safeguard_results)
      }
      return
    }

    if (event === 'error') {
      // Terminate the stream exactly like the source-error path below: one
      // error frame + [DONE], no trailing finish chunk afterwards.
      if (!finishSent) {
        finishSent = true
        output.write(`data: ${JSON.stringify({ error: parsed?.error ?? { message: 'Anthropic stream error' } })}\n\n`)
        output.write('data: [DONE]\n\n')
        output.end()
      }
      return
    }
  }

  source.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString()
    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const lines = frame.split('\n')
      let event = 'message'
      let data = ''
      for (const line of lines) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
      }
      handleEvent(event, data)
      boundary = buffer.indexOf('\n\n')
    }
  })

  const finish = () => {
    if (finishSent) return
    // Role fallback first, then the discard decision and the final chunk —
    // the finishSent latch goes down LAST, because write() refuses anything
    // past it.
    if (!roleSent) write({ role: 'assistant', content: '' })
    // 2026-10-31 audit: drop staged tool fragments when the call cannot be
    // legal — partial JSON args, upstream cut before any stop_reason, or
    // max_tokens landing mid-call — and upgrade the finish to "length" so
    // clients retry instead of executing a half call.
    const argsTruncated = [...toolArgs.values()].some(args => args !== '' && !isCompleteJson(args))
    const discardTools = argsTruncated
      || (stagedToolFrames.length > 0 && (!sawStopReason || finishReason === 'length'))
    if (discardTools) {
      finishReason = 'length'
    } else {
      for (const frame of stagedToolFrames) output.write(frame)
    }
    usage = usage ?? openAiUsage(startedUsage)
    write({}, finishReason, true)
    output.write('data: [DONE]\n\n')
    output.end()
    finishSent = true
  }

  source.on('end', finish)
  source.on('error', (error: Error) => {
    if (!finishSent) {
      finishSent = true
      output.write(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`)
      output.write('data: [DONE]\n\n')
      output.end()
    }
  })

  // The headers are attached for parity with the default branch; they are not
  // used elsewhere once the route has already replied.
  void responseHeaders
  return output
}
