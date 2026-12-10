/**
 * 客户端版本探测的回归测试（2026-11-05）。
 *
 * 覆盖：语义版本比较、env 覆盖优先级、缓存重置。不依赖本机是否安装官方客户端
 * —— 本机安装路径的读取由实现保证，测试只钉确定性的分支。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUDDY_CLI_FALLBACK_VERSION,
  CODEBUDDY_FALLBACK_VERSION,
  WORKBUDDY_FALLBACK_VERSION,
  buddyCliVersion,
  clientIdentitySnapshot,
  codebuddyClientVersion,
  compareVersions,
  normalizeBuildVersion,
  qoderClientVersion,
  resetClientVersionCache,
  TRAE_FALLBACK_APP_VERSION,
  TRAE_FALLBACK_VERSION_CODE,
  traeClientIdentity,
  versionCodeFromBuildDate,
  workbuddyClientVersion,
} from '../../vendor/channel-pack/src/client-identity.ts'
import { TRAE } from '../../vendor/channel-pack/src/trae-product.ts'

const ROOT = process.cwd()

test('语义版本比较按数字段逐位比较', () => {
  assert.ok(compareVersions('0.5.3', '0.5.1') > 0)
  assert.ok(compareVersions('5.9.3', '5.10.0') < 0)
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
})

test('官方返回的构建号 normalize 成 UA 用的三段版本', () => {
  assert.equal(normalizeBuildVersion('5.9.3.42398134'), '5.9.3')
  assert.equal(normalizeBuildVersion('0.5.3'), '0.5.3')
  assert.equal(normalizeBuildVersion('v1.2.3'), undefined)
})

test('env 覆盖优先于本机安装', () => {
  const previous = process.env.MODELPORT_WORKBUDDY_VERSION
  process.env.MODELPORT_WORKBUDDY_VERSION = '9.9.9'
  resetClientVersionCache()
  try {
    const info = workbuddyClientVersion()
    assert.equal(info.version, '9.9.9')
    assert.equal(info.source, 'env')
  } finally {
    if (previous === undefined) delete process.env.MODELPORT_WORKBUDDY_VERSION
    else process.env.MODELPORT_WORKBUDDY_VERSION = previous
    resetClientVersionCache()
  }
})

test('Qoder 的 env 覆盖按渠道区分', () => {
  const previous = process.env.MODELPORT_QODERCN_VERSION
  process.env.MODELPORT_QODERCN_VERSION = '0.7.1'
  resetClientVersionCache()
  try {
    const info = qoderClientVersion('qodercn')
    assert.equal(info.version, '0.7.1')
    assert.equal(info.source, 'env')
  } finally {
    if (previous === undefined) delete process.env.MODELPORT_QODERCN_VERSION
    else process.env.MODELPORT_QODERCN_VERSION = previous
    resetClientVersionCache()
  }
})

test('CodeBuddy 的 env 覆盖生效', () => {
  const previous = process.env.MODELPORT_CODEBUDDY_VERSION
  process.env.MODELPORT_CODEBUDDY_VERSION = '1.200.0'
  resetClientVersionCache()
  try {
    const info = codebuddyClientVersion()
    assert.equal(info.version, '1.200.0')
    assert.equal(info.source, 'env')
  } finally {
    if (previous === undefined) delete process.env.MODELPORT_CODEBUDDY_VERSION
    else process.env.MODELPORT_CODEBUDDY_VERSION = previous
    resetClientVersionCache()
  }
})

test('Trae 的 appVersion / versionCode / ideVersion 分别映射到对应头', () => {
  const previous = {
    app: process.env.MODELPORT_TRAE_VERSION,
    code: process.env.MODELPORT_TRAE_VERSION_CODE,
    ide: process.env.MODELPORT_TRAE_IDE_VERSION,
  }
  process.env.MODELPORT_TRAE_VERSION = '9.9.9'
  process.env.MODELPORT_TRAE_VERSION_CODE = '20990101'
  process.env.MODELPORT_TRAE_IDE_VERSION = '2.0.0'
  resetClientVersionCache()
  try {
    const info = traeClientIdentity()
    assert.equal(info.appVersion, '9.9.9')
    assert.equal(info.versionCode, '20990101')
    assert.equal(info.ideVersion, '2.0.0')
    assert.equal(info.source, 'env')
  } finally {
    for (const [key, value] of [
      ['MODELPORT_TRAE_VERSION', previous.app],
      ['MODELPORT_TRAE_VERSION_CODE', previous.code],
      ['MODELPORT_TRAE_IDE_VERSION', previous.ide],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetClientVersionCache()
  }
})

test('Trae 请求头不再写死 macOS / 0.1.52', () => {
  const source = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'trae.ts'),
    'utf8',
  )
  assert.match(source, /traeClientIdentity\(/)
  assert.match(source, /traeDeviceHeaders\(/)
  assert.doesNotMatch(source, /'X-Device-Type': 'macos'/)
  assert.doesNotMatch(source, /Trae\/0\.1\.52/)
})

test('Trae 版本码取 product.json 构建日期，忽略过期的 traeVersionCode', () => {
  const previous = {
    localAppData: process.env.LOCALAPPDATA,
    version: process.env.MODELPORT_TRAE_VERSION,
    code: process.env.MODELPORT_TRAE_VERSION_CODE,
  }
  const dir = mkdtempSync(join(tmpdir(), 'modelport-trae-builddate-'))
  const productDir = join(dir, 'Programs', 'Trae CN', 'resources', 'app')
  mkdirSync(productDir, { recursive: true })
  // 本机真实形状：traeVersionCode 停在 2025-03-25，构建日期是 2026-11-03。
  writeFileSync(join(productDir, 'product.json'), JSON.stringify({
    version: '1.107.1',
    appVersion: '3.4.15',
    traeVersionCode: '20250325',
    date: '2026-11-03T10:29:58.368Z',
  }))
  process.env.LOCALAPPDATA = dir
  delete process.env.MODELPORT_TRAE_VERSION
  delete process.env.MODELPORT_TRAE_VERSION_CODE
  resetClientVersionCache()
  try {
    const info = traeClientIdentity()
    assert.equal(info.versionCode, '20261103')
    assert.equal(info.appVersion, '3.4.15')
    assert.equal(info.source, 'local-install')
  } finally {
    if (previous.localAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous.localAppData
    if (previous.version === undefined) delete process.env.MODELPORT_TRAE_VERSION
    else process.env.MODELPORT_TRAE_VERSION = previous.version
    if (previous.code === undefined) delete process.env.MODELPORT_TRAE_VERSION_CODE
    else process.env.MODELPORT_TRAE_VERSION_CODE = previous.code
    resetClientVersionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Trae 兜底版本码不低于上游实测下限，构建日期解析可证伪', () => {
  // 2026-11-09 实测：X-Ide-Version-Code = 20260805 被拒、20260810 通过。
  // 兜底值必须落在下限之上，否则未装 Trae 的宿主会全模型 4001。
  assert.ok(
    Number(TRAE_FALLBACK_VERSION_CODE) >= 20260810,
    `兜底版本码 ${TRAE_FALLBACK_VERSION_CODE} 低于上游下限 20260810`,
  )
  assert.equal(versionCodeFromBuildDate('2026-11-03T10:29:58.368Z'), '20261103')
  assert.equal(versionCodeFromBuildDate(' 2026-08-10'), '20260810')
  assert.equal(versionCodeFromBuildDate('20250325'), undefined)
  assert.equal(versionCodeFromBuildDate(undefined), undefined)
})

test('Trae 产品元数据与身份兜底同源：改版本必须两处一起改', () => {
  // 请求头实际取 `traeClientIdentity()`；`TRAE.ideVersion` / `userAgent` 只是产品
  // 元数据。两处各写一份版本就是两个「现役版本」，改版时必漏一边 —— 2026-12-10
  // 官方最新稳定版 3.4.30（构建号 2.3.113839，product.json date 2026-12-06）。
  assert.equal(TRAE.ideVersion, TRAE_FALLBACK_APP_VERSION)
  assert.equal(TRAE.userAgent, `Trae/${TRAE_FALLBACK_APP_VERSION}`)
})

test('4001 文案先指向版本码下限，再提到不可调用的自定义模型', () => {
  const source = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'trae-adapter.ts'),
    'utf8',
  )
  assert.match(source, /X-Ide-Version-Code 低于/)
  assert.match(source, /MODELPORT_TRAE_VERSION_CODE/)
  assert.match(source, /仅可见但不可调用/)
})

test('本机安装发现覆盖 WSL 的 Windows 侧（Trae 不再恒 fallback）', () => {
  const previous = {
    localAppData: process.env.LOCALAPPDATA,
    traeVersion: process.env.MODELPORT_TRAE_VERSION,
  }
  const dir = mkdtempSync(join(tmpdir(), 'modelport-client-identity-'))
  const productDir = join(dir, 'Programs', 'Trae CN', 'resources', 'app')
  mkdirSync(productDir, { recursive: true })
  writeFileSync(join(productDir, 'product.json'), JSON.stringify({
    version: '1.107.1',
    appVersion: '3.5.1',
    traeVersionCode: '20251101',
  }))
  process.env.LOCALAPPDATA = dir
  delete process.env.MODELPORT_TRAE_VERSION
  resetClientVersionCache()
  try {
    const info = traeClientIdentity()
    assert.equal(info.appVersion, '3.5.1')
    assert.equal(info.versionCode, '20251101')
    assert.equal(info.source, 'local-install')
  } finally {
    if (previous.localAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous.localAppData
    if (previous.traeVersion === undefined) delete process.env.MODELPORT_TRAE_VERSION
    else process.env.MODELPORT_TRAE_VERSION = previous.traeVersion
    resetClientVersionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('WorkBuddy 三条版本兜底不低于 2026-12-10 实测的官方现役值', () => {
  // 2026-12-10 实测官方更新端点：国内版 5.12.3.45538627、国际版 5.12.4.46031840；
  // 官方 5.12.3 安装包内 `cli/package.json` 的 `@genie/agent-cli` 是 2.181.0。
  //
  // ⚠️ 这三条是**下限**，不是「顺手的当前值」：UA 的桌面段走官方端点会自动涨，
  // CLI 段若停在旧值，就会发出「5.12.x 桌面 + 2.176.0 CLI」这种真实客户端从不
  // 存在的组合，上游按形态判渠道授权，回 400 / 11128
  // `Illegal API invocation from an unapproved channel`（2026-12-10 事故）。
  assert.ok(
    compareVersions(CODEBUDDY_FALLBACK_VERSION, '5.12.3') >= 0,
    `国内版兜底 ${CODEBUDDY_FALLBACK_VERSION} 低于官方现役 5.12.3`,
  )
  assert.ok(
    compareVersions(WORKBUDDY_FALLBACK_VERSION, '5.12.4') >= 0,
    `国际版兜底 ${WORKBUDDY_FALLBACK_VERSION} 低于官方现役 5.12.4`,
  )
  assert.ok(
    compareVersions(BUDDY_CLI_FALLBACK_VERSION, '2.181.0') >= 0,
    `CLI 兜底 ${BUDDY_CLI_FALLBACK_VERSION} 低于官方 5.12.3 包内的 2.181.0`,
  )
})

test('本机装的是旧版客户端时，CLI 版本抬到下限而不是跟着发出旧值', () => {
  // 场景（2026-12-10 事故的反面）：用户桌面端装了 5.11.3（内置 CLI 2.176.0），
  // 而官方端点已把桌面版本刷到 5.12.4 —— 若 CLI 段照抄本机旧值，UA 就自相矛盾。
  const previous = {
    localAppData: process.env.LOCALAPPDATA,
    cli: process.env.MODELPORT_BUDDY_CLI_VERSION,
  }
  const dir = mkdtempSync(join(tmpdir(), 'modelport-buddy-cli-'))
  const cliDir = join(dir, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli')
  mkdirSync(cliDir, { recursive: true })
  writeFileSync(join(cliDir, 'package.json'), JSON.stringify({
    name: '@genie/agent-cli',
    version: '2.176.0',
  }))
  process.env.LOCALAPPDATA = dir
  delete process.env.MODELPORT_BUDDY_CLI_VERSION
  resetClientVersionCache()
  try {
    const info = buddyCliVersion()
    assert.ok(
      compareVersions(info.version, BUDDY_CLI_FALLBACK_VERSION) >= 0,
      `CLI 版本 ${info.version} 不得低于下限 ${BUDDY_CLI_FALLBACK_VERSION}`,
    )
    assert.equal(info.source, 'fallback', '被抬升的值不再代表本机安装，来源必须诚实标成兜底')
  } finally {
    if (previous.localAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous.localAppData
    if (previous.cli === undefined) delete process.env.MODELPORT_BUDDY_CLI_VERSION
    else process.env.MODELPORT_BUDDY_CLI_VERSION = previous.cli
    resetClientVersionCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('国际版安装目录也参与 CLI 版本发现，且 product 元数据与常量同源', () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

  // 国际版目录名是 WorkBuddyAI：只查国内版会让只装了国际版的宿主恒走兜底。
  assert.match(read('vendor/channel-pack/src/client-identity.ts'), /'WorkBuddyAI',\s*'resources',\s*'app\.asar\.unpacked',\s*'cli',\s*'package\.json'/)

  // product.ts 的元数据曾各写一份版本（国内版 2.176.0、国际版误填 5.5.2），
  // 与请求头实际取值不是同一份真相。现在必须引用常量。
  const product = read('vendor/channel-pack/src/product.ts')
  assert.match(product, /cliVersion: BUDDY_CLI_FALLBACK_VERSION/)
  assert.match(product, /clientVersion: CODEBUDDY_FALLBACK_VERSION/)
  assert.match(product, /clientVersion: WORKBUDDY_FALLBACK_VERSION/)
})

test('官方版本源不再被宿主平台挡住（WSL / macOS 也能取 WorkBuddy 与 Qoder）', () => {
  const source = readFileSync(
    join(ROOT, 'vendor', 'channel-pack', 'src', 'client-identity.ts'),
    'utf8',
  )
  assert.doesNotMatch(source, /if \(process\.platform !== 'win32'\) return/)
  assert.match(source, /workbuddy-win32-/)
  // 国际版清单的静态站不可达时改走 download.qoder.com（2026-11-08 实测 200）。
  assert.match(source, /https:\/\/download\.qoder\.com\/qoder-app\/releases\/latest\.yml/)
  // WSL 下通过 /mnt/c 读 Windows 侧安装。
  assert.match(source, /\/mnt\/\$\{drive\}\/Users/)
})

test('B4 快照：五条动态渠道全覆盖、形状可跨 RPC 序列化', () => {
  const entries = clientIdentitySnapshot()
  assert.deepEqual(
    entries.map(entry => entry.channel).sort(),
    ['buddy', 'qoder', 'qodercn', 'trae', 'workbuddy'],
  )
  for (const entry of entries) {
    assert.match(entry.version, /^\d+(\.\d+)+$/, `${entry.channel} 版本号非法: ${entry.version}`)
    assert.ok(
      ['env', 'official', 'local-install', 'fallback'].includes(entry.source),
      `${entry.channel} 来源非法: ${entry.source}`,
    )
    assert.ok(Number.isFinite(entry.checkedAt) && entry.checkedAt > 0)
    // 快照要穿过 worker RPC 边界：必须可 JSON 序列化。
    JSON.stringify(entry)
  }
  const trae = entries.find(entry => entry.channel === 'trae')
  assert.match(trae?.detail ?? '', /X-Ide-Version-Code/, 'trae 快照缺版本码补充信息')
})

test('B4 接线：RPC case / 管理方法 / 管理路由 / 渠道页全部就位', () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

  const rpc = read('vendor/channel-pack/src/channel-pack-rpc.ts')
  assert.match(rpc, /case 'identity\.snapshot':/)
  assert.match(rpc, /clientIdentitySnapshot\(\)/)

  const manager = read('src/main/providers/accountChannels/manager.ts')
  assert.match(manager, /async identitySnapshot\(\)/)

  const route = read('src/main/proxy/routes/management/identity.ts')
  assert.match(route, /\/v1\/management\/channels\/identity/)
  assert.match(route, /accountChannelManager\.identitySnapshot\(\)/)
  const routeIndex = read('src/main/proxy/routes/management/index.ts')
  assert.match(routeIndex, /identityRouter/)

  const page = read('src/renderer/src/pages/Channels.tsx')
  assert.match(page, /identity\.snapshot/)
})

test('B5 配套：identity.refresh 强制刷新链路就位', () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

  const identity = read('vendor/channel-pack/src/client-identity.ts')
  assert.match(identity, /export async function forceIdentityRefresh/)

  const rpc = read('vendor/channel-pack/src/channel-pack-rpc.ts')
  assert.match(rpc, /case 'identity\.refresh':/)
  assert.match(rpc, /forceIdentityRefresh\(\)/)

  const manager = read('src/main/providers/accountChannels/manager.ts')
  assert.match(manager, /async identityRefresh\(\)/)

  const route = read('src/main/proxy/routes/management/identity.ts')
  assert.match(route, /router\.post\('\/refresh'/)
  assert.match(route, /accountChannelManager\.identityRefresh\(\)/)
})

test('请求头构造点已接入动态版本，不再写死 1.0.0', () => {
  const read = (rel: string): string =>
    readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', rel), 'utf8')

  const product = read('product.ts')
  assert.match(product, /workbuddyClientVersion\(\)\.version/)
  assert.match(product, /codebuddyClientVersion\(\)\.version/)
  // 2026-11-05 改名：CodeBuddy（腾讯）→ WorkBuddy（国内版），UA 品牌必须是
  // WorkBuddy 国内客户端形态，CodeBuddyIDE 只允许出现在历史说明注释里。
  // 2026-11-05 起 userAgent 是 getter（每次访问按取值链渲染当前版本），
  // 不再是模块级字面量 —— 断言改钉 getter + buddyUserAgent 渲染函数。
  assert.match(product, /get userAgent\(\): string/)
  assert.match(product, /buddyUserAgent\('cn', codebuddyClientVersion\(\)\.version\)/)
  assert.match(product, /buddyUserAgent\('intl', workbuddyClientVersion\(\)\.version\)/)
  assert.doesNotMatch(product, /userAgent: 'CodeBuddyIDE\//)
  // 2026-12-01：UA 必须是官方**桌面端托管形态**（三段：
  // `WorkBuddy/<desktopVer> WorkBuddy/<desktopVer> CLI/<cliVer>`）。
  // 依据：官方 `UserAgentHttpInterceptor.buildUserAgent()` 的三个槽全部取自
  // `clientInfoProvider.get()`，而桌面端主进程向 CLI 子进程注入
  // `CLIENT_INFO_PLATFORM/PLATFORM_VERSION/PRODUCT_VERSION/USER_AGENT_EXTENSION`
  // （`client-info-env.js`），故真实流量就是三段。
  // ⚠️ 「platform 在前的两段式」是**独立 CLI** 形态，而官方 `product.json`
  // 未定义 `platformVersion`/`productVersion`，按官方算法会渲染成
  // `CLI/unknown WorkBuddy/unknown` —— 不是真实客户端会发的东西。
  assert.match(product, /BUDDY_IDE_PLATFORM\}/, 'UA 第一段必须是 platform')
  assert.match(product, /buddyCliVersion\(\)\.version/, 'UA 末段走 CLI 版本取值链')
  assert.match(product, /WorkBuddy\/\{v\} WorkBuddy\/\{v\} CLI\/\{c\}/, 'UA 必须是官方三段式')
  const adapter = read('buddy-adapter.ts')
  assert.match(adapter, /workbuddyClientVersion\(\)\.version/)
  assert.match(adapter, /codebuddyClientVersion\(\)\.version/)
  const buddy = read('buddy.ts')
  // 凭据级基础头走 CODEBUDDY.userAgent getter；旧常量 BUDDY_USER_AGENT 已删
  // （模块级 IIFE 只在加载时求值一次，长驻进程会僵化在旧版本上）。
  assert.match(buddy, /'User-Agent': CODEBUDDY\.userAgent,/)
  assert.doesNotMatch(buddy, /BUDDY_USER_AGENT =/)
  assert.doesNotMatch(buddy, /CodeBuddyIDE\//)
  const qoder = read('qoder.ts')
  assert.match(qoder, /qoderClientVersion\(/)
  assert.doesNotMatch(qoder, /userAgentPrefix}\/1\.0\.0/)
  const auth = read('qoder-auth.ts')
  assert.match(auth, /qoderClientVersion\(/)
  assert.doesNotMatch(auth, /userAgentPrefix}\/1\.0\.0/)
  // G1（2026-11-05）：登录与积分路径的 UA 必须与聊天路径同源 —— 都经
  // product.userAgent getter（动态渲染）。这两个文件不允许再出现写死的
  // WorkBuddy/<版本> 字面量，也不允许发框架默认 UA。
  for (const rel of ['buddy-oauth.ts', 'buddy-credits.ts']) {
    const source = read(rel)
    assert.match(source, /product\.userAgent/, `${rel} 的 UA 必须取自 product.userAgent getter`)
    assert.doesNotMatch(source, /'User-Agent': 'WorkBuddy\//, `${rel} 不得写死 WorkBuddy 字面量 UA`)
    assert.doesNotMatch(source, /CodeBuddyIDE\//, `${rel} 不得发旧品牌`)
  }
})
