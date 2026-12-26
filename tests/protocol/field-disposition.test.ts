/**
 * 契约快照 × 处置登记表的双向校验（报告 P0-③）。
 *
 * 为什么要有这一格：`response_format` 被静默剥掉、Responses 的 31 个出向字段
 * 一直缺席，都不是「不知道官方有什么」，而是「没人拿官方全集对过一遍」。
 * 这里把官方 `*.d.ts` 快照固化进仓库，要求每个字段在
 * `docs/protocol/field-disposition.json` 里有且仅有 map / pass / reject / drop
 * 之一 —— SDK 升版后重新抓快照，多出来的字段没有结论就红，逼着先想清楚再发版。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PARAMS_DROPPED_HEADER, droppedParametersOf } from '../../src/main/proxy/parameterPolicy.ts'
import type { ChatCompletionRequest } from '../../src/main/proxy/types.ts'
import { responsesEchoOf } from '../../src/shared/responsesEcho.ts'
import {
  chatResponseToResponseBody,
  createResponsesStreamTranslator,
  responsesToChatRequest,
  responsesUnsupportedParams,
} from '../../src/shared/responsesInbound.ts'
import {
  anthropicToChatRequest,
  chatResponseToAnthropicMessage,
  createAnthropicStreamTranslator,
} from '../../src/shared/anthropicWire.ts'

const ROOT = process.cwd()
const DOCS = join(ROOT, 'docs', 'protocol')
const DISPOSITIONS = ['map', 'pass', 'reject', 'drop'] as const

/** 响应头 / 请求日志里真正存在的「丢弃出口」；登记 drop 时必须声明它 */
const KNOWN_OBSERVED = new Set<string>([
  PARAMS_DROPPED_HEADER,
  'X-ModelPort-Anthropic-Dropped',
  'X-ModelPort-Tools-Dropped',
  'X-ModelPort-ToolCall-Leak',
])

type FieldEntry = {
  disposition: string
  to?: string
  note?: string
  plannedIn?: string
  outOfScope?: boolean
  builtin?: { disposition: string; observed?: string; note?: string }
}
type Surface = {
  direction: 'inbound' | 'outbound'
  contract: string
  interface: string
  entry: string
  fields: Record<string, FieldEntry>
}
type Doc = { version: number; surfaces: Record<string, Surface> }

const doc = JSON.parse(readFileSync(join(DOCS, 'field-disposition.json'), 'utf8')) as Doc

/**
 * 取接口 `interface` 的顶层字段名。
 *
 * 只按 `{}` 计深度：官方类型里数组/泛型/条件类型都用 `<>`、`[]`，跟着算会让
 * 深度永久非零，字段名就全被当成嵌套吞掉（Anthropic 的
 * `MessageCreateParamsBase` 曾因此只解出 `max_tokens` 一个字段）。
 */
function topLevelFields(source: string, iface: string): string[] {
  const open = new RegExp(`export interface ${iface}\\b[^{]*\\{|export type ${iface}\\b[^=]*=\\s*\\{`)
  const hit = open.exec(source)
  assert.ok(hit, `契约里找不到接口 ${iface}`)
  let i = hit.index + hit[0].length
  const start = i
  let depth = 1
  while (i < source.length && depth > 0) {
    const c = source[i]
    if (c === '{') depth += 1
    else if (c === '}') depth -= 1
    i += 1
  }
  const body = source.slice(start, i - 1)

  const names: string[] = []
  let d = 0
  let line = ''
  for (const ch of body) {
    if (ch === '{') d += 1
    else if (ch === '}') d -= 1
    if (ch === '\n') {
      if (d === 0) pushField(line, names)
      line = ''
    } else {
      line += ch
    }
  }
  if (d === 0) pushField(line, names)
  return names
}

function pushField(line: string, out: string[]) {
  const m = /^\s*(?:readonly\s+)?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\??\s*:/.exec(line)
  if (m) out.push(m[1])
}

/** 顶层字段：对象类型走 topLevelFields；联合别名（SSE 事件类型）按 `| Member` 取。 */
function officialFields(surface: Surface): string[] {
  const source = contractSource(surface.contract)
  if (new RegExp(`export type ${surface.interface}\\b`).test(source)) {
    const hit = new RegExp(`export type ${surface.interface}\\b[^=]*=([\\s\\S]*?);`).exec(source)
    assert.ok(hit, `契约里找不到联合类型 ${surface.interface}`)
    return [...hit[1].matchAll(/\|\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1])
  }
  return topLevelFields(source, surface.interface)
}

