/**
 * BuddyAuth 刷新路径的「在途去重 + 失败负缓存 + 防陈旧回写」回归测试
 * （2026-12-21，「账号被连续拉下线」代码侧触发器修复）。
 *
 * 背景：刷新端点是**轮换**制——每次成功刷新签发新 refresh_token、旧的立即作废。
 * 旧实现里 `refresh` / `refreshAccountCredential` / `refreshAll` 三条路径对同一
 * 凭据 ref 都没有在途去重：N 个请求并发 401 ⇒ N 个并发刷新 ⇒ 全部读同一把
 * refresh_token 发 N 次 POST，第二次起就是「已轮换旧 token 的重放」，平台按
 * 重放吊销**整个会话**（access + refresh 一起作废）——「账号被连续拉下线」
 * 的代码侧机制。此外刷新失败（refresh_token 已死）后，旧实现此后每次 401
 * 都重捶刷新端点（journal 里 07:54–08:04 的「改用换号重试」风暴）。
 *
 * 契约（与 `buddy-auth.ts::runRefreshSingleFlight` 一致）：
 * 1. 同 ref 的并发刷新只发一次网络 POST，其余共享结果；
 * 2. `RefreshTokenExpiredError` 后 10 分钟窗口内不再打端点、直接抛错；
 *    重新登录（saveCredential）成功时清掉抑制；
 * 3. 在途刷新期间凭据被重新登录换掉 ⇒ 旧结果**不回写**（防陈旧覆盖）；
 * 4. `refreshAll`（批扫）与请求路径并发同 ref ⇒ 同样只发一次 POST。
 *
 * vendor 源码不能直接 import（虚拟模块 + `.js`→`.ts` 解析），按
 * `refresh-selfheal-all-channels.test.ts` 同一套 esbuild 别名打临时 bundle。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

const REF = 'BUDDY_ACCOUNT_TEST'
const PAST = String(Date.now() - 60_000)
const FUTURE = Date.now() + 3_600_000

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const OK_REFRESH_BODY = { code: 0, data: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: FUTURE } }

async function loadAuth(t: { after: (fn: () => void) => void }) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-auth-singleflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  const lines = [
    `export { BuddyAuth } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-auth.ts'))}`,
    `export { RefreshTokenExpiredError } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-oauth.ts'))}`,
    `export { RefreshLockBusyError } from ${JSON.stringify(join(VENDOR_SRC, 'refresh-lock.ts'))}`,
  ]
  await esbuild.build({
    stdin: { contents: lines.join('\n'), resolveDir: ROOT, loader: 'ts' },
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
  return await import(pathToFileURL(outfile).href)
}

function makeHarness(respond: () => Response | Promise<Response>, t: { after: (fn: () => void) => void }) {
  const lockDir = mkdtempSync(join(tmpdir(), 'buddy-auth-locks-'))
  t.after(() => rmSync(lockDir, { recursive: true, force: true }))
  const store = new Map<string, string>([
    [REF, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', expires_at: PAST })],
  ])
  let calls = 0
  const ctx = {
    credentials: {
      resolve: async (ref: string) => {
        const value = store.get(ref)
        return value === undefined ? undefined : { value }
      },
      set: async (ref: string, value: string) => {
        store.set(ref, value)
      },
    },
    logger: { info: () => {}, warn: () => {} },
  }
  const pool = {
    listAccounts: async () => [{
      id: 'account-test',
      provider: 'buddy',
      credentialRef: REF,
      nickname: 'account-test',
      enabled: true,
      refreshable: true,
      expiresAt: Number(PAST),
    }],
    updateAccount: async () => {},
    findAccountIdByCredential: async () => undefined,
  }
  return {
    ctx,
    pool,
    store,
    lockDir,
    calls: () => calls,
    fetchImpl: async () => {
      calls += 1
      return respond()
    },
  }
}

test('同 ref 三个并发刷新 ⇒ 只发一次网络 POST，其余共享结果', async (t) => {
  const api = await loadAuth(t)
  const h = makeHarness(() => json(OK_REFRESH_BODY), t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  await Promise.all([
    auth.refreshAccountCredential(REF),
    auth.refreshAccountCredential(REF),
    auth.refreshAccountCredential(REF),
  ])

  assert.equal(h.calls(), 1, '并发刷新必须共享同一个在途请求（旧实现会发 3 次 ⇒ 后两次是重放）')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.access_token, 'new-access', '新凭据必须落盘')
  assert.equal(stored.refresh_token, 'new-refresh')
})

test('refresh_token 已死 ⇒ 窗口内不再打刷新端点；重新登录后恢复', async (t) => {
  const api = await loadAuth(t)
  // 状态驱动：存储里还是 old-refresh（死会话）时刷新端点回 401；重新登录后
  // 是 fresh-refresh，回 200。
  const h = makeHarness(() => {
    const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
    return stored.refresh_token === 'old-refresh'
      ? json({ code: 401, message: 'invalid_grant' }, 401)
      : json(OK_REFRESH_BODY)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  await assert.rejects(
    () => auth.refreshAccountCredential(REF),
    api.RefreshTokenExpiredError,
    '首次刷新失败必须抛 RefreshTokenExpiredError',
  )
  assert.equal(h.calls(), 1)

  await assert.rejects(
    () => auth.refreshAccountCredential(REF),
    (error: unknown) => error instanceof api.RefreshTokenExpiredError
      && /抑制窗口/.test(String(error instanceof Error ? error.message : error)),
    '抑制窗口内的第二次调用必须直接抛错、不打网络',
  )
  assert.equal(h.calls(), 1, '抑制窗口内绝不重捶刷新端点（死 token 的重放只会招致风控）')

  // 重新登录成功 ⇒ 新会话凭据，清掉抑制，刷新恢复。
  await auth.saveCredential(
    JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_at: String(FUTURE) }),
    REF,
    'account-test',
    h.pool,
  )
  await auth.refreshAccountCredential(REF)
  assert.equal(h.calls(), 2, '重新登录后刷新资格必须恢复')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.access_token, 'new-access', '刷新成功的新凭据落盘')
})

test('在途刷新期间重新登录换凭据 ⇒ 旧刷新结果不回写（防陈旧覆盖）', async (t) => {
  const api = await loadAuth(t)
  let release: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = makeHarness(async () => {
    await gate
    return json(OK_REFRESH_BODY)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  const pending = auth.refreshAccountCredential(REF) // 在途：已读到 old-refresh
  // 模拟用户此刻完成重新登录，存储里的凭据整体换成了新会话。
  h.store.set(REF, JSON.stringify({ access_token: 'login-access', refresh_token: 'login-refresh', expires_at: String(FUTURE) }))
  release()
  await pending

  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.refresh_token, 'login-refresh',
    '在途刷新的旧会话结果不得覆盖刚重新登录写入的新凭据')
  assert.equal(stored.access_token, 'login-access')
})

test('refreshAll 批扫与请求路径并发同 ref ⇒ 同样只发一次 POST', async (t) => {
  const api = await loadAuth(t)
  let release: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = makeHarness(async () => {
    await gate
    return json(OK_REFRESH_BODY)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  const sweep = auth.refreshAll(h.pool)
  const requestPath = auth.refreshAccountCredential(REF, h.pool, 'account-test')
  release()
  await Promise.all([sweep, requestPath])

  assert.equal(h.calls(), 1, '批扫与请求路径共用同一把在途锁，不得双发（重放 ⇒ 整会话吊销）')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.access_token, 'new-access', '凭据照常落盘')
})

test('observedAccessToken 已过时且存储是新未过期 token ⇒ 跳过 POST 只对账', async (t) => {
  const api = await loadAuth(t)
  const h = makeHarness(() => json(OK_REFRESH_BODY), t)
  // 他处已续：存储里躺着另一把未过期 token
  h.store.set(REF, JSON.stringify({
    access_token: 'other-access',
    refresh_token: 'other-refresh',
    expires_at: String(FUTURE),
  }))
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  await auth.refreshAccountCredential(REF, h.pool, 'account-test', 'old-observed')

  assert.equal(h.calls(), 0, '调用方手里的 access_token 与存储不同且存储未过期 ⇒ 他处已续，绝不再 POST')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.access_token, 'other-access')
  assert.equal(stored.refresh_token, 'other-refresh')
})

test('旧 refresh_token 被拒但存储已被他处轮换 ⇒ 不抛终态错误、不标死、不进负缓存', async (t) => {
  const api = await loadAuth(t)
  let first = true
  const h = makeHarness(() => {
    if (!first) return json(OK_REFRESH_BODY)
    first = false
    // 模拟并发交错：POST 在途时他处已写入新会话凭据，而本次 POST 用的是旧
    // refresh_token，被服务端当重放拒绝。
    h.store.set(REF, JSON.stringify({
      access_token: 'rotated-access',
      refresh_token: 'rotated-refresh',
      expires_at: String(FUTURE),
    }))
    return json({ code: 401, message: 'invalid_grant' }, 401)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  await auth.refreshAccountCredential(REF, h.pool, 'account-test')

  assert.equal(h.calls(), 1)
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.refresh_token, 'rotated-refresh', '他处轮换的新凭据不得被覆盖')

  // 没有被标成 refreshable:false，也没有进 10 分钟负缓存：下一次刷新照常 POST 成功
  await auth.refreshAccountCredential(REF, h.pool, 'account-test')
  assert.equal(h.calls(), 2, '未进负缓存：下一次真实刷新照常 POST')
  const after = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(after.access_token, 'new-access')
})

test('两个 BuddyAuth 实例（模拟两个进程）共享锁目录并发刷新 ⇒ 跨进程也只发一次 POST', async (t) => {
  const api = await loadAuth(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started!: () => void
  const fetchStarted = new Promise<void>((resolve) => { started = resolve })
  const h = makeHarness(async () => {
    started()
    await gate
    return json(OK_REFRESH_BODY)
  }, t)
  // 两个实例各有独立的内存单飞 Map；真实多进程场景下它们共享同一份凭据存储与锁目录。
  const a = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })
  const b = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  const pa = a.refreshAccountCredential(REF)
  await fetchStarted
  const pb = b.refreshAccountCredential(REF)
  release()
  await Promise.all([pa, pb])

  assert.equal(h.calls(), 1, '文件锁内第二个进程必须看到已轮换的新凭据，不得再 POST 旧 refresh_token')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.refresh_token, 'new-refresh')
})

test('负缓存期间存储 refresh_token 被外部换掉 ⇒ 自动解除抑制并刷新成功', async (t) => {
  const api = await loadAuth(t)
  const h = makeHarness(() => {
    const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
    return stored.refresh_token === 'old-refresh' || stored.refresh_token === 'dead-refresh'
      ? json({ code: 401, message: 'invalid_grant' }, 401)
      : json(OK_REFRESH_BODY)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })
  h.store.set(REF, JSON.stringify({ access_token: 'dead-access', refresh_token: 'dead-refresh', expires_at: PAST }))

  await assert.rejects(() => auth.refreshAccountCredential(REF), api.RefreshTokenExpiredError)
  assert.equal(h.calls(), 1)
  await assert.rejects(() => auth.refreshAccountCredential(REF), api.RefreshTokenExpiredError)
  assert.equal(h.calls(), 1, '死 token 在抑制窗口内不重捶刷新端点')

  // 外部客户端把凭据换成了新会话（不经过本实例的 saveCredential，不清内存抑制表）。
  h.store.set(REF, JSON.stringify({ access_token: 'external-access', refresh_token: 'external-refresh', expires_at: PAST }))
  await auth.refreshAccountCredential(REF)

  assert.equal(h.calls(), 2, '外部换掉 refresh_token 后必须解除负缓存，不得白白锁死 10 分钟')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.access_token, 'new-access')
})

test('跨进程锁等待超时 ⇒ 抛可重试 RefreshLockBusyError、不写负缓存，释放后重试成功', async (t) => {
  const api = await loadAuth(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started!: () => void
  const fetchStarted = new Promise<void>((resolve) => { started = resolve })
  const h = makeHarness(async () => {
    started()
    await gate
    return json(OK_REFRESH_BODY)
  }, t)
  const holder = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })
  const contender = new api.BuddyAuth(h.ctx, {
    fetcher: h.fetchImpl,
    refreshLockDir: h.lockDir,
    refreshLockWaitMs: 60,
  })

  const first = holder.refreshAccountCredential(REF)
  await fetchStarted
  await assert.rejects(
    () => contender.refreshAccountCredential(REF, undefined, undefined, 'old-access'),
    (error: unknown) => error instanceof api.RefreshLockBusyError,
    '锁被占用超时必须是可重试的 RefreshLockBusyError，不能伪装成 token 已失效',
  )
  assert.equal(h.calls(), 1, '等待超时不得自己发 POST')
  const storedBefore = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(storedBefore.refresh_token, 'old-refresh', '等待超时不得改动凭据/标死')

  release()
  await first
  await contender.refreshAccountCredential(REF, undefined, undefined, 'old-access')
  assert.equal(h.calls(), 1, '持有者已刷新出新未过期凭据；重试只对账不再 POST')
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.refresh_token, 'new-refresh')
})

test('刷新被拒但存储只更新了 access_token（refresh_token 未变且未过期）⇒ 按他处已续对账，不标死', async (t) => {
  const api = await loadAuth(t)
  let first = true
  const h = makeHarness(() => {
    if (!first) return json(OK_REFRESH_BODY)
    first = false
    // POST 用旧 token 被拒期间，他处只续了 access_token，refresh_token 仍是同一把。
    h.store.set(REF, JSON.stringify({
      access_token: 'rotated-access-only',
      refresh_token: 'old-refresh',
      expires_at: String(FUTURE),
    }))
    return json({ code: 401, message: 'invalid_grant' }, 401)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  await auth.refreshAccountCredential(REF, h.pool, 'account-test')

  assert.equal(h.calls(), 1)
  const stored = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(stored.access_token, 'rotated-access-only', '他处续出的 access_token 必须保留')
  // 未标死、未进负缓存：下一次仍能真实刷新。
  await auth.refreshAccountCredential(REF, h.pool, 'account-test')
  assert.equal(h.calls(), 2, '未进负缓存：下一轮仍会真实刷新')
  const after = JSON.parse(h.store.get(REF) as string) as Record<string, unknown>
  assert.equal(after.access_token, 'new-access')
})

test('刷新 400 invalid_request 属可重试报文 ⇒ 不抛终态错误、不进负缓存', async (t) => {
  const api = await loadAuth(t)
  const h = makeHarness(() => json({ code: 400, message: 'invalid_request: missing refresh_token' }, 400), t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  await assert.rejects(
    () => auth.refreshAccountCredential(REF),
    (error: unknown) => !(error instanceof api.RefreshTokenExpiredError)
      && /HTTP 400/.test(String(error instanceof Error ? error.message : error)),
    'invalid_request 是参数/请求错误，不应判成 refresh_token 已失效',
  )
  assert.equal(h.calls(), 1)

  await assert.rejects(() => auth.refreshAccountCredential(REF))
  assert.equal(h.calls(), 2, '可重试错误不得写入 10 分钟负缓存（下次必须重新请求）')
})

test('400 报文明确指向令牌失效 ⇒ 仍判终态并进入负缓存（收紧判据不放过真失效）', async (t) => {
  const api = await loadAuth(t)
  for (const message of ['refresh_token expired', 'invalid refresh token', '令牌已失效']) {
    const h = makeHarness(() => json({ code: 400, message }, 400), t)
    const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

    await assert.rejects(
      () => auth.refreshAccountCredential(REF),
      api.RefreshTokenExpiredError,
      `报文 ${JSON.stringify(message)} 应判为终态`,
    )
    await assert.rejects(() => auth.refreshAccountCredential(REF), api.RefreshTokenExpiredError)
    assert.equal(h.calls(), 1, `${JSON.stringify(message)} 终态后进入负缓存，不再重捶端点`)
  }
})

test('在途刷新期间凭据被删除（账号移除）⇒ 结果丢弃，绝不写回复活', async (t) => {
  const api = await loadAuth(t)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = makeHarness(async () => {
    await gate
    return json(OK_REFRESH_BODY)
  }, t)
  const auth = new api.BuddyAuth(h.ctx, { fetcher: h.fetchImpl, refreshLockDir: h.lockDir })

  const pending = auth.refreshAccountCredential(REF)
  await new Promise(resolve => setTimeout(resolve, 10))
  h.store.delete(REF) // 模拟账号被移除 / 凭据被登出
  release()
  await pending

  assert.equal(h.store.has(REF), false, '已删除的凭据不得被在途刷新写回')
})

