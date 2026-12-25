/**
 * 入向 Responses API（客户端打 `/v1/responses`）的编解码契约测试。
 *
 * 只证纯函数这一层：投影对不对、缺席有没有被伪装成正常值、流的骨架配不配对。
 * 「回环真的打得通、头真的带得出去」那一层在 `tests/routes/responses-inbound.test.ts`，
 * 两边不重复。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  chatResponseToResponseBody,
  createResponsesStreamTranslator,
  freeformToolNamesOf,
  namespaceChildrenOf,
  namespacedToolName,
  responsesHasInput,
  responsesToChatRequest,
  responsesUnsupportedParams,
  undeliverableToolDeclarations,
} from '../../src/shared/responsesInbound.ts'

type Payload = Record<string, any>

/* ------------------------------------------------------------------ 请求投影 */

test('instructions 落回 system，input 字符串落回 user', () => {
  const request = responsesToChatRequest(
    { instructions: 'Be terse.', input: 'hi' },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.messages, [
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: 'hi' },
  ])
  assert.equal(request.model, 'auto')
})

test('instructions 也接受分片数组形态', () => {
  const request = responsesToChatRequest(
    { instructions: [{ type: 'input_text', text: 'A' }, { type: 'input_text', text: 'B' }] },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.messages, [{ role: 'system', content: 'AB' }])
})

test('developer 角色折成 system；reasoning 进 reasoning_content，不进正文', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'dev order' }] },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'private chain' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.messages, [
    { role: 'system', content: 'dev order' },
    // 没有紧随其后的 assistant 时，思考项单独落成一条 assistant；content 仍为 null。
    { role: 'assistant', content: null, reasoning_content: 'private chain' },
    { role: 'user', content: 'hello' },
  ])
})

test('function_call 与 function_call_output 按原顺序投影，且调用与结果相邻', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { role: 'user', content: 'weather?' },
        { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"SF"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
      ],
    },
    { model: 'auto', stream: false },
  )

  // 工具结果一旦与产生它的调用分离，上游会当成「没有对应调用的工具结果」直接拒。
  assert.deepEqual(request.messages, [
    { role: 'user', content: 'weather?' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
  ])
})

test('function_call_output 的 output 也接受分片数组', () => {
  const request = responsesToChatRequest(
    { input: [{ type: 'function_call_output', call_id: 'c', output: [{ type: 'output_text', text: 'x' }] }] },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.messages, [{ role: 'tool', tool_call_id: 'c', content: 'x' }])
})

/**
 * 工具结果里的图片必须原样转给上游（2026-11-18 现网）。
 *
 * Codex 的 `view_image` 返回 `[{type:'input_image', image_url}]`；旧实现只取文本，
 * tool 消息的 content 因此是空串，模型把「结果为空」读成「调用没生效」——同一次
 * 会话里 6 秒内对同一个文件重复调用，48 张截图全部落在空结果上，用户看到的就是
 * 「反复啰嗦、推进不动」。图片是这条工具调用的**语义本体**，不能当装饰丢掉。
 */
test('工具结果里的 input_image 转成 chat 的 content 数组，不退化成空结果', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const request = responsesToChatRequest(
    {
      input: [
        { type: 'function_call', call_id: 'call_img', name: 'view_image', arguments: '{"path":"/tmp/a.png"}' },
        { type: 'function_call_output', call_id: 'call_img', output: [{ type: 'input_image', image_url: dataUrl }] },
      ],
    },
    { model: 'auto', stream: false },
  )

  const tool = request.messages.find(m => m.role === 'tool') as Payload
  assert.ok(Array.isArray(tool.content), '带图片的工具结果必须是数组，不能是空串')
  assert.deepEqual(tool.content, [{ type: 'image_url', image_url: { url: dataUrl } }])

  // 负控：纯文本结果仍用字符串，老上游对数组形态的兼容性参差
  const textOnly = responsesToChatRequest(
    { input: [{ type: 'function_call_output', call_id: 'c2', output: [{ type: 'output_text', text: 'ok' }] }] },
    { model: 'auto', stream: false },
  )
  assert.equal((textOnly.messages.find(m => m.role === 'tool') as Payload).content, 'ok')
})

/**
 * 并行调用必须落在**同一条** assistant 上（2026-11-12 现网 400）：
 * `invalid params, tool call result does not follow tool call (2013)`。
 * Responses 的 input 是一次调用一个 item，逐 item 落成多条 assistant 会让结果
 * 与自己的调用之间隔着另一条 assistant，严格上游当场拒收整轮。
 */
test('并行 function_call 并进同一条 assistant，结果紧随其后', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { role: 'user', content: 'run both' },
        { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{"cmd":"ls"}' },
        { type: 'function_call', call_id: 'call_b', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call_output', call_id: 'call_a', output: 'a' },
        { type: 'function_call_output', call_id: 'call_b', output: 'b' },
      ],
    },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.messages, [
    { role: 'user', content: 'run both' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } },
        { id: 'call_b', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_a', content: 'a' },
    { role: 'tool', tool_call_id: 'call_b', content: 'b' },
  ])
})

test('调用之间的思考项挂到那条 assistant 上，不插一条新的', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{}' },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think' }] },
        { type: 'function_call', call_id: 'call_b', name: 'exec_command', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_a', output: 'a' },
        { type: 'function_call_output', call_id: 'call_b', output: 'b' },
      ],
    },
    { model: 'auto', stream: false },
  )

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 3)
  assert.deepEqual(messages[0], {
    role: 'assistant',
    content: null,
    reasoning_content: 'think',
    tool_calls: [
      { id: 'call_a', type: 'function', function: { name: 'exec_command', arguments: '{}' } },
      { id: 'call_b', type: 'function', function: { name: 'exec_command', arguments: '{}' } },
    ],
  })
  assert.deepEqual(messages[1], { role: 'tool', tool_call_id: 'call_a', content: 'a' })
  assert.deepEqual(messages[2], { role: 'tool', tool_call_id: 'call_b', content: 'b' })
})

