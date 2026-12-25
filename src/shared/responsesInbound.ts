/**
 * 入向 responses 翻译层：客户端说 OpenAI Responses API（`/v1/responses`），本应用说 chat。
 *
 * 方向与 `responsesWire.ts` 相反（那份是「本应用 → 只会 responses 的供应商」），做法与
 * `anthropicWire.ts` 相同：把客户端请求翻成 chat 请求体，回来再把 chat 响应翻回去，
 * 中间那条链（路由、换家、配额、日志）只有一份实现。
 *
 * 五条纪律（前四条与出向那四条同源，第五条是入向特有的）：
 *
 * 1. **`usage` 上游没报就是 `null`**，不补 0 —— 补 0 等于申报「这次没消耗」。
 * 2. **流里恰好一个结尾**：`response.completed` / `response.incomplete` / `response.failed`
 *    三选一。Responses 没有 `[DONE]`，客户端只认结尾事件。
 * 3. **失败不是正文**：上游错误帧翻成 `response.failed`（带 `error`），绝不写成 assistant 文本。
 * 4. **`refusal` 不进 `output_text`**：它是拒绝语，形状上就是另一种 content part。
 * 5. **做不到的语义点名拒绝**：本代理不保存 response，所以 `previous_response_id`、
 *    `background: true`、`input` 里的 `item_reference` 一律 400（见
 *    `responsesUnsupportedParams`）。静默接受会让客户端以为后面还取得回来。
 */

import { safeClientToolArguments } from './clientToolArguments.ts'
import { looksLikeTruncatedToolArguments } from './truncatedToolArguments.ts'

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

function utf8Bytes(token: string): number[] {
  return Array.from(new TextEncoder().encode(token))
}

function bytesOfToken(token: string, declared: unknown): number[] {
  return Array.isArray(declared) && declared.every(value => typeof value === 'number')
    ? declared as number[]
    : utf8Bytes(token)
}

/** chat 的 `logprobs.content` → Responses 输出内容上的 `ResponseOutputText.Logprob`。 */
function contentLogprobsOf(raw: unknown): Payload[] {
  const content = Array.isArray(raw) ? raw : asRecord(raw)?.content
  if (!Array.isArray(content)) return []
  const result: Payload[] = []
  for (const rawEntry of content) {
    const entry = asRecord(rawEntry)
    if (!entry || typeof entry.token !== 'string') continue
    const logprob = numberOrNull(entry.logprob)
    if (logprob === null) continue
    const token = entry.token
    const top: Payload[] = []
    for (const rawTop of Array.isArray(entry.top_logprobs) ? entry.top_logprobs : []) {
      const candidate = asRecord(rawTop)
      if (!candidate || typeof candidate.token !== 'string') continue
      const candidateLogprob = numberOrNull(candidate.logprob)
      if (candidateLogprob === null) continue
      top.push({
        token: candidate.token,
        bytes: bytesOfToken(candidate.token, candidate.bytes),
        logprob: candidateLogprob,
      })
    }
    result.push({
      token,
      bytes: bytesOfToken(token, entry.bytes),
      logprob,
      top_logprobs: top,
    })
  }
  return result
}

/** 流式 `output_text.delta/done` 上的精简 logprob 形状（无 `bytes`，top 项字段可缺省）。 */
function streamLogprobsOf(raw: unknown): Payload[] {
  const content = Array.isArray(raw) ? raw : asRecord(raw)?.content
  if (!Array.isArray(content)) return []
  const result: Payload[] = []
  for (const rawEntry of content) {
    const entry = asRecord(rawEntry)
    if (!entry || typeof entry.token !== 'string') continue
    const logprob = numberOrNull(entry.logprob)
    if (logprob === null) continue
    const top: Payload[] = []
    for (const rawTop of Array.isArray(entry.top_logprobs) ? entry.top_logprobs : []) {
      const candidate = asRecord(rawTop)
      if (!candidate) continue
      const candidateLogprob = numberOrNull(candidate.logprob)
      if (candidateLogprob === null && typeof candidate.token !== 'string') continue
      top.push({
        ...(typeof candidate.token === 'string' ? { token: candidate.token } : {}),
        ...(candidateLogprob !== null ? { logprob: candidateLogprob } : {}),
      })
    }
    result.push({
      token: entry.token,
      logprob,
      ...(top.length > 0 ? { top_logprobs: top } : {}),
    })
  }
  return result
}

/** responses 的文本分片：`input_text` / `output_text` / `text` 三种叫法都见过。 */
function textOfParts(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      const record = asRecord(part)
      if (!record) return ''
      const type = stringOf(record.type)
      if (type === 'input_text' || type === 'output_text' || type === 'text' || type === '') {
        return stringOf(record.text)
      }
      return ''
    })
    .join('')
}

/**
 * `input_image` 项 → chat 的 `image_url` 片段。
 *
 * 用户消息与**工具结果**共用这一处：`view_image` 这类工具返回的就是一整段
 * `data:image/png;base64,…`，只取文本会让工具结果变成空串（见 {@link toolContentOf}）。
 */
function imagePartsOf(content: unknown): Payload[] {
  const parts: Payload[] = []
  for (const rawPart of Array.isArray(content) ? content : []) {
    const record = asRecord(rawPart)
    if (!record || stringOf(record.type) !== 'input_image') continue
    const url = typeof record.image_url === 'string'
      ? record.image_url
      : stringOf(asRecord(record.image_url)?.url)
    if (url !== '') parts.push({ type: 'image_url', image_url: { url } })
  }
  return parts
}

/**
 * 工具结果的内容：只有文本时仍是字符串（老上游对数组形态兼容性参差），
 * 带图片时用 chat 的 content 数组。
 *
 * 2026-11-18 现网：Codex 的 `view_image` 返回 `[{type:'input_image'}]`，旧实现
 * 只取文本 ⇒ tool 消息 content 为空 ⇒ 模型把「结果为空」读成「调用没生效」，
 * 6 秒内对同一个文件重复调用，一次会话 48 张截图全部落在空结果上（用户读到的
 * 就是「反复啰嗦、推进不动」）。丢弃图像不属于「省略」，是把工具的语义擦掉了。
 */
function toolContentOf(output: unknown): string | Payload[] {
  const images = imagePartsOf(output)
  if (images.length === 0) return textOfParts(output)
  const text = textOfParts(output)
  return text === '' ? images : [{ type: 'text', text }, ...images]
}

/**
 * Responses 的 reasoning 项 → 可回灌的思考文本。
 *
 * 优先 `content[].reasoning_text`，其次 `summary[].summary_text`；两者都没有时
 * 返回空串（加密内容 `encrypted_content` 无法还原，不伪造）。
 */
function reasoningTextOf(item: Payload): string {
  const fromContent = (Array.isArray(item.content) ? item.content : [])
    .map(part => {
      const record = asRecord(part)
      if (!record) return ''
      const type = stringOf(record.type)
      return type === 'reasoning_text' || type === 'text' || type === 'summary_text'
        ? stringOf(record.text)
        : ''
    })
    .join('')
  if (fromContent !== '') return fromContent
  return (Array.isArray(item.summary) ? item.summary : [])
    .map(part => {
      const record = asRecord(part)
      return record ? stringOf(record.text) : ''
    })
    .join('')
}

