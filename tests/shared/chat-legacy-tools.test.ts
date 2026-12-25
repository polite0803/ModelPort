import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeLegacyChatTools } from '../../src/shared/chatLegacyTools.ts'

test('legacy functions/function_call 归一为现代 tools/tool_choice', () => {
  const result = normalizeLegacyChatTools({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    functions: [
      { name: 'weather', description: 'look up', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
      { name: 'time' },
      { description: 'missing name' },
    ],
    function_call: { name: 'weather' },
  })

  assert.deepEqual(result.translated, ['functions', 'function_call'])
  assert.deepEqual(result.request.tools, [
    {
      type: 'function',
      function: {
        name: 'weather',
        description: 'look up',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    },
    { type: 'function', function: { name: 'time' } },
  ])
  assert.deepEqual(result.request.tool_choice, { type: 'function', function: { name: 'weather' } })
  assert.equal('functions' in result.request, false)
  assert.equal('function_call' in result.request, false)
})

test('现代 tools/tool_choice 优先，legacy 键仍移除', () => {
  const result = normalizeLegacyChatTools({
    tools: [{ type: 'function', function: { name: 'modern' } }],
    tool_choice: 'none',
    functions: [{ name: 'legacy', parameters: { type: 'object' } }],
    function_call: 'auto',
  })

  assert.deepEqual(result.request.tools, [{ type: 'function', function: { name: 'modern' } }])
  assert.equal(result.request.tool_choice, 'none')
  assert.equal('functions' in result.request, false)
  assert.equal('function_call' in result.request, false)
})

test('function_call 的 none/auto 直通；不改动未带 legacy 的请求对象', () => {
  const original = { model: 'm', messages: [] }
  const untouched = normalizeLegacyChatTools(original)
  assert.deepEqual(untouched.translated, [])
  assert.deepEqual(untouched.request, original)

  assert.equal(normalizeLegacyChatTools({ function_call: 'none' }).request.tool_choice, 'none')
  assert.equal(normalizeLegacyChatTools({ function_call: 'auto' }).request.tool_choice, 'auto')
})
