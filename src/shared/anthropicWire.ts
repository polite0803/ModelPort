/**
 * 入向 anthropic 翻译层：客户端说 anthropic（`/v1/messages`），本应用说 chat。
 *
 * 与 `responsesWire.ts` 同一套做法，方向相反：那里是「本应用 → 只会 responses 的
 * 供应商」，这里是「只会 anthropic 的客户端 → 本应用」。两边都不进转发器内部，
 * 只在进出处翻译，所以路由/故障转移/配额/压缩/日志一条都不需要复制。
 *
 * 四条纪律（与项目既有契约一致）：
 *
 * 1. **上游没报 usage 就是 0 之外的可空字段。** anthropic 的 `usage` 是必填对象，
 *    但 `input_tokens`/`output_tokens` 我们只填拿到的数；没拿到就不编。
 * 2. **流里恰好一套骨架。** `message_start` → 若干 `content_block_*` →
 *    `message_delta` → `message_stop`，一条流里只发一次；中途失败改发 `error` 事件。
 * 3. **失败不是正文。** 上游 `{"error": …}` 帧必须翻成 anthropic 的 `error` 事件，
 *    绝不能变成 assistant 文本（客户端会把报错当回答读）。
 * 4. **只搬运能一一对应的字段。** 不同名的（`tool_choice` 三种形态、`stop_sequences`）
 *    显式映射；有 chat 侧对应位置的请求级 `thinking` / `output_config` 翻成
 *    `reasoning_effort`（见 `reasoningEffortOf`）；其余不认识的（`container`、
 *    `mcp_servers`）与翻不出去的子字段**必须进 `dropped` 清单**
 *    （见 `AnthropicToChatResult`）—— 静默丢掉会让客户端把「附件/思考没生效」
 *    当成正常结果读，本仓的既有裁定是「拿不到可以说，不许装成正常」。
 */

import { ANTHROPIC_FAMILY_TIERS, type AnthropicFamilyTier } from './types.ts'
import { hasSafeguardResults, hasSafeguardsField } from './anthropicSafeguards.ts'

type Payload = Record<string, unknown>

function asRecord(value: unknown): Payload | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Payload)
    : null
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** anthropic 的 `content` 既可以是字符串，也可以是块数组；文本块取 `text` 字段。 */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const record = asRecord(block)
      if (!record) return ''
      return typeof record.text === 'string' ? record.text : ''
    })
    .join('')
}

/** `system` 支持字符串或 `[{type:'text', text}]`；块数组里的 `cache_control` 不影响文本。 */
function systemTextOf(system: unknown): string {
  if (typeof system === 'string') return system
  return textOfContent(system)
}

/** `image` 块 → chat 的 `image_url`；`base64` 与 `url` 两种 source 都要认。 */
function imagePartOf(block: Payload): Payload | null {
  const source = asRecord(block.source)
  if (!source) return null
  if (source.type === 'base64') {
    const mediaType = stringOf(source.media_type) || 'image/png'
    const data = stringOf(source.data)
    if (data === '') return null
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } }
  }
  const url = stringOf(source.url)
  if (url === '') return null
  return { type: 'image_url', image_url: { url } }
}

/**
 * `tool_choice` 的三种 anthropic 形态 → chat 的两种。
 *
 * `any` 是「必须调工具但不确定哪个」，chat 里对应 `required`；`tool` + `name` 是
 * 点名，对应 `{type:'function'}`。`none` 与 `auto` 同名直通。
 */
function toolChoiceOf(value: unknown): unknown {
  const record = asRecord(value)
  if (!record) return undefined
  const type = stringOf(record.type)
  if (type === 'auto') return 'auto'
  if (type === 'none') return 'none'
  if (type === 'any') return 'required'
  if (type === 'tool') {
    const name = stringOf(record.name)
    return name === '' ? 'required' : { type: 'function', function: { name } }
  }
  return undefined
}

/**
 * `[{name, description, input_schema}]` → chat 的 function tools。
 *
 * Anthropic 的服务端工具（`web_search_20250305`、`code_execution_*` 等）同样带 `name`，
 * 但没有 `input_schema`；若按 name 一律当成函数工具发出，客户端会收到它从未声明过的
 * `tool_use` 且无法执行。只把自定义工具（`type` 缺省或为 `custom`）交给 chat 上游，
 * 其余服务端工具丢弃并记入 `dropped`。
 */
function toolsOf(value: unknown, dropped: string[]): Payload[] {
  if (!Array.isArray(value)) return []
  const tools: Payload[] = []
  for (const raw of value) {
    const tool = asRecord(raw)
    if (!tool) continue
    const name = stringOf(tool.name)
    if (name === '') continue
    const type = stringOf(tool.type)
    if (type !== '' && type !== 'custom') {
      dropped.push(`body:tools.${type}:${name}`)
      continue
    }
    const fn: Payload = {
      name,
      // `input_schema` 缺省要补成空对象：chat 的 function.parameters 不能是 undefined，
      // 有些上游会把「没有参数」当成 schema 非法而拒绝整个请求。
      parameters: asRecord(tool.input_schema) ?? { type: 'object', properties: {} },
    }
    const description = stringOf(tool.description)
    if (description !== '') fn.description = description
    tools.push({ type: 'function', function: fn })
  }
  return tools
}

export interface AnthropicToChatOptions {
  /** 已解析过的网关模型名（不是客户端发来的 anthropic 模型名）。 */
  model: string
  stream: boolean
  /**
   * `document` 块要不要翻成 chat 的 `file` 块发出去。缺省即 `true`
   * （只有显式 `false` 才关）。
   *
   * 开着时附件真的进上游报文；上游如果不吃 `file` 块会**硬报错** —— 那比「客户端以为
   * 模型读了这份 PDF、实际拿到的是空白」诚实。关掉它就回到旧行为：丢掉但记进 `dropped`。
   */
  documentsAsFileParts?: boolean
  /**
   * 请求体顶层的 `safeguards` 要不要原样搬进 chat 请求（`safeguards` 字段本身）。
   *
   * 缺省 `false`：这条链路的目标上游不做服务端审核时，搬它毫无用处 —— 拿不到判决，
   * 还把会话现场（目录路径、用户名、git 状态、权限规则）白送给对端。判据由调用方
   * 按 `anthropicSafeguardsCapable` 给出。
   */
  forwardsSafeguards?: boolean
}

/**
 * `document` 块 → chat 的 `file` 块（`{type:'file', file:{filename, file_data}}`，
 * 这是 OpenAI 侧 PDF 输入的写法，`file_data` 收 data URL 或裸 base64 两种形态的供应商都见过，
 * 这里统一发 data URL）。
 *
 * 两种 source 都要认：`base64`（带 `media_type`）与 `text`（Anthropic 允许纯文本文件，
 * `media_type` 常为 `text/plain`）。翻不出去的一律返回 `null`，由调用方进 `dropped` ——
 * 不许在这里造一个空壳块发上去。
 */
function documentPartOf(block: Payload, index: number): Payload | null {
  const source = asRecord(block.source)
  if (!source) return null
  const mediaType = stringOf(source.media_type) || 'application/pdf'
  const data = stringOf(source.data)
  if (data === '') return null

  // 文件名很多上游拿来做类型判断（OpenAI 要求 `.pdf` 结尾才当 PDF 读），
  // 所以后缀必须由 media_type 反推，不能统一叫 document。
  const title = stringOf(block.title) || stringOf(block.name)
  const extension = EXTENSION_OF_MEDIA_TYPE[mediaType] ?? '.bin'
  const filename = title === '' ? `document-${index + 1}${extension}` : title

  return {
    type: 'file',
    file: { filename, file_data: `data:${mediaType};base64,${data}` },
  }
}

const EXTENSION_OF_MEDIA_TYPE: Readonly<Record<string, string>> = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
}

/**
 * 一次入向翻译的产物。
 *
 * `dropped` 是「客户端确实发来了、但本网关没有翻出去」的清单：内容块的 `type` 原样
 * 记录（没有 `type` 的记 `unknown`），请求体里没搬运的键记成 `body:<键名>`。
 *
 * 为什么必须由翻译层自己报（而不是另写一个扫描函数）：判「这块翻没翻」的代码只该有
 * 一份，两份会在下一个块类型上分叉，届时日志说「没丢」而正文真的丢了 —— 那正是这条
 * 清单要消灭的东西。
 */
export interface AnthropicToChatResult {
  request: Payload
  dropped: string[]
}

/**
 * 请求体里被翻译层读取的键。`thinking` 与 `output_config` 中的思考开关另有专用
 * 映射（见 `reasoningEffortOf`）；其余键（`top_k`、`service_tier`、`mcp_servers`、
 * `container`、`metadata` 这些）一律进 `dropped`，不猜语义、也不静默吞掉。
 *
 * `metadata` 整格不搬是实测逼出来的：客户端把会话身份塞在 `metadata.user_id`，
 * 照 chat 的形状写成 `user` 透传出去，OVH 那家直接 400
 * （`feature 'extra arguments: {"user":…}' is not currently supported`），
 * 而这一格对上游本来就没有用处 —— 报名比转出去更诚实。
 */
