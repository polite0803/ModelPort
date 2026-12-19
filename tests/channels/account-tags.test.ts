/**
 * 账号标签归一化（`vendor/channel-pack/src/account-tags.ts`）的边界行为。
 *
 * 约束：
 * 1. 字符串数组、逐项 trim、去空、去重（保留首次出现）；
 * 2. 上限 8 个 × 每个最长 32 字符，超限整体拒绝并回可读错误；
 * 3. 非法类型（非数组 / 含非字符串项）**整体拒绝**，绝不静默丢弃半个输入；
 * 4. 空数组是合法值 = 清除全部标签；纯函数，不修改入参。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACCOUNT_TAG_MAX_LENGTH, ACCOUNT_TAGS_MAX_COUNT, normalizeAccountTags } from '../../vendor/channel-pack/src/account-tags.ts'

test('字符串数组：trim、去空、去重', () => {
  const result = normalizeAccountTags([' 工作 ', '', '生活', '工作', '  '])
  assert.deepEqual(result, { ok: true, tags: ['工作', '生活'] })
})

test('空数组是合法值（清除全部标签）', () => {
  assert.deepEqual(normalizeAccountTags([]), { ok: true, tags: [] })
})

test('非数组整体拒绝', () => {
  for (const bad of ['工作', 42, null, undefined, { tags: [] }]) {
    const result = normalizeAccountTags(bad)
    assert.equal(result.ok, false, String(bad))
    if (!result.ok) assert.match(result.message, /字符串数组/)
  }
})

test('含非字符串项整体拒绝', () => {
  const result = normalizeAccountTags(['工作', 3])
  assert.equal(result.ok, false)
  assert.ok(!result.ok && /必须是字符串/.test(result.message))
})

test('单个标签超过 32 字符拒绝', () => {
  const long = '长'.repeat(ACCOUNT_TAG_MAX_LENGTH + 1)
  const result = normalizeAccountTags([long])
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.message, /最长 32/)
  // 恰好 32 字符合法
  assert.deepEqual(normalizeAccountTags(['长'.repeat(ACCOUNT_TAG_MAX_LENGTH)]), {
    ok: true,
    tags: ['长'.repeat(ACCOUNT_TAG_MAX_LENGTH)],
  })
})

test('标签超过 8 个拒绝', () => {
  const many = Array.from({ length: ACCOUNT_TAGS_MAX_COUNT + 1 }, (_, i) => `标签${i}`)
  const result = normalizeAccountTags(many)
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.message, /最多 8/)
  assert.deepEqual(normalizeAccountTags(many.slice(0, ACCOUNT_TAGS_MAX_COUNT)).ok, true)
})

test('纯函数：不修改入参', () => {
  const input = [' 工作 ', ' 工作 ']
  normalizeAccountTags(input)
  assert.deepEqual(input, [' 工作 ', ' 工作 '])
})