test('调用与结果之间的思考项不制造额外的 assistant', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{}' },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think' }] },
        { type: 'function_call_output', call_id: 'call_a', output: 'a' },
      ],
    },
    { model: 'auto', stream: false },
  )

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'assistant')
  assert.equal(messages[0].reasoning_content, 'think')
  assert.deepEqual(messages[1], { role: 'tool', tool_call_id: 'call_a', content: 'a' })
})

test('自由文本调用与普通调用同批时也并进一条 assistant', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { type: 'custom_tool_call', call_id: 'call_p', name: 'apply_patch', input: 'PATCH' },
        { type: 'function_call', call_id: 'call_e', name: 'exec_command', arguments: '{}' },
        { type: 'custom_tool_call_output', call_id: 'call_p', output: 'ok' },
        { type: 'function_call_output', call_id: 'call_e', output: 'ok' },
      ],
    },
    { model: 'auto', stream: false },
  )

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 3)
  assert.deepEqual(messages[0].tool_calls, [
    { id: 'call_p', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"PATCH"}' } },
    { id: 'call_e', type: 'function', function: { name: 'exec_command', arguments: '{}' } },
  ])
})

test('input_image 折成 chat 的 image_url 分片，文本与图片混排时保留两样', () => {
  const request = responsesToChatRequest(
    {
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'what is in this?' },
            { type: 'input_image', image_url: 'https://example.test/a.png' },
          ],
        },
      ],
    },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is in this?' },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
      ],
    },
  ])
})

test('tools 的字段从 tool 自身嵌回 chat 的 function', () => {
  const request = responsesToChatRequest(
    {
      input: 'hi',
      tools: [{ type: 'function', name: 'get_weather', description: 'd', parameters: { type: 'object', properties: {} } }],
      tool_choice: { type: 'function', name: 'get_weather' },
    },
    { model: 'auto', stream: false },
  )

  assert.deepEqual(request.tools, [
    { type: 'function', function: { name: 'get_weather', description: 'd', parameters: { type: 'object', properties: {} } } },
  ])
  assert.deepEqual(request.tool_choice, { type: 'function', function: { name: 'get_weather' } })
})

test('tool_choice 的字符串形态直通', () => {
  assert.equal(responsesToChatRequest({ input: 'x', tool_choice: 'required' }, { model: 'auto', stream: false }).tool_choice, 'required')
})

test('namespace 分组的子工具展开成 mcp__<ns>__<child>，不是一条假函数', () => {
  const request = responsesToChatRequest(
    {
      input: 'x',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } },
        {
          type: 'namespace',
          name: 'multi_agent_v1',
          description: 'Tools for spawning and managing sub-agents.',
          tools: [
            { type: 'function', name: 'spawn_agent', description: 'Spawn a sub-agent.' },
            { type: 'function', name: 'list_agents', parameters: { type: 'object', properties: {} } },
          ],
        },
        { type: 'web_search', external_web_access: true },
      ],
      tool_choice: 'auto',
    },
    { model: 'auto', stream: false },
  )

  // 客户端 tools/router.rs 认的是 MCP 形状的调用名；压成同名空参函数只会得到
  // `unsupported call`（实测 19 次），整组丢弃又会让这 20 多个能力彻底消失。
  assert.deepEqual((request.tools as Payload[]).map(tool => tool.function.name), [
    'exec_command',
    'mcp__multi_agent_v1__spawn_agent',
    'mcp__multi_agent_v1__list_agents',
  ])
  const spawn = (request.tools as Payload[])[1].function
  assert.equal(spawn.description, 'Spawn a sub-agent.')
  // 没有 parameters 的子工具补空 schema，严格上游才不会拒收整条请求。
  assert.deepEqual(spawn.parameters, { type: 'object', properties: {} })
  assert.equal(request.tool_choice, 'auto')
})

test('工具全被挡下时不带 tool_choice：空工具集上没有可选对象', () => {
  const request = responsesToChatRequest(
    {
      input: 'x',
      tools: [{ type: 'web_search' }],
      tool_choice: 'required',
    },
    { model: 'auto', stream: false },
  )
  assert.equal(request.tools, undefined)
  assert.equal(request.tool_choice, undefined)
})

test('挡下的声明只报真正的无名条目：namespace 已展开、chat 形状名字取 function.name', () => {
  assert.deepEqual(
    undeliverableToolDeclarations({
      tools: [
        { type: 'function', name: 'exec_command' },
        // chat 形状：名字嵌在 function 里，本来就能送出去，不能报成 dropped。
        { type: 'function', function: { name: 'read_file' } },
        { type: 'namespace', name: 'codex_app', tools: [{ type: 'function', name: 'list_projects' }] },
        { type: 'web_search' },
      ],
    }),
    [{ kind: 'web_search', name: '' }],
  )
  assert.deepEqual(undeliverableToolDeclarations({ input: 'x' }), [])
})

test('namespace 子工具能逐项取出来，展开名与分组名一致', () => {
  assert.deepEqual(
    namespaceChildrenOf({
      tools: [
        { type: 'function', name: 'exec_command' },
        {
          type: 'namespace',
          name: 'codex_app',
          tools: [
            { type: 'function', name: 'list_projects', description: 'List projects.', input_schema: { type: 'object' } },
            { type: 'custom', name: 'attach_artifact' },
            { type: 'function' },
          ],
        },
      ],
    }),
    [
      { namespace: 'codex_app', name: 'list_projects', description: 'List projects.', parameters: { type: 'object' } },
      { namespace: 'codex_app', name: 'attach_artifact', description: '', parameters: undefined },
    ],
  )
  assert.equal(namespacedToolName('codex_app', 'list_projects'), 'mcp__codex_app__list_projects')
})