const TRANSLATED_BODY_KEYS: ReadonlySet<string> = new Set([
  'model',
  'messages',
  'system',
  'max_tokens',
  'temperature',
  'top_p',
  'stop_sequences',
  'stream',
  'tools',
  'tool_choice',
  'service_tier',
  'cache_control',
])

/** Chat 侧唯一现成的思考开关（见 `ChatCompletionRequest.reasoning_effort`）。 */
type ReasoningEffort = 'low' | 'medium' | 'high'

interface ReasoningEffortTranslation {
  effort: ReasoningEffort | null
  dropped: string[]
}

/**
 * Anthropic 请求级思考参数 → chat 的 `reasoning_effort`。
 *
 * `thinking` 是 Anthropic 的开关，`output_config.effort` 是更新的 effort 旋钮；
 * 二者同时出现时以更具体的 effort 为准，显式关闭则优先于任何开启。
 * 只能映射开关本身：`budget_tokens`、`task_budget` 等预算语义在 chat 侧没有
 * 可靠的对应位置，逐个报名而不是整格吞掉。
 */
function reasoningEffortOf(source: Payload): ReasoningEffortTranslation {
  const dropped: string[] = []
  const thinking = asRecord(source.thinking)
  const outputConfig = asRecord(source.output_config)
  let thinkingEffort: ReasoningEffort | null = null
  let outputEffort: ReasoningEffort | null = null
  let explicitlyDisabled = false

  if (source.thinking !== undefined) {
    if (thinking === null) {
      dropped.push('body:thinking')
    } else {
      const type = thinking.type
      if (type === 'adaptive' || type === 'enabled') thinkingEffort = 'high'
      else if (type === 'disabled') explicitlyDisabled = true
      else dropped.push('body:thinking.type')

      for (const key of Object.keys(thinking)) {
        if (key !== 'type') dropped.push(`body:thinking.${key}`)
      }
    }
  }

  if (source.output_config !== undefined) {
    if (outputConfig === null) {
      dropped.push('body:output_config')
    } else {
      const effort = outputConfig.effort
      if (effort === 'low' || effort === 'medium' || effort === 'high') outputEffort = effort
      else if (effort === 'none') explicitlyDisabled = true
      else dropped.push('body:output_config.effort')

      for (const key of Object.keys(outputConfig)) {
        if (key !== 'effort') dropped.push(`body:output_config.${key}`)
      }
    }
  }

  const effort = explicitlyDisabled ? null : outputEffort ?? thinkingEffort
  return { effort, dropped }
}

/**
 * 把连续的 `user` 消息并成一条。
 *
 * Anthropic 官方会先把连续同角色消息合并再交给模型，chat 上游不会：多数模型只把
 * **最后一条 user** 当本轮诉求。Claude Desktop 的 3P 链路先发「上下文 + 用户问题」，
 * 再把 `# Environment` 说明作为第二条 user 发出 —— 原样转发时上游只看见环境说明，
 * 于是每一轮都回「你想做什么」，agent 会话完全跑不动（实测 gpt-oss-120b 对原样
 * 报文返回空正文，合并后能正确分析项目架构）。
 *
 * 两段纯文本保持字符串（老上游对数组兼容性参差）；任一段是数组时按 part 顺序拼接。
 */
function mergeConsecutiveUserTurns(messages: Payload[]): Payload[] {
  const merged: Payload[] = []
  for (const message of messages) {
    const previous = merged[merged.length - 1]
    if (message.role !== 'user' || previous?.role !== 'user') {
      merged.push(message)
      continue
    }
    merged[merged.length - 1] = {
      ...previous,
      content: mergeUserContent(previous.content, message.content),
    }
  }
  return merged
}

function mergeUserContent(previous: unknown, next: unknown): unknown {
  if (typeof previous === 'string' && typeof next === 'string') {
    return `${previous}\n\n${next}`
  }
  const toParts = (content: unknown): Payload[] => {
    if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
    return Array.isArray(content) ? (content as Payload[]) : []
  }
  return [...toParts(previous), ...toParts(next)]
}

/**
 * anthropic `/v1/messages` 请求体 → chat `/v1/chat/completions` 请求体。
 *
 * 一条 anthropic 消息可能同时带文本与 `tool_use`（合成一个 assistant 消息），
 * 也可能同时带文本与多个 `tool_result`（拆成多条 `tool` 消息 + 一条 user 文本），
 * 顺序必须保持：`tool` 消息紧跟产生它的 assistant `tool_calls`，否则上游会
 * 把它当成「没有对应调用的工具结果」而拒绝。
 */
