/**
 * 豆包工作「自动登录」端到端回归测试。
 *
 * 现有 `doubao-browser-login.test.ts` 只断言源码文本；本文件把真正的
 * `vendor/channel-pack/src/channel-pack-rpc.ts` 与桌面端抓完 Cookie 后的
 * `src/main/runtime/doubaoLogin.ts::buildDoubaoCookieHeader` 一起用 esbuild
 * 打成单文件后执行，使用内存 credentials / 账号池桩走完整的
 * `POST /api/channel-pack` → `doubao.addAccount` 调用链。
 *
 * 锁定的契约：
 * 1. 自动登录抓到的 Cookie 头（sessionid / ttwid / s_v_web_id / msToken）
 *    能成功写入凭据与账号池；
 * 2. nickname 进入账号 id；
 * 3. 缺 sessionid（或空值 / 缺 cookie 字段）返回 bad-request；
 * 4. 失败时错误文案绝不回显 Cookie 原文或其中的 Cookie 值。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = resolve(ROOT, 'vendor/channel-pack/src')
const COMPAT = resolve(ROOT, 'src/main/channelPack/compat')

let bundle
let tempDir
let previousStateDir

before(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'modelport-doubao-login-e2e-'))
  // RPC 注册时会创建 badge / auto-checkin / auto-growth 的文件 store；
  // 指到临时目录，绝不读写真实 home（~/.dsh）。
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
        `export { buildDoubaoCookieHeader } from ${JSON.stringify(resolve(ROOT, 'src/main/runtime/doubaoLogin.ts'))}`,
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
        // 与 scripts/build-channel-pack.mjs 保持同一套解析口径。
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

/**
 * 建一套内存宿主：真实的 `registerChannelPackRpc` 注册路由，credentials 与
 * 账号池都是内存桩，只记录调用。测试直接向注册出来的 HTTP 路由发请求。
 */
function createHarness() {
  const routes = new Map()
  const credentialStore = new Map()
  const addedAccounts = []
  const warnings = []
  const cleanups = []

  const pool = {
    addAccount: async (entry) => {
      addedAccounts.push(entry)
    },
    disableDuplicateAccounts: async () => [],
    listAllAccounts: async () => [...addedAccounts],
    listAccountsByProvider: () => [...addedAccounts],
    updateAccount: async () => {},
    removeAccount: async () => {},
    findAccount: () => undefined,
  }

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route)
      },
    },
  }

  const ctx = {
    logger: {
      info: () => {},
      warn: message => { warnings.push(String(message)) },
      error: message => { warnings.push(String(message)) },
    },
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
    inject: (names, body) => {
      if (names.every(name => ctx[name] !== undefined)) return body(ctx)
      return undefined
    },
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
    stubService(), // phanthy
  )

  const route = routes.get(bundle.CHANNEL_PACK_API_PATH)
  assert.ok(route, 'channel-pack RPC 路由必须已注册')

  let seq = 0
  async function call(method, payload) {
    const rpcId = `doubao-e2e-${++seq}`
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

  return { call, credentialStore, addedAccounts, warnings, dispose }
}

/** 模拟 Electron 隐藏窗口抓到的 doubao.com Cookie 列表（含域过滤干扰项）。 */
function capturedCookies(sessionidValue) {
  const cookies = [
    { name: 'ttwid', value: 'ttwid_secret_auto_login_001', domain: '.doubao.com' },
    { name: 's_v_web_id', value: 'verify_secret_auto_login_002', domain: 'www.doubao.com' },
    { name: 'msToken', value: 'mstoken_secret_auto_login_003', domain: '.doubao.com' },
    { name: 'foreign_cookie', value: 'non_doubao_cookie_must_be_filtered', domain: '.example.com' },
  ]
  if (sessionidValue !== undefined) {
    cookies.unshift({ name: 'sessionid', value: sessionidValue, domain: '.doubao.com' })
  }
  return cookies
}

const SESSION_SECRET = 'sessionid_secret_auto_login_000'
const COOKIE_SECRETS = [
  SESSION_SECRET,
  'ttwid_secret_auto_login_001',
  'verify_secret_auto_login_002',
  'mstoken_secret_auto_login_003',
]

