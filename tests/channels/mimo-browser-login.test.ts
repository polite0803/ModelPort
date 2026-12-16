/**
 * MiMo（小米）网页登录接线门。
 *
 * 目标：用户不再安装“官方客户端”或从凭据库手抄
 * `passToken/cUserId/userId`，而是在应用内看到 MiMo 官方网页二维码，
 * 登录后由主进程读取三个 Cookie 并交给渠道包 RPC 落盘。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const LOGIN = read('src/main/runtime/mimoLogin.ts')
const HOST = read('src/main/runtime/host.ts')
const ELECTRON_HOST = read('src/main/runtime/electronHost.ts')
const HANDLERS = read('src/main/ipc/handlers.ts')
const CHANNELS = read('src/main/ipc/channels.ts')
const API = read('src/shared/api.ts')
const UI = read('src/renderer/src/pages/Channels.tsx')
const RPC = read('vendor/channel-pack/src/channel-pack-rpc.ts')
const ZH = read('src/renderer/src/i18n/locales/zh-CN.json')
const EN = read('src/renderer/src/i18n/locales/en-US.json')
const SHELL_PRELOAD = read('src/shell/preload.ts')
const SHELL_MAIN = read('src/shell/main.ts')
const HEADLESS = read('src/renderer/src/api/headless.ts')

test('MiMo 登录走官方网页入口，只保留三个业务 Cookie，不要求客户端', () => {
  assert.doesNotMatch(LOGIN, /from ['"]electron['"]/, '共享 handler 闭包不能 import electron')
  assert.match(LOGIN, /aistudio\.xiaomimimo\.com\/open-apis\/v1\/genLoginUrl/)
  assert.match(LOGIN, /forcePage=claw/)
  assert.match(LOGIN, /passToken/)
  assert.match(LOGIN, /cUserId/)
  assert.match(LOGIN, /userId/)
  assert.match(LOGIN, /const result = session\.waitForSession\(\)/, 'start 必须立即启动等待')
  assert.match(HOST, /cookieDomains: readonly string\[\]/)
  assert.match(HOST, /sessionCookieNames: readonly string\[\]/)
  assert.match(ELECTRON_HOST, /sessionCookies\(options\.partition, options\.cookieDomains\)/)
  assert.match(ELECTRON_HOST, /hasLoginCookie\(found, options\.sessionCookieNames\)/)
})

test('浏览器登录 Promise 必须先 settle 再清理，避免成功路径挂住', () => {
  const done = ELECTRON_HOST.indexOf('const done = (')
  assert.ok(done > 0)
  const chunk = ELECTRON_HOST.slice(done, done + 900)
  const settleAt = chunk.indexOf('finish(result, phase)')
  const clearAt = chunk.indexOf('clearWaiters()')
  assert.ok(settleAt > 0 && clearAt > settleAt, 'finish 必须在 clearWaiters 之前')
  assert.match(ELECTRON_HOST, /value !== 'EXPIRED'/, '小米登录页会先种 EXPIRED Cookie，不能误判为已登录')
})

test('进度事件只带二维码图片，绝不带 passToken/cUserId/userId', () => {
  assert.match(HOST, /qrDataUrl\?: string/)
  assert.match(LOGIN, /MIMO_LOGIN_PROGRESS/)
  assert.match(API, /onMimoLoginProgress:/)
  const start = API.indexOf('export type MimoLoginProgress')
  const progress = API.slice(start, start + 200)
  assert.doesNotMatch(progress, /passToken|cUserId|userId|cookie/i)
  assert.match(LOGIN, /getHost\(\)\.push\(IpcChannels\.MIMO_LOGIN_PROGRESS/)
})

test('IPC 四段式 + 渠道包 mimo.addAccount 完成凭据落盘', () => {
  for (const channel of [
    'MIMO_BROWSER_LOGIN_START',
    'MIMO_BROWSER_LOGIN_REVEAL',
    'MIMO_BROWSER_LOGIN_CANCEL',
    'MIMO_BROWSER_LOGIN_FINISH',
    'MIMO_LOGIN_PROGRESS',
  ]) assert.match(CHANNELS, new RegExp(channel))
  const start = HANDLERS.indexOf('IpcChannels.MIMO_BROWSER_LOGIN_START')
  assert.ok(start > 0, '处理器必须注册')
  const chunk = HANDLERS.slice(start, start + 5500)
  assert.match(chunk, /code: error instanceof Error && error\.name === 'DesktopOnlyError' \? 'desktop-only'/)
  assert.match(chunk, /mimo\.addAccount/, '写凭据必须走渠道包 RPC')
  assert.match(chunk, /credential: JSON\.stringify\(login\.credential\)/)
  assert.match(RPC, /case 'mimo\.addAccount':/)
  assert.match(RPC, /parseMimoCredential\(raw\)/)
  assert.match(RPC, /provider: MIMO\.id/)
  assert.doesNotMatch(RPC, /manual-credential-required[\s\S]{0,100}MiMo 需要先在小米 MiMo 官方客户端登录/, '旧错误提示必须删除')
})

test('渲染层自动发起 MiMo 网页登录并切到短信分支，文案不再要求安装客户端', () => {
  for (const method of [
    'mimoBrowserLoginStart:',
    'mimoBrowserLoginReveal:',
    'mimoBrowserLoginCancel:',
    'mimoBrowserLoginFinish:',
    'onMimoLoginProgress:',
  ]) assert.ok(API.includes(method), method)
  assert.match(UI, /startMimoWebLogin/)
  assert.match(UI, /mimoBrowserLoginFinish/)
  assert.match(API, /mimoBrowserLoginReveal:/)
  assert.match(API, /mimoBrowserLoginCancel:/)
  assert.match(UI, /credentialAdd\?\.channel\.id === 'mimo'/)
  assert.match(UI, /if \(current\.channel\.id === 'mimo'\) void startMimoWebLogin\(current\)/, '打开对话框就自动发起登录')
  assert.match(UI, /credentialAdd\.manual !== true/, '手工凭据表单默认折叠')
  assert.doesNotMatch(UI, /channels\.credential\.manualFallback/, '自动登录时不再显示手工填写入口')
  assert.match(API, /shellLogin[\s\S]{0,4000}start\('mimo'\)/, 'shell 模式必须走本地登录桥而不是网络 RPC')
  assert.match(SHELL_PRELOAD, /shell:browser-login-start/)
  assert.match(SHELL_MAIN, /shell:browser-login-start/)
  assert.match(ELECTRON_HOST, /saveBrowserLoginCredential/, '凭据只由桌面宿主落盘')
  assert.match(UI, /credentialAdd\?\.manual === true[\s\S]{0,240}mimoManualHint/, '失败后才显示手工处理说明')
  for (const [locale, json] of [['zh-CN', ZH], ['en-US', EN]]) {
    const parsed = JSON.parse(json) as Record<string, any>
    const credential = parsed.channels.credential
    for (const key of [
      'mimoHint', 'mimoQrLogin', 'mimoQrLoginHint', 'mimoQrStarting', 'mimoQrReady',
      'mimoQrBrowser', 'mimoQrSuccess', 'mimoQrCancelled', 'mimoQrTimeout', 'mimoQrFailed',
    ]) assert.equal(typeof credential[key], 'string', `${locale}.${key}`)
    assert.doesNotMatch(credential.mimoQrLoginHint, /请先安装|install.*client/i)
    assert.match(credential.mimoQrLoginHint, /短信验证码|SMS code/i, 'MiMo 登录主路径是手机号短信')
    assert.equal(typeof credential.mimoQrSms, 'string', `${locale}.mimoQrSms`)
    assert.doesNotMatch(credential.mimoQrLoginHint, /抖音|Douyin/i, '小米登录文案不得提抖音')
  }
})

test('旧 MiMo 账号可在原账号上重新授权，凭据不新建也不删号', () => {
  assert.match(RPC, /case 'mimo\.reauthorize':/)
  assert.match(RPC, /pool\.findAccount\(req\.accountId\)/)
  assert.match(RPC, /credentials\.set\(credentialRef\(entry\.credentialRef\), merged\)/)
  assert.doesNotMatch(RPC, /mimo\.reauthorize[\s\S]{0,1200}pool\.removeAccount/)
  assert.match(CHANNELS, /MIMO_BROWSER_LOGIN_REAUTHORIZE/)
  assert.match(HANDLERS, /IpcChannels\.MIMO_BROWSER_LOGIN_REAUTHORIZE[\s\S]{0,1400}reauthorizeAccountId/)
  assert.match(API, /mimoBrowserLoginReauthorize[\s\S]{0,700}accountId/)
  assert.match(SHELL_PRELOAD, /shell:browser-login-reauthorize/)
  assert.match(SHELL_MAIN, /shell:browser-login-reauthorize/)
  assert.match(HEADLESS, /bridge\.reauthorize\(jobId, accountId, location\.origin\)/)
  assert.match(UI, /startMimoReauthorize/)
  assert.match(UI, /mimo\.reauthorize/)
  assert.match(UI, /reauthorizeAccountId !== undefined/)
  for (const [locale, json] of [['zh-CN', ZH], ['en-US', EN]]) {
    const credential = (JSON.parse(json) as Record<string, any>).channels.credential
    for (const key of [
      'mimoReauthorize', 'mimoReauthorizeTitle', 'mimoReauthorizeHint', 'mimoReauthorized',
    ]) assert.equal(typeof credential[key], 'string', `${locale}.${key}`)
  }
})
