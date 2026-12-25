import type { ChatCompletionRequest } from './types'

/**
 * 内置适配器无法生效、但 OpenAI 兼容客户端默认就会带的参数。
 * 静默丢弃即可，报 400 只会让客户端整体不可用；
 * response_format 也只是“希望模型输出 JSON”的提示，靠提示词同样能满足。
 */
const STRIPPED_FOR_BUILTIN = [
  'stream_options',
  'response_format',
  'top_p',
  'stop',
  'frequency_penalty',
  'presence_penalty',
  'max_tokens',
  'seed',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'prediction',
  'modalities',
  'audio',
  'service_tier',
  'reasoning',
  'top_k',
  'metadata',
  'store',
  'verbosity',
  'web_search_options',
  'safety_identifier',
  'moderation',
  'prompt_cache_options',
  'prompt_cache_retention',
] as const

export function findUnsupportedParameter(
  request: ChatCompletionRequest,
  provider: { type?: string }
): string | null {
  if (provider.type !== 'builtin') return null

  // 只有 n > 1 会真正改变响应结构，内置适配器无法满足
  if (typeof request.n === 'number' && request.n > 1) return 'n'

  return null
}

/**
 * 对内置供应商剥离无法生效的采样参数，返回新对象、不修改入参；
 * 自定义供应商原样透传，避免误删它们能识别的字段。
 */
export function stripUnsupportedForBuiltin<T extends ChatCompletionRequest>(
  request: T,
  provider: { type?: string }
): T {
  if (provider.type !== 'builtin') return request

  const raw = request as ChatCompletionRequest & Record<string, unknown>
  if (!STRIPPED_FOR_BUILTIN.some(name => raw[name] !== undefined)) return request

  const next: Record<string, unknown> = { ...raw }
  for (const name of STRIPPED_FOR_BUILTIN) {
    delete next[name]
  }
  return next as T
}

export function unsupportedParameterError(param: string) {
  return {
    error: {
      message: `Parameter "${param}" is not supported by built-in providers`,
      type: 'invalid_request_error',
      param,
      code: 'unsupported_parameter',
    },
  }
}

/**
 * 被剥离参数的响应头。名字里带 `Params` 是为了与入向翻译的
 * `X-ModelPort-Anthropic-Dropped` / `X-ModelPort-Tools-Dropped` 区分开：那两者
 * 记的是「协议之间没有对应物」，这里记的是「原样发过去对内置供应商也不生效」。
 */
export const PARAMS_DROPPED_HEADER = 'X-ModelPort-Params-Dropped'

/**
 * 这一轮实际会被 `stripUnsupportedForBuiltin` 删掉的参数名，顺序与
 * `STRIPPED_FOR_BUILTIN` 一致（确定性，便于测试与日志 diff）。
 *
 * 判据只有一条：**请求里真的带了**。没带的字段不写进名单 —— 否则每个请求都会
 * 得到一份十七个名字的清单，「剥了什么」就退化成噪音。自定义供应商原样透传，
 * 永远返回空数组。
 */
export function droppedParametersOf(
  request: ChatCompletionRequest,
  provider: { type?: string }
): string[] {
  if (provider.type !== 'builtin') return []
  const raw = request as ChatCompletionRequest & Record<string, unknown>
  return STRIPPED_FOR_BUILTIN.filter(name => raw[name] !== undefined)
}

/**
 * 响应头取值；没有被剥离的参数时返回 `undefined`（不写空头）。
 *
 * 与 `stripUnsupportedForBuiltin` 读同一份 `STRIPPED_FOR_BUILTIN`：两边各写一份
 * 名单，就会出现「剥了但没报」「报了但没剥」这种查不下去的偏差 —— 2026-12-25
 * 之前 `response_format` 被静默剥掉、JSON 模式静默变自由文本，正是缺少这一格。
 */
export function paramsDroppedHeaderValue(
  request: ChatCompletionRequest,
  provider: { type?: string }
): string | undefined {
  const dropped = droppedParametersOf(request, provider)
  return dropped.length === 0 ? undefined : dropped.join(',')
}