test('自动登录 Cookie 头（sessionid/ttwid/s_v_web_id/msToken）能通过 doubao.addAccount 写入账号池，nickname 进入账号 id', async () => {
  const harness = createHarness()
  try {
    const cookieHeader = bundle.buildDoubaoCookieHeader(capturedCookies(SESSION_SECRET))
    for (const pair of [
      `sessionid=${SESSION_SECRET}`,
      'ttwid=ttwid_secret_auto_login_001',
      's_v_web_id=verify_secret_auto_login_002',
      'msToken=mstoken_secret_auto_login_003',
    ]) {
      assert.ok(cookieHeader.includes(pair), `自动登录拼出的 Cookie 头应包含 ${pair}`)
    }
    assert.doesNotMatch(cookieHeader, /foreign_cookie/, '非 doubao.com 域 Cookie 必须被过滤')

    const nickname = ' 自动登录回归 '
    const result = await harness.call('doubao.addAccount', { cookie: cookieHeader, nickname })

    assert.equal(result.ok, true, `doubao.addAccount 应成功：${JSON.stringify(result)}`)
    assert.equal(result.value.accountId, 'doubao-自动登录回归', 'nickname（去空白）必须进入账号 id')

    assert.equal(harness.addedAccounts.length, 1, '账号池应恰好收到一条新账号')
    const entry = harness.addedAccounts[0]
    assert.equal(entry.id, 'doubao-自动登录回归')
    assert.equal(entry.provider, 'doubao')
    assert.equal(entry.enabled, true)
    assert.equal(entry.refreshable, false)
    // 展示名走 doubaoDisplayName：账号 id + 从 sessionid 派生的身份，不回显 Cookie 原文。
    assert.equal(entry.nickname, 'doubao-自动登录回归 s_sessionid_se')
    for (const secret of COOKIE_SECRETS) {
      assert.equal(String(entry.nickname).includes(secret), false, '展示名不得回显 Cookie 值')
    }
    assert.match(
      entry.credentialRef,
      /^DOUBAO_ACCOUNT_[A-Za-z0-9_-]+$/,
      '凭据 ref 必须是可安全落盘的规范键',
    )

    const storedRaw = harness.credentialStore.get(entry.credentialRef)
    assert.ok(typeof storedRaw === 'string' && storedRaw.length > 0, '凭据必须写入 credentials')
    const stored = JSON.parse(storedRaw)
    assert.equal(stored.cookieHeader, cookieHeader, '落盘的 Cookie 头必须与自动登录抓到的一致')
    for (const pair of [
      `sessionid=${SESSION_SECRET}`,
      'ttwid=ttwid_secret_auto_login_001',
      's_v_web_id=verify_secret_auto_login_002',
      'msToken=mstoken_secret_auto_login_003',
    ]) {
      assert.ok(stored.cookieHeader.includes(pair), `落盘凭据必须包含 ${pair}`)
    }
    assert.doesNotMatch(stored.cookieHeader, /foreign_cookie/, '落盘凭据不得混入其他域 Cookie')
    assert.equal(entry.credentialRef, 'DOUBAO_ACCOUNT_doubao-______', '凭据 ref 由账号 id 规范化而来')
    assert.deepEqual(harness.warnings, [], '成功路径不应产生告警')
  } finally {
    harness.dispose()
  }
})

test('未传 nickname 时账号 id 回落到 sessionid 派生的 uid', async () => {
  const harness = createHarness()
  try {
    const cookieHeader = bundle.buildDoubaoCookieHeader(capturedCookies(SESSION_SECRET))
    const result = await harness.call('doubao.addAccount', { cookie: cookieHeader })
    assert.equal(result.ok, true)
    // uidFromDoubaoCookie：无 multi_sids 时取 sessionid 前 12 个字符并加 `s_` 前缀。
    const expectedUid = `s_${SESSION_SECRET.slice(0, 12)}`
    assert.equal(result.value.accountId, `doubao-${expectedUid}`)
    assert.equal(harness.addedAccounts.length, 1)
    assert.equal(harness.addedAccounts[0].id, `doubao-${expectedUid}`)
  } finally {
    harness.dispose()
  }
})

test('缺 sessionid / 空 sessionid / 缺 cookie 字段返回 bad-request，且错误文案不包含 Cookie 原文', async () => {
  const harness = createHarness()
  try {
    const missingSessionCookie = bundle.buildDoubaoCookieHeader(capturedCookies())
    assert.ok(missingSessionCookie.includes('ttwid=ttwid_secret_auto_login_001'))
    assert.doesNotMatch(missingSessionCookie, /sessionid=/, '前置夹具必须真的没有 sessionid')

    const emptySessionCookie = bundle.buildDoubaoCookieHeader(capturedCookies(''))
    const cases = [
      { name: '缺 sessionid', payload: { cookie: missingSessionCookie, nickname: '缺会话' }, raw: missingSessionCookie, mustMentionSession: true },
      { name: 'sessionid 为空', payload: { cookie: emptySessionCookie, nickname: '空会话' }, raw: emptySessionCookie, mustMentionSession: true },
      { name: 'cookie 字段缺失', payload: { nickname: '无凭据' }, raw: '', mustMentionSession: false },
      { name: 'cookie 非字符串', payload: { cookie: 123, nickname: '非法类型' }, raw: '', mustMentionSession: false },
    ]

    for (const item of cases) {
      const result = await harness.call('doubao.addAccount', item.payload)
      assert.equal(result.ok, false, `${item.name} 必须失败`)
      assert.equal(result.error?.code, 'bad-request', `${item.name} 必须返回 bad-request`)
      const message = String(result.error?.message ?? '')
      assert.ok(message.length > 0, `${item.name} 必须带人话错误文案`)
      assert.ok(!message.includes('{'), '错误文案不应回显凭据/请求体对象')
      assert.doesNotMatch(
        message,
        /is not defined|ReferenceError|TypeError/,
        `${item.name} 不能以未捕获的运行时错误冒充校验失败，实际为 ${message}`,
      )
      if (item.mustMentionSession) {
        assert.match(message, /sessionid/, `${item.name} 的错误文案应指出缺少 sessionid，实际为 ${message}`)
      }
      for (const secret of COOKIE_SECRETS) {
        assert.equal(
          message.includes(secret),
          false,
          `${item.name}：错误文案不得泄露 Cookie 值 ${secret}，实际为 ${message}`,
        )
      }
      if (item.raw !== '') {
        assert.equal(
          message.includes(item.raw),
          false,
          `${item.name}：错误文案不得包含完整 Cookie 头`,
        )
      }
      assert.doesNotMatch(message, /(?:^|[;\s])(?:sessionid|ttwid|s_v_web_id|msToken)=/, `${item.name}：错误文案不得回显 Cookie 键值对`)
    }

    assert.equal(harness.addedAccounts.length, 0, '失败时不得往账号池写入任何条目')
    assert.equal(harness.credentialStore.size, 0, '失败时不得写入任何凭据')
    const logged = harness.warnings.join('\n')
    for (const secret of COOKIE_SECRETS) {
      assert.equal(logged.includes(secret), false, '告警日志同样不得回显 Cookie 值')
    }
  } finally {
    harness.dispose()
  }
})