test('子工具名已经是完整三段时不再拼前缀（否则客户端 unsupported call）', () => {
  // 2026-11-20 现网：Codex 0.169.0-alpha.11.1 把子工具声明成
  // `mcp__codex_app__read_thread`，网关又拼了一次前缀，模型准确复现了
  // `mcp__codex_app__mcp__codex_app__read_thread`，客户端回
  // `unsupported call: mcp__mcp__codex_app__read_thread`。
  assert.equal(
    namespacedToolName('codex_app', 'mcp__codex_app__read_thread'),
    'mcp__codex_app__read_thread',
  )
  assert.equal(
    namespacedToolName('codex_app', 'mcp__codex_app__list_artifacts'),
    'mcp__codex_app__list_artifacts',
  )
  // 裸名照常拼。
  assert.equal(namespacedToolName('multi_agent_v1', 'spawn_agent'), 'mcp__multi_agent_v1__spawn_agent')
})

test('参数改名与直通：max_output_tokens、text.format、reasoning.effort', () => {
  const request = responsesToChatRequest(
    {
      input: 'x',
      max_output_tokens: 512,
      temperature: 0.3,
      top_p: 0.9,
      prompt_cache_key: 'sess-42',
      text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: true } },
      reasoning: { effort: 'high' },
      parallel_tool_calls: false,
    },
    { model: 'auto', stream: false },
  )

  assert.equal(request.max_tokens, 512)
  assert.equal(request.temperature, 0.3)
  assert.equal(request.top_p, 0.9)
  // 缓存亲和键两边同名，必须原样带走：丢了客户端只会上游「变慢了」而查不出原因。
  assert.equal(request.prompt_cache_key, 'sess-42')
  assert.deepEqual(request.response_format, {
    type: 'json_schema',
    json_schema: { name: 'answer', schema: { type: 'object' }, strict: true },
  })
  assert.equal(request.reasoning_effort, 'high')
  assert.equal(request.parallel_tool_calls, false)
})

test('没发 prompt_cache_key 时不造一个空串', () => {
  const request = responsesToChatRequest({ input: 'x' }, { model: 'auto', stream: false })

  assert.equal(request.prompt_cache_key, undefined)
})

test('reasoning.effort=auto 没有 chat 对应值：丢掉而不是猜档位', () => {
  const request = responsesToChatRequest({ input: 'x', reasoning: { effort: 'auto' } }, { model: 'auto', stream: false })

  assert.equal(request.reasoning_effort, undefined)
})

test('流式主动要 usage，非流式不带', () => {
  const streaming = responsesToChatRequest({ input: 'x', stream: true }, { model: 'auto', stream: true })
  assert.equal(streaming.stream, true)
  assert.deepEqual(streaming.stream_options, { include_usage: true })

  const buffered = responsesToChatRequest({ input: 'x' }, { model: 'auto', stream: false })
  assert.equal(buffered.stream, undefined)
  assert.equal(buffered.stream_options, undefined)
})

/* ------------------------------------------------------------------ 拒绝与容忍 */

test('要求「网关记得上一次」的参数点名拒绝', () => {
  assert.deepEqual(responsesUnsupportedParams({ previous_response_id: 'resp_1' }), ['previous_response_id'])
  assert.deepEqual(responsesUnsupportedParams({ background: true }), ['background'])
  assert.deepEqual(responsesUnsupportedParams({ conversation: 'conv_1' }), ['conversation'])
  assert.deepEqual(responsesUnsupportedParams({ conversation: { id: 'conv_1' } }), ['conversation'])
  assert.deepEqual(responsesUnsupportedParams({ background_options: {} }), ['background_options'])
  assert.deepEqual(
    responsesUnsupportedParams({ input: [{ type: 'item_reference', id: 'item_1' }] }),
    ['input[].item_reference'],
  )
  assert.deepEqual(
    responsesUnsupportedParams({ previous_response_id: 'resp_1', background: true }),
    ['previous_response_id', 'background'],
  )
})

test('可容忍的 responses 专有字段不拒绝（Codex 每次固定发 truncation）', () => {
  assert.deepEqual(
    responsesUnsupportedParams({
      input: 'x',
      truncation: 'disabled',
      store: true,
      metadata: { u: '1' },
      include: ['reasoning.encrypted_content'],
      service_tier: 'priority',
      background: false,
    }),
    [],
  )
})

test('空 input 判不出来不等于没有输入：instructions-only 也算有内容', () => {
  assert.equal(responsesHasInput({ instructions: 'only system' }), true)
  assert.equal(responsesHasInput({ input: '' }), false)
  assert.equal(responsesHasInput({ input: [] }), false)
  assert.equal(responsesHasInput({}), false)
  assert.equal(responsesHasInput({ input: 'hi' }), true)
})

/* ------------------------------------------------------------------ 非流式响应 */

const chatCompletion = (over: Payload = {}): Payload => ({
  id: 'chatcmpl-abc123',
  object: 'chat.completion',
  created: 1700000000,
  model: 'antp-upstream',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 },
  ...over,
})

test('chat completion → response 对象：正文进 output_text', () => {
  const response = chatResponseToResponseBody(chatCompletion(), { model: 'auto', fallbackId: 'req-1' }) as Payload

  assert.equal(response.object, 'response')
  assert.equal(response.id, 'resp_abc123')
  assert.equal(response.status, 'completed')
  assert.equal(response.model, 'auto', '回显客户端点名的模型，不是上游那个真名')
  assert.equal(response.created_at, 1700000000)
  assert.deepEqual(response.output, [
    {
      id: 'msg_abc123',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'hello', annotations: [] }],
    },
  ])
  assert.deepEqual(response.usage, { input_tokens: 21, output_tokens: 7, total_tokens: 28 })
})

