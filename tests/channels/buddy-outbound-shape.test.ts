/**
 * buddy 渠道**出站形态**与官方客户端逐字对齐的回归（2026-12-01）。
 *
 * ## 背景
 *
 * 用户报障：`buddy` 渠道稳定回
 * `HTTP 400 / code 11128 / "Illegal API invocation from an unapproved channel"`，
 * 网关把它归类为「上游渠道校验拦截（请求形态级）」。
 *
 * 上游按**请求形态**判渠道授权，形态对不上就拒收。本次把官方 WorkBuddy 国内版
 * 5.11.3.43806934 安装包（`download.codebuddy.cn` 下载，`resources/app.asar.unpacked/cli/
 * dist/codebuddy-lite-wb.mjs`）拆开，逐项核对了官方模型请求的出站头：
 *
 * | 头 | 官方 | 本实现（改前） | 判据 |
 * |---|---|---|---|
 * | `X-Conversation-ID` 等四头 | 首字母大写 | 全小写 | 上游按原始报文比对形态 |
 * | `X-IDE-Type` | `WorkBuddy`（桌面端托管形态的平台类型） | 产品名 | 两字段不同义 |
 * | `X-Agent-Type` | `main` / `auxiliary` / `team` / `subagent` / `compaction` | 不发 | 取值域不含 `craft` |
 * | `X-Requested-With` | **不发**（只在 web fetch / web search 路径） | 发 `XMLHttpRequest` | 位置错 |
 * | `X-Department-Info` | 有值才发 | 发**空串** | 空值等于声明空部门 |
 * | `X-Product` | 发，值是**部署类型** `SaaS` | 发产品名 | 取值语义错 |
 * | `X-Product-Code` | **不发**（官方内核零命中） | 发 | 官方没有这个头 |
 * | `caller_method` | 不发（trpc 语义名，非 HTTP 头） | 发 | 名不对 |
 * | `traceparent` | 由 OTel span 生成，同发 `b3` / `X-B3-*` / `X-Trace-ID` | 单独发一个 | 不是官方形态 |
 * | `User-Agent` | `WorkBuddy/<v> WorkBuddy/<v> CLI/<cliVer>`（**桌面端托管三段式**） | `WorkBuddy/<v> WorkBuddy/<v> CLI/<v>`（末段版本错源） | 形态不符 |
 *
 * 本测试钉住「**该发的在、不该发的不在**」两侧，防止再漂回去。
 *
 * ## 手法
 *
 * 用 esbuild 按生产别名打包真实 `buddy-adapter.ts`，以 fake fetch 驱动 `stream()`，
 * **捕获实际发出的 `Headers`** —— 断言的是出站事实，不是源码字符串。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR = join(ROOT, 'vendor', 'channel-pack')
const VENDOR_SRC = join(VENDOR, 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

/** 与 scripts/build-channel-pack.mjs 同一套 alias/桩。 */
async function loadAdapter(t) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-shape-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { BuddyAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-adapter.ts'))}`,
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
          if (!args.importer.startsWith(VENDOR + sep)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(VENDOR + sep)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
  return (await import(pathToFileURL(outfile).href)).BuddyAdapter
}

function sseResponse() {
  const frames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]
  return new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/**
 * 取真实的产品定义（`CODEBUDDY`）。
 *
 * `product.ts` 依赖 `client-identity.ts`，两者用 `.js` 后缀互相 import（NodeNext
 * 风格），裸 TS 加载会解析失败 —— 故与适配器一样走 esbuild 打包。
 */
async function loadProduct() {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-product-'))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { CODEBUDDY } from ${JSON.stringify(join(VENDOR_SRC, 'product.ts'))}`,
      resolveDir: ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    logLevel: 'warning',
  })
  const mod = await import(pathToFileURL(outfile).href)
  rmSync(dir, { recursive: true, force: true })
  return mod
}

/**
 * 驱动一次真实出站，返回**wire 上原始头名**列表与取值表。
 *
 * ⚠️ 必须抓 wire 原始头，不能用 `Headers` 枚举：`Headers` 的键一律小写化
 * （HTTP 语义如此），而**上游 WAF 是按原始报文比对形态的**。Node 的 fetch 会把
 * 写进去的头名原样带上 wire（`Headers.set('X-Conversation-ID', …)` → wire 上就是
 * `X-Conversation-ID`），但只有真起一个 HTTP 服务器才看得见。
 */
