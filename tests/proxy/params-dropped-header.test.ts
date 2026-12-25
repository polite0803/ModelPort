/**
 * 「剥了什么」必须可观察（报告 P0-②）：`X-ModelPort-Params-Dropped`。
 *
 * 被钉住的事故：内置供应商会把 `response_format` 静默剥掉，代码注释自己写着
 * 「JSON 模式静默变自由文本」——客户端拿到的是不合 schema 的散文，而日志里没有
 * 任何一行能说明是网关剥的。这一格补的是**可观察性**，不是策略变更：仍然剥，
 * 但剥完要在响应头与请求日志里留下同样的名字清单。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  droppedParametersOf,
  paramsDroppedHeaderValue,
  PARAMS_DROPPED_HEADER,
  stripUnsupportedForBuiltin,
} from '../../src/main/proxy/parameterPolicy.ts'
import type { ChatCompletionRequest } from '../../src/main/proxy/types.ts'

const builtin = { type: 'builtin' }
const custom = { type: 'custom' }

function request(extra: Record<string, unknown> = {}): ChatCompletionRequest {
  return { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra } as ChatCompletionRequest
}

test('只报请求里真带了的参数，顺序固定，不写空头', () => {
  const req = request({ response_format: { type: 'json_object' }, top_p: 0.9, seed: 7 })
  // 顺序取自剥离表的定义顺序（stream_options → response_format → top_p → … → seed）
  assert.deepEqual(droppedParametersOf(req, builtin), ['response_format', 'top_p', 'seed'])
  assert.equal(paramsDroppedHeaderValue(req, builtin), 'response_format,top_p,seed')
})

test('没带可剥参数就不写头：十七个名字的常量清单不是「事实」', () => {
  const req = request({ temperature: 0.2 })
  assert.deepEqual(droppedParametersOf(req, builtin), [])
  assert.equal(paramsDroppedHeaderValue(req, builtin), undefined)
  assert.equal(PARAMS_DROPPED_HEADER, 'X-ModelPort-Params-Dropped')
})

test('自定义供应商原样透传：名单必须是空的，否则头会说谎', () => {
  const req = request({ response_format: { type: 'json_object' }, seed: 7 })
  assert.deepEqual(droppedParametersOf(req, custom), [])
  assert.equal(paramsDroppedHeaderValue(req, custom), undefined)
  // 对照：同一份请求对内置供应商确实会剥
  assert.notEqual(paramsDroppedHeaderValue(req, builtin), undefined)
})

test('名单与被剥行为读同一份定义：报了的都真被删掉，没报的一个没动', () => {
  const req = request({
    response_format: { type: 'json_object' },
    top_p: 0.9,
    temperature: 0.2,
    max_completion_tokens: 512,
  })
  const reported = droppedParametersOf(req, builtin)
  const stripped = stripUnsupportedForBuiltin(req, builtin) as ChatCompletionRequest & Record<string, unknown>

  for (const name of reported) {
    assert.equal(stripped[name], undefined, `${name} 报了却没被剥`)
  }
  assert.equal(stripped.temperature, 0.2)
  // 输出上限走 outputCap 折算，不在这张剥离表里 —— 不该出现在名单上
  assert.equal(reported.includes('max_completion_tokens'), false)
  assert.equal(stripped.max_completion_tokens, 512)
})
