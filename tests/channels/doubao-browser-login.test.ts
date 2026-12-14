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

test('共享登录模块不 import electron，走 host 能力；daemon 边界保持', () => {
  assert.doesNotMatch(LOGIN, /from ['"]electron['"]/, '共享 handler 闭包不能 import electron')
  assert.match(HOST, /openBrowserLogin\(/)
  assert.match(ELECTRON_HOST, /fromPartition\(/)
  assert.doesNotMatch(
    ELECTRON_HOST,
    /DOUBAO_LOGIN_PARTITION\s*=\s*['"][^'"]*persist:/,
    'partition 一旦持久化，登录态会落盘',
  )
  assert.match(ELECTRON_HOST, /nodeIntegration:\s*false/)
  assert.match(ELECTRON_HOST, /contextIsolation:\s*true/)
  assert.doesNotMatch(ELECTRON_HOST, /preload:/, '第三方登录页绝不注入 preload')
})

test('登录判定只认 doubao.com 域下的 sessionid / sessionid_ss，且值非空', () => {
  assert.match(LOGIN, /SESSION_COOKIE_NAMES/)
  assert.match(LOGIN, /'sessionid'/)
  assert.match(LOGIN, /'sessionid_ss'/)
  assert.match(LOGIN, /doubao\\\.com/)
  assert.match(ELECTRON_HOST, /item\.value\s*!==\s*''/, '空值不能算登录成功')
})

test('成功后清空临时 Cookie、销毁窗口；取消和超时都以错误结束', () => {
  assert.match(ELECTRON_HOST, /clearStorageData/, '成功后必须清空临时 session')
  assert.match(ELECTRON_HOST, /window\.destroy\(\)/, '窗口必须销毁，不能留幽灵窗口')
  assert.match(ELECTRON_HOST, /登录窗口已关闭/, '用户主动关窗 = 明确失败，不能一直等')
  assert.match(ELECTRON_HOST, /登录超时/, '超时要有明确文案')
})

test('IPC 通道存在，处理器 desktop-only，并复用渠道包 doubao.addAccount', () => {
  assert.match(CHANNELS, /DOUBAO_BROWSER_LOGIN:\s*'doubao:browserLogin'/)
  const start = HANDLERS.indexOf('IpcChannels.DOUBAO_BROWSER_LOGIN')
  assert.ok(start > 0, '处理器必须注册')
  const chunk = HANDLERS.slice(start, start + 1800)
  assert.match(chunk, /requireDesktop\(/, '无窗口宿主必须拒绝')
  assert.match(chunk, /doubao\.addAccount/, '写凭据必须复用渠道包既有 RPC')
  assert.match(chunk, /cookie:\s*login\.cookieHeader/)
})

test('无头宿主返回 {ok:false}，且自动抓住 requireDesktop 的异常', () => {
  const start = HANDLERS.indexOf('IpcChannels.DOUBAO_BROWSER_LOGIN')
  const chunk = HANDLERS.slice(start, start + 1800)
  assert.match(chunk, /try\s*\{[\s\S]*?requireDesktop[\s\S]*?\}\s*catch/, 'requireDesktop 必须在 try 里')
  assert.match(chunk, /code:\s*'desktop-only'/)
})

test('shared API 暴露方法，渲染层在豆包对话框里调用', () => {
  assert.match(API, /doubaoBrowserLogin:/)
  assert.match(API, /IpcChannels\.DOUBAO_BROWSER_LOGIN/)
  assert.match(UI, /submitDoubaoBrowserLogin/)
  assert.match(UI, /channels\.doubaoBrowserLogin\(/)
  assert.match(UI, /credentialAdd\?\.channel\.id === 'doubao'/, '自动登录按钮只给豆包显示')
})

test('两份语言包都有自动登录文案', () => {
  for (const json of [ZH, EN]) {
    const parsed = JSON.parse(json) as Record<string, any>
    const credential = parsed.channels.credential
    assert.equal(typeof credential.autoLogin, 'string')
    assert.equal(typeof credential.autoLoginHint, 'string')
    assert.equal(typeof credential.autoLoginSuccess, 'string')
  }
})
