/**
 * LobsterAI（有道）客户端身份与官方开源客户端（netease-youdao/LobsterAI）
 * 对齐的回归测试（2026-12-16 封控风险整改）。
 *
 * 背景：本渠道的实现早年照抄第三方 Go 桥接层 lobsterai2api，留下多处与官方
 * 客户端不一致的指纹（静态假 UA `LobsterAI/0.1.0`、把 keyfrom 时间戳当身份
 * 载荷、能力清单只有两项、无 traceparent）。网易封控的后果是账号被禁用，
 * 故本文件把对齐结论**逐字段钉死**，任何回退都会让测试变红。
 *
 * 被测模块 import 了 vendor 里的兄弟模块（`./lobsterai.js`），
 * `node --test` 解析不了 `.js` → `.ts`，与 lobsterai-credits.test.ts 同款：
 * 用 esbuild 打成临时 bundle 再 import。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT_LLM = join(ROOT, 'src', 'main', 'channelPack', 'compat', 'dshLlm.ts')

async function loadVendorBundle(t) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'channel-pack-lobsterai-identity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export * from ${JSON.stringify(join(VENDOR_SRC, 'lobsterai.ts'))}`,
        `export { LOBSTERAI, LOBSTERAI_CLIENT_CAPABILITIES } from ${JSON.stringify(join(VENDOR_SRC, 'lobsterai-product.ts'))}`,
        `export { exchangeLobsteraiAuthCode, createLobsteraiLoginSession } from ${JSON.stringify(join(VENDOR_SRC, 'lobsterai-oauth.ts'))}`,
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
    alias: { '@deepseek-ai/dsh-llm': COMPAT_LLM },
  })
  return await import(pathToFileURL(outfile).href)
}

/** 带历史遗留时间戳 keyfrom 的旧凭据（模拟 2026-12-16 之前登录的账号）。 */
const STALE_CREDENTIAL = {
  access_token: 'jwt-token',
  refresh_token: 'refresh-token',
  uuid: 'install-uuid',
  user_id: 'yid-123',
  first_keyfrom: '1760000000000',
  latest_keyfrom: '1760000000001',
}

const VERSION = '2026.12.11'

test('UA 跟随动态真版本，绝不发静态假值 LobsterAI/0.1.0', async (t) => {
  const api = await loadVendorBundle(t)
  const { LOBSTERAI } = api

  const auth = api.lobsteraiAuthHeaders(STALE_CREDENTIAL, LOBSTERAI, 'application/json', VERSION)
  assert.equal(auth['User-Agent'], `LobsterAI/${VERSION}`)

  const chat = api.lobsteraiChatHeaders(STALE_CREDENTIAL, LOBSTERAI, VERSION)
  assert.equal(chat['User-Agent'], `LobsterAI/${VERSION}`)

  const anonymous = api.lobsteraiAnonymousHeaders(LOBSTERAI, VERSION)
  assert.equal(anonymous['User-Agent'], `LobsterAI/${VERSION}`)

  // 版本解析失败时用产品兜底版本，任何路径都不得再出现 0.1.0。
  const fallback = api.lobsteraiAnonymousHeaders(LOBSTERAI)
  assert.match(fallback['User-Agent'], /^LobsterAI\/\d{4}\.\d+\.\d+$/)
  for (const headers of [auth, chat, anonymous, fallback]) {
    assert.doesNotMatch(headers['User-Agent'], /0\.1\.0/)
  }
})

test('能力清单与官方 LOBSTERAI_CLIENT_CAPABILITIES 五项完全一致（顺序也一致）', async (t) => {
  const api = await loadVendorBundle(t)
  const { LOBSTERAI, LOBSTERAI_CLIENT_CAPABILITIES } = api
  const chat = api.lobsteraiChatHeaders(STALE_CREDENTIAL, LOBSTERAI, VERSION)
  assert.equal(
    chat['X-LobsterAI-Client-Capabilities'],
    'virtual-models-v1,kimi-k3-agentic-v1,thinking-level-control-v1,upstream-error-details-v1,context-window-selection-v1',
  )
  assert.equal(chat['X-LobsterAI-Client-Capabilities'], LOBSTERAI_CLIENT_CAPABILITIES)
  assert.equal(chat['X-LobsterAI-Client-Version'], VERSION)
})

