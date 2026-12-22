/**
 * PhanthyCode 多账号隔离登录接线门。
 *
 * 用户报障：「添加 PhanthyCode 新账户，打开的都是同一个网址，导致获取的登录代码
 * 永远都是第一个账户的」。根因是系统浏览器共享 `code.phanthy.com` 的 Cookie：
 * 每次 `account.create` 生成的 PKCE 地址都是随机唯一的，但内置浏览器带着第一个
 * 账号的会话，授权成功页只会给第一个账号的 `code#state`。
 *
 * 这道门锁定：桌面端与 Windows 控制台都用内存 partition 的隔离窗口打开每次
 * 新生成的 loginUrl，从官方成功页取码后直接交给 `login.submitCode`；授权码绝不
 * 进进度事件；无隔离窗口时如实给出退登与无痕指引；取消 relogin 不删原账号。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const ROOT = process.cwd()
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const LOGIN = read('src/main/runtime/phanthyLogin.ts')
const SHELL_LOGIN = read('src/shell/phanthyLogin.ts')
const SCRIPT = read('src/shared/phanthyLoginScript.ts')
const BROWSER_LOGIN = read('src/shared/browserLogin.ts')
const HOST = read('src/main/runtime/host.ts')
const ELECTRON_HOST = read('src/main/runtime/electronHost.ts')
const SHELL_MAIN = read('src/shell/main.ts')
const SHELL_PRELOAD = read('src/shell/preload.ts')
const CHANNELS = read('src/main/ipc/channels.ts')
const HANDLERS = read('src/main/ipc/handlers.ts')
const API = read('src/shared/api.ts')
const SHELL_BRIDGE = read('src/shared/shellBridge.ts')
const HEADLESS = read('src/renderer/src/api/headless.ts')
const UI = read('src/renderer/src/pages/Channels.tsx')
const RPC = read('vendor/channel-pack/src/channel-pack-rpc.ts')
const ZH = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json'))
const EN = JSON.parse(read('src/renderer/src/i18n/locales/en-US.json'))

test('PKCE 每次生成不同的 loginUrl 与 state，不复用旧网址', () => {
  const out = execFileSync(process.execPath, [
    '--experimental-strip-types',
    '-e',
    `import { createPhanthyLoginChallenge } from './vendor/channel-pack/src/phanthy-oauth.ts';
     const a = createPhanthyLoginChallenge();
     const b = createPhanthyLoginChallenge();
     console.log(JSON.stringify({
       a: a.loginUrl, b: b.loginUrl,
       same: a.loginUrl === b.loginUrl,
       forceLogin: createPhanthyLoginChallenge({ forceLogin: true }).loginUrl.includes('prompt=login'),
     }));`,
  ], { cwd: ROOT, encoding: 'utf8' })
  const value = JSON.parse(out.trim()) as { a: string; b: string; same: boolean; forceLogin: boolean }
  assert.equal(value.same, false, '两次登录的地址必须不同')
  assert.match(value.a, /^https:\/\/code\.phanthy\.com\/oauth\/authorize/)
  assert.match(value.a, /code_challenge=/)
  assert.equal(value.forceLogin, true)
})

test('隔离登录窗口使用内存 partition，清除 Cookie、不注入 Node，绝不进进度事件', () => {
  for (const [name, source, script] of [
    ['electronHost', ELECTRON_HOST, 'PHANTHY_SUCCESS_CODE_SCRIPT'],
    ['shell/main', SHELL_MAIN, 'PHANTHY_SUCCESS_CODE_SCRIPT'],
  ] as const) {
    assert.match(source, /session\.fromPartition\(options\.partition\)/, name)
    assert.match(source, /clearStorageData\(\{ storages: \['cookies'\] \}\)/, name)
    assert.match(source, /nodeIntegration: false/, name)
    assert.match(source, /contextIsolation: true/, name)
    assert.match(source, /sandbox: true/, name)
    assert.match(source, /options\.mode === 'oauth-code'/, name)
    assert.match(source, new RegExp(script), name)
    assert.match(source, /window\.__MODEL_PORT_PHANTHY_CODE__ \|\| ""/, name)
    assert.match(source, /oauthCode: src/, name)
  }
  assert.match(BROWSER_LOGIN, /mode\?: 'cookies' \| 'oauth-code'/)
  assert.match(BROWSER_LOGIN, /oauthCode\?: string/)
  assert.match(HOST, /saveBrowserLoginCredential\(channel: 'doubao' \| 'mimo' \| 'phanthy'/)
  // 进度事件契约里只有阶段/二维码，绝不含授权码或 token。
  const start = API.indexOf('export interface DoubaoLoginProgress')
  const progress = API.slice(start, API.indexOf('export interface ApiWire', start))
  assert.doesNotMatch(progress, /oauthCode|access_token|refresh_token|code#/i)
})

test('成功页取码脚本兼容 <pre>code#state</pre> 与回调 URL 参数', () => {
  assert.match(SCRIPT, /document\.querySelector\('pre'\)/)
  assert.match(SCRIPT, /URLSearchParams/)
  assert.match(SCRIPT, /__MODEL_PORT_PHANTHY_CODE__/)
  assert.match(SCRIPT, /MutationObserver/)
})

test('主进程与 shell 都通过隔离窗口取码并交给 login.submitCode', () => {
  for (const [name, source] of [
    ['phanthyLogin', LOGIN],
    ['shell/phanthyLogin', SHELL_LOGIN],
  ] as const) {
    assert.match(source, /PHANTHY_LOGIN_PARTITION = 'modelport-phanthy-login'/, name)
    assert.match(source, /hidden: false/, name)
    assert.match(source, /mode: 'oauth-code'/, name)
    assert.match(source, /cookieDomains: \[\]/, name)
    assert.match(source, /sessionCookieNames: \[\]/, name)
    assert.match(source, /waitForSession\(\)/, name)
    assert.doesNotMatch(source, /from ['"]electron['"]/, name)
  }
  assert.match(ELECTRON_HOST, /channel === 'phanthy'[\s\S]{0,120}login\.submitCode/)
  assert.match(SHELL_MAIN, /channel === 'phanthy'[\s\S]{0,120}'login\.submitCode'/)
  for (const channel of [
    'shell:browser-login-start-phanthy',
    'shell:browser-login-finish-phanthy',
    'shell:browser-login-reauthorize-phanthy',
  ]) assert.match(SHELL_MAIN, new RegExp(channel))
  assert.match(SHELL_PRELOAD, /startPhanthy/)
  assert.match(SHELL_PRELOAD, /finishPhanthy/)
  assert.match(SHELL_PRELOAD, /reauthorizePhanthy/)
  assert.match(SHELL_BRIDGE, /startPhanthy\(loginUrl: string, accountId: string, origin: string\)/)
  assert.match(SHELL_BRIDGE, /finishPhanthy\(jobId: string, origin: string, reauthorizeAccountId\?: string\)/)
  assert.match(HEADLESS, /startPhanthy: async \(loginUrl, accountId\)/)
  assert.match(HEADLESS, /finishPhanthy: async \(jobId, reauthorizeAccountId\)/)
})

test('IPC 通道、handler 与共享 API 全链路接线', () => {
  for (const key of [
    'PHANTHY_BROWSER_LOGIN_START',
    'PHANTHY_BROWSER_LOGIN_REVEAL',
    'PHANTHY_BROWSER_LOGIN_CANCEL',
    'PHANTHY_BROWSER_LOGIN_FINISH',
    'PHANTHY_LOGIN_PROGRESS',
  ]) assert.match(CHANNELS, new RegExp(key))

  for (const key of [
    'PHANTHY_BROWSER_LOGIN_START',
    'PHANTHY_BROWSER_LOGIN_REVEAL',
    'PHANTHY_BROWSER_LOGIN_CANCEL',
    'PHANTHY_BROWSER_LOGIN_FINISH',
  ]) assert.match(HANDLERS, new RegExp(`registerMainHandler\\(IpcChannels\\.${key}`))

  for (const key of [
    'phanthyBrowserLoginStart',
    'phanthyBrowserLoginReveal',
    'phanthyBrowserLoginCancel',
    'phanthyBrowserLoginFinish',
    'phanthyBrowserLoginReauthorize',
    'onPhanthyLoginProgress',
  ]) assert.match(API, new RegExp(key))
})

test('前端优先隔离窗口，取消 relogin 不删原账号，判重如实提示并给退登指引', () => {
  assert.match(UI, /tryIsolatedPhanthyLogin/)
  assert.match(UI, /phanthyBrowserLoginStart\(loginUrl, accountId\)/)
  assert.match(UI, /phanthyBrowserLoginReauthorize\(jobId, accountId\)/)
  assert.match(UI, /closeLoginPopup\(\)/)
  assert.match(UI, /current\.relogin !== true/, '取消 relogin 绝不能删原账号')
  assert.match(UI, /value\.duplicate === true \? 'channels\.login\.duplicate' : 'channels\.login\.success'/)
  assert.match(UI, /https:\/\/code\.phanthy\.com\/logout/)
  assert.match(UI, /channels\.login\.fallbackHint/)
  assert.match(UI, /channels\.login\.isolatedHint/)
  assert.match(RPC, /duplicate: true/)
  assert.match(RPC, /existingAccountId/)
  for (const dict of [ZH.channels.login, EN.channels.login]) {
    for (const key of ['isolatedHint', 'isolatedWaiting', 'fallbackHint', 'logoutBefore', 'incognitoHint', 'cancelled']) {
      assert.equal(typeof dict[key], 'string', `缺少文案键 ${key}`)
    }
    assert.match(dict.logoutBefore, /https:\/\/code\.phanthy\.com\/logout/)
  }
})
