import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  amdDailyModelId,
  normalizeAmdTokenFactoryDaily,
  parseAmdUsagePayload,
  planAmdDailyActivation,
  readAmdUsage,
  shanghaiDayKey,
} from '../../src/shared/amdTokenFactory.ts'

const SAMPLE = {
  rpm_limit: 30,
  daily_cost_limit_usd: 10,
  daily_cost_used_usd: 1.8412,
  daily_cost_remaining_usd: 8.1588,
  daily_reset_timezone: 'Asia/Shanghai',
  daily_reset_at: '2026-08-26T00:00:00+08:00',
  today: {
    requests: 142,
    errors: 3,
    total_tokens: 88214,
    prompt_tokens: 31002,
    completion_tokens: 57212,
    cost: 1.8412,
    last_request_at: '2026-08-25T14:22:07+08:00',
  },
}

test('official usage payload maps to pts fields and keeps optional readings', () => {
  const reading = readAmdUsage(SAMPLE)
  assert.equal(reading.ok, true)
  if (!reading.ok) return
  assert.equal(reading.rpmLimit, 30)
  assert.equal(reading.dailyLimitPts, 10)
  assert.equal(reading.dailyUsedPts, 1.8412)
  assert.equal(reading.dailyRemainingPts, 8.1588)
  assert.equal(reading.resetTimezone, 'Asia/Shanghai')
  assert.equal(reading.resetAt, '2026-08-26T00:00:00+08:00')
  assert.equal(reading.todayRequests, 142)
  assert.equal(reading.todayErrors, 3)
  assert.equal(reading.todayTotalTokens, 88214)
  assert.equal(reading.todayPromptTokens, 31002)
  assert.equal(reading.todayCompletionTokens, 57212)
  assert.equal(reading.todayCostPts, 1.8412)
  assert.equal(reading.todayLastRequestAt, '2026-08-25T14:22:07+08:00')
})

test('numeric strings are tolerated and optional fields may stay absent', () => {
  const reading = readAmdUsage({
    daily_cost_limit_usd: '10',
    daily_cost_used_usd: '0',
    daily_cost_remaining_usd: '10',
    daily_reset_timezone: 'Asia/Shanghai',
    daily_reset_at: '2026-08-26T00:00:00+08:00',
    today: { requests: '0' },
  })
  assert.equal(reading.ok, true)
  if (!reading.ok) return
  assert.equal(reading.todayRequests, 0)
  assert.equal(reading.dailyLimitPts, 10)
  assert.equal(reading.rpmLimit, undefined)
  assert.equal(reading.todayTotalTokens, undefined)
  assert.equal(reading.todayLastRequestAt, undefined)
})

test('missing or malformed fields are unexpected-shape, never guessed', () => {
  const bad: unknown[] = [
    null,
    [],
    { ...SAMPLE, today: undefined },
    { ...SAMPLE, daily_cost_limit_usd: -1 },
    { ...SAMPLE, daily_cost_used_usd: 'abc' },
    { ...SAMPLE, daily_reset_timezone: '' },
    { ...SAMPLE, daily_reset_at: 'not-a-time' },
    { ...SAMPLE, rpm_limit: -5 },
    { ...SAMPLE, today: { ...SAMPLE.today, requests: -1 } },
    { ...SAMPLE, today: { ...SAMPLE.today, last_request_at: 'nope' } },
  ]
  for (const payload of bad) {
    const reading = readAmdUsage(payload)
    assert.equal(reading.ok, false, JSON.stringify(payload))
    if (reading.ok) continue
    assert.equal(reading.reason, 'unexpected-shape')
  }
})

test('non-JSON bodies are not-json and secrets are redacted from raw/detail', () => {
  const key = 'sk-amd-secret-1234567890'
  const html = parseAmdUsagePayload('<html>gateway</html>', [key])
  assert.equal(html.ok, false)
  if (!html.ok) assert.equal(html.reason, 'not-json')

  const minimal = {
    daily_cost_limit_usd: 10,
    daily_cost_used_usd: 0,
    daily_cost_remaining_usd: 10,
    daily_reset_timezone: 'Asia/Shanghai',
    daily_reset_at: '2026-08-26T00:00:00+08:00',
    today: { requests: 0 },
  }
  const echo = readAmdUsage({ ...minimal, msg: `Bearer ${key}` }, [key])
  assert.equal(echo.ok, true)
  if (!echo.ok) return
  assert.ok(!echo.raw.includes(key))
  assert.ok(echo.raw.includes('••••'))

  const shape = readAmdUsage({ ...SAMPLE, today: { requests: 'x' }, echoed: key }, [key])
  assert.equal(shape.ok, false)
  if (shape.ok) return
  assert.equal(shape.reason, 'unexpected-shape')
  assert.ok(!shape.detail.includes(key))
})

test('shanghaiDayKey switches the day at 16:00 UTC (Beijing midnight)', () => {
  assert.equal(shanghaiDayKey(Date.parse('2026-01-01T15:59:59Z')), '2026-01-01')
  assert.equal(shanghaiDayKey(Date.parse('2026-01-01T16:00:00Z')), '2026-01-02')
})

test('planAmdDailyActivation: ledger wins first, failed usage never activates', () => {
  const zero = readAmdUsage({ ...SAMPLE, today: { requests: 0 } })
  const used = readAmdUsage(SAMPLE)
  const failed = readAmdUsage(null)
  assert.equal(planAmdDailyActivation({ reading: zero, day: '2026-12-25' }), 'activate')
  assert.equal(planAmdDailyActivation({ reading: used, day: '2026-12-25' }), 'already-used')
  assert.equal(planAmdDailyActivation({ reading: failed, day: '2026-12-25' }), 'usage-unavailable')
  assert.equal(
    planAmdDailyActivation({ reading: zero, attemptedDay: '2026-12-25', day: '2026-12-25' }),
    'already-attempted',
  )
  assert.equal(
    planAmdDailyActivation({ reading: zero, attemptedDay: '2026-12-24', day: '2026-12-25' }),
    'activate',
  )
})

test('daily model prefers Hy4-flash and falls back to the first model', () => {
  assert.equal(amdDailyModelId([{ id: 'Other' }, { id: 'Hy4-flash' }]), 'Hy4-flash')
  assert.equal(amdDailyModelId([{ id: 'Other' }]), 'Other')
  assert.equal(amdDailyModelId([]), 'Hy4-flash')
})

test('normalizeAmdTokenFactoryDaily keeps valid ledger and drops malformed entries', () => {
  assert.deepEqual(normalizeAmdTokenFactoryDaily(undefined), {
    enabled: false,
    attemptedDayByAccount: {},
  })
  const normalized = normalizeAmdTokenFactoryDaily({
    enabled: 'yes',
    attemptedDayByAccount: {
      good: '2026-12-25',
      badDay: 'yesterday',
      '': '2026-12-25',
      badValue: 123,
    },
    lastRun: { at: '2026-12-25T00:00:00.000Z', day: '2026-12-25', outcome: 'activated', detail: 'ok' },
  })
  assert.equal(normalized.enabled, false)
  assert.deepEqual(normalized.attemptedDayByAccount, { good: '2026-12-25' })
  assert.equal(normalized.lastRun?.outcome, 'activated')

  const badRun = normalizeAmdTokenFactoryDaily({
    enabled: true,
    lastRun: { at: '', day: 'x', outcome: 'weird', detail: '' },
  })
  assert.equal(badRun.enabled, true)
  assert.equal(badRun.lastRun, undefined)
})