/**
 * 自由文本（custom / freeform）工具在 chat 侧的替身参数：一个必填字符串 `input`。
 *
 * chat 的 `tools[].function.parameters` 是唯一能表达参数契约的位置，而 freeform 工具
 * 的契约就是「一段原文」。没有它，上游模型只能从 description 猜形状 —— 实测同一轮
 * 会话里前两次 `apply_patch` 猜对了 `{"input":"*** Begin Patch…"}`，后四次直接交回
 * `arguments: {}`（补丁内容整个没了，模型却以为自己写了）。
 *
 * GATEWAY-TEXT: freeform-input-schema — 这是网关**唯一**仍写进请求的自造结构。
 * 它只声明形状（一个必填字符串），不带任何自造说明句：`required` + `type` 已经
 * 把契约说完，再写一句 "Raw text payload, not JSON." 就是替客户端解释它自己的工具。
 */
const FREEFORM_INPUT_PARAMETERS = {
  type: 'object',
  properties: { input: { type: 'string' } },
  required: ['input'],
  additionalProperties: false,
} as const

/**
 * 客户端声明的自由文本工具名。判据是「不是 function、又没有 JSON schema」：
 * `type:'custom'` / `type:'freeform'` / 带 `format` 的算 freeform；带 `parameters`
 * 或 `input_schema` 的一律按函数走（那是客户端自己给的契约，不替它改）。
 */
export function freeformToolNamesOf(body: unknown): string[] {
  const source = asRecord(body) ?? {}
  const tools = Array.isArray(source.tools) ? source.tools : []
  const names: string[] = []
  for (const raw of tools) {
    const record = asRecord(raw)
    if (!record) continue
    const name = stringOf(record.name)
    if (name === '') continue
    if (asRecord(record.parameters) || asRecord(record.input_schema)) continue
    const type = stringOf(record.type)
    if (type === 'custom' || type === 'freeform' || asRecord(record.format)) names.push(name)
  }
  return names
}

/**
 * 客户端声明了、但 chat 协议表达不了的条目。
 *
 * 只剩一类：**没有名字**的托管工具（`type:'web_search'` 这类）。它们一条都不发，
 * 入向转换必须把这件事说出来（`/v1/responses` 写成 `X-ModelPort-Tools-Dropped`），
 * 否则「模型怎么从来不用联网搜索」在链路上无迹可查。
 *
 * `type:'namespace'` 分组**不再算丢弃**：它的子工具会被展开成可调用条目
 * （见 `namespaceChildrenOf`），展开数与原名一并上报。
 */
export interface UndeliverableToolDeclaration {
  /** 客户端给的托管类型名（`web_search` 等）；无名 function 报 `unnamed`。 */
  kind: string
  /** 工具名；无名条目为空串。 */
  name: string
}

/**
 * 取一个工具条目**任意形状**下的名字。
 *
 * responses 把 `name` 抬在 tool 自身，chat 形状则嵌在 `function.name` 里。只看
 * 顶层会把「本来能送出去的 chat 形状 function」误报成无名丢弃（2026-11-20 实测：
 * `X-ModelPort-Tools-Dropped: function`）。
 */
export function toolNameOf(raw: unknown): string {
  const record = asRecord(raw)
  if (!record) return ''
  const top = stringOf(record.name)
  if (top !== '') return top
  return stringOf(asRecord(record.function)?.name)
}

export function undeliverableToolDeclarations(body: unknown): UndeliverableToolDeclaration[] {
  const source = asRecord(body) ?? {}
  const tools = Array.isArray(source.tools) ? source.tools : []
  const dropped: UndeliverableToolDeclaration[] = []
  for (const raw of tools) {
    const record = asRecord(raw)
    if (!record) continue
    const type = stringOf(record.type)
    // namespace 会被展开发送，不算丢弃。
    if (type === 'namespace') continue
    if (toolNameOf(record) === '') dropped.push({ kind: type === '' ? 'unnamed' : type, name: '' })
  }
  return dropped
}

/** namespace 分组里可以展开成独立工具的子条目。 */
export interface NamespaceChild {
  /** 分组名（`codex_app`），用于拼调用名与留痕。 */
  namespace: string
  /** 子工具名（`list_projects`）。 */
  name: string
  description: string
  parameters: Record<string, unknown> | undefined
}

/**
 * 把 `type:'namespace'` 分组的子工具摊平。
 *
 * Codex 0.169 的 `codex_app` 里挂着 22 个子工具（worktree / 项目 / 线程管理），
 * `multi_agent_v1` 同理。整组丢弃会让这些能力在链路上彻底消失：模型连「有这个
 * 工具」都不知道，于是自己发明调用语法（实测 `unsupported call: mcp__codex_app`
 * 19 次，以及后来的 DSML 文本）。
 *
 * 调用名按客户端路由的写法拼：`mcp__<namespace>__<child>`。客户端 `tools/router.rs`
 * 对 MCP 工具同时接受 `__`/`_` 两种分隔与 `codex_app`/`codex_apps` 两种前缀，
 * 所以这个形状是它认得的那一种。
 */
export function namespaceChildrenOf(body: unknown): NamespaceChild[] {
  const source = asRecord(body) ?? {}
  const tools = Array.isArray(source.tools) ? source.tools : []
  const children: NamespaceChild[] = []
  for (const raw of tools) {
    const record = asRecord(raw)
    if (!record || stringOf(record.type) !== 'namespace') continue
    const namespace = stringOf(record.name)
    if (namespace === '') continue
    const nested = Array.isArray(record.tools) ? record.tools : []
    for (const entry of nested) {
      const child = asRecord(entry)
      if (!child) continue
      const name = toolNameOf(child)
      if (name === '') continue
      const parameters = asRecord(child.parameters) ?? asRecord(child.input_schema)
      children.push({
        namespace,
        name,
        description: stringOf(child.description),
        parameters: parameters ?? undefined,
      })
    }
  }
  return children
}

/**
 * 分组子工具的对外调用名。
 *
 * 客户端有两种声明形态，**两种都不能再拼前缀**：
 * - 子工具是裸名（`read_thread`）⇒ 拼成 `mcp__<ns>__read_thread`；
 * - 子工具已经写成完整三段（`mcp__codex_app__read_thread`）⇒ 原样使用。
 *
 * 2026-11-20 现网实测（Codex 0.169.0-alpha.11.1）：第二种形态被拼成了
 * `mcp__codex_app__mcp__codex_app__read_thread`，模型准确复现了这个名字，
 * 客户端回 `unsupported call: mcp__mcp__codex_app__read_thread`（4 次）。
 */
export function namespacedToolName(namespace: string, child: string): string {
  if (child.startsWith('mcp__')) return child
  return `mcp__${namespace}__${child}`
}

/** chat 侧 `{"input":"…"}` 替身 → responses 侧的原始文本 `input`。 */
function freeformInputOf(rawArguments: string): string {
  // 截断的 JSON 外壳先判掉：下面的兜底会把 `{"input":"Begin Patch…` 整串当补丁原文
  // 交出去，客户端执行的就是半个补丁。空 input 会让它立刻失败，那才是可解释的结果。
  if (looksLikeTruncatedToolArguments(rawArguments)) return ''
  try {
    const record = asRecord(JSON.parse(rawArguments) as unknown)
    if (record && typeof record.input === 'string') return record.input
  } catch {
    // 上游把补丁当纯文本发回来（没有 JSON 外壳）：原文就是 input，不加工。
  }
  return rawArguments
}