export function anthropicToChatRequest(body: unknown, options: AnthropicToChatOptions): AnthropicToChatResult {
  const source = asRecord(body) ?? {}
  const messages: Payload[] = []
  const dropped: string[] = []
  /** 本次请求里因空名被丢掉的 tool_use id：它们的结果也要一起跳过。 */
  const droppedToolUseIds = new Set<string>()

  for (const key of Object.keys(source)) {
    // `safeguards` 只在链路能把它送到执行审核的上游时才搬；不搬的时候照旧进 `dropped`
    // —— 静默丢掉这一格会让客户端永远等不到判决，而它自己看不出是网关吃掉的。
    if (key === 'safeguards' && options.forwardsSafeguards === true) continue
    // 思考开关走专用映射；它自己负责按子字段精确报名，不能在这里整格记一次。
    if (key === 'thinking' || key === 'output_config') continue
    if (!TRANSLATED_BODY_KEYS.has(key)) dropped.push(`body:${key}`)
  }

  const reasoning = reasoningEffortOf(source)
  dropped.push(...reasoning.dropped)

  const systemText = systemTextOf(source.system)
  if (systemText.trim() !== '') {
    messages.push({ role: 'system', content: systemText })
  }

  const rawMessages = Array.isArray(source.messages) ? source.messages : []
  for (const raw of rawMessages) {
    const message = asRecord(raw)
    if (!message) continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content

    if (typeof content === 'string') {
      if (content !== '') messages.push({ role, content })
      continue
    }
    if (!Array.isArray(content)) continue

    const parts: Payload[] = []
    const toolCalls: Payload[] = []
    const toolResults: Payload[] = []
    const reasoningParts: string[] = []
    let hasImage = false
    let hasFile = false

    for (const rawBlock of content) {
      const block = asRecord(rawBlock)
      if (!block) continue
      const type = stringOf(block.type)

      if (type === 'text') {
        const text = stringOf(block.text)
        if (text !== '') parts.push({ type: 'text', text })
        continue
      }
      if (type === 'image') {
        const part = imagePartOf(block)
        if (part) {
          parts.push(part)
          hasImage = true
        } else {
          // 翻不出去的图片（缺 data 或缺 url）也是「客户端发了、模型收不到」，同样要报。
          dropped.push('image')
        }
        continue
      }
      if (type === 'document') {
        const part = options.documentsAsFileParts === false
          ? null
          : documentPartOf(block, parts.length)
        if (part) {
          parts.push(part)
          hasFile = true
        } else {
          // 关掉开关、或这份附件根本翻不出去（没有 source/data）：照旧是缺席，但要看得见。
          dropped.push('document')
        }
        continue
      }
      if (type === 'tool_use') {
        const name = stringOf(block.name)
        const id = stringOf(block.id)
        if (name.trim() === '') {
          // 空名调用在 chat 里无法表示：上游会以
          // `tool_calls[n].function.name must be a non-empty string` 拒掉整段请求。
          // 它的结果也必须一起跳过，否则会变成孤儿 tool 消息（严格上游同样拒收）。
          if (id !== '') droppedToolUseIds.add(id)
          dropped.push('tool_use:empty_name')
          continue
        }
        toolCalls.push({
          id,
          type: 'function',
          function: {
            name,
            // `input` 已经是对象；chat 要的是 JSON 字符串，序列化失败就给空对象。
            arguments: JSON.stringify(asRecord(block.input) ?? {}),
          },
        })
        continue
      }
      if (type === 'tool_result') {
        const toolUseId = stringOf(block.tool_use_id)
        if (toolUseId !== '' && droppedToolUseIds.has(toolUseId)) {
          dropped.push('tool_result:empty_name_call')
          continue
        }
        const resultText = textOfContent(block.content)
        const isError = block.is_error === true
        toolResults.push({
          role: 'tool',
          tool_call_id: stringOf(block.tool_use_id),
          // OpenAI 的 tool 消息没有 `is_error`；用显式前缀保留语义，模型至少知道
          // 这次工具执行失败了，而不是把错误文本当成正常结果继续推理。
          content: isError
            ? (resultText !== '' ? `[tool_error] ${resultText}` : '[tool_error]')
            : resultText,
        })
        // chat 的 tool 消息只收文本；工具结果里的图片/文件放进**随后**的 user
        // 消息，顺序保持不变（tool 消息先到，附件后到）。
        if (Array.isArray(block.content)) {
          for (const rawPart of block.content) {
            const part = asRecord(rawPart)
            if (!part) continue
            const partType = stringOf(part.type)
            if (partType === 'image') {
              const image = imagePartOf(part)
              if (image) {
                parts.push(image)
                hasImage = true
              } else {
                dropped.push('tool_result:image')
              }
            } else if (partType === 'document') {
              const document = options.documentsAsFileParts === false
                ? null
                : documentPartOf(part, parts.length)
              if (document) {
                parts.push(document)
                hasFile = true
              } else {
                dropped.push('tool_result:document')
              }
            } else if (partType !== 'text') {
              dropped.push(`tool_result:${partType || 'unknown'}`)
            }
          }
        }
        continue
      }
      if (type === 'thinking') {
        // Claude 的思考块在 OpenAI 兼容上游里没有对应位置；DeepSeek 系把历史思考
        // 放在 assistant.reasoning_content。不带回去，多轮推理会缺上下文，部分
        // 上游甚至直接 400「每一条 assistant 都要有 reasoning_content」。
        const thinking = stringOf(block.thinking) || stringOf(block.text)
        if (thinking !== '') reasoningParts.push(thinking)
        else dropped.push('thinking')
        continue
      }
      if (type === 'redacted_thinking') {
        // 加密的思考块无法还原成文本，只能报缺席；伪造内容比丢失更糟。
        dropped.push('redacted_thinking')
        continue
      }
      // `document` / 未知块：不猜语义，但必须留痕。
      dropped.push(stringOf(block.type) || 'unknown')
    }

    if (role === 'assistant') {
      // assistant 轮只搬文本与 tool_calls：混进来的图片与工具结果到不了上游，逐条报数。
      for (const part of parts) {
        if (part.type === 'image_url') dropped.push('image')
        // assistant 轮的历史里不会出现待发附件；真出现了就是客户端把块放错了位置，
        // 这一格到不了上游，报出来而不是塞进那条消息。
        if (part.type === 'file') dropped.push('document')
      }
      toolResults.forEach(() => dropped.push('tool_result'))
      const text = parts.map((part) => stringOf(part.text)).join('')
      const assistant: Payload = {
        role: 'assistant',
        // 只有工具调用时 content 必须是 null，给 '' 会让部分上游把这条消息算成空回复。
        content: text !== '' ? text : toolCalls.length > 0 ? null : '',
        ...(reasoningParts.length > 0 ? { reasoning_content: reasoningParts.join('') } : {}),
      }
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls
      if (text !== '' || toolCalls.length > 0) messages.push(assistant)
      continue
    }

    // 非 assistant 轮里混进 thinking 属于客户端放错位置：chat 侧没有承载它的地方。
    if (reasoningParts.length > 0) dropped.push('thinking')
    for (const result of toolResults) messages.push(result)
    if (parts.length > 0) {
      // 单段纯文本用字符串：老上游对数组形态的兼容性参差；有图片才必须用数组。
      const text = parts.map((part) => stringOf(part.text)).join('')
      messages.push({
        role: 'user',
        content: hasImage || hasFile || parts.length > 1 ? parts : text,
      })
    }
  }

  const request: Payload = {
    model: options.model,
    messages: mergeConsecutiveUserTurns(messages),
  }
  // 客户端一旦点了思考（Anthropic 的 `thinking` 或 `output_config.effort`），下游必须
  // 拿到 chat 侧已有的开关：选路要据此筛出支持推理的账号，上游也才知道别把推理
  // 写进可见正文。显式关闭与无法映射的形态都不设这一格。
  if (reasoning.effort !== null) request.reasoning_effort = reasoning.effort
  // 审核现场原样搬过去，一个键都不解释：它的 schema 归上游，网关在这里理解它就
  // 会在下一个字段上丢一次（与 `safeguards` 当初被白名单丢掉同一个病根）。
  if (options.forwardsSafeguards === true && hasSafeguardsField(source)) {
    request.safeguards = source.safeguards
  }
  if (options.stream) {
    request.stream = true
    // 流式必须主动要 usage：OpenAI 形状的上游默认**不发**最后一个 usage 块，
    // 不要就拿不到数。不接这一句，下面 `message_start`/`message_delta` 的
    // `usage` 就永远是 0，Claude Code 那类客户端的上下文余量条会算错，
    // 结果是它把压缩推迟到上游硬拒之后（本仓已有同类事故：缓存字段读反）。
    // 内建供应商会在 `parameterPolicy` 里把这格剥掉（它们不支持），那是既有裁定。
    request.stream_options = { include_usage: true }
  }

  const maxTokens = source.max_tokens
  if (typeof maxTokens === 'number') request.max_tokens = maxTokens
  if (typeof source.temperature === 'number') request.temperature = source.temperature
  if (typeof source.top_p === 'number') request.top_p = source.top_p

  // `stop_sequences` 与 chat 的 `stop` 同义（单数/复数在 chat 侧都表示多值），直通。
  const stopSequences = source.stop_sequences
  if (Array.isArray(stopSequences) && stopSequences.length > 0) request.stop = stopSequences

  if (source.service_tier !== undefined) {
    const tier = stringOf(source.service_tier)
    if (tier === 'auto') request.service_tier = 'auto'
    else if (tier === 'standard_only') request.service_tier = 'default'
    else dropped.push('body:service_tier')
  }
  if (source.cache_control !== undefined && source.cache_control !== null) {
    const cacheControl = asRecord(source.cache_control)
    const ttl = cacheControl?.ttl
    if (
      cacheControl !== null
      && stringOf(cacheControl.type) === 'ephemeral'
      && (ttl === undefined || ttl === '5m' || ttl === '1h')
    ) {
      request.cache_control = { type: 'ephemeral', ...(ttl !== undefined ? { ttl } : {}) }
    } else {
      dropped.push('body:cache_control')
    }
  }

  const tools = toolsOf(source.tools, dropped)
  if (tools.length > 0) request.tools = tools
  const toolChoice = toolChoiceOf(source.tool_choice)
  if (toolChoice !== undefined) {
    request.tool_choice = toolChoice
  } else if (source.tool_choice !== undefined) {
    // 客户端点名了一种我们不认识的强制方式（例如 `{"type":"none"}` 之外的新形态）：
    // 静默当「没要求」会让它以为工具被禁了，所以这里也进清单。
    dropped.push('body:tool_choice')
  }
  // Anthropic 把 `disable_parallel_tool_use` 放在 `tool_choice` 里，chat 有对应的
  // 顶层 `parallel_tool_calls`：true 等价于禁止并行，必须翻译过去，不能静默当没写。
  const toolChoiceRecord = asRecord(source.tool_choice)
  if (toolChoiceRecord?.disable_parallel_tool_use === true) request.parallel_tool_calls = false

  return { request, dropped }
}

