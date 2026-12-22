/**
 * Electron host bindings - the only place the gateway reads the Electron shell for.
 *
 * Bound by `src/main/index.ts` before any gateway module is touched; the headless
 * daemon binds `createNodeHost()` instead. See `host.ts` for why there is no default.
 *
 * The `desktop` bag is deliberately populated here and nowhere else: tray, updater,
 * save dialogs, window buttons and the OS link handler only exist in a desktop install,
 * so a headless host leaves it absent and the shared handlers answer `desktop-only`.
 */
import { app, BrowserWindow, dialog, ipcMain, safeStorage, session, shell } from 'electron'
import { join } from 'node:path'
import {
  setHost,
  type SystemCapabilities,
  type WindowAction,
} from './host'
import type {
  BrowserCookie,
  BrowserLoginOptions,
  BrowserLoginProgress,
  BrowserLoginResult,
  BrowserLoginSession,
} from '../../shared/browserLogin'
import { PHANTHY_SUCCESS_CODE_SCRIPT } from '../../shared/phanthyLoginScript'
import { setIpcTransport } from '../ipc/registry'
import { installTrustedSenderGuard } from '../ipc/trustedSender'
import { syncAutoStart } from '../autostartHost'
import { TrayManager } from '../tray/TrayManager'
import { UpdaterManager } from '../updater'
import { setTitleBarTheme } from '../window/manager'

/**
 * 一次性浏览器登录会话：内存 partition，不注入 preload / Node，
 * 只把 Cookie 交回调用方，结束时销毁窗口并清空该 partition 的 Cookie。
 */