test('usage 上游没报就是 null，不补 0', () => {
  const response = chatResponseToResponseBody(chatCompletion({ usage: null }), { model: 'auto', fallbackId: 'r' }) as Payload

  assert.equal(response.usage, null)
})

test('tool_calls 投影成 function_call 项，排在 message 之后', () => {
  const response = chatResponseToResponseBody(
    chatCompletion({
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'one moment',
          tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
    }),
    { model: 'auto', fallbackId: 'r' },
  ) as Payload

  assert.deepEqual(response.output.map(item => item.type), ['message', 'function_call'])
  assert.deepEqual(response.output[1], {
    id: 'fc_9',
    type: 'function_call',
    status: 'completed',
    call_id: 'call_9',
    name: 'get_weather',
    arguments: '{"city":"SF"}',
  })
})

test('refusal 不进 output_text', () => {
  const response = chatResponseToResponseBody(
    chatCompletion({ choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'no' }, finish_reason: 'stop' }] }),
    { model: 'auto', fallbackId: 'r' },
  ) as Payload

  assert.deepEqual(response.output[0].content, [{ type: 'refusal', refusal: 'no' }])
})

test('被截断报 incomplete + 原因，不是伪造一次成功', () => {
  const response = chatResponseToResponseBody(
    chatCompletion({ choices: [{ index: 0, message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }] }),
    { model: 'auto', fallbackId: 'r' },
  ) as Payload

  assert.equal(response.status, 'incomplete')
  assert.deepEqual(response.incomplete_details, { reason: 'max_output_tokens' })
})

/* ------------------------------------------------------------------ 流式骨架 */

const frames = (text: string): string[] =>
  text
    .split('\n\n')
    .filter(frame => frame.startsWith('event:'))
    .map(frame => frame.split('\n')[0].slice(6).trim())

const decode = (text: string): Payload[] =>
  text
    .split('\n\n')
    .filter(frame => frame.includes('data: '))
    .map(frame => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as Payload)

test('文本流：恰好一套骨架，一个结尾，没有 [DONE]', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r1' })
  let out = ''
  out += t.push('data: {"id":"chatcmpl-z","choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n')
  out += t.push('data: {"id":"chatcmpl-z","choices":[{"index":0,"delta":{"content":"，世界"}}]}\n\n')
  out += t.push('data: {"id":"chatcmpl-z","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":900,"completion_tokens":17}}\n\n')
  out += t.push('data: [DONE]\n\n')
  out += t.end()

  assert.deepEqual(frames(out), [
    'response.created',
    'response.in_progress',
    'response.output_item.added',
    'response.content_part.added',
    'response.output_text.delta',
    'response.output_text.delta',
    'response.output_text.done',
    'response.content_part.done',
    'response.output_item.done',
    'response.completed',
  ])

  const events = decode(out)
  assert.deepEqual(events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta), ['你好', '，世界'])
  assert.deepEqual(events.at(-1)?.response.usage, { input_tokens: 900, output_tokens: 17, total_tokens: 917 })
  assert.equal(events.at(-1)?.response.status, 'completed')
  assert.equal(events.at(-1)?.response.output[0].content[0].text, '你好，世界')
  assert.ok(!out.includes('[DONE]'), 'Responses 客户端不认 [DONE]')
  assert.deepEqual(
    events.map((_, i) => i).map(i => events[i].sequence_number),
    events.map((_, i) => i),
    'sequence_number 必须从 0 连续递增',
  )
})

test('工具分片：同 index 续在一个项上，arguments 逐段发', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r2' })
  let out = ''
  out += t.push('data: {"id":"chatcmpl-t","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}\n\n')
  out += t.push('data: {"id":"chatcmpl-t","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\""}}]}}]}\n\n')
  out += t.push('data: {"id":"chatcmpl-t","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"SF\\"}"}}]}}]}\n\n')
  out += t.push('data: {"id":"chatcmpl-t","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n')
  out += t.end()

  const events = decode(out)
  assert.equal(frames(out).filter(n => n === 'response.output_item.added').length, 1, '三次分片只能开一个项')
  assert.deepEqual(
    events.filter(e => e.type === 'response.function_call_arguments.delta').map(e => e.delta),
    ['{"city"', ':"SF"}'],
    '拼完再发会让客户端从逐段渲染退化成一次性出现',
  )

  const completed = events.at(-1) as Payload
  assert.equal(completed.response.status, 'completed')
  assert.deepEqual(completed.response.output, [
    { id: 'fc_a', type: 'function_call', status: 'completed', call_id: 'call_a', name: 'get_weather', arguments: '{"city":"SF"}' },
  ])
})

test('两个工具调用（index 0 与 1）开两个项，output_index 递增', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r3' })
  let out = ''
  out += t.push('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c0","function":{"name":"a","arguments":"{}"}}]}}]}\n\n')
  out += t.push('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"c1","function":{"name":"b","arguments":"{}"}}]}}]}\n\n')
  out += t.end()

  const events = decode(out)
  assert.deepEqual(events.filter(e => e.type === 'response.output_item.added').map(e => e.output_index), [0, 1])
  assert.equal(t.end(), '', '结尾事件只发一次')
})

test('帧被截在半个 JSON 上也只开一个项', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r4' })
  const whole = 'data: {"id":"chatcmpl-x","choices":[{"index":0,"delta":{"content":"ab"}}]}\n\n'
  let out = ''
  out += t.push(whole.slice(0, 20))
  out += t.push(whole.slice(20))
  out += t.end()

  assert.equal(decode(out).filter(e => e.type === 'response.output_item.added').length, 1)
  assert.ok(out.includes('event: response.completed'))
})

