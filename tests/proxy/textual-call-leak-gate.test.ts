/**
 * 结构化完整性门槛（报告 P0-①）：**声明了工具却把调用写进正文**的一发不许胜出。
 *
 * 场景来由：`auto` 池里先返回的一家如果是"把 tool_call 写成 DSML / `<tool_call>` /
 * `<function=...>` 正文"的模型，客户端读到的是「模型什么都没做」——正文被当成回答，
 * 零 `tool_calls`，agent 回合空转。这类响应状态码是 200、body 合法，任何靠状态码的
 * 换家判据都看不见它。
 *
 * 证明层次：真 `RequestForwarder.forwardAutoCompletion` 换家循环 + 真
 * `detectTextualToolCallLeak` 判据。上游替身钉在 `forwardChatCompletion` 之下，
 * 所以本文件只证明「谁胜出 / 交付的是哪一发」，不碰各家适配器。
 */
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const harness = await bootstrapStore({
  initialData: {
    providers: [],
    accounts: [],
    config: {
      proxyPort: 18998,
      proxyHost: '127.0.0.1',
      loadBalanceStrategy: 'round-robin',
      autoRouting: { enabled: true, maxAttempts: 3, stickyMinutes: 0, prefer: 'balanced', poolStrategies: [] },
    },
  },
})
after(() => harness.dispose())

const { requestForwarder } = await loadModule('main/proxy/forwarder.ts')
const { autoRouter } = await loadModule('main/proxy/autoRouter.ts')

function candidate(id: string) {
  return {
    provider: {
      id,
      name: `P ${id}`,
      type: 'custom',
      authType: 'token',
      apiEndpoint: 'https://upstream.invalid/v1',
      chatPath: '/chat/completions',
      headers: {},
      enabled: true,
      createdAt: 1,
      updatedAt: 2,
      supportedModels: [`${id}/m`],
      modelMappings: { [`${id}/m`]: 'm' },
    },
    account: {
      id: `${id}-acct`,
      providerId: id,
      name: `${id} account`,
      credentials: {},
      status: 'active',
      createdAt: 1,
      updatedAt: 2,
    },
    displayName: `${id}/m`,
    actualModel: 'm',
  }
}

/** 一份声明了工具的请求：`tools` 非空是这条门槛唯一的前置条件。 */
const REQUEST_WITH_TOOLS = {
  model: 'auto',
  messages: [{ role: 'user', content: 'ping' }],
  tools: [
    {
      type: 'function',
      function: { name: 'read_file', parameters: { type: 'object', properties: {} } },
    },
  ],
  requestId: 'req-leak-gate',
} as never

const REQUEST_WITHOUT_TOOLS = {
  model: 'auto',
  messages: [{ role: 'user', content: 'ping' }],
  requestId: 'req-leak-gate',
} as never

const CONTEXT = { requestId: 'req-leak-gate', startTime: Date.now() } as never

/** 正文形态的一发：200、body 结构合法、只是调用没进结构化通道。 */
function textualReply(content: string) {
  return {
    success: true,
    status: 200,
    body: { choices: [{ message: { role: 'assistant', content } }] },
    latency: 1,
  }
}

/** 合格的一发：真结构化调用。 */
function structuredReply(name = 'read_file') {
  return {
    success: true,
    status: 200,
    body: {
      choices: [
        {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: '{}' } }],
          },
        },
      ],
    },
    latency: 1,
  }
}

let replies: Array<() => Record<string, unknown>> = []
let calls: string[] = []

beforeEach(() => {
  replies = []
  calls = []
  autoRouter.reset()
  requestForwarder.forwardChatCompletion = (async (request: { model: string }) => {
    calls.push(request.model)
    const next = replies.shift()
    if (next === undefined) return structuredReply()
    return next()
  }) as never
})