export interface ResponsesToChatOptions {
  /** 交给 chat 那条链的模型名（名字怎么解析由调用方决定，这里只负责搬过去）。 */
  model: string
  stream: boolean
}

/**
 * 客户端自己追加的上下文块（Codex 的 goal 驱动是 `<codex_internal_context …>`）。
 *
 * 这类块每一步都重新追加一份，除 `Tokens used: N` 之外逐字相同。它在历史里堆成
 * 几十份近重复的「继续做 X」指令，模型看到的是一轮一轮「再读一遍目标 → 再说一遍
 * 我要执行 → 再说一遍现在调用 → 收尾」，长会话里最后退化成整段复读并提前收工。
 * 只折叠**重复的注入块**：用户真的重复说了两遍的话一个字都不动。
 */
const CLIENT_INJECTION_MARKER = '<codex_internal_context'

function isClientInjection(message: Payload): boolean {
  if (message.role !== 'user') return false
  const content = message.content
  return typeof content === 'string' && content.trimStart().startsWith(CLIENT_INJECTION_MARKER)
}

/** 归一化掉每轮都会变的计数（`Tokens used: 165722`）与空白，剩下的才是「同一段话」。 */
function injectionFingerprint(content: string): string {
  return content.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()
}

/**
 * 把 goal 块里逐轮递增的 `Tokens used: N` 归一成 `Tokens used: #`，其余字节原样保留。
 *
 * 真实 goal 块对拍（1344 份）确认这一行是唯一逐轮变化的文本。上游按前缀缓存，
 * 只折叠不归一的话请求体字节仍每轮变，缓存照样整段失效。只匹配这一个键，
 * 避免把 Objective 里的版本号之类的数字也改掉；已经是 `#` 时原样返回（幂等）。
 */
function stabilizeClientInjection(content: string): string {
  return content.replace(/(Tokens used:\s*)\d+/g, '$1#')
}

function hasToolCalls(message: Payload): boolean {
  return Array.isArray(message.tool_calls) && message.tool_calls.length > 0
}

function textOf(message: Payload): string | null {
  return typeof message.content === 'string' ? message.content : null
}

/**
 * 同一个指纹的注入块只留**最新**一份，并把逐轮变化的 `Tokens used: N` 归一成 `#`
 * ——字节稳定是上游前缀缓存命中的前提。
 *
 * 删掉旧块之后，两侧的 assistant 会相邻。多数上游容忍同角色相邻，但严格上游会拒，
 * 所以把它们并成一条（文本与 `reasoning_content` 都保留，不丢模型说过的话）。
 * 带 `tool_calls` 的 assistant 永不合并 —— 那会破坏「结果紧跟调用」。
 */
export function collapseRepeatedClientInjections(messages: Payload[]): Payload[] {
  const first = new Map<string, number>()
  const latest = new Map<string, Payload>()
  messages.forEach((message, index) => {
    if (!isClientInjection(message)) return
    const key = injectionFingerprint(message.content as string)
    if (!first.has(key)) first.set(key, index)
    latest.set(key, message)
  })
  // 同组只留**组内第一条的位置**，文本用组内最新那份并把计数归一（目标最新、字节稳定）。
  // 留最新那条的位置会把 user 排到它后面的 assistant 之后，序列开头可能变成
  // assistant —— 严格上游当场 400。
  const replacement = new Map<number, Payload>()
  const drop = new Set<number>()
  messages.forEach((message, index) => {
    if (!isClientInjection(message)) return
    const key = injectionFingerprint(message.content as string)
    const anchor = first.get(key)
    if (anchor === undefined) return
    if (anchor !== index) {
      drop.add(index)
      return
    }
    const newest = latest.get(key) ?? message
    const original = newest.content as string
    const stabilized = stabilizeClientInjection(original)
    replacement.set(index, stabilized === original ? newest : { ...newest, content: stabilized })
  })
  // 单份注入也要归一：它每轮同样会带着新的 Tokens used 断掉缓存前缀。
  if (drop.size === 0 && replacement.size === 0) return messages

  const kept: Payload[] = []
  messages.forEach((raw, index) => {
    if (drop.has(index)) return
    const message = replacement.get(index) ?? raw
    const previous = kept[kept.length - 1]
    if (
      previous !== undefined
      && previous.role === 'assistant'
      && message.role === 'assistant'
      && !hasToolCalls(previous)
      && !hasToolCalls(message)
    ) {
      // `content: null` 的 assistant（只有 reasoning）也要能被并掉：删掉注入后它
      // 会与下一条 assistant 相邻，而 `content:null` 的单独一条会被上游当成空回复。
      const join = (left: string, right: string): string =>
        left === '' ? right : right === '' ? left : `${left}\n\n${right}`
      const content = join(textOf(previous) ?? '', textOf(message) ?? '')
      const reasoning = join(
        typeof previous.reasoning_content === 'string' ? previous.reasoning_content : '',
        typeof message.reasoning_content === 'string' ? message.reasoning_content : '',
      )
      kept[kept.length - 1] = {
        ...previous,
        content: content === '' ? null : content,
        ...(reasoning !== '' ? { reasoning_content: reasoning } : {}),
      }
      return
    }
    kept.push(message)
  })
  return kept
}

/**
 * responses 请求 → chat 请求体。
 *
 * `instructions` 落回 chat 的 system 消息（出向那一半反过来把它抬到顶层）；
 * `input` 里的 `function_call` 投影成 assistant 的 `tool_calls`，`function_call_output`
 * 投影成 `tool` 消息，且**顺序保持** —— 工具结果一旦与产生它的调用分离，上游会当成
 * 「没有对应调用的工具结果」直接拒。
 */