test('上游没报 usage 时 completed 的 usage 是 null', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r5' })
  let out = ''
  out += t.push('data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n')
  out += t.end()

  assert.equal(decode(out).at(-1)?.response.usage, null)
})

test('finish_reason=length → response.incomplete（不是 completed）', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r6' })
  let out = ''
  out += t.push('data: {"choices":[{"index":0,"delta":{"content":"cut"},"finish_reason":"length"}]}\n\n')
  out += t.end()

  const events = decode(out)
  assert.equal(events.at(-1)?.type, 'response.incomplete')
  assert.deepEqual(events.at(-1)?.response.incomplete_details, { reason: 'max_output_tokens' })
})

test('上游错误帧 → response.failed，且不再补 completed', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r7' })
  let out = ''
  out += t.push('data: {"error":{"message":"boom","code":"server_error"}}\n\n')
  out += t.end()

  assert.deepEqual(frames(out), ['response.failed'])
  assert.equal(decode(out)[0].response.error.message, 'boom')
})

test('传输层异常：一条 response.failed，之后再 push 也不出正文', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r8' })
  const failed = t.fail('connection reset')

  assert.deepEqual(frames(failed), ['response.failed'])
  assert.equal(decode(failed)[0].response.error.message, 'connection reset')
  assert.equal(t.push('data: {"choices":[{"index":0,"delta":{"content":"late"}}]}\n\n'), '')
  assert.equal(t.end(), '')
})

test('上游一个字也没发就断线：仍给出 created 与唯一的 completed', () => {
  const t = createResponsesStreamTranslator({ model: 'auto', fallbackId: 'r9' })
  const out = t.end()

  assert.deepEqual(frames(out), [
    'response.created',
    'response.in_progress',
    'response.completed',
  ])
  assert.deepEqual(decode(out).at(-1)?.response.output, [])
})

/* ---------------- 2026-11-02：reasoning 项回灌为 assistant.reasoning_content ---------------- */

test('reasoning 项挂到紧随其后的 assistant 消息上', () => {
  const request = responsesToChatRequest({
    input: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think first' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
    ],
  }, { model: 'auto', stream: false })

  const assistant = request.messages.at(-1) as any
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, 'done')
  assert.equal(assistant.reasoning_content, 'think first')
})

test('reasoning 项挂在 function_call 上，工具轮不丢思考', () => {
  const request = responsesToChatRequest({
    input: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'need a tool' }] },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    ],
  }, { model: 'auto', stream: false })

  const assistant = request.messages.at(-1) as any
  assert.equal(assistant.reasoning_content, 'need a tool')
  assert.equal(assistant.tool_calls?.[0]?.id, 'call_1')
})

test('只有 encrypted_content 时不伪造思考文本', () => {
  const request = responsesToChatRequest({
    input: [
      { type: 'reasoning', encrypted_content: 'ciphertext' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ],
  }, { model: 'auto', stream: false })

  const assistant = request.messages.at(-1) as any
  assert.equal(assistant.reasoning_content, undefined)
})

/* ---------------------------------------------------- 自由文本（custom）工具 */

// Codex 的 apply_patch 是 `type:'custom'` 的自由文本工具：参数是一段原文，不是 JSON。
// 这一族用例钉的是「写盘为什么没发生」：声明要给出 input 契约、历史里的补丁要能回到
// 上游眼前、回来的调用项必须是 custom_tool_call（发成 function_call 客户端不执行）。
const PATCH = '*** Begin Patch\n*** Update File: src/main/proxy/compression/ccr/markers.ts\n@@\n+export const X = 1\n*** End Patch'

test('freeformToolNamesOf 只认自由文本工具，带 schema 的函数与托管工具都不算', () => {
  assert.deepEqual(
    freeformToolNamesOf({
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
        { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
        { name: 'web_search', type: 'web_search' },
        { type: 'function', name: 'no_schema_but_function' },
        { type: 'freeform', name: 'raw_prompt' },
      ],
    }),
    // 托管工具（web_search）没有「一段原文当参数」这回事，给它编造 input 契约等于
    // 替客户端改语义；只有 custom/freeform 或带 format 的才是自由文本。
    ['apply_patch', 'raw_prompt'],
  )
})

test('自由文本工具的声明折成 chat 的 input 契约：模型不再只能从 description 猜形状', () => {
  const request = responsesToChatRequest(
    {
      input: 'go',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
        { type: 'custom', name: 'apply_patch', description: 'Apply a patch', format: { type: 'text' } },
      ],
    },
    { model: 'codex', stream: false },
  )

  const patch = (request.tools as Payload[]).find(tool => tool.function.name === 'apply_patch') as Payload
  // 只声明形状，不带自造说明句：`required` + `type` 已经把契约说完
  assert.deepEqual(patch.function.parameters, {
    type: 'object',
    properties: { input: { type: 'string' } },
    required: ['input'],
    additionalProperties: false,
  })
  assert.equal(patch.function.description, 'Apply a patch')
  // 函数工具自己的 schema 不被改写
  const exec = (request.tools as Payload[]).find(tool => tool.function.name === 'exec_command') as Payload
  assert.equal(exec.function.parameters.properties.cmd.type, 'string')
})

