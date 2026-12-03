import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aggregateEstimateRows } from '../../src/shared/aggregateEstimateView.ts'

test('estimate rows: only requests are compared with the official estimate', () => {
  const rows = aggregateEstimateRows('opencode_go', [{
    modelId: 'kimi-k3',
    fiveHour: { requests: 98, tokens: 12_345_678 },
    month: { requests: 390, tokens: 90_000_000 },
  }])
  const fiveHour = rows.find(row => row.window === 'fiveHour')
  assert.ok(fiveHour)
  assert.equal(fiveHour.estimatedRequests, 98)
  assert.equal(fiveHour.ratio, 1)
  assert.equal(fiveHour.level, 'over')
  assert.equal(fiveHour.actual.tokens, 12_345_678, 'tokens are shown, never used as the numerator')
  const month = rows.find(row => row.window === 'month')
  assert.ok(month)
  assert.equal(month.estimatedRequests, undefined, 'the official page has no per-model monthly request estimate')
  assert.equal(month.level, 'none')
  assert.equal(month.usdCapText?.amount, 15)
})

test('estimate rows: near and over thresholds, missing estimates, no conversion', () => {
  const rows = aggregateEstimateRows('opencode_go', [
    { modelId: 'glm-5.3-flash', fiveHour: { requests: 5056, tokens: 0 }, month: { requests: 0, tokens: 0 } },
    { modelId: 'not-in-catalog', fiveHour: { requests: 10, tokens: 10 }, month: { requests: 10, tokens: 10 } },
  ])
  const near = rows.find(row => row.modelId === 'glm-5.3-flash' && row.window === 'fiveHour')
  assert.ok(near)
  assert.equal(near.level, 'near')
  assert.equal(Math.round((near.ratio ?? 0) * 100), 80)
  assert.ok(!rows.some(row => row.modelId === 'not-in-catalog'))
  assert.deepEqual(aggregateEstimateRows('opencode_go', undefined), [])
})