export function responsesToChatRequest(body: unknown, options: ResponsesToChatOptions): Payload {
  const source = asRecord(body) ?? {}
  const messages: Payload[] = []

  const instructions = instructionsText(source.instructions)
  if (instructions.trim() !== '') messages.push({ role: 'system', content: instructions })

  const input = source.input
  if (typeof input === 'string') {
    if (input !== '') messages.push({ role: 'user', content: input })
  } else if (Array.isArray(input)) {
    // Responses 把思考单独作为 `reasoning` 项；chat 侧的等价位置是紧随其后的
    // assistant 消息上的 `reasoning_content`。先攒着，遇到 assistant 调用/消息再挂上。
    let pendingReasoning = ''
    const flushReasoning = (): void => {
      if (pendingReasoning === '') return
      messages.push({ role: 'assistant', content: null, reasoning_content: pendingReasoning })
      pendingReasoning = ''
    }

    /**
     * 最近一批**还没有结果**的 assistant(tool_calls) 在 `messages` 里的下标。
     *
     * Responses 的 `input` 是一次调用一个 `function_call` item，而 chat（以及
     * Anthropic 形状的上游）要求同批并行调用落在**同一条** assistant 上，随后紧跟
     * 它们的 tool 结果。逐 item 各落一条 assistant 会产出
     * `assistant(A) / assistant(B) / tool(A) / tool(B)`，严格上游把 A 的结果判成
     * 「不紧跟它的调用」并 400 —— MiniMax 实测 `invalid params, tool call result
     * does not follow tool call (2013)`，整轮会话当场报废（2026-11-12 现网）。
     */
    let openCallBatch: number | undefined
    /**
     * 落在「调用」与「结果」之间的思考项**挂回那条 assistant**，绝不独立成一条 ——
     * 插一条新的会把「结果紧跟调用」拆断（同一条 2013）。上一条不是 assistant 时
     * 没有可挂的轮次，丢掉比造一条错位消息安全（它不影响下一轮的调用/结果配对）。
     */
    const absorbReasoningIntoLastAssistant = (): void => {
      if (pendingReasoning === '') return
      const index = messages.length - 1
      const last = messages[index]
      if (last !== undefined && last.role === 'assistant') {
        const existing = typeof last.reasoning_content === 'string' ? last.reasoning_content : ''
        messages[index] = { ...last, reasoning_content: existing + pendingReasoning }
      }
      pendingReasoning = ''
    }
    const pushToolCall = (call: Payload): void => {
      if (openCallBatch === undefined) {
        messages.push({
          role: 'assistant',
          // 只有调用时 content 必须是 null：给 '' 会让部分上游把这条算成空回复。
          content: null,
          ...(pendingReasoning !== '' ? { reasoning_content: pendingReasoning } : {}),
          tool_calls: [call],
        })
        openCallBatch = messages.length - 1
      } else {
        absorbReasoningIntoLastAssistant()
        const batch = messages[openCallBatch]
        const calls = Array.isArray(batch?.tool_calls) ? batch.tool_calls as Payload[] : []
        messages[openCallBatch] = { ...batch, tool_calls: [...calls, call] }
      }
      pendingReasoning = ''
    }

    for (const raw of input) {
      const item = asRecord(raw)
      if (!item) continue
      const type = stringOf(item.type)

      if (type === 'reasoning') {
        pendingReasoning += reasoningTextOf(item)
        continue
      }

      if (type === 'function_call') {
        pushToolCall({
          id: stringOf(item.call_id),
          type: 'function',
          function: {
            name: stringOf(item.name),
            arguments: typeof item.arguments === 'string' ? item.arguments : '{}',
          },
        })
        continue
      }

      if (type === 'function_call_output') {
        // 这一批调用已经有结果了：后面的调用项不许再并进那条 assistant。
        openCallBatch = undefined
        absorbReasoningIntoLastAssistant()
        messages.push({
          role: 'tool',
          tool_call_id: stringOf(item.call_id),
          content: toolContentOf(item.output),
        })
        continue
      }

      // 自由文本工具（Codex 的 `apply_patch` 就是 `type:'custom'`）的调用项/结果项是
      // `custom_tool_call` / `custom_tool_call_output`，参数在 `input` 里是**原始文本**
      // 而不是 JSON 对象。不认这一对，客户端历史里的补丁就整条消失（2026-11-03 实测：
      // 一段会话连续 4 轮的请求体里都查不到 `Begin Patch`），模型看不到自己已经试过写盘，
      // 只能一轮一轮重新宣布「我现在直接落盘」——用户读到的就是「总说完成，文件没变」。
      if (type === 'custom_tool_call') {
        pushToolCall({
          id: stringOf(item.call_id),
          type: 'function',
          function: {
            name: stringOf(item.name),
            arguments: JSON.stringify({ input: typeof item.input === 'string' ? item.input : '' }),
          },
        })
        continue
      }

      if (type === 'custom_tool_call_output') {
        openCallBatch = undefined
        absorbReasoningIntoLastAssistant()
        messages.push({
          role: 'tool',
          tool_call_id: stringOf(item.call_id),
          content: toolContentOf(item.output),
        })
        continue
      }

      // `item_reference` 需要 response 存储，那种请求在上面就被拒了，不会走到这里。

      const role = stringOf(item.role)
      const normalizedRole =
        role === 'assistant' ? 'assistant'
          : role === 'system' || role === 'developer' ? 'system'
            : 'user'
      const content = item.content
      const text = textOfParts(content)

      if (normalizedRole === 'system') {
        openCallBatch = undefined
        flushReasoning()
        if (text.trim() !== '') messages.push({ role: 'system', content: text })
        continue
      }

      const imageParts = imagePartsOf(content)

      if (text === '' && imageParts.length === 0) {
        flushReasoning()
        continue
      }
      if (normalizedRole !== 'assistant') flushReasoning()
      // 任何非调用正文都关上当前这一批：紧随其后的调用不能并进隔了一条消息的
      // assistant（那会让结果与调用之间夹着正文）。
      openCallBatch = undefined
      messages.push({
        role: normalizedRole,
        // 单段纯文本用字符串：老上游对数组形态的兼容性参差，有图片才必须用数组。
        content: imageParts.length > 0 ? [{ type: 'text', text }, ...imageParts] : text,
        ...(normalizedRole === 'assistant' && pendingReasoning !== ''
          ? { reasoning_content: pendingReasoning }
          : {}),
      })
      if (normalizedRole === 'assistant') pendingReasoning = ''
    }
    flushReasoning()
  }

  const request: Payload = { model: options.model, messages: collapseRepeatedClientInjections(messages) }
  if (options.stream) {
    request.stream = true
    // 流式必须主动要 usage：OpenAI 形状的上游默认不发最后一个 usage 块，不要就拿不到数。
    // 内建供应商会在 `parameterPolicy` 里把这格剥掉（它们不支持），那是既有裁定。
    request.stream_options = { include_usage: true }
  }

  if (typeof source.temperature === 'number') request.temperature = source.temperature
  if (typeof source.top_p === 'number') request.top_p = source.top_p
  const maxOutput = numberOrNull(source.max_output_tokens)
  if (maxOutput !== null) request.max_tokens = maxOutput
  const user = stringOf(source.user)
  if (user !== '') request.user = user
  // `prompt_cache_key` 两边同名，且**只有上游能用**：本代理不缓存任何东西，丢掉等于
  // 让客户端的 prompt caching 整段命中率归零，而它自己看不出为什么变慢。
  const cacheKey = stringOf(source.prompt_cache_key)
  if (cacheKey !== '') request.prompt_cache_key = cacheKey
  if (typeof source.parallel_tool_calls === 'boolean') request.parallel_tool_calls = source.parallel_tool_calls
  const stop = source.stop
  if (Array.isArray(stop) && stop.length > 0) request.stop = stop

  if (source.metadata !== undefined) request.metadata = source.metadata
  if (typeof source.store === 'boolean' || source.store === null) request.store = source.store
  const serviceTier = stringOf(source.service_tier)
  if (serviceTier !== '') request.service_tier = serviceTier
  const safetyIdentifier = stringOf(source.safety_identifier)
  if (safetyIdentifier !== '') request.safety_identifier = safetyIdentifier
  const maxToolCalls = numberOrNull(source.max_tool_calls)
  if (maxToolCalls !== null) request.max_tool_calls = maxToolCalls
  if (source.moderation !== undefined && source.moderation !== null) request.moderation = source.moderation
  const promptCacheRetention = stringOf(source.prompt_cache_retention)
  if (promptCacheRetention !== '') request.prompt_cache_retention = promptCacheRetention
  if (source.prompt_cache_options !== undefined && source.prompt_cache_options !== null) {
    request.prompt_cache_options = source.prompt_cache_options
  }
  if (source.truncation === 'auto' || source.truncation === 'disabled') {
    request.truncation = source.truncation
    if (source.truncation === 'disabled') request.disableContextTrimming = true
  }
  if (Array.isArray(source.include)) {
    const include = source.include.filter((entry): entry is string => typeof entry === 'string')
    if (include.length > 0) request.include = include
    if (include.includes('message.output_text.logprobs')) request.logprobs = true
  }
  const topLogprobs = numberOrNull(source.top_logprobs)
  if (topLogprobs !== null) {
    request.logprobs = true
    request.top_logprobs = topLogprobs
  }

  const tools = Array.isArray(source.tools) ? source.tools : []
  if (tools.length > 0) {
    const freeform = new Set(freeformToolNamesOf(source))
    // `type:'namespace'` 是客户端的分组声明（Codex 的 `codex_app` / `multi_agent_v1`）。
    // chat 协议没有分组这一层，但**必须把子工具展开送出去**：整组丢弃会让这 20 多个
    // 能力（worktree / 项目 / 线程管理）在链路上彻底消失，模型连「有这个工具」都不
    // 知道，于是自己发明调用语法（2026-11-18 实测 `unsupported call: mcp__codex_app`
    // 19 次；后来退化成把 DSML 标记写进正文）。
    // 展开名用 `mcp__<namespace>__<child>`：客户端 `tools/router.rs` 对 MCP 工具同时
    // 接受 `__`/`_` 分隔与 `app`/`apps` 前缀，这个形状是它认的。
    // 无名字段（`type:'web_search'` 这类托管工具）仍不发：chat 侧只剩空名，必被
    // `sanitizeChatToolDefinitions` 删掉，`undeliverableToolDeclarations` 负责报出来。
    const mapped = tools.flatMap(tool => {
      const record = asRecord(tool) ?? {}
      if (stringOf(record.type) === 'namespace') {
        const namespace = stringOf(record.name)
        if (namespace === '') return []
        return namespaceChildrenOf(source)
          .filter(child => child.namespace === namespace)
          .map(child => ({
            type: 'function',
            function: {
              name: namespacedToolName(child.namespace, child.name),
              ...(child.description !== '' ? { description: child.description } : {}),
              parameters: child.parameters ?? { type: 'object', properties: {} },
            },
          }))
      }
      const name = stringOf(record.name)
      if (name === '') return []
      // responses 把 function 的字段抬在 tool 自身，chat 要求嵌进 `function`。
      const parameters = asRecord(record.parameters)
        ?? asRecord(record.input_schema)
        ?? (freeform.has(name) ? FREEFORM_INPUT_PARAMETERS : undefined)
      return [{
        type: 'function',
        function: {
          name,
          ...(stringOf(record.description) !== '' ? { description: stringOf(record.description) } : {}),
          ...(parameters ? { parameters } : {}),
        },
      }]
    })
    if (mapped.length > 0) request.tools = mapped
  }

  const toolChoice = responsesToolChoiceToChat(source.tool_choice)
  // 声明过工具、但一条都没送出去时 `tool_choice` 没有指涉对象；带着它等于让上游对一个
  // 空工具集决定「auto 还是必调」，那是自找的 400。客户端压根没声明工具的请求原样放行。
  const toolsAllDropped = tools.length > 0 && request.tools === undefined
  if (toolChoice !== undefined && !toolsAllDropped) request.tool_choice = toolChoice

  const responseFormat = responsesTextToResponseFormat(source.text)
  if (responseFormat !== undefined) request.response_format = responseFormat
  const verbosity = stringOf(asRecord(source.text)?.verbosity)
  if (verbosity === 'low' || verbosity === 'medium' || verbosity === 'high') request.verbosity = verbosity

  // `reasoning.effort` 在 chat 侧叫 `reasoning_effort`；`'auto'` 没有对应值，丢掉
  // 而不是猜一个档位 —— 猜了就等于替客户端决定推理深度。
  const effort = stringOf(asRecord(source.reasoning)?.effort)
  if (effort !== '' && effort !== 'auto') request.reasoning_effort = effort

  return request
}

