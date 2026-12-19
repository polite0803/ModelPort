import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  HOUR_MS,
  DEFAULT_CHANNEL_ACCOUNT_HEALTH,
  normalizeChannelAccountHealth,
} from '../../src/shared/types.ts'

test('channel health default is off at 6 hours', () => {
  assert.equal(DEFAULT_CHANNEL_ACCOUNT_HEALTH.enabled, false)
  assert.equal(DEFAULT_CHANNEL_ACCOUNT_HEALTH.intervalHours, 6)
  assert.equal(HOUR_MS, 60 * 60 * 1000)
})

test('missing / malformed input falls back to defaults', () => {
  for (const input of [undefined, null, 42, 'x', [], {}]) {
    assert.deepEqual(normalizeChannelAccountHealth(input), DEFAULT_CHANNEL_ACCOUNT_HEALTH)
  }
})

test('only 1 / 6 / 24 hour tiers are accepted', () => {
  assert.deepEqual(normalizeChannelAccountHealth({ enabled: true, intervalHours: 1 }), {
    enabled: true,
    intervalHours: 1,
  })
  assert.deepEqual(normalizeChannelAccountHealth({ enabled: true, intervalHours: 24 }), {
    enabled: true,
    intervalHours: 24,
  })
  // 非法档位（含 2、0、字符串）一律回落到 6h；enabled 只看严格 true。
  assert.equal(normalizeChannelAccountHealth({ enabled: true, intervalHours: 2 }).intervalHours, 6)
  assert.equal(normalizeChannelAccountHealth({ enabled: true, intervalHours: '6' }).intervalHours, 6)
  assert.equal(normalizeChannelAccountHealth({ enabled: 1 }).enabled, false)
})
