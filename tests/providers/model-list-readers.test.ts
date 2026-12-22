import { test } from 'node:test'
import assert from 'node:assert/strict'

import { readModelList } from '../../src/main/providers/modelListReaders.ts'
import {
  buildAuthHeaders,
  buildRequestBody,
  buildRequestUrl,
} from '../../src/main/providers/modelListRequest.ts'

// The remaining fixture is a captured OpenAI-style payload; the retired
// web-chat envelopes (qwen-ai double-data, kimi gateway, qwen-cn, minimax,
// mimo) were removed together with those providers' readers.

test('auto reads the flat OpenAI-style list', () => {
  const result = readModelList({
    object: 'list',
    data: [
      { id: 'deepseek-chat', object: 'model', owned_by: 'DeepSeek' },
      { id: 'kimi-k2', name: 'Kimi-K2.6', object: 'model' },
    ],
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'deepseek-chat', actualModelId: 'deepseek-chat' },
    { displayName: 'Kimi-K2.6', actualModelId: 'kimi-k2' },
  ])
})

test('auto reads qwen-ai model list as captured', () => {
  const result = readModelList({
    data: [
      {
        id: 'qwen3.7-plus',
        name: 'Qwen3.7-Plus',
        object: 'model',
        owned_by: 'qwen',
        info: { id: 'qwen3.7-plus', user_id: '4a8cd1c0-a7f6-4cfa-b5dd-d6bdab408271' },
      },
    ],
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'Qwen3.7-Plus', actualModelId: 'qwen3.7-plus' },
  ])
})

test('auto reads z.ai list, including a name that equals no code', () => {
  const result = readModelList({
    data: [
      { id: 'x-preview-l', name: 'GLM-5.3-Flash', object: 'model', created: 1787422019, owned_by: 'openai' },
      { id: 'glm-5.3', name: 'GLM-5.3', object: 'model' },
    ],
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'GLM-5.3-Flash', actualModelId: 'x-preview-l' },
    { displayName: 'GLM-5.3', actualModelId: 'glm-5.3' },
  ])
})

test('an unrecognised payload is reported instead of an empty success', () => {
  for (const payload of [null, [], 'nope', 42, { models: [{ id: 'x' }] }]) {
    const result = readModelList(payload)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'unrecognized_shape')
  }
})

test('a named payload shape that carries no usable entry is empty, not unrecognized', () => {
  const result = readModelList({ data: [] }, 'openai-list')

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
})

test('asking for one reader does not silently borrow another shape', () => {
  const result = readModelList({ data: { data: [{ id: 'a', name: 'A' }] } }, 'openai-list')

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
})

test('entries without any id are skipped rather than turned into blank models', () => {
  const result = readModelList({
    data: [{ name: 'Ghost' }, { model: 'legacy-id' }, { id: 'real', name: 'Real' }],
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'legacy-id', actualModelId: 'legacy-id' },
    { displayName: 'Real', actualModelId: 'real' },
  ])
})

test('blank and whitespace-only names fall back to the id', () => {
  const result = readModelList({ data: [{ id: 'only-id', name: '   ' }] })

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [{ displayName: 'only-id', actualModelId: 'only-id' }])
})

test('openai-free-list keeps only the free slice of a mixed gateway catalogue', () => {
  const result = readModelList({
    data: [
      { id: 'kilo-auto/free', name: 'Kilo Auto Free', isFree: true },
      { id: 'paid/model', name: 'Paid Model', isFree: false },
      { id: 'paid/other', name: 'Other Paid' },
      { id: 'nvidia/nemotron:free', name: 'Nemotron (Free)', isFree: true },
    ],
  }, 'openai-free-list')

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'Kilo Auto Free', actualModelId: 'kilo-auto/free' },
    { displayName: 'Nemotron (Free)', actualModelId: 'nvidia/nemotron:free' },
  ])
})

test('a catalogue with no free model is an empty pool, not a success', () => {
  const result = readModelList({
    data: [
      { id: 'a', name: 'A', isFree: false },
      { id: 'b', name: 'B', isFree: false },
    ],
  }, 'openai-free-list')

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
})

