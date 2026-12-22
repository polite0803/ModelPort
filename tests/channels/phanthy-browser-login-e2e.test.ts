/**
 * PhanthyCode 浏览器 PKCE 粘码登录的端到端回归测试。
 *
 * 用 esbuild 把真实的 `vendor/channel-pack/src/channel-pack-rpc.ts` 打成单文件，
 * 配内存 credentials / 账号池 / 上游 token 桩，走完整的
 * `account.create` → `login.poll` × N → `login.submitCode` → `login.relogin` 链路。
 *
 * 锁定的契约（2026-12-22 用户实测「浏览器停在登录代码页却无法登录」的根因）：
 * 1. 用户还没粘代码时，前端每 5 秒轮询 `login.poll` 必须一直返回 `done:false`，
 *    **绝不删占位账号**、绝不写失败终态，否则 challenge 被毁，粘码必失败；
 * 2. 粘回官方成功页的 `code#state` 后，`login.submitCode` 同步换取令牌并落盘，
 *    昵称/有效期/刷新标记进入账号池；
 * 3. `login.relogin` 在同一账号 id 上换 PKCE 挑战，重新粘码只覆盖该行凭据，
 *    不新增条目，也不影响其它已在线 Phanthy 账号；
 * 4. `account.delete` 清掉对应的内存 challenge，避免旧 verifier 串台。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = resolve(ROOT, 'vendor', 'channel-pack/src')
const COMPAT = resolve(ROOT, 'src/main/channelPack/compat')

let bundle
let tempDir
let previousStateDir

before(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'modelport-phanthy-login-e2e-'))
  previousStateDir = process.env.DSH_CHANNEL_PACK_STATE_DIR
  const stateDir = join(tempDir, 'state')
  mkdirSync(stateDir, { recursive: true })
  process.env.DSH_CHANNEL_PACK_STATE_DIR = stateDir

  const esbuild = await import('esbuild')
  const outfile = join(tempDir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export { registerChannelPackRpc, CHANNEL_PACK_API_PATH } from ${JSON.stringify(join(VENDOR_SRC, 'channel-pack-rpc.ts'))}`,
        `export { createPhanthyLoginChallenge, fetchPhanthyUsage } from ${JSON.stringify(join(VENDOR_SRC, 'phanthy-oauth.ts'))}`,
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    logLevel: 'warning',
    alias: {
      '@deepseek-ai/dsh-llm': join(COMPAT, 'dshLlm.ts'),
      '@deepseek-ai/dsh-credentials': join(COMPAT, 'dshCredentials.ts'),
      '@deepseek-ai/cordis': join(COMPAT, 'cordis.ts'),
      '@deepseek-ai/schemastery': join(COMPAT, 'schemastery.ts'),
      '@deepseek-ai/dsh-agent': join(COMPAT, 'dshAgent.ts'),
    },
    plugins: [{
      name: 'channel-pack-compat',
      setup(build) {
        build.onResolve({ filter: /^undici$/ }, args => {
          if (!args.importer.startsWith(VENDOR_SRC + sep)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(VENDOR_SRC + sep)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
    banner: {
      js: [
        "import { createRequire as __testCreateRequire } from 'node:module'",
        'const require = __testCreateRequire(import.meta.url)',
      ].join('\n'),
    },
  })
  bundle = await import(pathToFileURL(outfile).href)
})

after(() => {
  if (previousStateDir === undefined) delete process.env.DSH_CHANNEL_PACK_STATE_DIR
  else process.env.DSH_CHANNEL_PACK_STATE_DIR = previousStateDir
  rmSync(tempDir, { recursive: true, force: true })
})

function createHarness(upstreamFetch) {
  const routes = new Map()
  const credentialStore = new Map()
  const accounts = []
  const cleanups = []

  const pool = {
    addAccount: async entry => { accounts.push(entry) },
    disableDuplicateAccounts: async () => [],
    listAllAccounts: async () => [...accounts],
    listAccounts: async () => [...accounts],
    listAccountsByProvider: () => [...accounts],
    updateAccount: async (id, patch) => {
      const index = accounts.findIndex(a => a.id === id)
      if (index >= 0) accounts[index] = { ...accounts[index], ...patch }
    },
    removeAccount: async id => {
      const index = accounts.findIndex(a => a.id === id)
      if (index >= 0) accounts.splice(index, 1)
    },
    findAccount: id => accounts.find(a => a.id === id),
    findAccountIdsByIdentityField: () => [],
  }

  const connection = {
    fetch: {
      register(route) { routes.set(route.path, route) },
    },
  }

  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    credentials: {
      resolve: async ref => (credentialStore.has(ref)
        ? { value: credentialStore.get(ref) }
        : undefined),
      set: async (ref, value) => { credentialStore.set(ref, value) },
      describe: async ref => ({ configured: credentialStore.has(ref) }),
      unset: async ref => { credentialStore.delete(ref) },
    },
    connection,
    get: name => (name === 'connection' ? connection : undefined),
    inject: (names, body) => (names.every(name => ctx[name] !== undefined) ? body(ctx) : undefined),
    effect: body => {
      const cleanup = body()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    emit: () => {},
  }

  const stubService = () => ({})
  bundle.registerChannelPackRpc(
    ctx,
    pool,
    stubService(), // lobsterai
    stubService(), // qoder
    stubService(), // qoderCn
    stubService(), // trae
    stubService(), // cline
    stubService(), // loomy
    stubService(), // raccoon
    stubService(), // minimax
    stubService(), // zcode
    stubService(), // gemini
    stubService(), // workbuddy
    stubService(), // buddy
    { reconcileIdentities: async () => {} }, // codearts
    stubService(), // comate
    stubService(), // nuwax
    stubService(), // mimo
    stubService(), // doubao
    {
      createLoginChallenge: options => bundle.createPhanthyLoginChallenge(options),
      completeLogin: async (code, challenge) => {
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: challenge.redirectUri,
          client_id: 'phanthy-code-cli',
          code_verifier: challenge.verifier,
          state: challenge.state,
        })
        const response = await upstreamFetch('https://code.phanthy.com/oauth/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        })
        const token = await response.json()
        if (!response.ok) throw new Error(`Phanthy token 端点 HTTP ${response.status}`)
        return {
          credential: {
            access_token: token.access_token,
            refresh_token: token.refresh_token,
            expires_at: Date.now() + token.expires_in * 1000,
          },
          nickname: token.nickname ?? 'PhanthyCode Token Plan',
          expiresAt: Date.now() + token.expires_in * 1000,
        }
      },
      refreshAccountCredential: async () => { throw new Error('not used') },
      fetchUsage: async credential => bundle.fetchPhanthyUsage(credential.access_token, upstreamFetch),
    }, // phanthy
    undefined, // modelAdapters
    { fetchFor: () => upstreamFetch, fetchImpl: upstreamFetch }, // config
  )

  const route = routes.get(bundle.CHANNEL_PACK_API_PATH)
  assert.ok(route, 'channel-pack RPC 路由必须已注册')

  let seq = 0
  async function call(method, payload) {
    const rpcId = `phanthy-e2e-${++seq}`
    const response = await route.fetch(new Request(`http://localhost${bundle.CHANNEL_PACK_API_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: 'channel-pack',
        payload: { method, payload },
      }),
    }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.type, 'server-response')
    assert.equal(body.rpcId, rpcId)
    return body.result
  }

  function dispose() {
    for (const cleanup of cleanups.reverse()) {
      try { cleanup() } catch { /* 清理阶段不掩盖测试结论 */ }
    }
  }

  return { call, accounts, credentialStore, dispose }
}