/**
 * 客户端点名了本代理**结构上做不到**的参数。
 *
 * 只收这三类：它们都要求「网关记得上一次」，而这里没有任何 response 存储。其余
 * responses 专有的字段（`truncation`、`metadata`、`include`、`service_tier`）要么是可
 * tolerable 的装饰、要么本就有等价行为，不拒绝 —— 拒了会让每次固定发 `truncation`
 * 的客户端（Codex 就发）永远进不来。
 */
export function responsesUnsupportedParams(body: unknown): string[] {
  const source = asRecord(body) ?? {}
  const unsupported: string[] = []

  if (stringOf(source.previous_response_id).trim() !== '') unsupported.push('previous_response_id')
  // conversation 既可以是 id 字符串，也可以是 `{ id }` 对象；两种都要求网关记得上一次。
  const conversation = source.conversation
  if (conversation !== undefined && conversation !== null && conversation !== '') {
    unsupported.push('conversation')
  }
  if (source.background === true) unsupported.push('background')
  // background_options 只在 background 下有语义，而本代理不做后台任务；单独带上它
  // 也说明客户端在按「异步任务」调用，明确拒绝好过静默降级成同步。
  if (source.background_options !== undefined && source.background_options !== null) {
    unsupported.push('background_options')
  }
  // `prompt` 指向 OpenAI 服务端的模板库（模板 id 或内联模板），本代理不保存也不解析
  // 这些模板；静默忽略会让客户端以为模板已展开、实际送出的是空提示词。
  const prompt = source.prompt
  if (typeof prompt === 'string' ? prompt.trim() !== '' : prompt !== undefined && prompt !== null) {
    unsupported.push('prompt')
  }

  const input = Array.isArray(source.input) ? source.input : []
  if (input.some(raw => asRecord(raw)?.type === 'item_reference')) unsupported.push('input[].item_reference')

  return unsupported
}

/** `input` 有没有给出任何内容（只有 `instructions` 也算 —— 那是合法的「按系统提示生成」用法）。 */
export function responsesHasInput(body: unknown): boolean {
  const source = asRecord(body) ?? {}
  if (instructionsText(source.instructions).trim() !== '') return true

  const input = source.input
  if (typeof input === 'string') return input !== ''
  if (Array.isArray(input)) return input.length > 0
  return false
}

function instructionsText(value: unknown): string {
  return Array.isArray(value) ? textOfParts(value) : stringOf(value)
}

function responsesToolChoiceToChat(value: unknown): Payload | string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  const record = asRecord(value)
  if (!record) return undefined
  const name = stringOf(record.name)
  if (stringOf(record.type) === 'function' && name !== '') {
    return { type: 'function', function: { name } }
  }
  // 其余形态（`allowed_tools` 之类）chat 没有对应物：原样交出去，由上游决定。
  return record
}

function responsesTextToResponseFormat(value: unknown): Payload | undefined {
  const text = asRecord(value)
  if (!text) return undefined
  const format = text.format
  if (typeof format === 'string') return format === 'json_object' ? { type: 'json_object' } : { type: 'text' }

  const record = asRecord(format)
  if (!record) return undefined
  const type = stringOf(record.type)
  if (type === 'json_schema') {
    const schema = asRecord(record.schema)
    return {
      type: 'json_schema',
      json_schema: {
        ...(stringOf(record.name) !== '' ? { name: stringOf(record.name) } : {}),
        ...(schema ? { schema } : {}),
        ...(typeof record.strict === 'boolean' ? { strict: record.strict } : {}),
      },
    }
  }
  if (type === 'json_object') return { type: 'json_object' }
  if (type === 'text') return { type: 'text' }
  return undefined
}