const contractCache = new Map<string, string>()
function contractSource(file: string): string {
  const cached = contractCache.get(file)
  if (cached) return cached
  const src = readFileSync(join(DOCS, 'contracts', file), 'utf8')
  contractCache.set(file, src)
  return src
}

test('每个官方字段都有处置结论，登记表里也不留官方已删的陈旧条目', () => {
  for (const [surfaceName, surface] of Object.entries(doc.surfaces)) {
    const official = officialFields(surface)
    const registered = Object.keys(surface.fields)

    const missing = official.filter(f => !registered.includes(f))
    const stale = registered.filter(f => !official.includes(f))
    assert.deepEqual(missing, [], `${surfaceName}：官方字段缺处置 → ${missing.join(', ')}`)
    assert.deepEqual(stale, [], `${surfaceName}：登记表有官方已不存在的字段 → ${stale.join(', ')}`)
  }
})

test('处置只有四类，且各自该有的字段都填了', () => {
  for (const [surfaceName, surface] of Object.entries(doc.surfaces)) {
    for (const [name, entry] of Object.entries(surface.fields)) {
      const at = `${surfaceName}.${name}`
      assert.ok(
        (DISPOSITIONS as readonly string[]).includes(entry.disposition),
        `${at}：disposition=${entry.disposition} 不在 ${DISPOSITIONS.join('/')} 内`
      )
      if (entry.disposition === 'map' || entry.disposition === 'pass') {
        assert.ok(entry.to && entry.to.length > 0, `${at}：${entry.disposition} 必须写明去向 to`)
      } else {
        assert.ok(entry.note && entry.note.length > 0, `${at}：${entry.disposition} 必须写明理由 note`)
      }
      if (entry.disposition === 'drop') {
        // 丢掉的东西要么有出口（响应头/日志），要么给出了明确的后续阶段
        assert.ok(
          entry.note || entry.plannedIn,
          `${at}：drop 必须交代出口或后续阶段`
        )
      }
    }
  }
})

test('内置供应商的剥离必须在登记表里逐一登记，并指向真实存在的响应头', () => {
  const chat = doc.surfaces['openai.chat.ChatCompletionCreateParamsBase']
  const withBuiltin = Object.entries(chat.fields).filter(([, e]) => e.builtin !== undefined)
  assert.ok(withBuiltin.length > 0, 'Chat 入向应登记内置供应商剥离的参数')

  for (const [name, entry] of withBuiltin) {
    const builtin = entry.builtin
    assert.ok(
      builtin?.disposition === 'drop' || builtin?.disposition === 'reject',
      `${name}：内置特例只能是 drop（剥了写头）或 reject（明确 400），当前 ${builtin?.disposition}`
    )
    if (builtin?.disposition === 'drop') {
      assert.ok(
        KNOWN_OBSERVED.has(builtin.observed ?? ''),
        `${name}：observed=${builtin.observed} 不是已知出口`
      )
    } else {
      assert.ok(builtin?.note && builtin.note.length > 0, `${name}：reject 必须写明为什么不能降级`)
    }
  }
})

test('登记表与 parameterPolicy 读同一份名单：报了的都被剥，剥了的都报', () => {
  const chat = doc.surfaces['openai.chat.ChatCompletionCreateParamsBase']
  const registered = Object.entries(chat.fields)
    .filter(([, e]) => e.builtin?.disposition === 'drop')
    .map(([name]) => name)

  // 用登记表里的字段名造一个「什么可剥参数都带」的请求
  const payload: Record<string, unknown> = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
  }
  for (const name of registered) payload[name] = name === 'stop' ? ['\n'] : 1

  const reported = droppedParametersOf(payload as unknown as ChatCompletionRequest, { type: 'builtin' })

  assert.deepEqual(
    [...reported].sort(),
    [...registered].sort(),
    'parameterPolicy.STRIPPED_FOR_BUILTIN 与登记表出现漂移：会「剥了没报」或「报了没剥」'
  )
  assert.equal(
    droppedParametersOf(payload as unknown as ChatCompletionRequest, { type: 'custom' }).length,
    0,
    '自定义供应商原样透传，名单必须为空'
  )
})