// OpenCode Go 的 /models 把 chat 与 decision / embedding 混在一张 OpenAI 形状的清单里：
// 网关只服务 chat completions，非 chat id 一进目录就是「每个真实请求都失败」的行。
test('openai-chat-list drops entries whose type is present and not chat', () => {
  const result = readModelList({
    data: [
      { id: 'kimi-k3', name: 'Kimi K3', type: 'chat' },
      { id: 'jev-1.14', name: 'JEV 1.14', type: 'decision' },
      { id: 'text-embedding-3-small', name: 'Text Embedding 3 Small', type: 'embedding' },
      { id: 'reranker', name: 'Reranker', type: 'rerank' },
    ],
  }, 'openai-chat-list')

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'Kimi K3', actualModelId: 'kimi-k3' },
  ])
})

// 没有 type 字段的条目不能因为「字段缺席」而被丢掉 —— 缺席必须留在清单里，
// 而不是变成一个错误的「这家只有这些模型」的答案。
test('openai-chat-list keeps entries without a type field', () => {
  const result = readModelList({
    data: [
      { id: 'legacy-id', object: 'model' },
      { id: 'typed', name: 'Typed', type: 'chat' },
      { id: 'lost', name: 'Lost', type: 'decision' },
    ],
  }, 'openai-chat-list')

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'legacy-id', actualModelId: 'legacy-id' },
    { displayName: 'Typed', actualModelId: 'typed' },
  ])
})

test('an all-non-chat catalogue is an empty pool, not a success', () => {
  const result = readModelList({
    data: [
      { id: 'e1', name: 'E1', type: 'embedding' },
      { id: 'd1', name: 'D1', type: 'decision' },
    ],
  }, 'openai-chat-list')

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
})

test('auto does not adopt the chat filter: a plain list with a type field still reads whole', () => {
  // auto 逐个试读取器，openai-list 先命中 —— 混合清单只有在目录显式声明
  // modelsReader 时才被过滤，别的上游形状不能被波及。
  const result = readModelList({
    data: [
      { id: 'chat-a', type: 'chat' },
      { id: 'embed-b', type: 'embedding' },
    ],
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'chat-a', actualModelId: 'chat-a' },
    { displayName: 'embed-b', actualModelId: 'embed-b' },
  ])
})

test('qwen-cn envelope does not leak through the generic list reader', () => {
  const result = readModelList(
    { code: 0, success: true, data: [{ displayModelName: 'A', modelCode: 'a-code', show: true }] },
    'openai-list'
  )

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
})

test('the {uuid} placeholder is replaced in the url and in string body values', () => {
  const url = buildRequestUrl('https://x.test/api/list?did={uuid}&k=v', '11111111-2222-3333-4444-555555555555')
  assert.equal(url, 'https://x.test/api/list?did=11111111-2222-3333-4444-555555555555&k=v')

  const body = buildRequestBody({ did: '{uuid}', limit: 20 }, 'aaaa')
  assert.deepEqual(body, { did: 'aaaa', limit: 20 })

  assert.deepEqual(buildRequestBody(undefined, 'aaaa'), {})
  assert.equal(buildRequestUrl('https://x.test/static', 'aaaa'), 'https://x.test/static')
})

test('no auth rules means the request goes out without credentials', () => {
  const result = buildAuthHeaders(undefined, { token: 'secret-value' })

  assert.equal(result.ok, true)
  assert.deepEqual(result.headers, {})
})

test('a header rule carries the prefix the provider expects', () => {
  const result = buildAuthHeaders(
    [{ from: 'token', into: 'header', header: 'Authorization', prefix: 'Bearer ' }],
    { token: 'jwt-value' }
  )

  assert.equal(result.ok, true)
  assert.deepEqual(result.headers, { Authorization: 'Bearer jwt-value' })
})