function openBrowserLogin(options: BrowserLoginOptions): BrowserLoginSession {
  const ses = session.fromPartition(options.partition)
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS
  let window: BrowserWindow | undefined

  const dispose = async (): Promise<void> => {
    if (window && !window.isDestroyed()) window.destroy()
    try {
      await ses.clearStorageData({ storages: ['cookies'] })
    } catch {
      // 窗口已关闭时 session 可能一并失效；清理失败不能盖掉登录结果。
    }
  }

  let qrTimer: NodeJS.Timeout | undefined
  let smsTimer: NodeJS.Timeout | undefined
  let revealTimer: NodeJS.Timeout | undefined
  let qrCaptured = false
  const markQrCaptured = (): void => {
    qrCaptured = true
    if (revealTimer !== undefined) clearTimeout(revealTimer)
    revealTimer = undefined
  }

  const emit = (event: BrowserLoginProgress): void => {
    options.onProgress?.(event)
  }

  const settle = (result: { ok: true; value: BrowserLoginResult } | { ok: false; error: Error }): void => {
    if (result.ok) pendingResolve?.(result.value)
    else pendingReject?.(result.error)
  }

  const finish = (
    result: { ok: true; value: BrowserLoginResult } | { ok: false; error: Error },
    phase: 'success' | 'cancelled' | 'timeout' | 'failed',
  ): void => {
    emit({ phase, ...(!result.ok ? { message: result.error.message } : {}) })
    settle(result)
  }

  let pendingResolve: ((result: BrowserLoginResult) => void) | undefined
  let pendingReject: ((error: Error) => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let poller: NodeJS.Timeout | undefined
  let onClosed: (() => void) | undefined

  const clearWaiters = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    if (poller !== undefined) clearInterval(poller)
    if (qrTimer !== undefined) clearInterval(qrTimer)
    if (smsTimer !== undefined) clearInterval(smsTimer)
    if (revealTimer !== undefined) clearTimeout(revealTimer)
    if (window !== undefined && onClosed !== undefined) {
      try {
        window.off('closed', onClosed)
      } catch {
        // 窗口已销毁时 off 也可能抛；清理本身不能盖掉登录结果。
      }
    }
    timer = undefined
    poller = undefined
    qrTimer = undefined
    smsTimer = undefined
    revealTimer = undefined
    onClosed = undefined
    pendingResolve = undefined
    pendingReject = undefined
  }

  return {
    async waitForSession() {
      // 每次启动都清干净：上一次取消若留下 sessionid，本次一进页面就会误判为已登录。
      await ses.clearStorageData({ storages: ['cookies'] })
      emit({ phase: 'starting' })
      const current = new BrowserWindow({
        width: 1_024,
        height: 768,
        minWidth: 800,
        minHeight: 600,
        show: options.hidden !== true,
        title: '第三方账号登录',
        webPreferences: {
          partition: options.partition,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          // 隐藏窗口里官方页面也要全速跑：visibilityState 保持 visible，
          // requestAnimationFrame / 定时器不停，二维码才会真的画出来。
          backgroundThrottling: false,
        },
      })
      window = current
      current.webContents.setWindowOpenHandler(({ url }) => {
        // 第三方登录页的「手机号登录 / 切换账号」常开新窗；留在同一个隔离窗口里，
        // 否则新窗不受本会话的关闭与 Cookie 清理管辖。
        if (/^https?:\/\//i.test(url)) void current.loadURL(url)
        return { action: 'deny' }
      })
      current.webContents.on('dom-ready', () => {
        // cookies 模式：官方页面自己生成二维码，我们只从 DOM 里读 src，不重实现签名与轮询。
        // oauth-code 模式：注入取码脚本，从官方成功页 <pre>code#state</pre> 或回调 URL 里读授权码。
        const script = options.mode === 'oauth-code' ? PHANTHY_SUCCESS_CODE_SCRIPT : QR_OBSERVER_SCRIPT
        void current.webContents.executeJavaScript(script).catch(() => undefined)
      })
      try {
        await current.loadURL(options.url)
        const result = await new Promise<BrowserLoginResult>((resolve, reject) => {
          let settled = false
          pendingResolve = resolve
          pendingReject = reject
          const done = (
            result: { ok: true; value: BrowserLoginResult } | { ok: false; error: Error },
            phase: 'success' | 'cancelled' | 'timeout' | 'failed',
          ): void => {
            if (settled) return
            settled = true
            // 必须先 settle 再清理：clearWaiters 会把 pendingResolve/pendingReject 置空，
            // 反序调用会让成功路径的 Promise 永远悬着。
            finish(result, phase)
            clearWaiters()
          }
          const rejectWith = (error: Error, phase: 'cancelled' | 'timeout' | 'failed'): void => done({ ok: false, error }, phase)

          const settledByDone = (): boolean => settled
          onClosed = (): void => {
            if (!settledByDone()) rejectWith(new Error('登录窗口已关闭，未获取到登录态'), 'cancelled')
          }
          current.on('closed', onClosed)
          timer = setTimeout(() => {
            if (!settledByDone()) rejectWith(new Error('登录超时，请重试'), 'timeout')
          }, timeoutMs)
          timer.unref?.()

          // 短信分支优先：官方页切到手机号输入后窗口弹到前台，用户在官方页自己
          // 输手机号、收验证码、过滑块，Cookie 仍走同一条轮询链路读回。
          let smsSent = false
          smsTimer = setInterval(() => {
            void current.webContents.executeJavaScript('window.__MODEL_PORT_SMS__ === true')
              .then((ready: unknown) => {
                if (smsSent || ready !== true) return
                smsSent = true
                if (window !== undefined && !window.isDestroyed()) {
                  window.show()
                  window.focus()
                }
                // 短信窗口已经在前台：取消「20 秒后自动弹窗」的兜底，免得它再用
                // browser 阶段覆盖 sms 文案。
                markQrCaptured()
                emit({ phase: 'sms', smsReady: true })
                if (smsTimer !== undefined) clearInterval(smsTimer)
                smsTimer = undefined
              })
              .catch(() => undefined)
          }, 400)
          smsTimer.unref?.()

          // 抓官方页面渲染出来的二维码 data URL；只发图片，不发 token 或 Cookie。
          let qrSent = false
          qrTimer = setInterval(() => {
            void current.webContents.executeJavaScript('window.__MODEL_PORT_QR__ || ""')
              .then((src: unknown) => {
                if (qrSent || typeof src !== 'string' || src === '') return
                if (!/^(data:image\/|https?:\/\/)/i.test(src)) return
                qrSent = true
                markQrCaptured()
                emit({ phase: 'qr', qrDataUrl: src })
                if (qrTimer !== undefined) clearInterval(qrTimer)
                qrTimer = undefined
              })
              .catch(() => undefined)
          }, 400)
          qrTimer.unref?.()

          // 抓不到二维码不能干等整个超时：20 秒后自动把官方登录窗口带到前台，
          // 用户直接在那个窗口扫码/短信登录，Cookie 走的还是同一条回传链路。
          revealTimer = setTimeout(() => {
            if (qrCaptured || settled) return
            if (window !== undefined && !window.isDestroyed()) {
              window.show()
              window.focus()
              emit({ phase: 'browser' })
            }
          }, DEFAULT_LOGIN_QR_REVEAL_AFTER_MS)
          revealTimer.unref?.()

          poller = setInterval(() => {
            void (async () => {
              if (current.isDestroyed()) return
              if (options.mode === 'oauth-code') {
                // 授权码模式：从官方成功页取码脚本里读 code#state，只交授权码，
                // 不取 Cookie、不进进度事件；空串表示还没拿到，等下一轮。
                const src = await current.webContents.executeJavaScript(
                  'window.__MODEL_PORT_PHANTHY_CODE__ || ""',
                ).catch(() => '')
                if (typeof src !== 'string' || src === '') return
                done({ ok: true, value: { cookies: [], oauthCode: src } }, 'success')
                return
              }
              const found = await sessionCookies(options.partition, options.cookieDomains)
              if (!hasLoginCookie(found, options.sessionCookieNames)) return
              // 等辅助 Cookie 落定，避免刚抓到主 Cookie 时其它字段还没写进来。
              await new Promise(resolveDone => setTimeout(resolveDone, 600))
              done({ ok: true, value: { cookies: await sessionCookies(options.partition, options.cookieDomains) } }, 'success')
            })().catch(() => {
              // 单次读取失败（进程关闭等）不算登录失败；下一轮再来。
            })
          }, 1_000)
          poller.unref?.()
        })
        return result
      } finally {
        clearWaiters()
        await dispose()
      }
    },
    reveal() {
      if (window !== undefined && !window.isDestroyed()) {
        window.show()
        window.focus()
        emit({ phase: 'browser' })
      }
    },
    cancel() {
      // 主动取消与普通关窗走同一个 Promise settle 路径，避免 dispose() 触发
      // `closed` 事件时再发一遍终态或把取消误报成“窗口已关闭”。
      void dispose()
    },
    dispose,
  }
}

async function sessionCookies(partition: string, domains: readonly string[]): Promise<BrowserCookie[]> {
  const found: BrowserCookie[] = []
  const seen = new Set<string>()
  for (const domain of domains) {
    const cookies = await session.fromPartition(partition).cookies.get({ domain })
    for (const { name, value, domain: cookieDomain } of cookies) {
      const key = `${cookieDomain ?? ''}\u0000${name}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({ name, value, domain: cookieDomain })
    }
  }
  return found
}

function hasLoginCookie(cookies: readonly BrowserCookie[], names: readonly string[]): boolean {
  const wanted = new Set(names)
  return cookies.some(item => wanted.has(item.name) && item.value !== '' && item.value !== 'EXPIRED')
}

/** 在第三方页面里装一个只读 DOM 观察者，把官方二维码的 data URL 推给主进程。 */
const QR_OBSERVER_SCRIPT = `(() => {
  if (window.__MODEL_PORT_QR_OBSERVER__) return
  window.__MODEL_PORT_QR_OBSERVER__ = true
  const looksSquare = (w, h) => w >= 80 && h >= 80 && Math.abs(w - h) <= Math.max(w, h) * 0.25
  const labelOf = (node) => {
    const attr = (name) => (node.getAttribute ? node.getAttribute(name) : '') || ''
    const cls = typeof node.className === 'string' ? node.className : (node.className && node.className.baseVal) || ''
    return [cls, node.id, attr('data-testid'), attr('aria-label'), attr('alt')].join(' ').toLowerCase()
  }
  const qrHint = (node) => /qr|qrcode|scan|二维码|扫码/.test(labelOf(node))
  // 二维码图片的提示有时挂在祖先容器上（例如小米 iframe 里的图没有自己的 class）。
  const hintedWithin = (node) => {
    let cur = node
    for (let depth = 0; cur !== null && depth < 3; depth += 1, cur = cur.parentElement) {
      if (qrHint(cur)) return true
    }
    return false
  }
  // 隐藏窗口里没有人工点击：豆包首页的「登录」入口、小米账号页的扫码切换都要
  // 按已知控件点一次，否则页面停在无二维码的首页或密码表单页永远抓不到码。
  let entryAttempts = 0
  let entryClickedAt = 0
  // 短信优先：官方登录面板默认停在扫码分支（豆包扫码要装抖音/豆包 APP），
  // 与其先抓二维码再让用户切分支，不如直接切到「手机号登录」并在短信输入框
  // 出现时把官方窗口弹到前台——用户在官方页自己的表单里输号码、收验证码、
  // 过滑块后点登录，Cookie 仍由主进程轮询同一条链路读回，不经本页 relay。
  // 豆包验证码框是分格 div（data-testid="code_input"）不是普通 input，
  // 短信发到后它就会出现，据此判「已进入短信分支」。
  let smsBranchClicks = 0
  let smsClickedAt = 0
  const clickSmsBranch = () => {
    // 已经在手机号/验证码分支就别再点：豆包 phone 输入框、小米 phone 输入框、
    // 豆包 code 输入框出现任一即已切到短信分支。
    if (document.querySelector('[data-testid="login_phone_number_input"], input[name="phone"], [data-testid="code_input"]') !== null) return
    // 面板刚渲染时 React 事件还没绑上：加冷却并持续重试，不能把点击次数
    // 在几十毫秒内耗尽（2026-12-16 实测面板开着却始终停在扫码分支）。
    if (smsClickedAt !== 0 && Date.now() - smsClickedAt < 1500) return
    if (smsBranchClicks >= 40) return
    // 豆包：登录面板里的「手机号登录」按钮（data-testid 稳定）。
    // 小米：密码页底部的「手机号登录」链接（href 跳 /fe/service/login/phone）。
    const node = document.querySelector('[data-testid="login_phone_verify_button"]')
      || [...document.querySelectorAll('a')].find((el) => (el.textContent || '').trim() === '手机号登录' && /login\/phone/.test(el.getAttribute('href') || ''))
    if (node === null) {
      // 小米账号有两种落地页：扫码页上没有「手机号登录」链接，只有密码页有。
      // 链接不存在时带着同一份登录参数直接转到官方手机号登录页（官方在该页稳定）。
      if (window.location.hostname === 'account.xiaomi.com'
        && /\/fe\/service\/login\/(qrcode|password)/.test(window.location.pathname)) {
        window.location.href = window.location.pathname.replace('/fe/service/login/qrcode', '/fe/service/login/phone').replace('/fe/service/login/password', '/fe/service/login/phone') + window.location.search
      }
      return
    }
    smsBranchClicks += 1
    smsClickedAt = Date.now()
    try { node.click() } catch {}
  }
  const smsBranchReady = () => document.querySelector('[data-testid="login_phone_number_input"], input[name="phone"], [data-testid="code_input"]') !== null
  const clickLoginEntry = () => {
    // 登录面板/扫码框一旦出现就不再点击入口；页面刚加载时事件监听可能还没绑上，
    // 前三次间隔短一些重试，之后放慢避免空转。
    if (document.querySelector('[data-testid="qrcode_image"], .mi-login-qrcode__wrap') !== null) return
    const cooldown = entryAttempts < 3 ? 1200 : 5000
    if (entryClickedAt !== 0 && Date.now() - entryClickedAt < cooldown) return
    for (const selector of [
      '[data-testid="to_login_button"]',
      'button[aria-label="扫码登录"]',
      '.qr-switch-wrap',
    ]) {
      // 小米账号页的「扫码切换」会把页面从手机号分支推回扫码分支，与短信目标
      // 相反还会来回跳变；小米只走短信分支，根本不需要点扫码。
      if (selector !== '[data-testid="to_login_button"]'
        && window.location.hostname === 'account.xiaomi.com') continue
      const node = document.querySelector(selector)
      if (node === null) continue
      entryAttempts += 1
      entryClickedAt = Date.now()
      try { node.click() } catch {}
      return
    }
  }
  // 同源 iframe 也要查：小米账号的二维码在 account.xiaomi.com/pass/lp 的 iframe 里。
  const docs = () => {
    const list = [document]
    for (const frame of document.querySelectorAll('iframe')) {
      try {
        if (frame.contentDocument !== null) list.push(frame.contentDocument)
      } catch {}
    }
    return list
  }
  // 防盗链的二维码图在登录页自己的上下文里带着 Cookie 取回，转成 data URL 再回传，
  // 渲染层不再二次加载。
  const toDataUrl = async (src) => {
    if (/^data:image\\//i.test(src)) return src
    try {
      const response = await fetch(src, { credentials: 'include', signal: AbortSignal.timeout(5000) })
      if (!response.ok) return ''
      const blob = await response.blob()
      if (!/^image\\//i.test(blob.type || '')) return ''
      return await new Promise((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () => resolve('')
        reader.readAsDataURL(blob)
      })
    } catch { return '' }
  }
  const canvasSrcs = (root) => {
    const found = []
    for (const node of root.querySelectorAll('canvas')) {
      if (!looksSquare(node.width, node.height)) continue
      try {
        const src = node.toDataURL('image/png')
        if (src.length >= 1024) found.push(src)
      } catch {}
    }
    return found
  }
  // 豆包把二维码画成内联 <svg>（rect + clipPath，不是 canvas/img）：序列化成 SVG data URL。
  const svgSize = (node) => {
    const rect = node.getBoundingClientRect()
    if (rect.width >= 80 && rect.height >= 80) return rect
    const w = parseFloat(node.getAttribute('width') || '') || 0
    const h = parseFloat(node.getAttribute('height') || '') || 0
    if (w > 0 || h > 0) return { width: w, height: h }
    const parts = (node.getAttribute('viewBox') || '').trim().split(/[\\s,]+/).map(Number)
    return parts.length === 4 ? { width: parts[2], height: parts[3] } : { width: 0, height: 0 }
  }
  const svgSrcs = (root) => {
    const found = []
    for (const node of root.querySelectorAll('svg')) {
      const box = svgSize(node)
      if (!looksSquare(box.width, box.height)) continue
      if (!hintedWithin(node)) continue
      try {
        const xml = new XMLSerializer().serializeToString(node)
        if (xml.length < 512) continue
        found.push('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml))
      } catch {}
    }
    return found
  }
  const imgSrcs = (root) => {
    const found = []
    for (const node of root.querySelectorAll('img')) {
      const attrSrc = node.getAttribute('src') || ''
      let src = attrSrc
      // 相对地址按所在文档（可能是同源 iframe）的 baseURI 解析，fetch 时才不会打到错路径。
      if (!/^(data:image\\/|https?:\\/\\/)/i.test(src)) {
        if (src === '' || /^[a-z][a-z0-9+.-]*:/i.test(src)) continue
        try { src = new URL(src, root.baseURI || document.baseURI).href } catch { continue }
      }
      if (!/^(data:image\\/|https?:\\/\\/)/i.test(src)) continue
      if (src.startsWith('data:image/') && src.length < 512) continue
      // 外链图必须自带二维码特征：首页的方形头像、活动配图也是正方形，
      // 不能只凭「长得方」就当二维码去抓取。
      if (!hintedWithin(node)) continue
      found.push(src)
    }
    return found
  }
  let converting = false
  const publish = () => {
    // 先切短信分支再找二维码：面板渲染时两者同时出现，先发 __MODEL_PORT_QR__
    // 会让 publish 提前返回、手机号按钮永远点不到（短信分支才是主路径）。
    if (converting) return
    // 入口点击必须排在图片转换之前：首页的方形头像/活动图一旦进入异步转换，
    // 每次 publish 都提前返回，登录入口永远点不到，面板和短信按钮都不会出现。
    clickLoginEntry()
    clickSmsBranch()
    if (smsBranchReady()) { window.__MODEL_PORT_SMS__ = true; return }
    if (window.__MODEL_PORT_QR__ !== undefined) return
    for (const root of docs()) {
      for (const src of canvasSrcs(root)) { window.__MODEL_PORT_QR__ = src; return }
      for (const src of svgSrcs(root)) { window.__MODEL_PORT_QR__ = src; return }
      const imgs = imgSrcs(root)
      for (const src of imgs) {
        if (/^data:image\\//i.test(src)) { window.__MODEL_PORT_QR__ = src; return }
      }
      if (imgs.length > 0) {
        converting = true
        ;(async () => {
          try {
            for (const src of imgs) {
              const data = await toDataUrl(src)
              if (data !== '') { window.__MODEL_PORT_QR__ = data; return }
            }
          } finally { converting = false }
        })()
        return
      }
    }
  }
  const observer = new MutationObserver(publish)
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] })
  window.setInterval(publish, 300)
  publish()
})()`

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000
/** 自动抓二维码的宽限期；超过就弹出官方窗口让用户直接登录。 */
const DEFAULT_LOGIN_QR_REVEAL_AFTER_MS = 20_000

export function bindElectronHost(): void {
  // Sender validation must wrap `ipcMain.handle` before any handler is registered,
  // otherwise the channels registered in this tick bypass the guard.
  installTrustedSenderGuard()
  setIpcTransport((channel, handler) => {
    ipcMain.handle(channel, handler as (...args: unknown[]) => unknown)
  })

  const updaterManager = UpdaterManager.getInstance()

  // Shared by the windowed desktop host and the windowless local gateway.
  const system: SystemCapabilities = {
    pickSavePath: async (defaultName) => {
      // `downloads` is unavailable in a few managed environments; a failed export
      // because of the default folder would be worse than writing to home.
      let directory = app.getPath('home')
      try {
        directory = app.getPath('downloads')
      } catch {
        // fall back to home
      }
      const options = {
        defaultPath: join(directory, defaultName),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      }
      const parent = dialogWindow()
      const result = parent
        ? await dialog.showSaveDialog(parent, options)
        : await dialog.showSaveDialog(options)
      return result.canceled || !result.filePath ? null : result.filePath
    },
    pickOpenPath: async () => {
      const options = {
        properties: ['openFile'] as ['openFile'],
        filters: [{ name: 'ModelPort backup', extensions: ['json'] }],
      }
      const parent = dialogWindow()
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options)
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
    },
    restart: () => {
      app.relaunch()
      app.quit()
    },
    openWithSystemHandler: (target) => shell.openExternal(target),
  }

  setHost({
    kind: 'electron',
    getVersion: () => app.getVersion(),
    // Packaged: electron-builder's `extraResources` land next to the app under
    // `process.resourcesPath`. Dev: the same tree lives under the repo's `resources/`.
    getResourceRoot: () => (app.isPackaged ? process.resourcesPath : joinAppResources()),
    openExternal: (url) => {
      void shell.openExternal(url)
    },
    push: (channel, payload) => {
      for (const window of BrowserWindow.getAllWindows()) {
        // Destroying the window and destroying its webContents are two different events;
        // sending into either one throws.
        try {
          if (window.isDestroyed() || window.webContents.isDestroyed()) continue
          window.webContents.send(channel, payload)
        } catch {
          // A broadcast never blocks the action that produced it.
        }
      }
    },
    syncLoginItem: (enabled) => syncAutoStart(enabled),
    sealer: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (plain) => Buffer.from(safeStorage.encryptString(plain)),
      decryptString: (sealed) => safeStorage.decryptString(sealed),
    },
    system,
    desktop: {
      ...system,
      notifyProxyStatus: (running) => TrayManager.getInstance().updateProxyStatus(running),
      getAppVersion: () => app.getVersion(),
      getUpdateStatus: () => updaterManager.getStatus(),
      checkForUpdates: async () => {
        await updaterManager.checkForUpdates()
        return updaterManager.getStatus()
      },
      downloadUpdate: () => updaterManager.downloadUpdate(),
      quitAndInstall: () => updaterManager.quitAndInstall(),
      window: (action, theme) => {
        const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed())
        switch (action) {
          case 'minimize':
            window?.minimize()
            return
          case 'maximize':
            if (window?.isMaximized()) window.unmaximize()
            else window?.maximize()
            return
          case 'close':
            // The quit flag is what tells `window-all-closed` to actually quit; without it
            // the same button hides the app into a tray nobody asked for.
            app.isQuitting = true
            window?.close()
            return
          case 'hide':
            window?.hide()
            return
          case 'show':
            window?.show()
            window?.focus()
            return
          case 'title-bar-theme':
            if (theme === 'dark' || theme === 'light') setTitleBarTheme(theme)
            return
        }
      },
      openBrowserLogin,
      saveBrowserLoginCredential: async (channel, payload) => {
        const { accountChannelManager } = await import('../providers/accountChannels/manager')
        const target = payload as { reauthorizeAccountId?: unknown }
        // phanthy 走 PKCE：授权码由隔离登录窗口从官方成功页取回，直接交给渠道包换取 token。
        if (channel === 'phanthy') return await accountChannelManager.rpc('login.submitCode', payload)
        return await accountChannelManager.rpc(
          channel === 'doubao'
            ? 'doubao.addAccount'
            : typeof target?.reauthorizeAccountId === 'string' && target.reauthorizeAccountId.length > 0
              ? 'mimo.reauthorize'
              : 'mimo.addAccount',
          payload,
        )
      },
    },
  })
}

function joinAppResources(): string {
  return join(app.getAppPath(), 'resources')
}

/** Modals hang off the focused window when there is one, so the dialog stays on top of it. */
function dialogWindow(): Electron.BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) return focused
  const [first] = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed())
  return first
}