function usageOfChat(usage: unknown): Payload | null {
  const record = asRecord(usage)
  if (!record) return null
  const input = numberOrNull(record.prompt_tokens)
  const output = numberOrNull(record.completion_tokens)
  if (input === null && output === null) return null

  const result: Payload = {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    total_tokens: (input ?? 0) + (output ?? 0),
  }
  const reasoning = numberOrNull(asRecord(record.completion_tokens_details)?.reasoning_tokens)
  if (reasoning !== null) result.output_tokens_details = { reasoning_tokens: reasoning }
  const cached = numberOrNull(asRecord(record.prompt_tokens_details)?.cached_tokens)
  if (cached !== null) result.input_tokens_details = { cached_tokens: cached }
  return result
}

/** chat 的 `finish_reason` → responses 的 `status` + `incomplete_details`。 */
function statusOf(finishReason: string): { status: 'completed' | 'incomplete'; incompleteReason?: string } {
  if (finishReason === 'length') return { status: 'incomplete', incompleteReason: 'max_output_tokens' }
  if (finishReason === 'content_filter') return { status: 'incomplete', incompleteReason: 'content_filter' }
  return { status: 'completed' }
}

export interface ChatToResponsesOptions {
  /** 回显客户端发来的模型名：它按这个名字做上下文预算，换成网关内部名字等于「模型被换了」。 */
  model: string
  /** 本路由的 request id，上游没给 id 时用它兜底。 */
  fallbackId: string
  /** 客户端执行工具的平台；用于校正 exec_command 的 shell/workdir。缺省不校正。 */
  clientPlatform?: string
  /**
   * 本次请求里客户端声明为自由文本的工具名（`freeformToolNamesOf` 的结果）。命中的
   * 调用回 `custom_tool_call` + 原文 `input`，而不是 `function_call` + JSON `arguments`：
   * 客户端按项的 `type` 分派执行器，发错类型它就不执行（实测补丁到了客户端却没落地）。
   */
  freeformTools?: readonly string[]
  /**
   * 出向 `response` 对象上的请求回声字段（`responsesEchoOf` 的结果）。不给就只有
   * 骨架里那 9 个键 —— 客户端读不到的键是 `undefined`，不是默认值。
   */
  echo?: Payload
}

/**
 * chat completion → responses 的 `response` 对象。
 *
 * `output` 里 message 在前、function_call 在后：客户端按 `type` 分派，但把调用排在
 * 正文之前会让「先说一句再调用」的模型看起来像只调用了工具。
 */