test('历史里的 custom_tool_call / custom_tool_call_output 折进消息：补丁不再从上游眼前消失', () => {
  const request = responsesToChatRequest(
    {
      input: [
        { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: PATCH },
        { type: 'custom_tool_call_output', call_id: 'c1', output: 'Success. updated 1 file' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
      ],
    },
    { model: 'codex', stream: false },
  )

  const [call, result, next] = request.messages as Payload[]
  assert.equal(call.role, 'assistant')
  assert.equal(call.content, null)
  assert.equal(call.tool_calls[0].id, 'c1')
  assert.deepEqual(JSON.parse(call.tool_calls[0].function.arguments), { input: PATCH })
  assert.equal(result.role, 'tool')
  assert.equal(result.tool_call_id, 'c1')
  assert.equal(result.content, 'Success. updated 1 file')
  assert.equal(next.role, 'user')
})

test('回来的调用项按客户端声明的类型发：自由文本发 custom_tool_call + 原文 input', () => {
  const body = chatResponseToResponseBody(
    {
      id: 'chatcmpl-a',
      choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: PATCH }) } }] }, finish_reason: 'tool_calls' }],
    },
    { model: 'codex', fallbackId: 'r1', freeformTools: ['apply_patch'] },
  )

  const item = (body.output as Payload[]).find(o => o.type === 'custom_tool_call') as Payload
  assert.equal(item.call_id, 'call_1')
  assert.equal(item.name, 'apply_patch')
  assert.equal(item.input, PATCH)
  assert.equal(item.arguments, undefined)
})

test('没声明成自由文本的照旧是 function_call（不替别的客户端改形状）', () => {
  const body = chatResponseToResponseBody(
    {
      id: 'chatcmpl-b',
      choices: [{ message: { tool_calls: [{ id: 'call_2', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }] }, finish_reason: 'tool_calls' }],
    },
    { model: 'codex', fallbackId: 'r2', freeformTools: ['apply_patch'] },
  )

  const item = (body.output as Payload[])[0] as Payload
  assert.equal(item.type, 'function_call')
  assert.equal(item.arguments, '{"cmd":"ls"}')
})

test('流式：自由文本项的骨架是 custom_tool_call，input 在收尾一次给全，不转发半截 JSON', () => {
  const t = createResponsesStreamTranslator({ model: 'codex', fallbackId: 'r3', freeformTools: ['apply_patch'] })
  let out = ''
  const args = JSON.stringify({ input: PATCH })
  const frame = (payload: Payload): string => 'data: ' + JSON.stringify(payload) + '\n\n'
  out += t.push(frame({ id: 'chatcmpl-c', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_3', function: { name: 'apply_patch', arguments: args.slice(0, 12) } }] } }] }))
  out += t.push(frame({ id: 'chatcmpl-c', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(12) } }] } }], finish_reason: 'tool_calls' }))
  out += t.push('data: [DONE]\n\n')
  out += t.end()

  const events = decode(out)
  const added = events.find(e => e.type === 'response.output_item.added') as Payload
  assert.equal(added.item.type, 'custom_tool_call')
  assert.equal(added.item.input, '')
  assert.ok(!out.includes('response.function_call_arguments.delta'), '半截 JSON 不该作为 arguments 片段发给客户端')
  const done = events.find(e => e.type === 'response.custom_tool_call_input.done') as Payload
  assert.equal(done.input, PATCH)
  const item = events.find(e => e.type === 'response.output_item.done') as Payload
  assert.equal(item.item.type, 'custom_tool_call')
  assert.equal(item.item.input, PATCH)
})

test('流式：函数工具仍然逐段发 arguments.delta（自由文本的收紧不波及普通调用）', () => {
  const t = createResponsesStreamTranslator({ model: 'codex', fallbackId: 'r4', freeformTools: ['apply_patch'] })
  let out = ''
  out += t.push('data: {"id":"chatcmpl-d","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_4","function":{"name":"exec_command","arguments":"{\\"cmd\\":"}}]}}]}\n\n')
  out += t.push('data: {"id":"chatcmpl-d","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]}}],"finish_reason":"tool_calls"}\n\n')
  out += t.push('data: [DONE]\n\n')
  out += t.end()

  assert.ok(out.includes('response.function_call_arguments.delta'))
  const item = decode(out).find(e => e.type === 'response.output_item.done') as Payload
  assert.equal(item.item.type, 'function_call')
  assert.deepEqual(JSON.parse(item.item.arguments), { cmd: 'ls' })
})

// 生产形状（2026-11-12 15:0x，chatcmpl-mwd75zvj-mhshw0）：上游把两个并行调用的
// arguments 分片**交错**下发。当时翻译器只有一个 open 槽，每换一次 index 就关掉
// 上一项、再开一个只有 index、没有 id/name 的新项；客户端把它当历史回放后，下一轮
// 直接 400 —— `assistant.tool_calls contains an invalid function call:
// messages[10].tool_calls[0].id must be a non-empty string`。
test('交错下发的两个调用各续在自己那一项上，不产生空 call_id 的项', () => {
  const t = createResponsesStreamTranslator({ model: 'codex', fallbackId: 'r6' })
  const frame = (payload: Payload): string => 'data: ' + JSON.stringify(payload) + '\n\n'
  let out = ''
  out += t.push(frame({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 1, id: 'call_a', function: { name: 'exec_command', arguments: '{"cmd":"cd /home' } },
    { index: 2, id: 'call_b', function: { name: 'exec_command', arguments: '{"cmd":"ls' } },
  ] } }] }))
  out += t.push(frame({ choices: [{ index: 0, delta: { tool_calls: [
    { index: 1, function: { arguments: '/polit"}' } },
    { index: 2, function: { arguments: ' /tmp"}' } },
  ] } }] }))
  out += t.push(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }))
  out += t.end()

  const events = decode(out)
  assert.equal(
    frames(out).filter(n => n === 'response.output_item.added').length,
    2,
    '两个调用只开两项：同 index 的续片不能另起一项',
  )
  const done = events.filter(e => e.type === 'response.output_item.done').map(e => e.item as Payload)
  assert.deepEqual(done.map(i => [i.call_id, i.name as string]), [
    ['call_a', 'exec_command'],
    ['call_b', 'exec_command'],
  ])
  assert.equal(done[0]?.call_id, 'call_a', 'call_id 不能是空串')
  assert.deepEqual(JSON.parse(String(done[0]?.arguments)), { cmd: 'cd /home/polit' })
  assert.deepEqual(JSON.parse(String(done[1]?.arguments)), { cmd: 'ls /tmp' })
})

