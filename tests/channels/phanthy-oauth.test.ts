import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createPhanthyLoginChallenge,
  exchangePhanthyCode,
  parsePhanthyAuthorizationInput,
  PhanthyRefreshTokenExpiredError,
  fetchPhanthyModels,
  fetchPhanthyProfile,
  fetchPhanthyUsage,
  refreshPhanthyToken,
} from '../../vendor/channel-pack/src/phanthy-oauth.ts'
import { PHANTHY } from '../../vendor/channel-pack/src/phanthy-product.ts'

const challenge = createPhanthyLoginChallenge()

test('PKCE 挑战对齐官方 phanthy-code-cli 的授权参数', () => {
  const url = new URL(challenge.loginUrl)
  assert.equal(url.origin, PHANTHY.origin)
  assert.equal(url.pathname, '/oauth/authorize')
  assert.equal(url.searchParams.get('code'), 'true')
  assert.equal(url.searchParams.get('client_id'), 'phanthy-code-cli')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('redirect_uri'), PHANTHY.manualRedirectUri)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(url.searchParams.get('code_challenge'))
  assert.equal(url.searchParams.get('state'), challenge.state)
  assert.equal(url.searchParams.get('scope'), PHANTHY.scopes.join(' '))
})

test('解析用户粘回的三种授权回调形态', () => {
  assert.deepEqual(
    parsePhanthyAuthorizationInput(`${PHANTHY.manualRedirectUri}#code=abc&state=${challenge.state}`),
    { code: 'abc', state: challenge.state },
  )
  assert.deepEqual(
    parsePhanthyAuthorizationInput(`https://example.test/callback?code=def&state=${challenge.state}`),
    { code: 'def', state: challenge.state },
  )
  assert.deepEqual(parsePhanthyAuthorizationInput(`abc#${challenge.state}`), {
    code: 'abc',
    state: challenge.state,
  })
  assert.equal(parsePhanthyAuthorizationInput('garbage'), undefined)
})


test('解析官方成功页展示的 abc123#deadbeef 粘码', () => {
  assert.deepEqual(parsePhanthyAuthorizationInput('abc123#deadbeef'), {
    code: 'abc123',
    state: 'deadbeef',
  })
  assert.deepEqual(parsePhanthyAuthorizationInput('  abc+def=#ff  '), {
    code: 'abc+def=',
    state: 'ff',
  })
})

function tokenFetch(calls: Array<{ url: string; init: RequestInit }>, body: unknown, status = 200): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

test('授权码换取走 form-urlencoded，并带 PKCE verifier 与 state', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const credential = await exchangePhanthyCode(
    'the-code',
    challenge,
    tokenFetch(calls, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 }),
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, PHANTHY.tokenUrl)
  assert.match(JSON.stringify(calls[0].init.headers).toLowerCase(), /application\/x-www-form-urlencoded/)
  const params = new URLSearchParams(String(calls[0].init.body))
  assert.equal(params.get('grant_type'), 'authorization_code')
  assert.equal(params.get('code'), 'the-code')
  assert.equal(params.get('code_verifier'), challenge.verifier)
  assert.equal(params.get('state'), challenge.state)
  assert.equal(params.get('client_id'), PHANTHY.clientId)
  assert.equal(credential.access_token, 'at-1')
  assert.equal(credential.refresh_token, 'rt-1')
  assert.ok(credential.expires_at > Date.now())
})

test('刷新走官方 JSON body，新 refresh_token 缺席时沿用旧值', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const credential = await refreshPhanthyToken(
    'rt-old',
    tokenFetch(calls, { access_token: 'at-2', expires_in: 7200 }),
  )
  assert.equal(calls.length, 1)
  assert.match(JSON.stringify(calls[0].init.headers).toLowerCase(), /application\/json/)
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    grant_type: 'refresh_token',
    refresh_token: 'rt-old',
    client_id: PHANTHY.clientId,
    scope: PHANTHY.scopes.join(' '),
  })
  assert.equal(credential.access_token, 'at-2')
  assert.equal(credential.refresh_token, 'rt-old')
})

test('invalid_grant 立即判为凭据失效，不做网络重试', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  await assert.rejects(
    refreshPhanthyToken('rt-expired', tokenFetch(calls, { error: 'invalid_grant' }, 400)),
    PhanthyRefreshTokenExpiredError,
  fetchPhanthyModels,
  fetchPhanthyProfile,
  )
  assert.equal(calls.length, 1)
})

test('token / profile / models 请求头严格按官方逐端点集合，不多发身份头', async () => {
  const calls: Array<{ url: string; headers: Record<string, unknown> }> = []
  const recordFetch = (body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, unknown> })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  await exchangePhanthyCode('c', challenge, recordFetch({ access_token: 'at', expires_in: 3600 }))
  await refreshPhanthyToken('rt', recordFetch({ access_token: 'at', expires_in: 3600 }))
  await fetchPhanthyProfile('at', recordFetch({ account: { uuid: 'u1', email: 'a@b.c' }, organization: { uuid: 'o' } }))
  await fetchPhanthyModels('at', recordFetch({ schema_version: 1, models: [{ id: 'Phai-A1' }] }))

  const keys = calls.map(call => Object.keys(call.headers).sort())
  assert.deepEqual(keys[0], ['content-type', 'x-phanthy-cli-device'])
  assert.deepEqual(keys[1], ['content-type', 'x-phanthy-cli-device'])
  assert.deepEqual(keys[2], ['Authorization', 'Content-Type', 'X-Phanthy-Product'])
  assert.deepEqual(keys[3], ['Authorization', 'User-Agent', 'X-Phanthy-Product'])
  assert.equal(calls[3].headers['User-Agent'], 'phanthy-codeo/0.2.21')
})

test('余额查询读 current_plan.remaining_credits，并带官方 CLI 身份头', async () => {
  const calls: Array<{ url: string; headers: Record<string, unknown> }> = []
  const recordFetch = (body: unknown, status = 200) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, unknown> })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const usage = await fetchPhanthyUsage('at-credits', recordFetch({
    five_hour: { remaining_credits: 10 },
    current_plan: { remaining_credits: 2845.5, total_credits: 3000, resets_at: '2027-01-01T00:00:00.000Z' },
  }))
  assert.equal(usage.remainingCredits, 2845.5)
  assert.equal(usage.totalCredits, 3000)
  assert.equal(usage.resetsAt, '2027-01-01T00:00:00.000Z')
  assert.equal(calls[0].url, PHANTHY.usageUrl)
  const headers = calls[0].headers
  assert.equal(headers['Authorization'], 'Bearer at-credits')
  assert.equal(headers['X-Phanthy-Product'], 'phanthy_code')
  assert.ok(headers['x-phanthy-cli-device'])
  await assert.rejects(
    fetchPhanthyUsage('at', recordFetch({ current_plan: { total_credits: 3000 } })),
    /remaining_credits/,
  )
  await assert.rejects(
    fetchPhanthyUsage('at', recordFetch({ error: 'unauthorized' }, 401)),
    /HTTP 401/,
  )
})

test('重新登录挑战带 prompt=login / max_age=0，避免浏览器复用旧会话', () => {
  const url = new URL(createPhanthyLoginChallenge({ forceLogin: true }).loginUrl)
  assert.equal(url.searchParams.get('prompt'), 'login')
  assert.equal(url.searchParams.get('max_age'), '0')
  assert.equal(new URL(createPhanthyLoginChallenge().loginUrl).searchParams.has('prompt'), false)
})
