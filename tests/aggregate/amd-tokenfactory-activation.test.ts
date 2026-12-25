/**
 * AMD Token Factory 用量读取与每日首调激活的真实 HTTP 台。
 *
 * 只在 127.0.0.1 起替身：验证请求路径、鉴权头、最小请求体、当日去重台账、
 * 失败时不盲发，以及 Key 不泄漏。
 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const KEY_A = 'sk-amd-alpha-000000000000'
const KEY_B = 'sk-amd-bravo-000000000000'
const KEY_C = 'sk-amd-disabled-000000000000'

interface Seen {
  method: string
  url: string
  authorization?: string
  body: string
}

interface Answer {
  status: number
  body: string
  contentType?: string
}

let server: Server
let port = 0
let seen: Seen[] = []
let usageResponses: Record<string, Answer> = {}
let chatResponse: Answer = { status: 200, body: JSON.stringify({ id: 'ping-ok', choices: [] }) }

function mkUsage(requests: number): string {
  return JSON.stringify({
    rpm_limit: 30,
    daily_cost_limit_usd: 10,
    daily_cost_used_usd: 0.5,
    daily_cost_remaining_usd: 9.5,
    daily_reset_timezone: 'Asia/Shanghai',
    daily_reset_at: '2026-12-26T00:00:00+08:00',
    today: { requests, errors: 0, total_tokens: 12, cost: 0.5 },
  })
}

function keyOf(authorization?: string): string {
  return (authorization ?? '').replace(/^Bearer\s+/, '')
}

const harness = await bootstrapStore({
  initialData: {
    providers: [
      {
        id: 'amd_tokenfactory',
        name: 'AMD Radeon Token Factory',
        type: 'aggregate',
        authType: 'token',
        apiEndpoint: 'http://127.0.0.1:1/radeon/api/v1',
        chatPath: '/chat/completions',
        headers: {},
        enabled: true,
        createdAt: 1,
        updatedAt: 2,
        supportedModels: ['Hy4-flash'],
        modelMappings: { 'Hy4-flash': 'Hy4-flash' },
      },
    ],
    accounts: [
      {
        id: 'acct-a',
        providerId: 'amd_tokenfactory',
        name: 'alpha key',
        credentials: { apiKey: KEY_A },
        status: 'active',
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: 'acct-b',
        providerId: 'amd_tokenfactory',
        name: 'bravo key',
        credentials: { apiKey: KEY_B },
        status: 'active',
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: 'acct-c',
        providerId: 'amd_tokenfactory',
        name: 'disabled key',
        credentials: { apiKey: KEY_C },
        status: 'disabled',
        createdAt: 1,
        updatedAt: 2,
      },
    ],
  },
})

const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')

const logged: string[] = []
const realConsole = { log: console.log, warn: console.warn, error: console.error }
function spyLogs(): void {
  logged.length = 0
  console.log = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
  console.warn = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
}
function unspyLogs(): void {
  console.log = realConsole.log
  console.warn = realConsole.warn
  console.error = realConsole.error
}

function resetConfig(): void {
  harness.storeManager.updateConfig({
    amdTokenFactoryDaily: { enabled: false, attemptedDayByAccount: {} },
  })
}

before(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const record: Seen = {
        method: req.method ?? 'GET',
        url: req.url ?? '',
        authorization: req.headers.authorization as string | undefined,
        body,
      }
      seen.push(record)
      if (record.method === 'POST' && record.url === '/radeon/api/v1/chat/completions') {
        res.writeHead(chatResponse.status, { 'Content-Type': 'application/json' })
        res.end(chatResponse.body)
        return
      }
      if (record.method === 'GET' && record.url === '/radeon/api/v1/usage') {
        const answer = usageResponses[keyOf(record.authorization)] ?? { status: 200, body: mkUsage(0) }
        res.writeHead(answer.status, { 'Content-Type': answer.contentType ?? 'application/json' })
        res.end(answer.body)
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{"error":"not found"}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  harness.storeManager.updateProvider('amd_tokenfactory', {
    apiEndpoint: `http://127.0.0.1:${port}/radeon/api/v1`,
  })
})

after(() => {
  server?.close()
  harness.dispose()
})

beforeEach(() => {
  seen = []
  usageResponses = {}
  chatResponse = { status: 200, body: JSON.stringify({ id: 'ping-ok', choices: [] }) }
  resetConfig()
})

test('queryAmdUsage sends one GET /v1/usage per stored key and never leaks the key', async () => {
  usageResponses = {
    [KEY_A]: { status: 200, body: mkUsage(0) },
    [KEY_B]: { status: 200, body: mkUsage(5) },
    [KEY_C]: { status: 200, body: mkUsage(9) },
  }
  spyLogs()
  try {
    const result = await aggregateProviderManager.queryAmdUsage('amd_tokenfactory')
    assert.equal(result.ok, true)
    assert.equal(result.rows.length, 3)
    assert.equal(result.accounts, 3)
    assert.equal(result.skipped, 0)
    assert.equal(result.docUrl, 'https://amd-aim.github.io/radeon-cloud-docs/zh-cn/api/usage/')
    assert.deepEqual(
      seen.map((row) => `${row.method} ${row.url}`),
      [
        'GET /radeon/api/v1/usage',
        'GET /radeon/api/v1/usage',
        'GET /radeon/api/v1/usage',
      ],
    )
    assert.deepEqual(
      seen.map((row) => row.authorization),
      [`Bearer ${KEY_A}`, `Bearer ${KEY_B}`, `Bearer ${KEY_C}`],
    )
    assert.deepEqual(
      result.rows.map((row) => (row.reading.ok ? row.reading.todayRequests : -1)),
      [0, 5, 9],
    )
    const first = result.rows[0]
    assert.ok(first.reading.ok)
    if (first.reading.ok) {
      assert.equal(first.reading.dailyLimitPts, 10)
      assert.equal(first.reading.dailyUsedPts, 0.5)
      assert.equal(first.reading.dailyRemainingPts, 9.5)
      assert.equal(first.reading.resetTimezone, 'Asia/Shanghai')
      assert.equal(first.reading.rpmLimit, 30)
    }

    const payload = JSON.stringify(result)
    assert.ok(!payload.includes(KEY_A))
    assert.ok(!payload.includes(KEY_B))
    assert.ok(!payload.includes(KEY_C))
    assert.ok(!logged.some((line) => line.includes('sk-amd-')))
    assert.equal(harness.dataFile().aggregateCreditSnapshots?.amd_tokenfactory, undefined)
  } finally {
    unspyLogs()
  }
})

test('queryAmdUsage reports not-json and redacted HTTP errors instead of guessing', async () => {
  usageResponses = {
    [KEY_A]: { status: 200, body: '<html>gateway</html>', contentType: 'text/html' },
    [KEY_B]: { status: 401, body: JSON.stringify({ error: `Token is invalid: Bearer ${KEY_B}` }) },
    [KEY_C]: { status: 200, body: JSON.stringify({ today: { requests: 0 } }) },
  }
  const result = await aggregateProviderManager.queryAmdUsage('amd_tokenfactory')
  assert.equal(result.ok, false)
  assert.equal(result.rows[0].reading.ok, false)
  if (!result.rows[0].reading.ok) assert.equal(result.rows[0].reading.reason, 'not-json')
  assert.equal(result.rows[1].reading.ok, false)
  if (!result.rows[1].reading.ok) {
    assert.equal(result.rows[1].reading.reason, 'http-status')
    assert.ok(result.rows[1].reading.detail.includes('HTTP 401'))
    assert.ok(result.rows[1].reading.detail.includes('Token is invalid'))
    assert.ok(!result.rows[1].reading.detail.includes(KEY_B))
  }
  assert.equal(result.rows[2].reading.ok, false)
  if (!result.rows[2].reading.ok) assert.equal(result.rows[2].reading.reason, 'unexpected-shape')
  assert.ok(!JSON.stringify(result).includes(KEY_B))
})

test('manual activation: 0-request key gets one minimal POST; used key gets none; disabled key is ignored', async () => {
  usageResponses = {
    [KEY_A]: { status: 200, body: mkUsage(0) },
    [KEY_B]: { status: 200, body: mkUsage(3) },
    [KEY_C]: { status: 200, body: mkUsage(0) },
  }
  const now = Date.parse('2026-12-25T02:00:00+08:00')
  spyLogs()
  try {
    const result = await aggregateProviderManager.runAmdDailyActivation({ manual: true, now })
    assert.equal(result.day, '2026-12-25')
    assert.equal(result.ok, true)
    assert.equal(result.outcome, 'activated')
    assert.deepEqual(result.rows.map((row) => row.action), ['activated', 'already-used'])
    assert.ok(!seen.some((row) => row.authorization?.includes(KEY_C)))

    const posts = seen.filter((row) => row.method === 'POST')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].url, '/radeon/api/v1/chat/completions')
    assert.equal(posts[0].authorization, `Bearer ${KEY_A}`)
    const body = JSON.parse(posts[0].body)
    assert.equal(body.model, 'Hy4-flash')
    assert.equal(body.max_tokens, 1)
    assert.equal(body.stream, false)
    assert.deepEqual(body.messages, [{ role: 'user', content: 'ping' }])

    assert.deepEqual(
      seen.filter((row) => row.method === 'GET').map((row) => keyOf(row.authorization)),
      [KEY_A, KEY_B],
    )

    const stored = harness.dataFile().config.amdTokenFactoryDaily
    assert.deepEqual(stored.attemptedDayByAccount, { 'acct-a': '2026-12-25' })
    assert.equal(stored.lastRun.outcome, 'activated')
    assert.ok(!JSON.stringify(result).includes(KEY_A))
    assert.ok(!JSON.stringify(result).includes(KEY_B))
    assert.ok(!logged.some((line) => line.includes('sk-amd-')))
    const detail = aggregateProviderManager.detail('amd_tokenfactory')
    assert.equal(detail?.amdDailyActivation?.attemptedDayByAccount['acct-a'], '2026-12-25')
    assert.equal(aggregateProviderManager.detail('open_router')?.amdDailyActivation, undefined)
  } finally {
    unspyLogs()
  }
})

test('same-day dedupe never resends; next Shanghai day resets and sends once again', async () => {
  usageResponses = {
    [KEY_A]: { status: 200, body: mkUsage(0) },
    [KEY_B]: { status: 200, body: mkUsage(2) },
  }
  const day1 = Date.parse('2026-12-25T09:00:00+08:00')
  const first = await aggregateProviderManager.runAmdDailyActivation({ manual: true, now: day1 })
  assert.equal(first.outcome, 'activated')
  assert.equal(seen.filter((row) => row.method === 'POST').length, 1)

  seen = []
  const again = await aggregateProviderManager.runAmdDailyActivation({ manual: true, now: day1 + 60000 })
  assert.equal(again.outcome, 'already-used')
  assert.deepEqual(again.rows.map((row) => row.action), ['already-attempted', 'already-used'])
  assert.equal(seen.filter((row) => row.method === 'POST').length, 0)
  assert.deepEqual(
    seen.filter((row) => row.method === 'GET').map((row) => keyOf(row.authorization)),
    [KEY_B],
  )

  seen = []
  const day2 = Date.parse('2026-12-26T00:00:01+08:00')
  const nextDay = await aggregateProviderManager.runAmdDailyActivation({ manual: true, now: day2 })
  assert.equal(nextDay.day, '2026-12-26')
  assert.equal(nextDay.outcome, 'activated')
  const posts = seen.filter((row) => row.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].authorization, `Bearer ${KEY_A}`)
  assert.equal(
    harness.dataFile().config.amdTokenFactoryDaily.attemptedDayByAccount['acct-a'],
    '2026-12-26',
  )
})

test('the attempt is persisted before POST: a failed POST is not retried the same day', async () => {
  usageResponses[KEY_A] = { status: 200, body: mkUsage(0) }
  usageResponses[KEY_B] = { status: 200, body: mkUsage(1) }
  chatResponse = { status: 500, body: JSON.stringify({ error: `boom ${KEY_A}` }) }
  const now = Date.parse('2026-12-27T03:00:00+08:00')

  spyLogs()
  try {
    const failed = await aggregateProviderManager.runAmdDailyActivation({ manual: true, now })
    assert.equal(failed.ok, false)
    assert.equal(failed.outcome, 'failed')
    assert.equal(failed.rows[0].action, 'failed')
    assert.ok(!failed.detail.includes(KEY_A))
    assert.ok(!failed.rows[0].detail.includes(KEY_A))
    assert.equal(
      harness.dataFile().config.amdTokenFactoryDaily.attemptedDayByAccount['acct-a'],
      '2026-12-27',
    )
    assert.equal(seen.filter((row) => row.method === 'POST').length, 1)

    seen = []
    const retry = await aggregateProviderManager.runAmdDailyActivation({
      manual: true,
      now: now + 30 * 60000,
    })
    assert.equal(retry.rows[0].action, 'already-attempted')
    assert.equal(seen.filter((row) => row.method === 'POST').length, 0)
  } finally {
    unspyLogs()
  }
})

test('a failed usage read sends nothing and writes no attempt ledger', async () => {
  usageResponses[KEY_A] = { status: 503, body: JSON.stringify({ detail: 'maintenance' }) }
  usageResponses[KEY_B] = { status: 200, body: mkUsage(4) }
  const now = Date.parse('2026-12-28T03:00:00+08:00')
  const result = await aggregateProviderManager.runAmdDailyActivation({ manual: true, now })
  assert.equal(result.outcome, 'already-used')
  assert.equal(result.ok, true)
  assert.deepEqual(result.rows.map((row) => row.action), ['skipped', 'already-used'])
  assert.ok(result.detail.includes('HTTP 503'))
  assert.equal(seen.filter((row) => row.method === 'POST').length, 0)
  assert.deepEqual(harness.dataFile().config.amdTokenFactoryDaily.attemptedDayByAccount, {})
})

test('non-manual runs stay off until enabled; setAmdDailyActivation persists the switch', async () => {
  const now = Date.parse('2026-12-29T03:00:00+08:00')
  const off = await aggregateProviderManager.runAmdDailyActivation({ now })
  assert.equal(off.outcome, 'skipped')
  assert.equal(seen.length, 0)

  assert.equal(aggregateProviderManager.setAmdDailyActivation('open_router', true).success, false)
  const enabled = aggregateProviderManager.setAmdDailyActivation('amd_tokenfactory', true)
  assert.equal(enabled.success, true)
  assert.equal(enabled.config?.enabled, true)
  assert.equal(harness.dataFile().config.amdTokenFactoryDaily.enabled, true)
  assert.equal(aggregateProviderManager.detail('amd_tokenfactory')?.amdDailyActivation?.enabled, true)

  usageResponses[KEY_A] = { status: 200, body: mkUsage(0) }
  usageResponses[KEY_B] = { status: 200, body: mkUsage(1) }
  const automatic = await aggregateProviderManager.runAmdDailyActivation({ now })
 assert.equal(automatic.outcome, 'activated')
  assert.equal(seen.filter((row) => row.method === 'POST').length, 1)
})