// 非流式同一条铁律：`call_id` 为空串的历史回放给上游就是 400。上游没给 id 时按位置
// 造一个稳定 id；连名字都没有的调用客户端无从分派，直接丢弃而不是留一条空名字。
test('非流式：缺 call_id 时造稳定 id，空名字的调用丢弃', () => {
  const body = chatResponseToResponseBody({
    choices: [{
      message: {
        content: null,
        tool_calls: [
          { function: { name: 'get_weather', arguments: '{"city":"SF"}' } },
          { id: 'call_ok', function: { name: '', arguments: '{}' } },
        ],
      },
      finish_reason: 'tool_calls',
    }],
  }, { model: 'auto', fallbackId: 'rr' }) as Payload

  const output = body.output as Payload[]
  assert.equal(output.length, 1)
  assert.equal(output[0]?.call_id, 'call_rr_0')
  assert.equal(output[0]?.name, 'get_weather')
  assert.equal(output[0]?.id, 'fc_rr_0')
})

/* ------------------------------------------------ 重复注入块（goal 驱动） */

// Codex 每步追加一份 `<codex_internal_context source="goal">`，除 `Tokens used: N`
// 之外逐字相同。几十份堆在历史里，模型读到一轮一轮「再读一遍目标」，退化成整段复读。
// 折叠成一份：位置留在**第一份**（否则序列开头会变成 assistant），文本用最新那份，
// 但计数归一成 `#` ——否则字节每轮变，上游前缀缓存整段失效。
test('重复的 goal 注入只留一份，位置在原处、文本取最新并归一计数', () => {
  const injection = (tokens: number): Payload => ({
    role: 'user',
    content: [{
      type: 'input_text',
      text: `<codex_internal_context source="goal">\nObjective: ship 1.8.34\nTokens used: ${tokens}\n</codex_internal_context>`,
    }],
  })
  const request = responsesToChatRequest({
    input: [
      injection(100),
      { role: 'assistant', content: [{ type: 'output_text', text: '我会执行。' }] },
      injection(200),
      { role: 'assistant', content: [{ type: 'output_text', text: '现在调用。' }] },
      injection(300),
    ],
  }, { model: 'auto', stream: false })

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 2, '只应剩一份注入与一条合并后的 assistant')
  assert.match(String(messages[0]?.content), /Objective: ship 1\.8\.34/)
  assert.match(String(messages[0]?.content), /Tokens used: #/)
  assert.doesNotMatch(String(messages[0]?.content), /Tokens used: \d+/)
  assert.equal(messages[0]?.role, 'user')
  assert.equal(messages[1]?.role, 'assistant')
  assert.equal(messages[1]?.content, '我会执行。\n\n现在调用。')
})

test('每轮 Tokens used 递增时，折叠后的请求体字节逐轮一致', () => {
  const build = (tokens: number): string => {
    const request = responsesToChatRequest({
      input: [
        { role: 'user', content: [{ type: 'input_text', text: `<codex_internal_context source="goal">\nTokens used: ${tokens}\n</codex_internal_context>` }] },
        { role: 'assistant', content: [{ type: 'output_text', text: '继续。' }] },
        { role: 'user', content: [{ type: 'input_text', text: `<codex_internal_context source="goal">\nTokens used: ${tokens + 100}\n</codex_internal_context>` }] },
      ],
    }, { model: 'auto', stream: false })
    return JSON.stringify(request.messages)
  }
  assert.equal(build(100), build(999999), '缓存命中的判据是请求体字节一致')
})

test('只有一份 goal 注入也归一计数', () => {
  const request = responsesToChatRequest({
    input: [
      { role: 'user', content: [{ type: 'input_text', text: '<codex_internal_context source="goal">Tokens used: 42</codex_internal_context>' }] },
    ],
  }, { model: 'auto', stream: false })
  const messages = request.messages as Payload[]
  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.content, '<codex_internal_context source="goal">Tokens used: #</codex_internal_context>')
})

test('内容不同的注入一份都不删', () => {
  const request = responsesToChatRequest({
    input: [
      { role: 'user', content: [{ type: 'input_text', text: '<codex_internal_context source="goal">Alpha</codex_internal_context>' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'input_text', text: '<codex_internal_context source="goal">Beta</codex_internal_context>' }] },
    ],
  }, { model: 'auto', stream: false })

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 3)
})

test('用户真的重复说了两遍同样的话，一个字都不动', () => {
  const request = responsesToChatRequest({
    input: [
      { role: 'user', content: [{ type: 'input_text', text: '再跑一遍测试' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: '好' }] },
      { role: 'user', content: [{ type: 'input_text', text: '再跑一遍测试' }] },
    ],
  }, { model: 'auto', stream: false })

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 3)
  assert.equal(messages[0]?.content, '再跑一遍测试')
  assert.equal(messages[2]?.content, '再跑一遍测试')
})

test('删掉注入后若夹着工具调用，那条 assistant 不参与合并', () => {
  const request = responsesToChatRequest({
    input: [
      { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'a.ts' },
      { role: 'user', content: [{ type: 'input_text', text: '<codex_internal_context source="goal">X</codex_internal_context>' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: '继续。' }] },
      { role: 'user', content: [{ type: 'input_text', text: '<codex_internal_context source="goal">X</codex_internal_context>' }] },
    ],
  }, { model: 'auto', stream: false })

  const messages = request.messages as Payload[]
  assert.equal(messages.length, 4, 'assistant(tool_calls) 与后续 assistant 不能被并成一条')
  assert.ok(Array.isArray(messages[0]?.tool_calls))
})

/* ------------------------------------------- P1/P2 参数、logprobs 与截断开关 */

