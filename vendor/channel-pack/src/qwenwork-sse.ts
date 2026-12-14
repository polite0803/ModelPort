/**
 * 千问办公推理 SSE 解析：上游把 OpenAI chunk 包一层信封，body 可能是 COSY
 * 编码字符串。usage 只取上游 `raw_usage`，解不出则返回 null——绝不编造 token。
 */
import { qwenworkDecodeBody, qwenworkLooksEncoded } from './qwenwork-cosy.js'

/** 增量 SSE 行解析器；跨 push 复用 TextDecoder 以正确处理中文多字节字符。 */
export class QwenworkSseParser {
  private buffer = ''
  private done = false
  private readonly decoder = new TextDecoder('utf-8')

  push(chunk: Uint8Array | string | undefined | null): string[] {
    if (this.done) return []
    if (chunk !== undefined && chunk !== null && chunk !== '') {
      this.buffer += typeof chunk === 'string'
        ? chunk
        : this.decoder.decode(chunk, { stream: true })
    }
    return this.drain(false)
  }

  flush(): string[] {
    const out = this.drain(true)
    try {
      const tail = this.decoder.decode()
      if (tail !== '') this.buffer += tail
    } catch { /* ignore */ }
    if (this.buffer !== '') {
      const payload = qwenworkExtractData(this.buffer)
      this.buffer = ''
      if (payload !== null && payload !== '' && payload !== '[DONE]') out.push(payload)
    }
    return out
  }

  isDone(): boolean {
    return this.done
  }

  private drain(atEnd: boolean): string[] {
    const out: string[] = []
    while (true) {
      const nl = this.buffer.indexOf('\n')
      if (nl === -1) break
      let line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      const payload = qwenworkExtractData(line)
      if (payload === null) continue
      if (payload === '[DONE]') {
        this.done = true
        return out
      }
      if (payload === '') continue
      out.push(payload)
    }
    if (atEnd && this.buffer !== '') {
      const payload = qwenworkExtractData(this.buffer)
      this.buffer = ''
      if (payload !== null && payload !== '' && payload !== '[DONE]') out.push(payload)
    }
    return out
  }
}

/** 从单行 `data: …` 取 payload；注释行与非 data 行返回 null。 */
export function qwenworkExtractData(line: string): string | null {
  if (line === '' || line.startsWith(':')) return null
  if (!line.startsWith('data:')) return null
  let payload = line.slice(5)
  if (payload.startsWith(' ')) payload = payload.slice(1)
  return payload.trim()
}

/** 帧判别结果。 */
export type QwenworkFrame =
  | { kind: 'skip' }
  | { kind: 'error'; code: string; message: string; status?: number }
  | {
      kind: 'chunk'
      content?: string
      reasoning?: string
      toolCalls?: unknown[]
      finishReason: string | null
      modelName?: string
      rawUsage?: unknown
    }

