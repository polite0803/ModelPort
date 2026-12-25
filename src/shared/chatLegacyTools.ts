/**
 * Chat Completions 的 legacy 函数调用字段（`functions` / `function_call`）归一。
 *
 * OpenAI 官方已把它们标为 deprecated，但旧 SDK / 自建客户端仍会发。入口必须把
 * 它们折成现代的 `tools` / `tool_choice`，否则严格上游看不到工具声明、或者整包
 * 400；现代字段已提供时现代字段优先，legacy 键本身不再出站。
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

export interface LegacyChatToolsResult<T> {
  request: T
  /** 实际发生翻译的 legacy 字段名，用于测试/日志口径。 */
  translated: string[]
}

export function normalizeLegacyChatTools<T extends object>(input: T): LegacyChatToolsResult<T> {
  const source = input as unknown as Payload
  const out: Payload = { ...source }
  const translated: string[] = []

  if (source.functions !== undefined) {
    translated.push('functions')
    const declared = Array.isArray(source.functions) ? source.functions : []
    const modernTools = Array.isArray(source.tools) ? source.tools : []
    if (modernTools.length === 0 && declared.length > 0) {
      const tools = declared.flatMap(raw => {
        const fn = asRecord(raw)
        if (!fn) return []
        const name = stringOf(fn.name)
        if (name === '') return []
        const definition: Payload = { name }
        const description = stringOf(fn.description)
        if (description !== '') definition.description = description
        const parameters = asRecord(fn.parameters)
        if (parameters) definition.parameters = { ...parameters }
        return [{ type: 'function', function: definition }]
      })
      if (tools.length > 0) out.tools = tools
    }
    delete out.functions
  }

  if (source.function_call !== undefined) {
    translated.push('function_call')
    if (source.tool_choice === undefined) {
      if (source.function_call === 'none' || source.function_call === 'auto') {
        out.tool_choice = source.function_call
      } else {
        const option = asRecord(source.function_call)
        const name = stringOf(option?.name)
        if (name !== '') out.tool_choice = { type: 'function', function: { name } }
      }
    }
    delete out.function_call
  }

  return { request: out as T, translated }
}