export function chatResponseToResponseBody(payload: unknown, options: ChatToResponsesOptions): Payload {
  const source = asRecord(payload) ?? {}
  const choice = asRecord(Array.isArray(source.choices) ? source.choices[0] : null) ?? {}
  const message = asRecord(choice.message) ?? {}
  const createdAt = typeof source.created === 'number' ? source.created : Math.floor(Date.now() / 1000)
  const responseId = responsesIdOf(source.id, options.fallbackId)

  const refusal = stringOf(message.refusal)
  const text = typeof message.content === 'string' ? message.content : textOfParts(message.content)

  const output: Payload[] = []
  if (text !== '' || refusal !== '') {
    const content: Payload[] = []
    if (text !== '') {
      const logprobs = contentLogprobsOf(asRecord(choice.logprobs))
      content.push({
        type: 'output_text',
        text,
        annotations: [],
        ...(logprobs.length > 0 ? { logprobs } : {}),
      })
    }
    if (refusal !== '') content.push({ type: 'refusal', refusal })
    output.push({
      id: `msg_${idTail(responseId, '')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content,
    })
  }

  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  calls.forEach((raw, position) => {
    const call = asRecord(raw)
    if (!call) return
    const fn = asRecord(call.function) ?? {}
    const toolName = stringOf(fn.name)
    // 没有名字的调用客户端无从分派，留着只会变成一条空名字的历史；没有 `call_id`
    // 时按位置造一个稳定 id —— 空串回放给上游就是 `tool_calls[0].id must be a
    // non-empty string` 那条 400。
    if (toolName === '') return
    const rawCallId = stringOf(call.id)
    const callId = rawCallId !== '' ? rawCallId : `call_${idTail(responseId, String(position))}`
    const rawArguments = typeof fn.arguments === 'string' ? fn.arguments : '{}'
    const itemId = `fc_${callId.replace(/^call_/, '')}`
    if (options.freeformTools?.includes(toolName) === true) {
      output.push({
        id: itemId,
        type: 'custom_tool_call',
        status: 'completed',
        call_id: callId,
        name: toolName,
        input: freeformInputOf(rawArguments),
      })
      return
    }
    output.push({
      id: itemId,
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: toolName,
      arguments: safeClientToolArguments(toolName, rawArguments, options.clientPlatform),
    })
  })

  const { status, incompleteReason } = statusOf(stringOf(choice.finish_reason))
  const body: Payload = {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    error: null,
    incomplete_details: incompleteReason ? { reason: incompleteReason } : null,
    model: options.model,
    output,
    usage: usageOfChat(source.usage),
    ...(options.echo ?? {}),
  }
  const actualServiceTier = stringOf(source.service_tier)
  if (actualServiceTier !== '') body.service_tier = actualServiceTier
  // 官方只在 completed 时给 completed_at；incomplete / failed 给了等于宣称「跑完了」
  if (status === 'completed') body.completed_at = Math.floor(Date.now() / 1000)
  return body
}

function responsesIdOf(rawId: unknown, fallbackId: string): string {
  const id = stringOf(rawId)
  if (id === '') return `resp_${fallbackId}`
  return id.startsWith('resp_') ? id : `resp_${id.replace(/^chatcmpl-/, '')}`
}

/** `resp_<tail>` / `msg_<tail>` / `fc_<tail>` 是同一笔请求的三种 id，共用这一段尾巴。 */
function idTail(responseId: string, suffix: string): string {
  const tail = responseId.replace(/^resp_/, '')
  return suffix === '' ? tail : `${tail}_${suffix}`
}

export interface ResponsesStreamTranslator {
  /** 吃一段 chat SSE 文本（可跨块截断），吐出要写给客户端的 responses SSE 文本。 */
  push(chunk: string): string
  /** 上游结束时调用：补齐没发出的骨架与唯一的结尾事件。 */
  end(): string
  /**
   * 传输层异常时调用：只发一条 `response.failed`，**不再补 completed**。
   * 发过失败再发成功结尾，客户端会把这次失败读成一次短回答。
   */
  fail(message: string): string
}

interface OpenItem {
  kind: 'message' | 'function_call' | 'custom_tool_call'
  itemId: string
  outputIndex: number
  partType?: 'output_text' | 'refusal'
  callId?: string
  name?: string
  text: string
  logprobs: Payload[]
}

/**
 * chat SSE 流 → responses SSE 流（有状态）。
 *
 * Responses 的流不是逐帧直译：一个内容项是一条 `output_item.added` → 若干 delta →
 * `output_item.done` 的配对骨架，`output_index` 单调递增，整条流最后必须落在唯一的
 * `response.completed` / `response.incomplete` 上。所以这里得自己记「当前打开的项」。
 */
export function createResponsesStreamTranslator(options: ChatToResponsesOptions): ResponsesStreamTranslator {
  let buffer = ''
  let sequence = 0
  let responseId = `resp_${options.fallbackId}`
  let createdAt = Math.floor(Date.now() / 1000)
  let created = false
  let terminal = false
  let nextOutputIndex = 0
  /**
   * 同时在开的项可以不止一个。上游会把并行工具调用的参数分片**交错**下发
   * （2026-11-12 实测 TRAE：index 1 与 index 2 的 arguments 一片一片交替到达）。
   * 原先只有一个 `open` 槽，每换一次 index 就关掉上一项、再开一个只有 index、
   * 没有 id/name 的「孤儿项」；客户端把那串 `call_id:""` / `name:""` 的
   * function_call 当历史回放，上游下一轮直接 400
   * （`tool_calls[0].id must be a non-empty string`）打死整轮。
   *
   * 消息项与调用项分开记：文本 delta 不该关掉还开着的调用项。
   */
  let openText: OpenItem | null = null
  const openCalls = new Map<number, OpenItem>()
  let finishReason: string | null = null
  const items: Payload[] = []
  let inputTokens: number | null = null
  let outputTokens: number | null = null
  let reasoningTokens: number | null = null
  let cachedTokens: number | null = null
  let serviceTier: string | null = null

  const event = (type: string, payload: Payload): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...payload })}\n\n`

  const usageSnapshot = (): Payload | null => {
    if (inputTokens === null && outputTokens === null) return null
    const usage: Payload = {
      input_tokens: inputTokens ?? 0,
      output_tokens: outputTokens ?? 0,
      total_tokens: (inputTokens ?? 0) + (outputTokens ?? 0),
    }
    if (reasoningTokens !== null) usage.output_tokens_details = { reasoning_tokens: reasoningTokens }
    if (cachedTokens !== null) usage.input_tokens_details = { cached_tokens: cachedTokens }
    return usage
  }

  const snapshot = (status: string, withOutput: boolean): Payload => {
    const body: Payload = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status,
      error: null,
      incomplete_details: null,
      model: options.model,
      output: withOutput ? items : [],
      usage: usageSnapshot(),
      // 请求回声：response.created 里就已经带上，客户端不必等服务端把话说完才知道配置
      ...(options.echo ?? {}),
    }
    if (serviceTier !== null) body.service_tier = serviceTier
    if (status === 'completed') body.completed_at = Math.floor(Date.now() / 1000)
    return body
  }

  const contentOf = (item: OpenItem): Payload =>
    item.partType === 'refusal'
      ? { type: 'refusal', refusal: item.text }
      : {
          type: 'output_text',
          text: item.text,
          annotations: [],
          ...(item.logprobs.length > 0 ? { logprobs: item.logprobs } : {}),
        }

  const doneItemOf = (item: OpenItem): Payload => {
    if (item.kind === 'custom_tool_call') {
      return {
        id: item.itemId,
        type: 'custom_tool_call',
        status: 'completed',
        call_id: item.callId ?? '',
        name: item.name ?? '',
        input: freeformInputOf(item.text),
      }
    }
    if (item.kind === 'function_call') {
      return {
        id: item.itemId,
        type: 'function_call',
        status: 'completed',
        call_id: item.callId ?? '',
        name: item.name ?? '',
        arguments: safeClientToolArguments(item.name ?? '', item.text, options.clientPlatform),
      }
    }
    return {
      id: item.itemId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [contentOf(item)],
    }
  }

  function closeItem(item: OpenItem): string {
    const out: string[] = []

    if (item.kind === 'message') {
      const isText = item.partType !== 'refusal'
 out.push(event(isText ? 'response.output_text.done' : 'response.refusal.done', {
        item_id: item.itemId,
        output_index: item.outputIndex,
        content_index: 0,
        [isText ? 'text' : 'refusal']: item.text,
        ...(isText ? { logprobs: streamLogprobsOf(item.logprobs) } : {}),
      }))
      out.push(event('response.content_part.done', {
        item_id: item.itemId,
        output_index: item.outputIndex,
        content_index: 0,
        part: contentOf(item),
      }))
    } else if (item.kind === 'custom_tool_call') {
      // 自由文本的 input 只在收尾这一条里给全：逐段转 JSON 片段成原文要在流里解
      // 半截 JSON，拼错一个转义就把补丁内容改坏了 —— 宁可少一段增量显示。
      out.push(event('response.custom_tool_call_input.done', {
        item_id: item.itemId,
        output_index: item.outputIndex,
        call_id: item.callId ?? '',
        name: item.name ?? '',
        input: freeformInputOf(item.text),
      }))
    } else {
      out.push(event('response.function_call_arguments.done', {
        item_id: item.itemId,
        output_index: item.outputIndex,
        call_id: item.callId ?? '',
        name: item.name ?? '',
        arguments: safeClientToolArguments(item.name ?? '', item.text, options.clientPlatform),
      }))
    }

    const done = doneItemOf(item)
    out.push(event('response.output_item.done', { output_index: item.outputIndex, item: done }))
    items.push(done)
    return out.join('')
  }

  /** 关掉所有还开着的项，按 output_index 递增 —— 客户端按这个顺序累积 output。 */
  function closeAllItems(): string {
    const all = [...(openText === null ? [] : [openText]), ...openCalls.values()]
      .sort((a, b) => a.outputIndex - b.outputIndex)
    openText = null
    openCalls.clear()
    return all.map(closeItem).join('')
  }

  function openMessage(partType: 'output_text' | 'refusal'): string {
    const itemId = `msg_${idTail(responseId, String(nextOutputIndex))}`
    const outputIndex = nextOutputIndex++
    openText = { kind: 'message', itemId, outputIndex, partType, text: '', logprobs: [] }
    const part: Payload = partType === 'refusal'
      ? { type: 'refusal', refusal: '' }
      : { type: 'output_text', text: '', annotations: [] }
    return event('response.output_item.added', {
      output_index: outputIndex,
      item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    }) + event('response.content_part.added', {
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part,
    })
  }

  /** 本次请求里客户端声明为自由文本的工具：调用项的类型由它决定，不是随便挑的。 */
  const isFreeformTool = (name: string): boolean => options.freeformTools?.includes(name) === true

  function openTool(toolIndex: number, callId: string, name: string): string {
    const itemId = `fc_${callId.replace(/^call_/, '')}`
    const outputIndex = nextOutputIndex++
    if (isFreeformTool(name)) {
      openCalls.set(toolIndex, { kind: 'custom_tool_call', itemId, outputIndex, callId, name, text: '', logprobs: [] })
      return event('response.output_item.added', {
        output_index: outputIndex,
        item: { id: itemId, type: 'custom_tool_call', status: 'in_progress', call_id: callId, name, input: '' },
      })
    }
    openCalls.set(toolIndex, { kind: 'function_call', itemId, outputIndex, callId, name, text: '', logprobs: [] })
    return event('response.output_item.added', {
      output_index: outputIndex,
      item: { id: itemId, type: 'function_call', status: 'in_progress', call_id: callId, name, arguments: '' },
    })
  }

  function useMessagePart(partType: 'output_text' | 'refusal'): string {
    if (openText !== null && openText.partType === partType) return ''
    const closing = openText === null ? '' : closeItem(openText)
    openText = null
    return closing + openMessage(partType)
  }

  /**
   * chat 把一次调用拆成「首个 delta 带 id/name」+「后续只带 arguments 片段」，所以同
   * `index` 的分片必须续在同一个项上。arguments 逐段发：拼完再发会让客户端从
   * 「逐段渲染」退化成「最后一次性出现」。
   */
  /**
   * 已经收到、但**名字还没到**的调用分片（`index` → id + 参数片段）。
   *
   * 有些上游把一次调用拆成「首片只带 id/arguments、次片才带 name」。首片当场丢弃
   * 就是整次调用消失 —— Codex 收不到 `function_call` 会把这一轮判成「说完就结束」，
   * 界面上只剩一句话。攒到 name 到齐再宣布，参数补发。
   */
  const pendingCalls = new Map<number, { callId: string; args: string }>()

  function useTool(toolIndex: number, callId: string, name: string): string {
    if (openCalls.has(toolIndex)) return ''
    // 名字仍未知：此时连项名都没有，宣布出去只会污染下一轮历史，先攒着。
    if (name === '') return ''
    const pending = pendingCalls.get(toolIndex)
    pendingCalls.delete(toolIndex)
    const bufferedId = pending === undefined ? '' : pending.callId
    const resolved = callId !== ''
      ? callId
      : bufferedId !== ''
        ? bufferedId
        : `call_${idTail(responseId, String(toolIndex))}`
    let opened = openTool(toolIndex, resolved, name)
    const buffered = pending === undefined ? '' : pending.args
    const item = openCalls.get(toolIndex)
    if (buffered !== '' && item !== undefined) {
      item.text += buffered
      if (item.kind === 'function_call') {
        opened += event('response.function_call_arguments.delta', {
          item_id: item.itemId,
          output_index: item.outputIndex,
          call_id: item.callId ?? '',
          delta: buffered,
        })
      }
    }
    return opened
  }

  function handleChunk(payload: Payload): string {
    const out: string[] = []

    const rawId = stringOf(payload.id)
    if (rawId !== '') responseId = responsesIdOf(rawId, options.fallbackId)
    if (typeof payload.created === 'number') createdAt = payload.created

    const usage = asRecord(payload.usage)
    if (usage) {
      const input = numberOrNull(usage.prompt_tokens)
      const output = numberOrNull(usage.completion_tokens)
      if (input !== null) inputTokens = input
      if (output !== null) outputTokens = output
      const reasoning = numberOrNull(asRecord(usage.completion_tokens_details)?.reasoning_tokens)
      if (reasoning !== null) reasoningTokens = reasoning
      const cached = numberOrNull(asRecord(usage.prompt_tokens_details)?.cached_tokens)
      if (cached !== null) cachedTokens = cached
    }

    const choice = asRecord(Array.isArray(payload.choices) ? payload.choices[0] : null) ?? {}
    const delta = asRecord(choice.delta) ?? {}
    const actualTier = stringOf(payload.service_tier)
    if (actualTier !== '') serviceTier = actualTier

    const text = typeof delta.content === 'string' ? delta.content : textOfParts(delta.content)
    if (text !== '') {
      out.push(startResponse())
      out.push(useMessagePart('output_text'))
      const item = openText as OpenItem
      const rawLogprobs = asRecord(choice.logprobs) ?? asRecord(delta.logprobs)
      const tokenLogprobs = contentLogprobsOf(rawLogprobs)
      if (tokenLogprobs.length > 0) item.logprobs.push(...tokenLogprobs)
      item.text += text
      out.push(event('response.output_text.delta', {
        item_id: item.itemId,
        output_index: item.outputIndex,
        content_index: 0,
        delta: text,
        logprobs: streamLogprobsOf(rawLogprobs),
      }))
    }

    const refusal = stringOf(delta.refusal)
    if (refusal !== '') {
      out.push(startResponse())
      out.push(useMessagePart('refusal'))
      const item = openText as OpenItem
      item.text += refusal
      out.push(event('response.refusal.delta', {
        item_id: item.itemId,
        output_index: item.outputIndex,
        content_index: 0,
        delta: refusal,
      }))
    }

    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const rawCall of calls) {
      const call = asRecord(rawCall)
      if (!call) continue
      const fn = asRecord(call.function) ?? {}
      const toolIndex = typeof call.index === 'number' ? call.index : 0
      const rawCallId = stringOf(call.id)
      const callName = stringOf(fn.name)
      const args = stringOf(fn.arguments)
      out.push(startResponse())
      out.push(useTool(toolIndex, rawCallId, callName))
      const item = openCalls.get(toolIndex)
      if (item === undefined) {
        // 名字还没到：把 id 与参数片段攒在 index 上，等 name 到齐再宣布。
        const pending = pendingCalls.get(toolIndex) ?? { callId: '', args: '' }
        if (rawCallId !== '') pending.callId = rawCallId
        pending.args += args
        pendingCalls.set(toolIndex, pending)
        continue
      }
      if (args !== '') {
        item.text += args
        // 自由文本项不逐段转发 arguments：那段是半截 JSON（`{"input":"*** Begin…`），
        // 客户端要的是原文 `input`，拼错了就是改坏补丁。收尾的 …input.done 给全量。
        if (item.kind === 'function_call') {
          out.push(event('response.function_call_arguments.delta', {
            item_id: item.itemId,
            output_index: item.outputIndex,
            call_id: item.callId ?? '',
            delta: args,
          }))
        }
      }
    }

    const reason = stringOf(choice.finish_reason)
    if (reason !== '') finishReason = reason

    return out.join('')
  }

  function startResponse(): string {
    if (created) return ''
    created = true
    return event('response.created', { response: snapshot('in_progress', false) })
      + event('response.in_progress', { response: snapshot('in_progress', false) })
  }

  function handlePayloadText(data: string): string {
    // Responses 没有 `[DONE]`：那只是 chat 那侧的流结束记号，不翻译给客户端。
    if (data === '[DONE]') return ''
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return ''
    }
    const record = asRecord(parsed)
    if (!record) return ''

    const error = asRecord(record.error)
    if (error) {
      terminal = true
      const response = snapshot('failed', true)
      response.error = {
        code: stringOf(error.code) || 'api_error',
        message: stringOf(error.message) || 'upstream stream error',
      }
      return event('response.failed', { response })
    }
    return handleChunk(record)
  }

  function finish(): string {
    if (terminal) return ''
    const out: string[] = []
    out.push(startResponse())
    out.push(closeAllItems())

    const { status, incompleteReason } = statusOf(finishReason ?? 'stop')
    const response = snapshot(status, true)
    if (incompleteReason) response.incomplete_details = { reason: incompleteReason }
    out.push(event(status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response }))
    terminal = true
    return out.join('')
  }

  return {
    push(chunk: string): string {
      if (terminal) return ''
      buffer += chunk
      let out = ''
      // SSE 帧以空行分隔；\r\n 与 \n 都见过，统一按换行处理再切空行。
      while (true) {
        const normalized = buffer.replace(/\r\n/g, '\n')
        const boundary = normalized.indexOf('\n\n')
        if (boundary < 0) {
          buffer = normalized
          break
        }
        const frame = normalized.slice(0, boundary)
        buffer = normalized.slice(boundary + 2)
        for (const line of frame.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          out += handlePayloadText(trimmed.slice(5).trim())
        }
      }
      return out
    },

    end(): string {
      return finish()
    },

    fail(message: string): string {
      if (terminal) return ''
      terminal = true
      const response = snapshot('failed', true)
      response.error = { code: 'api_error', message }
      return event('response.failed', { response })
    },
  }
}