/** 解析一帧上游数据（信封 + COSY 解码 + choices[0]）。 */
export function qwenworkParseFrame(payload: string): QwenworkFrame {
  const text = payload.startsWith('data:') ? payload.slice(5).trim() : payload.trim()
  if (text === '' || text === '[DONE]') return { kind: 'skip' }
  let outer: unknown
  try { outer = JSON.parse(text) } catch { return { kind: 'skip' } }
  if (outer === null || typeof outer !== 'object') return { kind: 'skip' }
  const envelope = outer as Record<string, unknown>
  const status = typeof envelope.statusCodeValue === 'number' ? envelope.statusCodeValue : undefined
  if (status !== undefined && status >= 400) {
    const body = typeof envelope.body === 'string' ? envelope.body : ''
    return { kind: 'error', code: 'UPSTREAM', message: body.slice(0, 500), status }
  }
  let inner: unknown = envelope.body
  if (typeof inner === 'string') {
    let decoded = inner
    if (qwenworkLooksEncoded(decoded)) {
      try { decoded = qwenworkDecodeBody(decoded).trim() } catch { return { kind: 'skip' } }
    }
    try { inner = JSON.parse(decoded) } catch { return { kind: 'skip' } }
  }
  if (inner === null || typeof inner !== 'object') return { kind: 'skip' }
  const payloadRecord = inner as Record<string, unknown>
  if (payloadRecord.code !== undefined && payloadRecord.code !== null && payloadRecord.message !== undefined) {
    return {
      kind: 'error',
      code: String(payloadRecord.code),
      message: String(payloadRecord.message),
      ...status === undefined ? {} : { status },
    }
  }
  const choices = Array.isArray(payloadRecord.choices) ? payloadRecord.choices : []
  const choice = choices[0]
  if (choice === null || typeof choice !== 'object') return { kind: 'skip' }
  const rawDelta = (choice as Record<string, unknown>).delta
  const delta = rawDelta !== null && typeof rawDelta === 'object' ? rawDelta as Record<string, unknown> : {}
  const frame: Extract<QwenworkFrame, { kind: 'chunk' }> = {
    kind: 'chunk',
    finishReason: typeof (choice as Record<string, unknown>).finish_reason === 'string'
      ? (choice as Record<string, unknown>).finish_reason as string : null,
  }
  if (typeof delta.content === 'string' && delta.content !== '') frame.content = delta.content
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') frame.reasoning = delta.reasoning_content
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) frame.toolCalls = delta.tool_calls
  if (payloadRecord.raw_usage !== undefined) frame.rawUsage = payloadRecord.raw_usage
  const name = pickModelName(envelope.headers)
  if (name !== undefined) frame.modelName = name
  return frame
}

function pickModelName(headers: unknown): string | undefined {
  if (headers === null || typeof headers !== 'object') return undefined
  const value = (headers as Record<string, unknown>)['X-Model-Name']
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return typeof value === 'string' ? value : undefined
}

/** dsh-llm 约定口径的 usage；只由 raw_usage 换算，缺字段返回 null。 */
export interface QwenworkUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
}

/** 仅解析上游 raw_usage；没有就 null，绝不回退到估算。 */
export function qwenworkParseUsage(rawUsage: unknown): QwenworkUsage | null {
  if (rawUsage === null || typeof rawUsage !== 'object') return null
  const wrapper = rawUsage as Record<string, unknown>
  const data = wrapper.data !== null && typeof wrapper.data === 'object'
    ? wrapper.data as Record<string, unknown> : wrapper
  const prompt = count(data.prompt_tokens)
  const completion = count(data.completion_tokens)
  const total = count(data.total_tokens)
  if (prompt === null && completion === null && total === null) return null
  const details = data.prompt_tokens_details
  const cached = details !== null && typeof details === 'object'
    ? count((details as Record<string, unknown>).cached_tokens) : null
  const input = prompt ?? Math.max(0, (total ?? 0) - (completion ?? 0))
  return {
    inputTokens: cached !== null && cached > 0 ? Math.max(0, input - cached) : input,
    outputTokens: completion ?? 0,
    ...cached !== null && cached > 0 ? { cacheReadTokens: cached } : {},
  }
}

function count(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value)
}

/** OpenAI 兼容 chunk 文本（供不需要 dsh-llm 契约的轻量调用方使用）。 */
export function qwenworkEncodeOpenAiChunk(params: {
  id: string
  created: number
  model: string
  content?: string
  reasoning?: string
  toolCalls?: unknown[]
  finishReason?: string | null
  usage?: unknown
}): string {
  const delta: Record<string, unknown> = {}
  if (params.content !== undefined) delta.content = params.content
  if (params.reasoning !== undefined) delta.reasoning_content = params.reasoning
  if (params.toolCalls !== undefined) delta.tool_calls = params.toolCalls
  if (Object.keys(delta).length === 0 && params.finishReason === undefined) delta.role = 'assistant'
  const chunk = {
    id: params.id,
    object: 'chat.completion.chunk',
    created: params.created,
    model: params.model,
    choices: [{ index: 0, delta, finish_reason: params.finishReason ?? null }],
    ...params.usage === undefined ? {} : { usage: params.usage },
  }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

export const QWENWORK_SSE_DONE = 'data: [DONE]\n\n'