test('已知事故被钉死：Chat 的 response_format 对内置供应商是「剥 + 写头」', () => {
  const entry = doc.surfaces['openai.chat.ChatCompletionCreateParamsBase'].fields.response_format
  assert.ok(entry, 'response_format 必须在 Chat 入向登记')
  assert.equal(entry.builtin?.disposition, 'drop')
  assert.equal(entry.builtin?.observed, PARAMS_DROPPED_HEADER)
})

test('Responses 出向的回显字段与登记一致，未回显的都留了后续阶段', () => {
  const surface = doc.surfaces['openai.responses.Response']
  const mapped = Object.entries(surface.fields)
    .filter(([, e]) => e.disposition === 'map')
    .map(([name]) => name)
    .sort()
  // 骨架 9 项 + 请求回声 24 项 + 动态 completed_at。改回显字段必须同步改这里并补行为测试。
  assert.deepEqual(mapped, [
    'background', 'completed_at', 'conversation', 'created_at', 'error', 'id',
    'incomplete_details', 'instructions', 'max_output_tokens', 'max_tool_calls',
    'metadata', 'model', 'moderation', 'object', 'output', 'parallel_tool_calls',
    'previous_response_id', 'prompt', 'prompt_cache_key', 'prompt_cache_options',
    'prompt_cache_retention', 'reasoning', 'safety_identifier', 'service_tier',
    'status', 'temperature', 'text', 'tool_choice', 'tools', 'top_logprobs', 'top_p',
    'truncation', 'usage', 'user',
  ])

  const droppedWithoutPlan = Object.entries(surface.fields)
    .filter(([, e]) => e.disposition === 'drop' && e.plannedIn === undefined && e.outOfScope !== true)
    .map(([name]) => name)
  assert.deepEqual(droppedWithoutPlan, [], '未回显字段要么写明计划阶段，要么标 outOfScope（本代理设计上不提供）')
})


/* ------------------------------------------------------- 行为与登记对拍 */

type Payload = Record<string, any>

function sseEventsOf(text: string): string[] {
  return [...new Set([...text.matchAll(/^event: (.+)$/gm)].map(m => m[1].trim()))]
}

test('Responses 出向回声：chatResponseToResponseBody 实际输出的键与登记表 map 集合逐一相等', () => {
  const request = {
    model: 'm',
    input: 'hi',
    instructions: 'be brief',
    metadata: { k: 'v' },
    parallel_tool_calls: false,
    temperature: 0.2,
    top_p: 0.9,
    tool_choice: 'auto',
    tools: [{ type: 'function', name: 'f', parameters: { type: 'object', properties: {} } }],
    max_output_tokens: 64,
    max_tool_calls: 3,
    moderation: { model: 'omni-moderation-latest' },
    prompt_cache_key: 'pk',
    prompt_cache_options: { mode: 'explicit', ttl: '12h' },
    prompt_cache_retention: '24h',
    reasoning: { effort: 'high' },
    safety_identifier: 's1',
    service_tier: 'auto',
    text: { format: { type: 'text' }, verbosity: 'low' },
    top_logprobs: 2,
    truncation: 'disabled',
    user: 'u1',
  }
  const chatRequest = responsesToChatRequest(request, { model: 'm', stream: false })
  const echo = responsesEchoOf({ request, chatRequest })
  const body = chatResponseToResponseBody(
    {
      id: 'chatcmpl-1',
      created: 123,
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    },
    { model: 'm', fallbackId: 'req', echo },
  ) as Payload
  const registered = Object.entries(doc.surfaces['openai.responses.Response'].fields)
    .filter(([, entry]) => entry.disposition === 'map')
    .map(([name]) => name)
    .sort()
  assert.deepEqual(Object.keys(body).sort(), registered)
})