function okFetch(calls, codeToToken) {
  return (async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') })
    const params = new URLSearchParams(String(init?.body ?? ''))
    const token = codeToToken(params.get('code'))
    return new Response(JSON.stringify({
      access_token: token.access_token,
      refresh_token: 'rt-' + token.access_token,
      expires_in: 3600,
      nickname: token.nickname,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

test('浏览器停在登录代码页时 login.poll 必须等待且保留挑战，粘码后同步落盘', async () => {
  const calls = []
  const harness = createHarness(okFetch(calls, code => ({
    access_token: 'at-' + code,
    nickname: 'user@example.com',
  })))
  try {
    const created = await harness.call('account.create', { provider: 'phanthy' })
    assert.equal(created.ok, true)
    const { accountId, loginUrl } = created.value
    assert.match(loginUrl, /^https:\/\/code\.phanthy\.com\/oauth\/authorize\?/)
    const state = new URL(loginUrl).searchParams.get('state')
    assert.ok(state)
    assert.equal(harness.accounts.length, 1)

    // 模拟前端每 5 秒轮询，用户在浏览器成功页复制代码期间绝不能销毁挑战。
    for (let i = 0; i < 5; i++) {
      const polled = await harness.call('login.poll', { accountId, provider: 'phanthy' })
      assert.equal(polled.ok, true)
      assert.deepEqual(polled.value, { done: false })
      assert.equal(harness.accounts.length, 1)
    }

    // 粘错 state 要立刻回可读错误，且不销毁 challenge。
    const bad = await harness.call('login.submitCode', { accountId, code: `wrong#other-state` })
    assert.equal(bad.ok, false)
    assert.match(bad.error.message, /state/)
    assert.equal(harness.accounts.length, 1)

    const submitted = await harness.call('login.submitCode', { accountId, code: `auth-code-1#${state}` })
    assert.equal(submitted.ok, true)
    assert.equal(submitted.value.done, true)
    assert.equal(submitted.value.success, true)
    assert.equal(calls.length, 1)
    assert.match(calls[0].body, /code=auth-code-1/)
    assert.match(calls[0].body, /code_verifier=/)
    const saved = JSON.parse(harness.credentialStore.get(harness.accounts[0].credentialRef))
    assert.equal(saved.access_token, 'at-auth-code-1')
    assert.equal(saved.refresh_token, 'rt-at-auth-code-1')
    assert.ok(saved.expires_at > Date.now())
    assert.equal(harness.accounts[0].nickname, 'user@example.com')
    assert.equal(harness.accounts[0].refreshable, true)

    // 再次 poll 应直接报完成，不是失败。
    const final = await harness.call('login.poll', { accountId, provider: 'phanthy' })
    assert.deepEqual(final.value, { done: true, success: true })
  } finally {
    harness.dispose()
  }
})

test('login.relogin 原地切换账号：不新增条目，不影响其它在线账号', async () => {
  const calls = []
  const harness = createHarness(okFetch(calls, code => ({
    access_token: 'at-' + code,
    nickname: 'user-' + code + '@example.com',
  })))
  try {
    const first = await harness.call('account.create', { provider: 'phanthy' })
    const second = await harness.call('account.create', { provider: 'phanthy' })
    const state1 = new URL(first.value.loginUrl).searchParams.get('state')
    const state2 = new URL(second.value.loginUrl).searchParams.get('state')
    assert.equal((await harness.call('login.submitCode', { accountId: first.value.accountId, code: `c1#${state1}` })).ok, true)
    assert.equal((await harness.call('login.submitCode', { accountId: second.value.accountId, code: `c2#${state2}` })).ok, true)
    assert.equal(harness.accounts.length, 2)

    const relogin = await harness.call('login.relogin', {
      provider: 'phanthy',
      accountId: first.value.accountId,
    })
    assert.equal(relogin.ok, true)
    const newUrl = new URL(relogin.value.loginUrl)
    assert.equal(newUrl.searchParams.get('prompt'), 'login')
    assert.equal(newUrl.searchParams.get('max_age'), '0')
    const newState = newUrl.searchParams.get('state')
    assert.notEqual(newState, state1)

    // 旧凭据仍在，但 challenge 已换新：poll 必须继续等待，不能因旧凭据 early done:true。
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(
        (await harness.call('login.poll', { accountId: first.value.accountId, provider: 'phanthy' })).value,
        { done: false },
      )
    }

    const submitted = await harness.call('login.submitCode', {
      accountId: first.value.accountId,
      code: `c3#${newState}`,
    })
    assert.equal(submitted.ok, true)
    assert.equal(harness.accounts.length, 2)
    const refreshed = JSON.parse(harness.credentialStore.get(harness.accounts[0].credentialRef))
    const untouched = JSON.parse(harness.credentialStore.get(harness.accounts[1].credentialRef))
    assert.equal(refreshed.access_token, 'at-c3')
    assert.equal(untouched.access_token, 'at-c2')
  } finally {
    harness.dispose()
  }
})

test('credits.balances 返回官方剩余积分，不再判成「不适用」', async () => {
  const calls = []
  const harness = createHarness((async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('/oauth/token')) {
      return new Response(JSON.stringify({
        access_token: 'at-' + new URLSearchParams(String(init?.body ?? '')).get('code'),
        refresh_token: 'rt-credits',
        expires_in: 3600,
        nickname: 'credits@example.com',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      current_plan: { remaining_credits: 2788, total_credits: 3000, resets_at: '2027-01-01T00:00:00.000Z' },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch)
  try {
    const created = await harness.call('account.create', { provider: 'phanthy' })
    const state = new URL(created.value.loginUrl).searchParams.get('state')
    assert.equal((await harness.call('login.submitCode', {
      accountId: created.value.accountId,
      code: `credit-code#${state}`,
    })).ok, true)

    const result = await harness.call('credits.balances', { provider: 'phanthy' })
    assert.equal(result.ok, true)
    assert.equal(result.value.accounts.length, 1)
    // 官方 current_plan.remaining_credits（积分制读数）。
    assert.equal(result.value.accounts[0].balance.total, 2788)
    assert.equal(result.value.accounts[0].balance.unit, 'credit')
    assert.equal(result.value.accounts[0].error, undefined)
    assert.equal(calls.at(-1).url, 'https://code.phanthy.com/api/oauth/usage')
  } finally {
    harness.dispose()
  }
})

test('account.delete 清理 Phanthy 登录挑战：旧账号 id 再提交粘码会被拒', async () => {
  const calls = []
  const harness = createHarness(okFetch(calls, code => ({ access_token: 'at-' + code, nickname: 'x@y.z' })))
  try {
    const created = await harness.call('account.create', { provider: 'phanthy' })
    const { accountId, loginUrl } = created.value
    const state = new URL(loginUrl).searchParams.get('state')
    assert.equal((await harness.call('account.delete', { accountId })).ok, true)
    const submitted = await harness.call('login.submitCode', { accountId, code: `c#${state}` })
    assert.equal(submitted.ok, false)
    assert.match(submitted.error.message, /会话不存在/)
  } finally {
    harness.dispose()
  }
})