test('每个 chat 请求带 W3C traceparent，且每请求唯一', async (t) => {
  const api = await loadVendorBundle(t)
  const { LOBSTERAI } = api
  const a = api.lobsteraiChatHeaders(STALE_CREDENTIAL, LOBSTERAI, VERSION)
  const b = api.lobsteraiChatHeaders(STALE_CREDENTIAL, LOBSTERAI, VERSION)
  const re = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/
  assert.match(a.traceparent, re)
  assert.match(b.traceparent, re)
  assert.notEqual(a.traceparent, b.traceparent, 'trace/span id 必须每请求重新随机生成')
})

test('keyfrom 身份载荷恒为 official，旧凭据里的时间戳被忽略', async (t) => {
  const api = await loadVendorBundle(t)
  const body = api.lobsteraiKeyfromBody(STALE_CREDENTIAL, VERSION)
  assert.deepEqual(
    body,
    {
      firstKeyfrom: 'official',
      latestKeyfrom: 'official',
      version: VERSION,
      uuid: 'install-uuid',
      userId: 'yid-123',
    },
  )

  const refreshBody = api.lobsteraiRefreshBody(STALE_CREDENTIAL, VERSION)
  assert.equal(refreshBody.firstKeyfrom, 'official')
  assert.equal(refreshBody.latestKeyfrom, 'official')
  assert.equal(refreshBody.refreshToken, 'refresh-token')

  const query = api.buildLobsteraiKeyfromQuery(STALE_CREDENTIAL, VERSION)
  const params = new URLSearchParams(query)
  assert.equal(params.get('firstKeyfrom'), 'official')
  assert.equal(params.get('latestKeyfrom'), 'official')
  assert.equal(params.get('version'), VERSION)
  assert.equal(params.get('refreshToken'), null, 'query 里绝不能带 refreshToken')
  assert.equal(params.get('uuid'), 'install-uuid')
})

test('新凭据与续期结果都把 keyfrom 归一化为 official（含旧时间戳凭据的自愈）', async (t) => {
  const api = await loadVendorBundle(t)
  const payload = api.parseLobsteraiTokenPayload({
    accessToken: 'new-access',
    refreshToken: 'new-refresh',
    expiresIn: 3600,
    user: { id: 'uid-1', userId: 'userId-2', yid: 'yid-3' },
  })
  const built = api.buildLobsteraiCredential(payload, { uuid: 'install-uuid' })
  assert.equal(built.first_keyfrom, 'official')
  assert.equal(built.latest_keyfrom, 'official')
  // 官方 getAuthUserId 是 yid 优先。
  assert.equal(built.user_id, 'yid-3')

  const refreshed = api.applyLobsteraiRefresh(STALE_CREDENTIAL, payload, 1_760_000_000_000)
  assert.equal(refreshed.first_keyfrom, 'official')
  assert.equal(refreshed.latest_keyfrom, 'official')
  assert.equal(refreshed.access_token, 'new-access')
  assert.equal(refreshed.uuid, 'install-uuid', '续期不得改掉安装标识')
})

test('exchange 请求体与官方 withKeyfromBody 一致：keyfrom=official，UA 带真版本', async (t) => {
  const api = await loadVendorBundle(t)
  const { LOBSTERAI } = api
  const session = api.createLobsteraiLoginSession()
  assert.ok(session.uuid, '登录会话只保留 uuid，不再生成时间戳 keyfrom')
  assert.equal('firstKeyfrom' in session, false)

  const seen = []
  const fetcher = async (url, init) => {
    seen.push({ url, init })
    return new Response(JSON.stringify({
      code: 0,
      msg: 'OK',
      data: { accessToken: 'access-x', refreshToken: 'refresh-x', expiresIn: 3600 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const credential = await api.exchangeLobsteraiAuthCode(
    'auth-code', session, VERSION, LOBSTERAI, fetcher,
  )
  assert.equal(seen.length, 1)
  assert.match(seen[0].url, /\/api\/auth\/exchange$/)
  const sentBody = JSON.parse(seen[0].init.body)
  assert.equal(sentBody.authCode, 'auth-code')
  assert.equal(sentBody.firstKeyfrom, 'official')
  assert.equal(sentBody.latestKeyfrom, 'official')
  assert.equal(sentBody.uuid, session.uuid)
  assert.equal(sentBody.version, VERSION)
  assert.equal(seen[0].init.headers['User-Agent'], `LobsterAI/${VERSION}`)
  assert.equal(credential.first_keyfrom, 'official')
})
