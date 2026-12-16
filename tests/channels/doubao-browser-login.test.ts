/**
 * 豆包「一键登录」接线门（替代手工作业：从浏览器复制整串 Cookie）。
 *
 * 设计要点：
 * 1. 窗口只在桌面 host 里创建：独立 partition、无 preload、无 Node 集成；
 * 2. 只收 doubao.com 域的 Cookie，`sessionid`/`sessionid_ss` 才算登录成功；
 * 3. 写凭据复用渠道包 `doubao.addAccount`，不在 IPC 层重写校验；
 * 4. 无头宿主返回 desktop-only 的 `{ok:false}`，不留下超时窗口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const LOGIN = read('src/main/runtime/doubaoLogin.ts')
const HOST = read('src/main/runtime/host.ts')
const ELECTRON_HOST = read('src/main/runtime/electronHost.ts')
const HANDLERS = read('src/main/ipc/handlers.ts')
const CHANNELS = read('src/main/ipc/channels.ts')
const API = read('src/shared/api.ts')
const UI = read('src/renderer/src/pages/Channels.tsx')
const ZH = read('src/renderer/src/i18n/locales/zh-CN.json')
const EN = read('src/renderer/src/i18n/locales/en-US.json')
const SHELL_PRELOAD = read('src/shell/preload.ts')
const SHELL_MAIN = read('src/shell/main.ts')
const SHELL_BRIDGE = read('src/shared/shellBridge.ts')
const HEADLESS = read('src/renderer/src/api/headless.ts')

test('官方网页登录链路：隐藏窗口抓二维码、进度不含 Cookie、可显示与取消', () => {
  assert.doesNotMatch(LOGIN, /from ['"]electron['"]/, '共享 handler 闭包不能 import electron')
  assert.match(HOST, /openBrowserLogin\(/)
  assert.match(HOST, /BrowserLoginProgress/)
  assert.match(ELECTRON_HOST, /show:\s*options\.hidden !== true/, '默认隐藏，避免让用户自己找窗口登录')
  assert.match(ELECTRON_HOST, /MutationObserver|executeJavaScript/, '二维码必须由官方页面 JS/DOM 生成')
  assert.match(ELECTRON_HOST, /reveal\(\)/)
  assert.match(ELECTRON_HOST, /cancel\(\)/)
  assert.match(ELECTRON_HOST, /fromPartition\(options\.partition\)/)
  assert.doesNotMatch(
    ELECTRON_HOST,
    /persist:/,
    'partition 一旦持久化，登录态会落盘',
  )
  assert.match(ELECTRON_HOST, /nodeIntegration:\s*false/)
  assert.match(ELECTRON_HOST, /contextIsolation:\s*true/)
  assert.doesNotMatch(ELECTRON_HOST, /preload:/, '第三方登录页绝不注入 preload')
  assert.match(ELECTRON_HOST, /clearStorageData/, '成功后必须清空临时 session')
  assert.match(ELECTRON_HOST, /登录超时/, '超时要有明确文案')
})

test('登录判定只认 doubao.com 域下的 sessionid / sessionid_ss，且值非空', () => {
  assert.match(LOGIN, /SESSION_COOKIE_NAMES/)
  assert.match(LOGIN, /'sessionid'/)
  assert.match(LOGIN, /'sessionid_ss'/)
  assert.match(LOGIN, /doubao\\\.com/)
  assert.match(ELECTRON_HOST, /item\.value !== ''/, '空值不能算登录成功')
})

test('进度事件只带二维码图片，不带 Cookie 或 token', () => {
  assert.match(HOST, /qrDataUrl\?: string/)
  assert.doesNotMatch(HOST, /qrDataUrl[^\n]*cookie/i)
  assert.match(LOGIN, /DOUBAO_LOGIN_PROGRESS/)
  assert.match(LOGIN, /const result = session\.waitForSession\(\)/, 'start 必须立即启动等待，二维码轮询与 Cookie 检测才会运行')
  assert.match(API, /onDoubaoLoginProgress:/)
  // 协议 token / Cookie 只留在主进程；进度事件类型里不存在这些字段。
  assert.doesNotMatch(API.slice(API.indexOf('export interface DoubaoLoginProgress'), API.indexOf('export interface DoubaoLoginProgress') + 200), /cookie|token/i)
})

test('IPC 四段式：start/reveal/cancel/finish，无头 start 返回 desktop-only 且落盘复用 addAccount', () => {
  for (const channel of [
    'DOUBAO_BROWSER_LOGIN_START',
    'DOUBAO_BROWSER_LOGIN_REVEAL',
    'DOUBAO_BROWSER_LOGIN_CANCEL',
    'DOUBAO_BROWSER_LOGIN_FINISH',
    'DOUBAO_LOGIN_PROGRESS',
  ]) assert.match(CHANNELS, new RegExp(channel))
  const start = HANDLERS.indexOf('IpcChannels.DOUBAO_BROWSER_LOGIN_START')
  assert.ok(start > 0, '处理器必须注册')
  const chunk = HANDLERS.slice(start, start + 5000)
  assert.match(chunk, /code: error instanceof Error && error\.name === 'DesktopOnlyError' \? 'desktop-only'/)
  assert.match(chunk, /doubao\.addAccount/, '写凭据必须复用渠道包既有 RPC')
  assert.match(chunk, /cookie:\s*login\.cookieHeader/)
})

test('shared API 与渲染层暴露网页登录：短信阶段有引导文案、可打开网页与取消', () => {
  for (const method of [
    'doubaoBrowserLoginStart:',
    'doubaoBrowserLoginReveal:',
    'doubaoBrowserLoginCancel:',
    'doubaoBrowserLoginFinish:',
    'onDoubaoLoginProgress:',
  ]) assert.ok(API.includes(method), method)
  assert.match(UI, /startDoubaoQrLogin/)
  assert.equal((UI.match(/payload\.phase === 'sms' \? \{ qrDataUrl: undefined \}/g) ?? []).length, 2, '豆包与小米切到短信分支时都要撤掉先到的二维码')
  assert.match(UI, /qrDataUrl/)
  assert.match(API, /doubaoBrowserLoginReveal:/)
  assert.match(API, /doubaoBrowserLoginCancel:/)
  assert.match(UI, /credentialAdd\?\.channel\.id === 'doubao'/, '扫码入口只给豆包显示')
  assert.match(UI, /if \(current\.channel\.id === 'doubao'\) void startDoubaoQrLogin\(current\)/, '打开对话框就自动发起登录')
  assert.match(UI, /credentialAdd\.manual !== true/, '手工 Cookie 表单默认折叠')
  assert.doesNotMatch(UI, /channels\.credential\.manualFallback/, '自动登录时不再显示手工填写入口')
  assert.match(API, /shellLogin[\s\S]{0,4000}start\('doubao'\)/, 'shell 模式必须走本地登录桥而不是网络 RPC')
  assert.match(SHELL_PRELOAD, /shell:browser-login-start/)
  assert.match(SHELL_MAIN, /shell:browser-login-start/)
  assert.match(SHELL_MAIN, /saveBrowserLoginCredential\(channel/, 'Cookie 只由 shell 落盘')
  assert.match(UI, /credentialAdd\?\.manual === true[\s\S]{0,240}manualHint/, '失败后才显示手工处理说明')
  assert.match(UI, /manual: true/, '登录失败才回落到手工表单')
})

test('shell 登录 IPC：preload、共享桥与主进程四段式参数逐一对齐', () => {
  const pairs: [channel: string, invokeArgs: string, handleArgs: string][] = [
    ['start', 'channel, origin', 'channel: BrowserLoginChannel, origin: string'],
    ['reveal', 'jobId, origin', 'jobId: string, origin: string'],
    ['cancel', 'jobId, origin', 'jobId: string, origin: string'],
    ['finish', 'jobId, origin, nickname', 'jobId: string, origin: string, nickname?: string'],
  ]
  for (const [step, invokeArgs, handleArgs] of pairs) {
    assert.ok(
      SHELL_PRELOAD.includes(`ipcRenderer.invoke('shell:browser-login-${step}', ${invokeArgs})`),
      `preload ${step}`,
    )
    assert.ok(
      SHELL_MAIN.includes(`ipcMain.handle('shell:browser-login-${step}', async (event, ${handleArgs})`),
      `main ${step}`,
    )
  }
  // 渠道只能由 jobId 反查，不能让渲染层再传一份导致参数整体错位。
  assert.match(SHELL_MAIN, /activeLoginChannel\(jobId\)/)
  assert.match(SHELL_MAIN, /browserLoginSessions\.set\(jobId, channel\)/)
  assert.match(SHELL_BRIDGE, /reveal\(jobId: string, origin: string\)/)
  assert.match(SHELL_BRIDGE, /finish\(jobId: string, origin: string, nickname\?: string\)/)
  assert.match(HEADLESS, /bridge\.finish\(jobId, location\.origin, nickname\)/)
  assert.match(HEADLESS, /bridge\.reveal\(jobId, location\.origin\)/)
})

test('两份语言包明确说明手机号短信登录，不再引导抖音扫码、安装客户端或手工复制凭据', () => {
  for (const [locale, json] of [['zh-CN', ZH], ['en-US', EN]]) {
    const parsed = JSON.parse(json) as Record<string, any>
    const credential = parsed.channels.credential
    for (const key of ['qrLogin', 'qrLoginHint', 'qrStarting', 'qrReady', 'qrBrowser', 'qrSuccess', 'qrCancelled', 'qrTimeout', 'qrFailed', 'qrOpenBrowser', 'qrCancel']) {
      assert.equal(typeof credential[key], 'string', `${locale}.${key}`)
    }
    assert.doesNotMatch(credential.hint, /官方客户端|official client/i)
    assert.equal(typeof credential.qrSms, 'string', `${locale}.qrSms`)
    assert.match(credential.qrLoginHint, /不用装任何客户端|no app install/i, '豆包登录主路径是手机号短信')
    assert.doesNotMatch(credential.qrLoginHint + credential.qrReady, /抖音|Douyin/i, '豆包登录文案不得再引导用抖音扫码')
  }
})