test('P1/P2 字段进入 chat 请求：metadata/store/service_tier/truncation/verbosity/logprobs', () => {
  const request = responsesToChatRequest(
    {
      model: 'm',
      input: 'hi',
      metadata: { trace: 't1' },
      store: true,
      service_tier: 'priority',
      safety_identifier: 's1',
      max_tool_calls: 3,
      moderation: { model: 'omni-moderation-latest' },
      prompt_cache_retention: '24h',
      prompt_cache_options: { mode: 'explicit', ttl: '12h' },
      truncation: 'disabled',
      include: ['message.output_text.logprobs', 'file_search_call.results'],
      top_logprobs: 2,
      text: { format: { type: 'text' }, verbosity: 'low' },
    },
    { model: 'm', stream: false },
  )

  assert.deepEqual(request.metadata, { trace: 't1' })
  assert.equal(request.store, true)
  assert.equal(request.service_tier, 'priority')
  assert.equal(request.safety_identifier, 's1')
  assert.equal(request.max_tool_calls, 3)
  assert.deepEqual(request.moderation, { model: 'omni-moderation-latest' })
  assert.equal(request.prompt_cache_retention, '24h')
  assert.deepEqual(request.prompt_cache_options, { mode: 'explicit', ttl: '12h' })
  assert.equal(request.truncation, 'disabled')
  assert.equal(request.disableContextTrimming, true)
  assert.deepEqual(request.include, ['message.output_text.logprobs', 'file_search_call.results'])
  assert.equal(request.logprobs, true)
  assert.equal(request.top_logprobs, 2)
  assert.equal(request.verbosity, 'low')
})

test('truncation: auto 只记录不关闭本地裁剪；无 top_logprobs 的 include 也开启 logprobs', () => {
  const auto = responsesToChatRequest(
    { input: 'hi', truncation: 'auto' },
    { model: 'm', stream: false },
  )
  assert.equal(auto.truncation, 'auto')
  assert.equal(auto.disableContextTrimming, undefined)

  const includeOnly = responsesToChatRequest(
    { input: 'hi', include: ['message.output_text.logprobs'] },
    { model: 'm', stream: false },
  )
  assert.equal(includeOnly.logprobs, true)
  assert.equal(includeOnly.top_logprobs, undefined)
})

test('prompt 依赖服务端模板库，非空即点名拒绝；空值不拦', () => {
  assert.deepEqual(responsesUnsupportedParams({ prompt: 'tmpl_1' }), ['prompt'])
  assert.deepEqual(responsesUnsupportedParams({ prompt: { id: 'tmpl_1', variables: {} } }), ['prompt'])
  assert.deepEqual(responsesUnsupportedParams({ prompt: null }), [])
  assert.deepEqual(responsesUnsupportedParams({ prompt: '' }), [])
})

test('非流式 output_text.logprobs 完整映射，service_tier 优先上游实际值', () => {
  const response = chatResponseToResponseBody(
    {
      id: 'chatcmpl-lp',
      created: 123,
      service_tier: 'priority',
      choices: [{
        message: { role: 'assistant', content: 'hi' },
        finish_reason: 'stop',
        logprobs: {
          content: [{
            token: 'hi',
            logprob: -0.25,
            top_logprobs: [{ token: 'hello', logprob: -1.5, bytes: [104, 101, 108, 108, 111] }],
          }],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    },
    { model: 'm', fallbackId: 'r', echo: { service_tier: 'auto' } },
  ) as Payload

  assert.equal(response.service_tier, 'priority')
  assert.deepEqual(response.output[0].content[0].logprobs, [{
    token: 'hi',
    bytes: [104, 105],
    logprob: -0.25,
    top_logprobs: [{ token: 'hello', bytes: [104, 101, 108, 108, 111], logprob: -1.5 }],
  }])
})

test('流式 delta/done 与最终 content 都带 logprobs，且捕获上游 service_tier', () => {
  const t = createResponsesStreamTranslator({ model: 'm', fallbackId: 'lp', echo: { service_tier: 'auto' } })
  let out = ''
  out += t.push(
    'data: {"id":"chatcmpl-lp","service_tier":"priority","choices":[{"index":0,"delta":{"content":"hi"},"logprobs":{"content":[{"token":"hi","logprob":-0.25,"top_logprobs":[{"token":"hey","logprob":-1}]}]}}]}\n\n'
  )
  out += t.push('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
  out += t.end()

  const events = out
    .split('\n\n')
    .filter(frame => frame.includes('data: '))
    .map(frame => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as Payload)
  const delta = events.find(e => e.type === 'response.output_text.delta')
  const done = events.find(e => e.type === 'response.output_text.done')
  const completed = events.at(-1)?.response

  assert.deepEqual(delta?.logprobs, [{ token: 'hi', logprob: -0.25, top_logprobs: [{ token: 'hey', logprob: -1 }] }])
  assert.deepEqual(done?.logprobs, [{ token: 'hi', logprob: -0.25, top_logprobs: [{ token: 'hey', logprob: -1 }] }])
  assert.deepEqual(completed.output[0].content[0].logprobs, [{
    token: 'hi',
    bytes: [104, 105],
    logprob: -0.25,
    top_logprobs: [{ token: 'hey', bytes: [104, 101, 121], logprob: -1 }],
  }])
  assert.equal(completed.service_tier, 'priority')
})

test('无 logprobs 时 output_text.done 仍给出官方必填的空数组', () => {
  const t = createResponsesStreamTranslator({ model: 'm', fallbackId: 'n' })
  const out = t.push('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n') + t.end()
  const done = out
    .split('\n\n')
    .filter(frame => frame.includes('data: '))
    .map(frame => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as Payload)
    .find(e => e.type === 'response.output_text.done')
  assert.deepEqual(done?.logprobs, [])
})