test('Responses 流事件登记与翻译器实际发出的事件一致', () => {
  const surface = doc.surfaces['openai.responses.ResponseStreamEvent']
  const expected = Object.entries(surface.fields)
    .filter(([, entry]) => entry.disposition === 'map')
    .map(([, entry]) => entry.to as string)
    .sort()
  const chunk = (delta: Payload, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-x', created: 1, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

  let out = ''
  const text = createResponsesStreamTranslator({ model: 'm', fallbackId: 'r' })
  out += text.push(chunk({ content: 'hi' })) + text.push(chunk({}, 'stop')) + text.end()
  const refusal = createResponsesStreamTranslator({ model: 'm', fallbackId: 'r' })
  out += refusal.push(chunk({ refusal: 'no' })) + refusal.push(chunk({}, 'stop')) + refusal.end()
  const tool = createResponsesStreamTranslator({ model: 'm', fallbackId: 'r' })
  out += tool.push(chunk({
    tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"a":' } }],
  }))
  out += tool.push(chunk({
    tool_calls: [{ index: 0, function: { arguments: '1}' } }],
  }))
  out += tool.push(chunk({}, 'tool_calls')) + tool.end()
  const custom = createResponsesStreamTranslator({ model: 'm', fallbackId: 'r', freeformTools: ['apply_patch'] })
  out += custom.push(chunk({
    tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' } }],
  }))
  out += custom.push(chunk({}, 'tool_calls')) + custom.end()
  const incomplete = createResponsesStreamTranslator({ model: 'm', fallbackId: 'r' })
  out += incomplete.push(chunk({ content: 'cut' })) + incomplete.push(chunk({}, 'length')) + incomplete.end()
  out += createResponsesStreamTranslator({ model: 'm', fallbackId: 'r' }).fail('boom')

  assert.deepEqual(sseEventsOf(out).sort(), expected)
})

test('Anthropic 流事件登记与翻译器实际发出的事件一致', () => {
  const surface = doc.surfaces['anthropic.messages.RawMessageStreamEvent']
  const expected = Object.entries(surface.fields)
    .filter(([, entry]) => entry.disposition === 'map')
    .map(([, entry]) => entry.to as string)
    .sort()
  const chunk = (delta: Payload, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-y', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const translator = createAnthropicStreamTranslator({ model: 'm', fallbackId: 'a' })
  const out = translator.push(chunk({ content: 'hi' })) + translator.push(chunk({}, 'stop')) + translator.end()
  assert.deepEqual(sseEventsOf(out).sort(), expected)
})

test('登记表里的映射与源码实际转换一致（Responses / Anthropic 关键字段）', () => {
  const chat = responsesToChatRequest(
    {
      model: 'm',
      input: 'hi',
      text: { format: { type: 'json_schema', name: 'x', schema: { type: 'object' } } },
      reasoning: { effort: 'high' },
      prompt_cache_key: 'pk',
    },
    { model: 'm', stream: false },
  ) as Payload
  assert.deepEqual(chat.response_format, {
    type: 'json_schema',
    json_schema: { name: 'x', schema: { type: 'object' } },
  })
  assert.equal(chat.reasoning_effort, 'high')
  assert.equal(chat.prompt_cache_key, 'pk')

  assert.ok(responsesUnsupportedParams({ conversation: { id: 'c1' } }).includes('conversation'))
  assert.ok(responsesUnsupportedParams({ background_options: {} }).includes('background_options'))

  const { request: anthropicReq, dropped } = anthropicToChatRequest(
    {
      model: 'm',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      metadata: { user_id: 'u' },
    },
    { model: 'm', stream: false },
  ) as { request: Payload; dropped: string[] }
  assert.equal(anthropicReq.reasoning_effort, 'high')
  assert.ok(dropped.includes('body:thinking.budget_tokens'))
  assert.ok(dropped.includes('body:metadata'))
  const withEffort = anthropicToChatRequest(
    { model: 'm', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], output_config: { effort: 'medium' } },
    { model: 'm', stream: false },
  ) as { request: Payload }
  assert.equal(withEffort.request.reasoning_effort, 'medium')

  const message = chatResponseToAnthropicMessage(
    {
      id: 'chatcmpl-1',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 3, cache_creation_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    },
    { model: 'm' },
  ) as Payload
  assert.equal(message.usage.input_tokens, 5)
  assert.equal(message.usage.output_tokens, 5)
  assert.equal(message.usage.cache_read_input_tokens, 3)
  assert.equal(message.usage.cache_creation_input_tokens, 2)
  assert.deepEqual(message.usage.output_tokens_details, { thinking_tokens: 2 })
})
