import { DSML_BAR, DSML_OPEN_AT_START, TOOL_CALL_TAGS, hasDanglingCallClosers } from './dsmlToolCalls.ts'

/**
 * 「模型把工具调用写成了正文」的**泄漏**判据。
 *
 * ## 与 `dsmlToolCalls.ts` 的分工
 *
 * `dsmlToolCalls.ts` 负责**修**（流式过滤器把可解析的调用块还原成 `tool_calls`）。
 * 这里负责**判**：这一发响应到底算不算一次合格的、声明了工具的回合。判据只在
 * 「修不了」或「修了但没有调用产出」时被问到，因此刻意窄 —— 宁可漏判，也不能把
 * 正常正文（讲解 DSML 语法的回复、引用了 `<tool_call>` 字样的回答）判成泄漏，
 * 否则一次正常回合会被当成失败重发，白烧一份 prompt。
 *
 * ## 四类形态
 *
 * 1. `dsml-block`：正文以 DSML 开标签起步（`<｜DSML｜calls>`，双竖线变体同认）。
 * 2. `tool-call-block`：正文以 `<tool_call>` 起步。
 * 3. `function-tag`：正文以 `<function=` / `<function_calls` 起步（Qwen 系常见）。
 * 4. `dangling-closers`：尾部挂着三个只有闭合、没有开标签的残片（见
 *    `hasDanglingCallClosers` 的实测记录）—— 这一轮模型确实想调用工具，但开标签
 *    与参数全丢了，客户端只会看到一段被污染的正文。
 *
 * 另外 `dsml-token-anywhere`：正文任何位置出现 DSML 特殊 token。竖线段（U+FF5C）
 * 组成的标记不会出现在正常中文/英文正文里，命中即泄漏，不看位置。
 */
export type TextualCallLeakKind =
  | 'dsml-block'
  | 'tool-call-block'
  | 'function-tag'
  | 'dangling-closers'
  | 'dsml-token-anywhere'

export interface TextualCallLeak {
  kind: TextualCallLeakKind
  /** 供日志与响应头展示的短标签（与 `kind` 同名，另给一眼能读的说明由调用方拼）。 */
  marker: string
}

/** 正文任何位置的 DSML 特殊 token（开/闭、invoke、parameter、calls）。 */
const DSML_TOKEN_ANYWHERE = new RegExp(`</?${DSML_BAR}+DSML${DSML_BAR}+`)
/** `<function=foo>` / `<function_calls>`：Qwen 系把调用写成标签的形态。 */
const FUNCTION_TAG_AT_START = /^<function(?:=?[a-zA-Z0-9_.:-]*|_calls)?[\s>]/i

/**
 * 判断一段 assistant 正文是否是「没变成结构化调用的工具调用」。
 *
 * 只回答形态问题，不判断调用该不该被还原 —— 还原策略在 `dsmlToolCalls.ts`，
 * 那里连「工具名不在声明里也还原」都写明了理由。
 */
export function detectTextualToolCallLeak(content: string): TextualCallLeak | null {
  if (typeof content !== 'string' || content.trim() === '') return null

  const head = content.trimStart()
  if (DSML_OPEN_AT_START.test(head)) return { kind: 'dsml-block', marker: 'dsml-block' }
  if (head.startsWith(TOOL_CALL_TAGS.open)) return { kind: 'tool-call-block', marker: 'tool-call-block' }
  if (FUNCTION_TAG_AT_START.test(head)) return { kind: 'function-tag', marker: 'function-tag' }
  if (hasDanglingCallClosers(content)) {
    return { kind: 'dangling-closers', marker: 'dangling-closers' }
  }
  if (DSML_TOKEN_ANYWHERE.test(content)) {
    return { kind: 'dsml-token-anywhere', marker: 'dsml-token-anywhere' }
  }
  return null
}

/** 响应头 `X-ModelPort-Params-Dropped` 之外的另一条可观察事实，见 `chat.ts` 的接线。 */
export const TOOL_CALL_LEAK_HEADER = 'X-ModelPort-ToolCall-Leak'