/** chat 的 `finish_reason` → anthropic 的 `stop_reason`。 */
export function stopReasonOf(finishReason: unknown): string {
  switch (stringOf(finishReason)) {
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'content_filter':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

interface ChatUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  prompt_tokens_details?: {
    cached_tokens?: unknown
    cache_creation_tokens?: unknown
    cache_creation?: unknown
    ephemeral_1h_input_tokens?: unknown
    ephemeral_5m_input_tokens?: unknown
  } | null
  completion_tokens_details?: {
    reasoning_tokens?: unknown
  } | null
  cache_creation?: unknown
  service_tier?: unknown
  speed?: unknown
  inference_geo?: unknown
  server_tool_use?: unknown
}

interface AnthropicUsageExtras {
  service_tier?: unknown
  speed?: unknown
  inference_geo?: unknown
  server_tool_use?: unknown
}

type AnthropicServiceTier = 'standard' | 'priority' | 'batch'
type AnthropicSpeed = 'standard' | 'fast'

function anthropicServiceTierOf(value: unknown): AnthropicServiceTier | null {
  switch (stringOf(value)) {
    case 'standard':
    case 'standard_only':
    case 'default':
      return 'standard'
    case 'priority':
      return 'priority'
    case 'batch':
      return 'batch'
    default:
      return null
  }
}

function anthropicSpeedOf(value: unknown): AnthropicSpeed | null {
  const speed = stringOf(value)
  return speed === 'standard' || speed === 'fast' ? speed : null
}

function cacheCreationOf(usage: ChatUsage | null): {
  ephemeral_1h_input_tokens: number
  ephemeral_5m_input_tokens: number
} | null {
  const candidates: unknown[] = [
    usage?.cache_creation,
    usage?.prompt_tokens_details?.cache_creation,
    usage?.prompt_tokens_details,
  ]
  for (const candidate of candidates) {
    const record = asRecord(candidate)
    if (!record) continue
    const oneHour = record.ephemeral_1h_input_tokens
    const fiveMinutes = record.ephemeral_5m_input_tokens
    if (
      typeof oneHour === 'number' && Number.isFinite(oneHour) && oneHour >= 0
      && typeof fiveMinutes === 'number' && Number.isFinite(fiveMinutes) && fiveMinutes >= 0
    ) {
      return {
        ephemeral_1h_input_tokens: oneHour,
        ephemeral_5m_input_tokens: fiveMinutes,
      }
    }
  }
  return null
}

function serverToolUseOf(usage: ChatUsage | null, extras: AnthropicUsageExtras): Payload | null {
  const usageRecord = asRecord(usage?.server_tool_use)
  if (usageRecord) return usageRecord
  const extraRecord = asRecord(extras.server_tool_use)
  return extraRecord ?? null
}

/**
 * 官方 `Usage` 的十个字段全部必填（其中五个可空）。缺的写 `null`，绝不写 0 或猜一个
 * 档位——0 等于申报「没有消耗」，猜档位会让客户端的费用与限流估算失真。
 */
function fullAnthropicUsage(
  usage: ChatUsage | null,
  inputTokens: number,
  outputTokens: number,
  thinkingTokens: number,
  extras: AnthropicUsageExtras = {}
): Payload {
  const usageSource = usage ?? null
  const { cached, created } = cacheTokensOf(usageSource)
  const thinking = Math.min(outputTokens, thinkingTokens)
  const rawTier = extras.service_tier !== undefined ? extras.service_tier : usageSource?.service_tier
  const tier = anthropicServiceTierOf(rawTier)
  const rawSpeed = extras.speed !== undefined ? extras.speed : usageSource?.speed
  const speed = anthropicSpeedOf(rawSpeed) ?? (stringOf(rawTier) === 'fast' ? 'fast' : null)
  const rawGeo = extras.inference_geo !== undefined ? extras.inference_geo : usageSource?.inference_geo
  const geo = stringOf(rawGeo)
  return {
    cache_creation: cacheCreationOf(usageSource),
    cache_creation_input_tokens: created > 0 ? created : null,
    cache_read_input_tokens: cached > 0 ? cached : null,
    inference_geo: geo !== '' ? geo : null,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    output_tokens_details: thinking > 0 ? { thinking_tokens: thinking } : null,
    server_tool_use: serverToolUseOf(usageSource, extras),
    service_tier: tier,
    speed,
  }
}

/** 流式 `message_delta.usage`（官方 MessageDeltaUsage）：同样带全部必填可空键。 */
function messageDeltaUsageOf(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  cacheCreationTokens: number,
  thinkingTokens: number,
  extras: AnthropicUsageExtras
): Payload {
  const thinking = Math.min(outputTokens, thinkingTokens)
  return {
    cache_creation_input_tokens: cacheCreationTokens > 0 ? cacheCreationTokens : null,
    cache_read_input_tokens: cachedTokens > 0 ? cachedTokens : null,
    input_tokens: inputTokens > 0
      ? Math.max(0, inputTokens - cachedTokens - cacheCreationTokens)
      : null,
    output_tokens: outputTokens,
    output_tokens_details: thinking > 0 ? { thinking_tokens: thinking } : null,
    server_tool_use: serverToolUseOf(null, extras),
  }
}

function usageOf(value: unknown): ChatUsage | null {
  return asRecord(value) as ChatUsage | null
}

function tokenCountOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** OpenAI 把缓存命中放在 `prompt_tokens_details`；Anthropic 用两个独立的顶层字段。 */
function cacheTokensOf(usage: ChatUsage | null): { cached: number; created: number } {
  const details = asRecord(usage?.prompt_tokens_details)
  return {
    cached: tokenCountOf(details?.cached_tokens),
    created: tokenCountOf(details?.cache_creation_tokens),
  }
}

/**
 * chat 的 tool_call `arguments`（JSON 字符串）→ anthropic 的 `input`（对象）。
 *
 * 解析失败给空对象而不是原文：anthropic 的 `input` 必须是对象，塞字符串会让客户端
 * 在渲染工具调用时抛错，而空对象至少能让人看到「模型调了这个工具但参数坏了」。
 */
function parseArguments(raw: unknown): Payload {
  if (asRecord(raw)) return raw as Payload
  const text = stringOf(raw)
  if (text.trim() === '') return {}
  try {
    const parsed = JSON.parse(text)
    return asRecord(parsed) ?? {}
  } catch {
    return {}
  }
}

export interface ChatToAnthropicOptions {
  /** 回显给客户端的模型名：用**客户端请求的那个名字**，不是网关转出的实际模型。 */
  model: string
  /** anthropic 消息 id 前缀；上游 id 若存在则用它。调用方传的是 `randomUUID()` 字符串。 */
  fallbackId?: string
  /**
   * 本机估算的输入 token，只在**流式**的 `message_start` 上用。
   *
   * anthropic 的 `message_start.usage.input_tokens` 是必填数字，而这一刻上游还
   * 什么都没报（chat 形状把 usage 放在最后一个块里）。填 0 是一个谎（等于申报
   * 「这次没消耗输入」），所以填估算值，并由调用方用响应头
   * `X-ModelPort-Usage-Estimated` 说清这一格是估的；真数一旦到达会在
   * `message_delta.usage.input_tokens` 里覆盖它。
   */
  estimatedInputTokens?: number
}

/**
 * chat 响应体 → anthropic `message`。
 *
 * `content` 里思考在前、文本居中、`tool_use` 在后：anthropic 对块顺序敏感（客户端
 * 按顺序渲染），而 chat 的 `reasoning_content`、`content` 与 `tool_calls` 本就是三个
 * 字段，没有交叉顺序可保留。思考块不带 `signature`：chat 侧没有这个数，编一个出来
 * 会让客户端把不可信的签名回传给上游。
 */
export function chatResponseToAnthropicMessage(
  body: unknown,
  options: ChatToAnthropicOptions
): Payload {
  const response = asRecord(body) ?? {}
  const choice = Array.isArray(response.choices) ? asRecord(response.choices[0]) ?? {} : {}
  const message = asRecord(choice.message) ?? {}
  const content: Payload[] = []

  const reasoning = stringOf(message.reasoning_content).trim()
  if (reasoning !== '') content.push({ type: 'thinking', thinking: reasoning })

  const text = textOfContent(message.content)
  // `streamToResponse()` 在正文为空时把累计思考原样回填进 `message.content`；那是
  // 给纯 chat 客户端的兼容，anthropic 侧已经有 thinking 块，不能再发一遍正文。
  if (text !== '' && text.trim() !== reasoning) content.push({ type: 'text', text })

  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  const toolUses: Payload[] = []
  for (const rawCall of toolCalls) {
    const call = asRecord(rawCall)
    if (!call) continue
    const fn = asRecord(call.function) ?? {}
    const name = stringOf(fn.name)
    // `tool_use.name` 必填；空名字发出去会被客户端原样存进历史，下一轮上游就
    // 以 `tool_calls[n].function.name must be a non-empty string` 拒掉整段会话。
    if (name.trim() === '') continue
    toolUses.push({
      type: 'tool_use',
      id: stringOf(call.id) || `toolu_${Date.now().toString(36)}`,
      name,
      input: parseArguments(fn.arguments),
    })
  }
  content.push(...toolUses)

  const usage = usageOf(response.usage)
  const result: Payload = {
    id: stringOf(response.id) || `msg_${options.fallbackId ?? Date.now().toString(36)}`,
    type: 'message',
    role: 'assistant',
    model: options.model,
    content,
    container: null,
    diagnostics: null,
    // 所有调用都没有名字时不能报 `tool_use`：客户端会等一个不存在的工具块。
    stop_reason: toolUses.length > 0
      ? 'tool_use'
      : choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call'
        ? 'end_turn'
        : stopReasonOf(choice.finish_reason),
    stop_details: null,
    stop_sequence: null,
  }
  // 服务端审核判决表：出站适配器把它挂在 chat 响应顶层，这里挪回 anthropic 的顶层
  // 位置（与原生非流式响应同形）。缺了就什么都不加 —— 客户端自己会判「没等到判决」。
  if (hasSafeguardResults(response.safeguard_results)) {
    result.safeguard_results = response.safeguard_results
  }
  // usage 只在真有数时出现：anthropic 客户端用它算上下文余量，编 0 会让它以为没消耗。
  if (usage) {
    const { cached, created } = cacheTokensOf(usage)
    const prompt = tokenCountOf(usage.prompt_tokens)
    const output = tokenCountOf(usage.completion_tokens)
    const thinking = tokenCountOf(asRecord(usage.completion_tokens_details)?.reasoning_tokens)
    result.usage = fullAnthropicUsage(
      usage,
      // Anthropic 的 input_tokens 不含缓存读写；OpenAI 的 prompt_tokens 含它们。
      // 不拆开的话，客户端会把缓存命中算成普通输入，费用与上下文余量都偏高。
      Math.max(0, prompt - cached - created),
      output,
      thinking,
      {
        service_tier: response.service_tier,
        speed: response.speed,
        inference_geo: response.inference_geo,
        server_tool_use: response.server_tool_use,
      }
    )
  }
  return result
}

/**
 * 响应体里有几个**没有名字**的工具调用（会被 {@link chatResponseToAnthropicMessage} 丢弃）。
 *
 * 只用于让调用方把「这一格缺席」写进日志与响应头：丢弃本身不能让客户端看见，
 * 而一次静默丢掉的工具调用会被读成「模型没打算动手」。
 */
export function unnamedToolCallCount(body: unknown): number {
  const response = asRecord(body) ?? {}
  const choice = Array.isArray(response.choices) ? asRecord(response.choices[0]) ?? {} : {}
  const message = asRecord(choice.message) ?? {}
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  let count = 0
  for (const rawCall of toolCalls) {
    const call = asRecord(rawCall)
    if (call === null) continue
    const fn = asRecord(call.function) ?? {}
    if (stringOf(fn.name).trim() === '') count += 1
  }
  return count
}

function sseEvent(name: string, payload: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`
}

export interface AnthropicStreamTranslator {
  /** 吃一段 chat SSE 文本（可跨块截断），吐出要写给客户端的 anthropic SSE 文本。 */
  push(chunk: string): string
  /** 上游结束时调用：补齐没发出的骨架（块收尾、message_delta、message_stop）。 */
  end(): string
  /**
   * 传输层异常（连接被掐断等）时调用：只发一条 `error` 事件，**不再补骨架**。
   * 发过 `error` 之后再发 `message_stop` 会让客户端把这次失败记成一次成功的短回答。
   */
  fail(message: string): string
  /**
   * 一直没有等到 `function.name` 的工具调用索引（按升序）。
   *
   * 这些调用无法写成 anthropic 的 `tool_use`（`name` 必填），只能丢弃；调用方
   * 拿它写一条 warn —— 静默丢一次工具调用，等于让模型「凭空少做一步」。
   */
  unresolvedToolCalls(): number[]
}

/**
 * chat SSE 流 → anthropic SSE 流（有状态）。
 *
 * 块骨架的规则来自 anthropic 自己的约束：一段文本或一次工具调用是一个
 * `content_block`，开 `start` 就必须配对 `stop`，块索引单调递增；`message_start`
 * 与 `message_stop` 各一次，且 `message_delta` 夹在最后一块与 `message_stop` 之间。
 * 所以这里必须自己维护「当前打开的块」，不能逐帧直译。
 *
 * 工具调用分片：chat 把一次调用拆成「首个 delta 带 id/name」+「后续 delta 只带
 * arguments 片段」，anthropic 对应 `content_block_start(tool_use)` +
 * 若干 `input_json_delta(partial_json)`；**不能**把片段拼起来再一次性发，那会让
 * 客户端在长参数上从「逐段渲染」退化成「最后一次性出现」。
 */
export function createAnthropicStreamTranslator(options: ChatToAnthropicOptions): AnthropicStreamTranslator {
  let buffer = ''
  let started = false
  let stopped = false
  let blockIndex = -1
  let openKind: 'thinking' | 'text' | 'tool' | null = null
  let openToolIndex: number | null = null
  let finishReason: string | null = null
  /** 累计的原生思考文本，用来吸收 `stream.ts` 在正文为空时回填的那一份。 */
  let reasoningText = ''
  let reasoningFallbackEmitted = false
  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let cacheCreationTokens = 0
  let thinkingTokens = 0
  let responseServiceTier: unknown = undefined
  let responseSpeed: unknown = undefined
  let responseInferenceGeo: unknown = undefined
  let serverToolUse: unknown = undefined
  /**
   * 上游给的服务端审核判决表（Auto mode）。原样存放、绝不解构：它的 schema 归
   * Anthropic，网关在这里逐字段理解它就会在下一个版本上丢一次。
   */
  let safeguardResults: unknown
  /**
   * 还没开块的工具调用：chat 的分片允许「id 先到、name 后到」，在名字到齐之前
   * 不能写 `content_block_start` —— 那个快照一旦把 name 写成空串，客户端会把它
   * 存进历史并在下一轮回放，上游随即以
   * `tool_calls[n].function.name must be a non-empty string` 拒掉整段会话。
   */
  const pendingTools = new Map<number, { id: string; name: string; args: string }>()

  const messageId = `msg_${options.fallbackId ?? Date.now().toString(36)}`

  function startMessage(): string {
    if (started) return ''
    started = true
    return sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: options.model,
        content: [],
        container: null,
        diagnostics: null,
        stop_reason: null,
        stop_details: null,
        stop_sequence: null,
        usage: fullAnthropicUsage(
          null,
          inputTokens || options.estimatedInputTokens || 0,
          0,
          0,
          {
            service_tier: responseServiceTier,
            speed: responseSpeed,
            inference_geo: responseInferenceGeo,
            server_tool_use: serverToolUse,
          }
        ),
      },
    })
  }

  function closeBlock(): string {
    if (openKind === null) return ''
    const closing = sseEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex })
    openKind = null
    openToolIndex = null
    return closing
  }

  function openBlock(kind: 'thinking' | 'text', contentBlock: Payload): string {
    if (openKind === kind) return ''
    const out: string[] = []
    out.push(closeBlock())
    blockIndex += 1
    openKind = kind
    out.push(
      sseEvent('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: contentBlock,
      })
    )
    return out.join('')
  }

  function openThinking(): string {
    return openBlock('thinking', { type: 'thinking', thinking: '' })
  }

  function openText(): string {
    return openBlock('text', { type: 'text', text: '' })
  }

  function openTool(toolIndex: number, id: string, name: string): string {
    if (openKind === 'tool' && openToolIndex === toolIndex) return ''
    const out: string[] = []
    out.push(closeBlock())
    blockIndex += 1
    openKind = 'tool'
    openToolIndex = toolIndex
    out.push(
      sseEvent('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: { type: 'tool_use', id, name, input: {} },
      })
    )
    return out.join('')
  }

  function inputJsonDelta(partial: string): string {
    return sseEvent('content_block_delta', {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'input_json_delta', partial_json: partial },
    })
  }

  function handleChunk(payload: Payload): string {
    const out: string[] = []
    const choice = Array.isArray(payload.choices) ? asRecord(payload.choices[0]) ?? {} : {}

    // 判决表由出站适配器挂在 chunk 顶层（`convertAnthropicStream`），这里收下，
    // 收尾时放回 `message_delta.delta`。它不是模型输出，所以不影响块骨架。
    if (hasSafeguardResults(payload.safeguard_results)) {
      safeguardResults = payload.safeguard_results
    }

    const delta = asRecord(choice.delta) ?? {}

    const usage = usageOf(payload.usage)
    if (usage) {
      inputTokens = tokenCountOf(usage.prompt_tokens) || inputTokens
      outputTokens = tokenCountOf(usage.completion_tokens) || outputTokens
      const cache = cacheTokensOf(usage)
      cachedTokens = cache.cached || cachedTokens
      cacheCreationTokens = cache.created || cacheCreationTokens
      const reasoning = tokenCountOf(asRecord(usage.completion_tokens_details)?.reasoning_tokens)
      if (reasoning > 0) thinkingTokens = reasoning
      if (payload.service_tier === undefined && usage.service_tier !== undefined) {
        responseServiceTier = usage.service_tier
      }
      if (payload.speed === undefined && usage.speed !== undefined) responseSpeed = usage.speed
      if (payload.inference_geo === undefined && usage.inference_geo !== undefined) {
        responseInferenceGeo = usage.inference_geo
      }
      if (payload.server_tool_use === undefined && usage.server_tool_use !== undefined) {
        serverToolUse = usage.server_tool_use
      }
    }
    if (payload.service_tier !== undefined) responseServiceTier = payload.service_tier
    if (payload.speed !== undefined) responseSpeed = payload.speed
    if (payload.inference_geo !== undefined) responseInferenceGeo = payload.inference_geo
    if (payload.server_tool_use !== undefined) serverToolUse = payload.server_tool_use

    // 同时兼容 delta 与 chunk 顶层两种 reasoning_content 形状；同一帧里两处都有
    // 时只发一份，避免把思考写出两遍。
    const deltaReasoning = stringOf(delta.reasoning_content)
    const reasoning = deltaReasoning !== '' ? deltaReasoning : stringOf(payload.reasoning_content)
    if (reasoning !== '') {
      reasoningText += reasoning
      out.push(startMessage())
      out.push(openThinking())
      out.push(
        sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'thinking_delta', thinking: reasoning },
        })
      )
    }

    let text = textOfContent(delta.content)
    // `stream.ts` 在没有可见正文时把累计思考回填成 `delta.content`；那一帧与已经
    // 发过的 `thinking_delta` 是同一份内容，不能落到客户端正文里。
    if (text !== '' && reasoningFallbackEmitted === false && reasoningText.trim() !== '') {
      if (text.trim() === reasoningText.trim()) {
        reasoningFallbackEmitted = true
        text = ''
      }
    }
    if (text !== '') {
      out.push(startMessage())
      out.push(openText())
      out.push(
        sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'text_delta', text },
        })
      )
    }

    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const rawCall of toolCalls) {
      const call = asRecord(rawCall)
      if (!call) continue
      const toolIndex = typeof call.index === 'number' ? call.index : 0
      const fn = asRecord(call.function) ?? {}
      const name = stringOf(fn.name)
      const id = stringOf(call.id)
      const args = stringOf(fn.arguments)

      if (openKind === 'tool' && openToolIndex === toolIndex) {
        // 块已开：后续分片只带 arguments。
        if (args !== '') out.push(inputJsonDelta(args))
        continue
      }

      // 名字没到齐就不开块。id 与 arguments 先攒着，等 name 出现再一次性开块
      // 并把攒下的参数按 `input_json_delta` 补发。
      const pending = pendingTools.get(toolIndex) ?? { id: '', name: '', args: '' }
      if (pending.id === '' && id !== '') pending.id = id
      if (pending.name === '' && name.trim() !== '') pending.name = name
      pending.args += args
      pendingTools.set(toolIndex, pending)
      if (pending.name.trim() === '') continue

      pendingTools.delete(toolIndex)
      out.push(startMessage())
      out.push(openTool(toolIndex, pending.id || `toolu_${toolIndex}`, pending.name))
      if (pending.args !== '') out.push(inputJsonDelta(pending.args))
    }

    const reason = stringOf(choice.finish_reason)
    if (reason !== '') finishReason = reason

    return out.join('')
  }

  function handlePayloadText(data: string): string {
    if (data === '[DONE]') return ''
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return ''
    }
    const record = asRecord(parsed)
    if (!record) return ''
    // 上游错误帧：翻成 anthropic 的 error 事件，绝不当正文。
    const error = asRecord(record.error)
    if (error) {
      stopped = true
      return sseEvent('error', {
        type: 'error',
        error: {
          type: 'api_error',
          message: stringOf(error.message) || 'upstream stream error',
        },
      })
    }
    return handleChunk(record)
  }

  function finish(): string {
    if (stopped) return ''
    const out: string[] = []
    out.push(startMessage())
    out.push(closeBlock())
    out.push(
      sseEvent('message_delta', {
        type: 'message_delta',
        delta: {
          container: null,
          stop_details: null,
          stop_reason: stopReasonOf(finishReason),
          stop_sequence: null,
          // 上游的判决表原样放回 `message_delta.delta`，与 Anthropic 原生位置一致。
          // 它必须写进**这一条** `message_delta`：客户端只认这一处（判据取自其清单
          // 解析代码：`"safeguard_results" in delta`），另发一帧没有读的人。
          ...(safeguardResults !== undefined ? { safeguard_results: safeguardResults } : {}),
        },
        // 真数一旦到达就在这里覆盖 `message_start` 的那格估算（anthropic 自己也用
        // `message_delta.usage` 增量更新用量，多带一个 `input_tokens` 是合规的）。
        usage: messageDeltaUsageOf(
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheCreationTokens,
          thinkingTokens,
          { server_tool_use: serverToolUse }
        ),
      })
    )
    out.push(sseEvent('message_stop', { type: 'message_stop' }))
    stopped = true
    return out.join('')
  }

  return {
    push(chunk: string): string {
      if (stopped) return ''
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
      if (stopped) return ''
      stopped = true
      return sseEvent('error', {
        type: 'error',
        error: { type: 'api_error', message },
      })
    },

    unresolvedToolCalls(): number[] {
      return [...pendingTools.keys()].sort((a, b) => a - b)
    },
  }
}

/**
 * anthropic 的错误体。`type` 必须落在它认识的枚举里（`invalid_request_error` /
 * `authentication_error` / `api_error` / `overloaded_error`），否则客户端只会
 * 显示「unknown error」。
 */
export type AnthropicErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'request_too_large'
  | 'timeout_error'
  | 'api_error'
  | 'overloaded_error'

const ANTHROPIC_ERROR_TYPES = new Set<string>([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'request_too_large',
  'timeout_error',
  'api_error',
  'overloaded_error',
])

export function anthropicErrorBody(
  message: string,
  type: AnthropicErrorType = 'api_error'
): Payload {
  return { type: 'error', error: { type, message } }
}

/**
 * HTTP 状态码 → anthropic 错误类型。
 *
 * 403 是 `permission_error` 而不是 `authentication_error`：前者让客户端知道
 * 「这个 Key 有效，但没权限/地区不对」，后者会触发它去轮换自己的 Key。
 */
export function anthropicErrorTypeOf(status: number): AnthropicErrorType {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 408 || status === 504) return 'timeout_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status === 529) return 'overloaded_error'
  if (status >= 400 && status < 500) return 'invalid_request_error'
  return 'api_error'
}

/** 上游给了 Anthropic 认识的标准类型就原样用，否则按状态码兜底。 */
export function anthropicErrorTypeOr(status: number, upstreamType?: string): AnthropicErrorType {
  const normalized = upstreamType?.trim().toLowerCase()
  return normalized !== undefined && ANTHROPIC_ERROR_TYPES.has(normalized)
    ? (normalized as AnthropicErrorType)
    : anthropicErrorTypeOf(status)
}

/**
 * 粗估输入 token。`/v1/messages/count_tokens` 只被客户端用于「发不发得出去」的
 * 预判，不需要精确；按字符数 /4 估（中英文混排的常见近似），工具 schema 也计入
 * —— 那部分在 agent 客户端里往往比对话本身还大。
 *
 * `document` 块按 Anthropic 公布的 **每页 1590 token** 计入，页数从 PDF 自身的页对象里
 * 数出来。数不出来（页树在压缩的对象流里、或不是 PDF）就**不计入并登记进 `uncounted`** ——
 * 宁可得出一个声明过的下界，也不要拍一个数：客户端拿这个数决定要不要压缩上下文，
 * 拍高的数会让它把正常请求提前截断。
 */
export interface AnthropicTokenEstimate {
  tokens: number
  /** 没能计入的块类型（去重、按出现顺序）。非空时 `tokens` 是下界，响应里必须说出来。 */
  uncounted: string[]
}

const CHARS_PER_TOKEN = 4
const PDF_TOKENS_PER_PAGE = 1590
/** 解码上限：再大的附件不在本机做字符串扫描，直接登记为未计入。 */
const MAX_SCANNED_DOCUMENT_BYTES = 8 * 1024 * 1024

/** 数 PDF 里的页对象（`/Type /Page` 与 `/Type/Page` 都认，页树节点 `/Pages` 跳过）。 */
function pdfPageCount(buffer: Buffer): number {
  const text = buffer.toString('latin1')
  let pages = 0
  let index = 0
  while (index < text.length) {
    const hit = text.indexOf('/Type', index)
    if (hit < 0) break
    const after = text.slice(hit + 5, hit + 24)
    // `/Page` 后面不能紧跟 `s`（那是页树 `/Pages`）也不能是更长单词的首字母前缀之外的东西。
    const match = /^\s*\/(Page[sS]?)/.exec(after)
    if (match !== null && match[1] === 'Page') pages += 1
    index = hit + 5
  }
  return pages
}

/** 一个 `document` 块能计入多少 token；返回 `undefined` 表示估不出来（要登记为未计入）。 */
function documentTokenEstimate(block: Payload): number | undefined {
  const source = asRecord(block.source)
  if (source === null) return undefined
  const mediaType = stringOf(source.media_type)
  const data = stringOf(source.data)
  if (data === '') return undefined

  if (mediaType === 'text/plain' || mediaType.startsWith('text/')) {
    // 文本类文件：`data` 是 base64，解出字符数按同一条 /4 规则计。
    try {
      return Math.ceil(Buffer.from(data, 'base64').toString('utf8').length / CHARS_PER_TOKEN)
    } catch {
      return undefined
    }
  }
  if (mediaType !== 'application/pdf') return undefined

  if (data.length > MAX_SCANNED_DOCUMENT_BYTES * 1.4) return undefined
  const pages = pdfPageCount(Buffer.from(data, 'base64'))
  return pages > 0 ? pages * PDF_TOKENS_PER_PAGE : undefined
}

export function estimateAnthropicInputTokensDetailed(body: unknown): AnthropicTokenEstimate {
  const source = asRecord(body) ?? {}
  const uncounted = new Set<string>()
  let characters = systemTextOf(source.system).length
  let wholeTokens = 0

  const rawMessages = Array.isArray(source.messages) ? source.messages : []
  for (const raw of rawMessages) {
    const message = asRecord(raw)
    if (!message) continue
    characters += textOfContent(message.content).length
    const content = Array.isArray(message.content) ? message.content : []
    for (const rawBlock of content) {
      const block = asRecord(rawBlock)
      if (!block) continue
      const type = stringOf(block.type)
      if (type === 'tool_use') {
        characters += JSON.stringify(asRecord(block.input) ?? {}).length
        continue
      }
      if (type === 'document') {
        const tokens = documentTokenEstimate(block)
        if (tokens === undefined) uncounted.add('document')
        else wholeTokens += tokens
        continue
      }
      // 图片没有尺寸就要按 Anthropic 的 (w×h)/750 定价，而 base64 里读不到宽高
      // （要解 PNG IHDR / JPEG SOF，那是另一件事）—— 这里只登记，不拍数。
      if (type === 'image') uncounted.add('image')
    }
  }

  const tools = Array.isArray(source.tools) ? source.tools : []
  if (tools.length > 0) characters += JSON.stringify(tools).length

  return {
    tokens: Math.max(1, wholeTokens + Math.ceil(characters / CHARS_PER_TOKEN)),
    uncounted: [...uncounted],
  }
}

export function estimateAnthropicInputTokens(body: unknown): number {
  return estimateAnthropicInputTokensDetailed(body).tokens
}

/**
 * 清单条目：`context_window` 只在网关真的知道时才带（与 OpenAI 形状同一口径）。
 */
export interface AnthropicListModelEntry {
  id: string
  created?: number
  context_window?: number
}

/**
 * 档位判据的唯一实现处：值不在合法表里就不发这一格，而不是发一个客户端会整行丢弃的值。
 * 大小写与首尾空白在这里归一。
 */
export function normalizeFamilyTier(value: unknown): AnthropicFamilyTier | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim().toLowerCase()
  return (ANTHROPIC_FAMILY_TIERS as readonly string[]).includes(key)
    ? (key as AnthropicFamilyTier)
    : undefined
}

/**
 * 名字能不能进 Claude Desktop 的**模型选择器**——与上面那道「发现」判据是两回事。
 *
 * 判据取自本机那份安装 `app.asar` 里的实现（`Io('gateway', id)` → `Fo(id)`），不是推测：
 * - 发现这一关：`Fo(id) || 合法 anthropic_family_tier` ⇒ 档位能把行留下。
 * - 选择器这一关：**只有 `Fo(id)`**，档位救不回来。`Fo` 的三条词表是
 *   `别家供应商词`（glm/qwen/gpt/codex/deepseek…，命中即丢，优先级最高）、
 *   `可接受片段`（claude / anthropic / 五个档位词，子串命中即可）与
 *   `整名恰好是档位词（可带版本号）`。
 *
 * 所以 `daily`、`stable`、`performance` 这类内部名会出现「客户端测连说找到 3 个模型，
 * 但下拉里只有默认模型」——两关都过才算接上，界面上必须把这一格说出来。
 */
export type AnthropicNameShape = 'selectable' | 'missing-anthropic-name' | 'other-vendor-name'

/** Desktop 的「这是别家的模型」词表（它的 `wwe`），命中就按非 Anthropic 名丢。 */
const OTHER_VENDOR_NAME_FRAGMENTS =
  /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk/

/** 整名就是档位词、后面最多跟版本号（Desktop 的 `xwe`）。 */
const BARE_TIER_NAME = new RegExp(`^(${ANTHROPIC_FAMILY_TIERS.join('|')})(-[\\d.]+)?$`)

/** 子串命中即算 Anthropic 名（Desktop 的 `Cwe`：claude + 五个档位词 + anthropic）。 */
const ANTHROPIC_NAME_FRAGMENTS = ['claude', ...ANTHROPIC_FAMILY_TIERS, 'anthropic']

export function anthropicNameShape(name: string): AnthropicNameShape {
  const value = name.trim().toLowerCase()
  if (OTHER_VENDOR_NAME_FRAGMENTS.test(value)) return 'other-vendor-name'
  if (BARE_TIER_NAME.test(value) || ANTHROPIC_NAME_FRAGMENTS.some((fragment) => value.includes(fragment))) {
    return 'selectable'
  }
  return 'missing-anthropic-name'
}

/**
 * 标了档位、但客户端选择器不会列出的路由。
 *
 * 一条路由的「广告出去的 id」有两个来源：它自己的路由名，以及任何指向它的 `modelMap`
 * 键（那一行会用键当 id）。只要有一个是 Anthropic 形状，用户就能在下拉里选中它。
 * 没标档位的路由不在这一节的管辖内：它连发现那一关都过不了，另有文案管着。
 */
export function routesAbsentFromClaudePicker(input: {
  routeNames: string[]
  routeTiers?: Record<string, string>
  modelMap?: Record<string, string>
}): Array<{ route: string; shape: AnthropicNameShape }> {
  const tiered = new Set(
    Object.entries(input.routeTiers ?? {})
      .filter(([, tier]) => normalizeFamilyTier(tier) !== undefined)
      .map(([route]) => String(route ?? '').trim().toLowerCase()),
  )
  const aliasKeysByTarget = new Map<string, string[]>()
  for (const [clientName, target] of Object.entries(input.modelMap ?? {})) {
    const key = String(target ?? '').trim().toLowerCase()
    if (key === '') continue
    aliasKeysByTarget.set(key, [...(aliasKeysByTarget.get(key) ?? []), clientName])
  }

  const gaps: Array<{ route: string; shape: AnthropicNameShape }> = []
  for (const route of input.routeNames) {
    const routeKey = route.trim().toLowerCase()
    if (routeKey === '' || !tiered.has(routeKey)) continue
    const candidates = [route, ...(aliasKeysByTarget.get(routeKey) ?? [])]
    if (candidates.some((candidate) => anthropicNameShape(candidate) === 'selectable')) continue
    // 名字自己的形态更能说明该改哪一格：撞了别家词就不该说成「少了 claude」。
    const own = anthropicNameShape(route)
    gaps.push({ route: route.trim(), shape: own === 'other-vendor-name' ? 'other-vendor-name' : 'missing-anthropic-name' })
  }
  return gaps
}

/**
 * 按档位表补出客户端选得中的名字，写进既有的 `modelMap` 通路。
 *
 * 为什么走映射而不是在清单里凭空造名：映射键正是客户端下一轮原样发回来的名字，
 * 请求期由 `resolveAnthropicModel` 折回路由名 —— 名字域仍然只有一个，不新增一条
 * 「只有网关自己认识」的旁路。
 *
 * 名字一律取 `claude-<档位>`（同档第二条起 `claude-sonnet-2`），**不带版本号或日期**：
 * `claude-sonnet` 说的是「这条池顶的是 sonnet 这一档」，写成 `claude-sonnet-4-5` 就
 * 变成冒充一个我们并不真服务的发布版本。
 */
export function clientNamesForTieredRoutes(input: {
  routeNames: string[]
  routeTiers?: Record<string, string>
  modelMap?: Record<string, string>
}): { add: Array<{ from: string; to: string }>; blocked: string[] } {
  const tierByRoute = new Map<string, string>()
  for (const [route, tier] of Object.entries(input.routeTiers ?? {})) {
    const key = String(route ?? '').trim().toLowerCase()
    const normalized = normalizeFamilyTier(tier)
    if (key !== '' && normalized !== undefined) tierByRoute.set(key, normalized)
  }

  // 已占用的名字：映射表里已有的键，加上全部路由名 —— 键与路由名撞名会让清单里那一行
  // 被去重吃掉，补了等于没补。
  const taken = new Set<string>()
  for (const key of Object.keys(input.modelMap ?? {})) taken.add(key.trim().toLowerCase())
  for (const route of input.routeNames) taken.add(route.trim().toLowerCase())

  const add: Array<{ from: string; to: string }> = []
  const blocked: string[] = []
  for (const gap of routesAbsentFromClaudePicker(input)) {
    const tier = tierByRoute.get(gap.route.toLowerCase())
    if (tier === undefined) continue
    let chosen = ''
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = attempt === 0 ? `claude-${tier}` : `claude-${tier}-${attempt + 1}`
      if (!taken.has(candidate)) {
        chosen = candidate
        break
      }
    }
    // 十个槽位都被占着就不再猜：改名是用户的决定，不是这里替他撞掉一条既有映射。
    if (chosen === '') {
      blocked.push(gap.route)
      continue
    }
    taken.add(chosen)
    add.push({ from: chosen, to: gap.route })
  }
  return { add, blocked }
}

/** `anthropicInbound.routeTiers` → 归一后的档位索引（键为 trim+小写的名字）。 */
function buildTierIndex(routeTiers?: Record<string, string>): Map<string, AnthropicFamilyTier> {
  const tierByKey = new Map<string, AnthropicFamilyTier>()
  for (const [name, tier] of Object.entries(routeTiers ?? {})) {
    const key = name.trim().toLowerCase()
    const normalized = normalizeFamilyTier(tier)
    if (key !== '' && normalized !== undefined) tierByKey.set(key, normalized)
  }
  return tierByKey
}

/**
 * anthropic 模型行的**唯一构造处**：清单的每一行与单查的那一行都从这一个函数出来。
 *
 * 分两处写字面量必然漂移（单查补了 `display_name`、清单忘了；或反过来），而客户端
 * 对这两条路用的是同一套解析代码，字段不齐就是「列表承认、单查否认」。
 * `name` 必须是**已 trim 的非空**名字；`display_name` 恒等于 id（见
 * `modelsToAnthropicList` 的裁定：客户端筛的和发回来的是同一个名字）。
 */
function anthropicModelRow(
  name: string,
  entry: AnthropicListModelEntry | undefined,
  tier: AnthropicFamilyTier | undefined,
  fallbackCreatedAtSeconds: number,
): Payload {
  return {
    type: 'model',
    id: name,
    display_name: name,
    created_at: new Date((entry?.created ?? fallbackCreatedAtSeconds) * 1000).toISOString(),
    ...(entry?.context_window === undefined ? {} : { max_input_tokens: entry.context_window }),
    ...(tier === undefined ? {} : { anthropic_family_tier: tier }),
  }
}

/**
 * `anthropicInbound.modelMap` 的**精确键**折叠：客户端发回来的名字 → 路由名。
 *
 * 只做精确键（trim + 大小写不敏感），**不做前缀通配**：清单广告的是键的原样形，
 * 单查若还按前缀答话就是「清单里没有的名字单查认」，名字域又裂成两套。请求期的
 * 前缀兜底（`resolveAnthropicModel`）管的是「能不能跑」，这一格管的是「清单里有没有」。
 *
 * 与 `modelsToAnthropicList` 同一判据，所以两边共用这一处实现。
 */
export function foldAnthropicRouteName(
  requestedName: string,
  modelMap?: Record<string, string>,
): string | undefined {
  const lower = requestedName.trim().toLowerCase()
  if (lower === '') return undefined
  for (const [key, target] of Object.entries(modelMap ?? {})) {
    if (key.trim().toLowerCase() !== lower) continue
    const folded = String(target ?? '').trim()
    return folded === '' ? undefined : folded
  }
  return undefined
}

/**
 * 单条检索（`GET /v1/models/:model`）的 anthropic 形状。
 *
 * 与 `modelsToAnthropicList` 逐字段同源（同一个 `anthropicModelRow`、同一个档位索引、
 * 同一条「映射键行继承目标路由档位」的判据），所以客户端拿列表里的名字来 retrieve
 * 一定拿得到同一行，而不是字段全缺的空壳。
 *
 * 那一行的 `id` 用**映射键的原样形**（列表广告的就是它，客户端下一轮也发它回来），
 * 没有键命中时就是路由名。档位与列表同一条取值顺序：目标路由的档位优先，其次行名自己的。
 *
 * 名字为空时返回 `undefined`（调用方按「答不了」处理成 404）—— 发一条 `id: ''` 的行
 * 等于把「查不到」伪装成「查到了个空模型」，违反「结构性缺口不得造成歧义」。
 */
export function modelToAnthropicItem(input: {
  /** 客户端发回来的名字（`ctx.params.model`，可能是 `modelMap` 的键）。 */
  requestedName: string
  /** `findModelRoute` 解析到的路由名。 */
  routeName: string
  /** 那一行的真来源（`created` / `context_window`）：与 OpenAI 形状同一个条目。 */
  entry?: AnthropicListModelEntry
  modelMap?: Record<string, string>
  routeTiers?: Record<string, string>
}): Payload | undefined {
  const tierByKey = buildTierIndex(input.routeTiers)
  const routeKey = input.routeName.trim().toLowerCase()
  const mapKey = Object.keys(input.modelMap ?? {}).find(
    (key) => key.trim().toLowerCase() === input.requestedName.trim().toLowerCase(),
  )
  // 映射键命中且其目标正是这条路由时，行 id 用键（列表里那一行也是这个 id）；
  // 键指向别处（或入参本来就是路由名）时用路由名。
  const folded = foldAnthropicRouteName(input.requestedName, input.modelMap)
  const viaMapKey = mapKey !== undefined && folded !== undefined && folded.toLowerCase() === routeKey
  const name = (viaMapKey ? mapKey : input.routeName).trim()
  if (name === '') return undefined

  const rowKey = name.toLowerCase()
  const tier = (routeKey === '' ? undefined : tierByKey.get(routeKey)) ?? tierByKey.get(rowKey)
  return anthropicModelRow(name, input.entry, tier, Math.floor(Date.now() / 1000))
}

/**
 * 网关的 OpenAI 模型清单 → anthropic `/v1/models` 形状。
 *
 * `display_name` 恒等于 id，**这里没有第二份名字**：客户端筛的是 id、下一轮发回来的也是
 * id，另开一个「只显示别的字」的格子只会让人把名字填进那一格而客户端照旧筛掉（实测踩过）。
 * `created_at` 用 ISO 时间（anthropic 这一版是字符串，不是秒数）。
 *
 * `anthropicNames`（即 `anthropicInbound.modelMap`）的键**排在最前面**，因为只发网关
 * 内部名等于让客户端自己把整张表过滤空：Claude Desktop 4.4212 的模型发现逐行要求 `id`
 * 是它认识的 Anthropic 模型名，否则该行必须带 `anthropic_family_tier`
 * （sonnet/opus/haiku/fable/mythos），两者都没有就整行丢弃，最后写一条
 * `[custom-3p] Gateway /v1/models returned 0 usable models`（判据取自本机那份安装
 * `app.asar` 里的解析代码，不是推测）。而用户申报的映射键正是客户端下一轮会原样发回
 * 来的名字 —— 广告它，「清单里的名字」与「能跑的名字」才是同一份。
 *
 * `max_input_tokens` 只在目标模型真有窗口时才发（沿用 `context_window` 的既有裁定：
 * 省略而不是编 0）；客户端用它判断要不要给这条模型开 1M 变体。
 *
 * `routeTiers`（即 `anthropicInbound.routeTiers`）是上面那条判据的**第二条活路**：客户端
 * 保留一行的条件是「`id` 是它认识的 Anthropic 名 **或** 带合法 `anthropic_family_tier`」，
 * 所以给一条现有路由标档位，就能把它广告给 Desktop，而不必伪造 Anthropic 名字。映射键
 * 继承其目标路由的档位（客户端下一轮发回来的正是那个键）。
 *
 * ⚠ 这只过**发现**那一关。客户端的选择器还会按 `anthropicNameShape` 再筛一遍名字，
 * 档位在那里不作数 —— 所以「标了档位」不等于「用户能选中」，界面用
 * `routesAbsentFromClaudePicker` 把这一格说出来。
 */
export function modelsToAnthropicList(
  models: AnthropicListModelEntry[],
  anthropicNames?: Record<string, string>,
  routeTiers?: Record<string, string>,
): Payload {
  const byGatewayName = new Map<string, AnthropicListModelEntry>()
  for (const model of models) {
    const key = model.id.trim().toLowerCase()
    if (key !== '' && !byGatewayName.has(key)) byGatewayName.set(key, model)
  }

  const tierByKey = buildTierIndex(routeTiers)

  const now = Math.floor(Date.now() / 1000)
  const data: Payload[] = []
  const added = new Set<string>()

  const pushRow = (
    rawId: string,
    entry: AnthropicListModelEntry | undefined,
    tier?: AnthropicFamilyTier,
  ): void => {
    const name = rawId.trim()
    if (name === '') return
    const key = name.toLowerCase()
    if (added.has(key)) return
    added.add(key)
    data.push(anthropicModelRow(name, entry, tier, now))
  }

  for (const [name, target] of Object.entries(anthropicNames ?? {})) {
    const targetKey = String(target ?? '').trim().toLowerCase()
    const resolved = byGatewayName.get(targetKey)
    // 映射指向一个此刻不广告的名字时不发这一行：发出去就是让客户端选中一条必然失败的
    // 模型，与 `resolveAnthropicModel` 里「映射目标必须被网关认识」是同一条判据。
    if (resolved === undefined) continue
    const rowKey = name.trim().toLowerCase()
    pushRow(name, resolved, tierByKey.get(targetKey) ?? tierByKey.get(rowKey))
  }

  for (const model of models) {
    pushRow(model.id, model, tierByKey.get(model.id.trim().toLowerCase()))
  }

  return {
    data,
    has_more: false,
    first_id: data.length > 0 ? data[0].id : null,
    last_id: data.length > 0 ? data[data.length - 1].id : null,
  }
}
