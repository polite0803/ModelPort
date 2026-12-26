/**
 * Public API Contract: every `/v1/*` response carries `X-Request-Id`, and a refusal
 * that writes a request-log row stores the same id.
 *
 * This used to hold only where a route handler generated its own id. The auth
 * refusals (401), the 405 catch-all, OPTIONS preflights, the model catalog and
 * body-parser failures (which also answered plain-text `Bad Request` without a
 * request row) all escaped it.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'

import { bootstrapStore, freePort, startProxy } from './harness.mjs'

const PORT = await freePort()
const API_KEY = 'sk-contract-test'

const harness = await bootstrapStore({
  initialData: {
    requestLogs: [],
    logs: [],
    config: {
      apiKeys: [{ id: 'k1', name: 'contract', key: API_KEY, enabled: true, createdAt: 1, usageCount: 0 }],
    },
  },
})
const proxy = await startProxy(PORT)

after(async () => {
  await proxy.stop()
  harness.dispose()
})

const auth = { Authorization: `Bearer ${API_KEY}` }

function rowFor(requestId: string): Record<string, unknown> | undefined {
  return harness.storeManager
    .getRequestLogs()
    .find((row: Record<string, unknown>) => row.requestId === requestId)
}

test('the model catalog carries X-Request-Id on success and on its own 404', async () => {
  const list = await proxy.request('GET', '/v1/models', { headers: auth })
  assert.equal(list.status, 200)
  assert.ok(list.headers['x-request-id'], 'GET /v1/models must carry X-Request-Id')

  const single = await proxy.request('GET', '/v1/models/not-a-route', { headers: auth })
  assert.equal(single.status, 404)
  assert.ok(single.headers['x-request-id'], 'GET /v1/models/:model must carry X-Request-Id')
})

test('a missing or wrong key answers 401 with a matching log row', async () => {
  const cases = [
    { init: {}, code: 'missing_api_key' },
    { init: { headers: { Authorization: 'Bearer wrong' } }, code: 'invalid_api_key' },
  ] as const

  for (const { init, code } of cases) {
    const response = await proxy.request('GET', '/v1/models', init)
    assert.equal(response.status, 401)
    const id = response.headers['x-request-id']
    assert.ok(id, `${code} must carry X-Request-Id`)
    const row = rowFor(String(id))
    assert.ok(row, `${code} row must be joinable by X-Request-Id`)
    assert.equal(row.statusCode, 401)
    assert.match(String(row.errorMessage), new RegExp(`^${code}`))
  }
})

test('a malformed JSON body answers the OpenAI envelope with an id and a row', async () => {
  const response = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: '{not json',
  })
  const body = await response.json() as { error?: { type?: string; code?: string } }
  assert.equal(response.status, 400)
  const id = response.headers.get('x-request-id')
  assert.ok(id, 'malformed JSON must carry X-Request-Id')
  assert.equal(body.error?.type, 'invalid_request_error', 'parser refusals must not leak Koa plain text')
  assert.equal(body.error?.code, 'invalid_request_body')
  const row = rowFor(id)
  assert.ok(row, 'malformed JSON must leave a joinable request-log row')
  assert.equal(row.statusCode, 400)
  assert.match(String(row.errorMessage), /^invalid_request_body/)
})

test('the anthropic entry uses its own error envelope for body-parser refusals', async () => {
  const response = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: '{not json',
  })
  const body = await response.json() as { type?: string; error?: { type?: string } }
  assert.equal(response.status, 400)
  assert.ok(response.headers.get('x-request-id'))
  assert.equal(body.type, 'error')
  assert.equal(body.error?.type, 'invalid_request_error')
})

test('405 and OPTIONS carry X-Request-Id, and the 405 row carries the same id', async () => {
  const refused = await proxy.request('DELETE', '/v1/models', { headers: auth })
  assert.equal(refused.status, 405)
  const id = refused.headers['x-request-id']
  assert.ok(id, 'a mounted-path 405 must carry X-Request-Id')
  const row = rowFor(String(id))
  assert.ok(row, 'the 405 row must be joinable by X-Request-Id')
  assert.equal(row.statusCode, 405)

  const preflight = await proxy.request('OPTIONS', '/v1/models', {
    headers: { Origin: 'http://localhost:5173' },
  })
  assert.equal(preflight.status, 204)
  assert.ok(preflight.headers['x-request-id'], 'an OPTIONS preflight must carry X-Request-Id')
})