test('mimo style cookie rules build the cookie header the adapter builds', () => {
  const result = buildAuthHeaders(
    [
      { from: 'service_token', into: 'cookie', cookie: 'serviceToken' },
      { from: 'user_id', into: 'cookie', cookie: 'userId' },
      { from: 'ph_token', into: 'cookie', cookie: 'xiaomichatbot_ph' },
    ],
    { service_token: 's1', user_id: 'u1', ph_token: 'p1' }
  )

  assert.equal(result.ok, true)
  assert.deepEqual(result.headers, {
    Cookie: 'serviceToken=s1; userId=u1; xiaomichatbot_ph=p1',
  })
})

test('the first rule writing a cookie wins over a later one', () => {
  const result = buildAuthHeaders(
    [
      { from: 'sessionToken', into: 'cookie', cookie: 'sid' },
      { from: 'legacyToken', into: 'cookie', cookie: 'sid' },
    ],
    { sessionToken: 'first', legacyToken: 'second' }
  )

  assert.equal(result.ok, true)
  assert.equal(result.headers.Cookie, 'sid=first')
})

test('missing or blank fields are reported by name, never by value', () => {
  const result = buildAuthHeaders(
    [
      { from: 'service_token', into: 'cookie', cookie: 'serviceToken' },
      { from: 'ph_token', into: 'cookie', cookie: 'xiaomichatbot_ph' },
    ],
    { service_token: '  ', ph_token: undefined }
  )

  assert.equal(result.ok, false)
  assert.deepEqual(result.missingFields, ['service_token', 'ph_token'])
  assert.equal('headers' in result, false)
})

test('an absent credentials bag leaves every rule unresolved', () => {
  const result = buildAuthHeaders([{ from: 'token', into: 'header', header: 'Authorization' }], undefined)

  assert.equal(result.ok, false)
  assert.deepEqual(result.missingFields, ['token'])
})

test('tokenrouter-pricing reads only openai-compatible text rows from the public pricing payload', () => {
  const result = readModelList({
    success: true,
    data: [
      {
        model_name: 'deepseek/deepseek-v4.1-flash-1214-free',
        tags: 'Text',
        quota_type: 0,
        model_ratio: 0,
        model_price: 0,
        supported_endpoint_types: ['openai', 'openai-response'],
      },
      {
        model_name: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        tags: 'Text',
        supported_endpoint_types: ['openai'],
      },
      {
        model_name: 'anthropic/claude-sonnet-5-6-os',
        supported_endpoint_types: ['anthropic', 'openai'],
      },
      {
        model_name: 'openai/gpt-5-image-mini',
        tags: ' Image',
        supported_endpoint_types: ['openai'],
      },
      {
        model_name: 'google/gemini-3-pro',
        tags: 'Text,Image',
        supported_endpoint_types: ['gemini'],
      },
      {
        model_name: 'dreamina-seedance-2-0-eva',
        tags: 'Video',
        supported_endpoint_types: ['openai', 'video-generation'],
      },
      {
        model_name: 'qwen/qwen3.7-max',
        tags: 'Text, Image',
        supported_endpoint_types: ['openai'],
      },
    ],
  }, 'tokenrouter-pricing')

  assert.equal(result.ok, true)
  assert.deepEqual(result.models, [
    { displayName: 'deepseek/deepseek-v4.1-flash-1214-free', actualModelId: 'deepseek/deepseek-v4.1-flash-1214-free' },
    { displayName: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', actualModelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free' },
    { displayName: 'anthropic/claude-sonnet-5-6-os', actualModelId: 'anthropic/claude-sonnet-5-6-os' },
    { displayName: 'qwen/qwen3.7-max', actualModelId: 'qwen/qwen3.7-max' },
  ])
})

test('tokenrouter-pricing rejects failed envelopes and non-chat rows', () => {
  const failed = readModelList({ success: false, data: [{ model_name: 'x', tags: 'Text', supported_endpoint_types: ['openai'] }] }, 'tokenrouter-pricing')
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'empty')

  const nonChat = readModelList({
    success: true,
    data: [
      { model_name: 'only-image', tags: 'Image', supported_endpoint_types: ['openai'] },
      { model_name: 'only-anthropic', tags: 'Text', supported_endpoint_types: ['anthropic'] },
    ],
  }, 'tokenrouter-pricing')
  assert.equal(nonChat.ok, false)
  assert.equal(nonChat.reason, 'empty')
})

