/**
 * 渠道账号 API key 批量粘贴解析的边界行为（`src/shared/channelBatchImport.ts`）。
 *
 * 约束（与实现注释一一对应）：
 * 1. 纯函数：返回新对象、不修改入参；
 * 2. 行号按**原始文本**计（空行也占行号），错误文案带「第 N 行」；
 * 3. 重复 key 只保留首次出现，后续出现进 errors 而不是静默丢弃；
 * 4. `昵称: key`（中英文冒号都认）只在昵称 ≤32 字符且无空白时生效；
 *    满足形状就按首个冒号拆分，不对「像不像 key」做额外猜测。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()

async function loadShared() {
  return await import(pathToFileURL(join(ROOT, 'src', 'shared', 'channelBatchImport.ts')).href)
}

const { parseBatchKeys } = await loadShared()

test('单行纯 key：整行即 key，无昵称', () => {
  const result = parseBatchKeys('sk-abc123')
  assert.deepEqual(result.keys, [{ key: 'sk-abc123' }])
  assert.deepEqual(result.errors, [])
})

test('多行混合昵称前缀（中英文冒号、有无空格都认）', () => {
  const result = parseBatchKeys('主号: sk-1\n备用号：sk-2\nsk-3')
  assert.deepEqual(result.keys, [
    { nickname: '主号', key: 'sk-1' },
    { nickname: '备用号', key: 'sk-2' },
    { key: 'sk-3' },
  ])
  assert.deepEqual(result.errors, [])
})

test('空行被跳过但保留行号计数', () => {
  const result = parseBatchKeys('sk-1\n\n\nsk-2\n')
  assert.deepEqual(result.keys, [{ key: 'sk-1' }, { key: 'sk-2' }])
  assert.deepEqual(result.errors, [])
})

test('重复 key 去重并提示第 N 行（N 按原始行计）', () => {
  const result = parseBatchKeys('sk-1\n\nsk-1\n主号: sk-1')
  assert.deepEqual(result.keys, [{ key: 'sk-1' }])
  assert.deepEqual(result.errors, ['第 3 行重复，已跳过', '第 4 行重复，已跳过'])
})

test('key 含空白（无冒号）记错误行', () => {
  const result = parseBatchKeys('sk-1\nnot a key')
  assert.deepEqual(result.keys, [{ key: 'sk-1' }])
  assert.deepEqual(result.errors, ['第 2 行的 key 含空白，已跳过'])
})

test('昵称带空白或超长时不拆昵称，整行按 key 判空白', () => {
  const result = parseBatchKeys('my nick: sk-1\n' + 'n'.repeat(33) + ': sk-2')
  assert.deepEqual(result.keys, [])
  assert.equal(result.errors.length, 2)
  assert.match(result.errors[0]!, /第 1 行/)
  assert.match(result.errors[1]!, /第 2 行/)
})

test('昵称恰好 32 字符仍可拆分', () => {
  const nickname = 'n'.repeat(32)
  const result = parseBatchKeys(`${nickname}: sk-1`)
  assert.deepEqual(result.keys, [{ nickname, key: 'sk-1' }])
})

test('短前缀优先：首个冒号即拆分点，key 里可以再有冒号', () => {
  // 规格就是「冒号前 ≤32 字符无空白即昵称」的简单前缀规则：
  // `sk-1:2:3` 拆成昵称 `sk-1` + key `2:3`，不做「像不像 key」的猜测。
  const result = parseBatchKeys('sk-1:2:3')
  assert.deepEqual(result.keys, [{ nickname: 'sk-1', key: '2:3' }])
  assert.deepEqual(result.errors, [])
})

test('只有昵称没有 key 记错误行', () => {
  const result = parseBatchKeys('主号:')
  assert.deepEqual(result.keys, [])
  assert.deepEqual(result.errors, ['第 1 行没有 key，已跳过'])
})

test('CRLF 与空文本', () => {
  assert.deepEqual(parseBatchKeys('sk-1\r\nsk-2\r\n').keys, [{ key: 'sk-1' }, { key: 'sk-2' }])
  assert.deepEqual(parseBatchKeys(''), { keys: [], errors: [] })
})

test('纯函数：不修改入参', () => {
  const text = ' 主号: sk-1 \nsk-1\n'
  parseBatchKeys(text)
  assert.equal(text, ' 主号: sk-1 \nsk-1\n')
})
