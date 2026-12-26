/**
 * 「模型把调用写成正文」的判据（`shared/toolCallIntegrity.ts`）。
 *
 * 这份判据只决定「这一发算不算一次合格的、声明了工具的回合」，用于非流式下的候选
 * 换家（见 `tests/proxy/textual-call-leak-gate.test.ts`）。因此每个用例都同时钉两头：
 *
 * - 该认的形态必须认出来（否则伪调用胜出，客户端空转一轮）；
 * - 正常正文不许被认成泄漏（否则一次好回合被当失败重发，白烧 prompt，还会在
 *   全部候选都"泄漏"时把一句正常回答标成故障）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { detectTextualToolCallLeak, TOOL_CALL_LEAK_HEADER } from '../../src/shared/toolCallIntegrity.ts'

const BAR = '\uFF5C'

test('DSML 开标签起步：单竖线与双竖线变体都算泄漏', () => {
  assert.equal(detectTextualToolCallLeak(`<${BAR}DSML${BAR} calls>`).kind, 'dsml-block')
  // 上游对特殊 token 的切分不保证一根竖线（2026-12-25 Nuwax / DeepSeek Flash 实测）
  assert.equal(detectTextualToolCallLeak(`<${BAR}${BAR}DSML${BAR}${BAR}calls>`).kind, 'dsml-block')
  // 前面带缩进不影响判断
  assert.equal(detectTextualToolCallLeak(`  <${BAR}DSML${BAR} calls>`).kind, 'dsml-block')
  // 以 `invoke` 起步（开标签 `calls` 丢了）仍算泄漏，只是落进 token-anywhere 一类
  assert.equal(
    detectTextualToolCallLeak(`<${BAR}DSML${BAR} invoke name="read_file">`).kind,
    'dsml-token-anywhere'
  )
})

test('<tool_call> 与 <function=...> 起步各成一类', () => {
  assert.equal(detectTextualToolCallLeak('<tool_call>{"name":"read_file","arguments":{}}</tool_call>').kind, 'tool-call-block')
  assert.equal(detectTextualToolCallLeak('<function=read_file>{"path":"a.ts"}</function>').kind, 'function-tag')
  assert.equal(detectTextualToolCallLeak('<function_calls>[{"name":"x"}]</function_calls>').kind, 'function-tag')
})

test('尾部只剩闭合标签：想调但开标签与参数全丢了', () => {
  const content = [
    '当前 1.5.2 构建与测试都不干净，我先补两张证据。',
    `</${BAR}DSML${BAR} parameter>`,
    `</${BAR}DSML${BAR} invoke>`,
    `</${BAR}DSML${BAR} calls>`,
  ].join('\n')
  assert.equal(detectTextualToolCallLeak(content).kind, 'dangling-closers')
})

test('正文中途夹着 DSML 特殊 token：竖线段不会自然出现，命中即泄漏', () => {
  const content = `先跑一下 <${BAR}DSML${BAR} invoke name="exec_command"> 这段。`
  assert.equal(detectTextualToolCallLeak(content).kind, 'dsml-token-anywhere')
})

test('正常正文不判：提到标签字样但不是以它起步', () => {
  const clean = [
    '先把 <tool_call> 这类标记当成字符串看待，不要执行。',
    'a < b 而 b > c，函数写成 function foo() {} 即可。',
    'DSML 的调用语法定点写在文档里，关键词是 calls，不是 tool_calls。',
  ]
  for (const content of clean) {
    assert.equal(detectTextualToolCallLeak(content), null, content)
  }
})

test('空正文不判：空回合有专门的判据，不该被记成泄漏', () => {
  for (const content of ['', '   ', '\n\n']) {
    assert.equal(detectTextualToolCallLeak(content), null)
  }
})

test('形态标签与响应头常量同名，日志与响应头读同一份值', () => {
  assert.equal(TOOL_CALL_LEAK_HEADER, 'X-ModelPort-ToolCall-Leak')
  const leak = detectTextualToolCallLeak('<tool_call>{"name":"x"}</tool_call>')
  assert.equal(leak?.marker, leak?.kind)
})