test('首家把调用写成 DSML 正文：换下一家，客户端拿到的是结构化调用', async () => {
  replies = [
    () => textualReply('<｜｜DSML｜｜calls><｜｜DSML｜｜invoke name="read_file">'),
    () => structuredReply(),
  ]

  const outcome = await requestForwarder.forwardAutoCompletion(
    REQUEST_WITH_TOOLS,
    [candidate('a1'), candidate('a2')],
    CONTEXT,
    { baseCap: 3 }
  )

  assert.ok(outcome)
  assert.deepEqual(calls, ['a1/m', 'a2/m'], '泄漏的一发不许直接胜出')
  assert.equal(outcome.attempts, 2)
  const message = (outcome.result.body as { choices: Array<{ message: { tool_calls?: unknown[] } }> })
    .choices[0].message
  assert.equal(Array.isArray(message.tool_calls) && message.tool_calls.length, 1)
  assert.equal(outcome.result.textualCallLeak, undefined, '交付的这一发是干净的')
  assert.match(outcome.failures[0]?.reason ?? '', /写成正文|文本写出工具调用/)
})

test('全部候选都写成正文：仍交最后一发的正文，但形态挂在结果上（不升级成错误）', async () => {
  replies = [
    () => textualReply('<tool_call>{"name":"read_file","arguments":{}}</tool_call>'),
    () => textualReply('<function=read_file>{}'),
  ]

  const outcome = await requestForwarder.forwardAutoCompletion(
    REQUEST_WITH_TOOLS,
    [candidate('a1'), candidate('a2')],
    CONTEXT,
    { baseCap: 3 }
  )

  assert.ok(outcome)
  assert.deepEqual(calls, ['a1/m', 'a2/m'])
  // 换不动了就诚实交付：状态仍是 200，正文是模型原话 —— 改成错误会让客户端连
  // 这段正文都读不到，而它恰恰是运维判断「这家模型不会结构化调用」的证据。
  assert.equal(outcome.result.success, true)
  assert.equal(outcome.result.status, 200)
  assert.equal(outcome.result.textualCallLeak?.kind, 'function-tag')
})

test('流式不判：字节已经发出去，回退不可能（那一侧由 DSML tap 就地还原）', async () => {
  replies = [
    () => ({
      success: true,
      status: 200,
      stream: { pipe: () => undefined },
      body: { choices: [{ message: { content: '<tool_call>{"name":"read_file"}</tool_call>' } }] },
      latency: 1,
    }),
  ]

  const outcome = await requestForwarder.forwardAutoCompletion(
    { ...(REQUEST_WITH_TOOLS as Record<string, unknown>), stream: true } as never,
    [candidate('a1'), candidate('a2')],
    CONTEXT,
    { baseCap: 3 }
  )

  assert.ok(outcome)
  assert.deepEqual(calls, ['a1/m'], '流式一发即终，不该再打第二家')
  assert.equal(outcome.result.textualCallLeak, undefined)
})

test('没声明工具不判：正文里出现标记是讲解，不是泄漏', async () => {
  replies = [() => textualReply('DSML 的写法是 <｜｜DSML｜｜calls>，注意竖线。')]

  const outcome = await requestForwarder.forwardAutoCompletion(
    REQUEST_WITHOUT_TOOLS,
    [candidate('a1'), candidate('a2')],
    CONTEXT,
    { baseCap: 3 }
  )

  assert.ok(outcome)
  assert.deepEqual(calls, ['a1/m'])
  assert.equal(outcome.result.textualCallLeak, undefined)
})

test('已有结构化调用不判：正文里带的示例标记不构成泄漏', async () => {
  replies = [
    () => ({
      success: true,
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: '调用如下：<tool_call>{"name":"x"}</tool_call>',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
            },
          },
        ],
      },
      latency: 1,
    }),
  ]

  const outcome = await requestForwarder.forwardAutoCompletion(
    REQUEST_WITH_TOOLS,
    [candidate('a1'), candidate('a2')],
    CONTEXT,
    { baseCap: 3 }
  )

  assert.ok(outcome)
  assert.deepEqual(calls, ['a1/m'])
  assert.equal(outcome.result.textualCallLeak, undefined)
})
