/**
 * Responses 出向 `response` 对象上的「请求回声」字段（P1）。
 *
 * 官方 `Response` 有 40 个字段，本代理早年只回 9 个（id/object/created_at/status/
 * error/incomplete_details/model/output/usage）。缺的键客户端读出来是 `undefined`：
 * 按 `response.max_output_tokens` 算预算的会成为 NaN，按 `response.tools` 列工具的
 * 会以为这轮没工具。这一格把**客户端自己发来、且本代理确实收到/生效的**配置回声出去。
 *
 * 三条纪律：
 * 1. **只回真实的**：客户端没给的写 `null`（官方类型本身可空），不臆造。
 *    例外只两处：`parallel_tool_calls`（官方类型非空，默认 true）与 `background`
 *    （本代理只做同步，`background: true` 已被 400 拒）。
 * 2. **回的是生效值**：`max_output_tokens` / `tools` 取自实际送上上游的 chat 请求体，
 *    不是客户端的原始诉求 —— 输出上限被抬到下限、工具被丢弃/展开后，客户端读到的
 *    就是它这一轮真正拿到的。
 * 3. **不回做不到的**：`previous_response_id` / `conversation` 恒 `null`（本代理不存 response）。
 */

type Payload = Record<string, unknown>

function asRecord(value: unknown): Payload | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Payload)
    : null
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** responses 的文本分片：`input_text` / `output_text` / `text` 三种叫法都见过。 */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const raw of content) {
    const part = asRecord(raw)
    if (!part) continue
    const text = stringOf(part.text)
    if (text !== '') out.push(text)
  }
  return out.join('\n')
}

/** `instructions` 官方可以是字符串，也可以是 input item 数组；回显统一给文本。 */
function instructionsOf(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value
  if (!Array.isArray(value)) return null
  const parts: string[] = []
  for (const raw of value) {
    const item = asRecord(raw)
    if (!item) continue
    const text = stringOf(item.text) !== '' ? stringOf(item.text) : textOfContent(item.content)
    if (text !== '') parts.push(text)
  }
  return parts.length === 0 ? null : parts.join('\n')
}

function recordOf(value: unknown): Payload | null {
  const record = asRecord(value)
  return record === null ? null : { ...record }
}

/**
 * 官方默认值是 `implicit` + `30m`；请求没给时 Response 对象仍必须带一个完整
 * 的选项对象（`mode` / `ttl` 在响应类型里都非空）。
 */
function promptCacheOptionsOf(value: unknown): Payload {
  const record = asRecord(value)
  const options: Payload = {
    mode: record?.mode === 'explicit' ? 'explicit' : 'implicit',
    ttl: record?.ttl === '12h' ? '12h' : '30m',
  }
  if (typeof record?.comparison_response_id === 'string') {
    options.comparison_response_id = record.comparison_response_id
  } else if (record?.comparison_response_id === null) {
    options.comparison_response_id = null
  }
  return options
}

/**
 * 工具回显：把送上上游的 chat 工具清单译回 Responses 形状。
 *
 * 客户端声明的自由文本（custom）工具在 chat 侧长得跟 function 一样（多了个
 * `FREEFORM_INPUT_PARAMETERS`），回显时必须还给 `custom`，否则客户端对不上自己发过什么。
 */
function toolsOf(chat: Payload | null, freeformTools: readonly string[] | undefined): Payload[] {
  const declared = chat !== null && Array.isArray(chat.tools) ? chat.tools : []
  const out: Payload[] = []
  for (const raw of declared) {
    const tool = asRecord(raw)
    if (!tool) continue
    const fn = asRecord(tool.function) ?? {}
    const name = stringOf(fn.name)
    if (name === '') continue
    if (freeformTools !== undefined && freeformTools.includes(name)) {
      out.push({ type: 'custom', name })
      continue
    }
    const entry: Payload = { type: 'function', name }
    const description = stringOf(fn.description)
    if (description !== '') entry.description = description
    const parameters = asRecord(fn.parameters)
    if (parameters !== null) entry.parameters = parameters
    out.push(entry)
  }
  return out
}

export interface ResponsesEchoOptions {
  /** 客户端 POST /v1/responses 的原始请求体 */
  request: unknown
  /** 实际送给上游的 chat 请求体；缺席时退回到客户端诉求 */
  chatRequest?: unknown
  /** 客户端声明为自由文本（custom）的工具名，用于把工具回显成 `type: 'custom'` */
  freeformTools?: readonly string[]
}

/** 构造出向 `response` 对象上的请求回声字段（不含动态的 `completed_at`）。 */
export function responsesEchoOf(options: ResponsesEchoOptions): Payload {
  const source = asRecord(options.request) ?? {}
  const chat = asRecord(options.chatRequest)

  const maxOutputTokens = chat !== null ? numberOrNull(chat.max_tokens) : null

  return {
    instructions: instructionsOf(source.instructions),
    metadata: recordOf(source.metadata),
    // 官方类型非空：不给就是默认 true（chat 侧同样按 true 透传）
    parallel_tool_calls: typeof source.parallel_tool_calls === 'boolean' ? source.parallel_tool_calls : true,
    temperature: numberOrNull(source.temperature),
    top_p: numberOrNull(source.top_p),
    tool_choice: source.tool_choice === undefined ? 'auto' : source.tool_choice,
    tools: toolsOf(chat, options.freeformTools),
    background: false,
    conversation: null,
    previous_response_id: null,
    max_output_tokens: maxOutputTokens !== null ? maxOutputTokens : numberOrNull(source.max_output_tokens),
    prompt_cache_key: stringOf(source.prompt_cache_key) === '' ? null : stringOf(source.prompt_cache_key),
    reasoning: recordOf(source.reasoning),
    text: recordOf(source.text),
    user: stringOf(source.user) === '' ? null : stringOf(source.user),
    max_tool_calls: numberOrNull(source.max_tool_calls),
    // Response.moderation 是审核**结果**（input/output），不是请求里的配置；本代理
    // 不代跑审核模型，恒 null，绝不把请求配置冒充成结果。
    moderation: null,
    // 入向 `prompt` 已明确 400 拒绝（模板库不在网关侧），响应里只能为 null。
    prompt: null,
    prompt_cache_options: promptCacheOptionsOf(source.prompt_cache_options),
    prompt_cache_retention: typeof source.prompt_cache_retention === 'string'
      ? source.prompt_cache_retention
      : null,
    safety_identifier: stringOf(source.safety_identifier) === '' ? null : stringOf(source.safety_identifier),
    service_tier: stringOf(source.service_tier) === '' ? null : stringOf(source.service_tier),
    top_logprobs: numberOrNull(source.top_logprobs),
    truncation: source.truncation === 'auto' || source.truncation === 'disabled'
      ? source.truncation
      : null,
  }
}