async function captureOutbound(t, { userId } = {}) {
  const http = await import('node:http')
  const BuddyAdapter = await loadAdapter(t)
  let raw = null
  const server = http.createServer((req, res) => {
    raw = req.rawHeaders.slice()
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  // product 的 endpoint 指向本地服务器；其余字段沿用真实产品定义。
  const { CODEBUDDY } = await loadProduct()
  const product = { ...CODEBUDDY, endpoint: `http://127.0.0.1:${port}` }

  const adapter = new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    product,
    resolveCredential: async () => ({
      access_token: 'test-token',
      expires_at: String(Date.now() + 3_600_000),
      ...(userId === undefined ? {} : { user_id: userId }),
    }),
    refresh: async () => {},
    fetchImpl: fetch,
  })
  for await (const _chunk of adapter.stream({
    model: 'deepseek-v4-pro',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) { /* 消费流 */ }
  assert.ok(raw, '应当收到一次出站请求')

  const names = []
  const values = new Map()
  for (let i = 0; i < raw.length; i += 2) {
    names.push(raw[i])
    values.set(raw[i].toLowerCase(), raw[i + 1])
  }
  return { names, get: name => values.get(name.toLowerCase()) ?? null }
}

test('会话四头按官方首字母大写发出', async (t) => {
  const out = await captureOutbound(t)
  for (const name of [
    'X-Conversation-ID',
    'X-Conversation-Request-ID',
    'X-Conversation-Message-ID',
    'X-Request-ID',
  ]) {
    assert.ok(out.names.includes(name), `必须发出 ${name}（官方首字母大写），实发：${out.names.join(', ')}`)
  }
  assert.ok(out.get('X-Conversation-ID'), '会话号不得为空')
})

test('IDE 三元组各司其职：X-IDE-Type 是平台类型 WorkBuddy，X-IDE-Name 同为 platform', async (t) => {
  const out = await captureOutbound(t)
  assert.equal(out.get('X-IDE-Type'), 'WorkBuddy', 'X-IDE-Type 是平台类型，桌面端托管形态为 WorkBuddy')
  // 官方模型请求的 `X-IDE-Name` 取的是 `platform`，不是 `productName`
  // （`buildConversationHeaders`：`n[IDE_NAME_HEADER] = telemetryClientInfo?.ideName || platform || ""`）。
  assert.equal(out.get('X-IDE-Name'), 'WorkBuddy', 'X-IDE-Name 官方取 platform')
  assert.ok(out.get('X-IDE-Version'), 'X-IDE-Version 不得为空')
})

test('User-Agent 是官方桌面端托管形态：三段 <平台>/<ver> <产品名>/<ver> CLI/<cliVer>', async (t) => {
  const out = await captureOutbound(t)
  const ua = out.get('User-Agent')
  assert.ok(ua, '必须发 User-Agent')
  assert.match(
    ua,
    /^WorkBuddy\/\d+\.\d+\.\d+ WorkBuddy\/\d+\.\d+\.\d+ CLI\/\d+\.\d+\.\d+$/,
    `UA 不是官方三段式：${ua}`,
  )
  // 官方 `buildUserAgent()` 的三槽顺序：platform 段、productName 段、
  // `userAgentExtension`（= `CLI/<cliVer>`）—— 末段必须是 CLI 内核版本。
  assert.match(ua, / CLI\/\d+\.\d+\.\d+$/, `CLI 段必须在最末：${ua}`)
})

test('官方模型请求不发的头，一个都不能出现', async (t) => {
  const out = await captureOutbound(t)
  const forbidden = [
    // 只在 IDE 主进程的 config.fetch（拉产品配置）里出现，模型请求不发。
    'X-Requested-With',
    // 空串等于声明一个空部门；官方是有值才发。
    'X-Department-Info',
    // trpc 语义约定的名字，不是 HTTP 头。
    'caller_method',
    // 官方由 OTel span 生成且同发 b3 / X-B3-* / X-Trace-ID 一整套。
    'traceparent',
    // 官方整个内核里没有这个头（`grep 'X-Product-Code'` 零命中）。
    'X-Product-Code',
  ]
  for (const name of forbidden) {
    assert.equal(out.names.includes(name), false, `${name} 不该出现在模型请求里，实发：${out.names.join(', ')}`)
  }
})

test('官方有的头不能少：Agent 族 + 用途 + 会话归属 + 部署类型', async (t) => {
  const out = await captureOutbound(t, { userId: 'u-123' })
  for (const name of ['X-Agent-Intent', 'X-Agent-Runtime', 'X-Agent-Type', 'X-Agent-Purpose', 'X-Product']) {
    assert.ok(out.names.includes(name), `必须发出 ${name}，实发：${out.names.join(', ')}`)
  }
  assert.equal(out.get('X-Agent-Intent'), 'craft', '官方默认 intent 是 craft')
  assert.equal(out.get('X-Agent-Runtime'), 'local-agent', '官方 runtime 三选一，本地即 local-agent')
  // 官方 `resolveModelCallAgentType()` 的取值域是
  // compaction / auxiliary / team / subagent / main —— **不含** `craft`
  // （`craft` 是 `X-Agent-Intent` 的取值，两字段不同义）。
  assert.equal(out.get('X-Agent-Type'), 'main', '主循环模型调用对应官方 main')
  // 官方 `ProductEndpointHttpInterceptor` 对每个 restOperations 请求无条件补
  // `X-Product = deploymentType`（官方部署类型是 `SaaS`，不是产品名）。
  assert.equal(out.get('X-Product'), 'SaaS', 'X-Product 是部署类型，不是产品名')
  assert.equal(out.get('X-User-Id'), 'u-123', '有 uid 时必须发 X-User-Id')
})

test('没有 uid 时不发 X-User-Id（空值等于声明空身份）', async (t) => {
  const out = await captureOutbound(t)
  assert.equal(out.names.includes('X-User-Id'), false, '无 uid 时不得发 X-User-Id')
})

test('首条必须是 system：客户端没给 system 时补一条空串 system', async (t) => {
  const BuddyAdapter = await loadAdapter(t)
  const bodies = []
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return sseResponse()
  }
  const adapter = new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    resolveCredential: async () => ({ access_token: 't', expires_at: String(Date.now() + 3_600_000) }),
    refresh: async () => {},
    fetchImpl,
  })
  for await (const _chunk of adapter.stream({
    model: 'deepseek-v4-pro',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) { /* 消费流 */ }
  assert.equal(bodies[0].messages[0].role, 'system', '首条必须是 system（上游硬要求）')
})
