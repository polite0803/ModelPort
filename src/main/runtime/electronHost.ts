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
  BrowserLoginSession,
} from '../../shared/browserLogin'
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

  const settle = (result: { ok: true; value: BrowserCookie[] } | { ok: false; error: Error }): void => {
    if (result.ok) pendingResolve?.(result.value)
    else pendingReject?.(result.error)
  }

  const finish = (
    result: { ok: true; value: BrowserCookie[] } | { ok: false; error: Error },
    phase: 'success' | 'cancelled' | 'timeout' | 'failed',
  ): void => {
    emit({ phase, ...(!result.ok ? { message: result.error.message } : {}) })
    settle(result)
  }

  let pendingResolve:
    | ((cookies: BrowserCookie[]) => void)
    | undefined
  let pendingReject: ((error: Error) => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let poller: NodeJS.Timeout | undefined
  let onClosed: (() => void) | undefined

  const clearWaiters = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    if (poller !== undefined) clearInterval(poller)
    if (qrTimer !== undefined) clearInterval(qrTimer)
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
        // 官方页面自己生成二维码；我们只从 DOM 里读 src，不重实现它的签名与轮询。
        void current.webContents.executeJavaScript(QR_OBSERVER_SCRIPT).catch(() => undefined)
      })
      try {
        await current.loadURL(options.url)
        const cookies = await new Promise<BrowserCookie[]>((resolve, reject) => {
          let settled = false
          pendingResolve = resolve
          pendingReject = reject
          const done = (
            result: { ok: true; value: BrowserCookie[] } | { ok: false; error: Error },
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
              const found = await sessionCookies(options.partition, options.cookieDomains)
              if (!hasLoginCookie(found, options.sessionCookieNames)) return
              // 等辅助 Cookie 落定，避免刚抓到主 Cookie 时其它字段还没写进来。
              await new Promise(resolveDone => setTimeout(resolveDone, 600))
              done({ ok: true, value: await sessionCookies(options.partition, options.cookieDomains) }, 'success')
            })().catch(() => {
              // 单次读取失败（进程关闭等）不算登录失败；下一轮再来。
            })
          }, 1_000)
          poller.unref?.()
        })
        return { cookies }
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
  const qrHint = (node) => {
    const label = [node.className, node.id, node.getAttribute('alt') ?? ''].join(' ').toLowerCase()
    return /qr|qrcode|scan|二维码|扫码/.test(label)
  }
  // 防盗链的二维码图（豆包/小米都在用）从应用页面直接热链会裂图：在登录页
  // 自己的上下文里带着 Cookie 取回，转成 data URL 再回传，渲染层不再二次加载。
  const toDataUrl = async (src) => {
    if (/^data:image\\//i.test(src)) return src
    try {
      const response = await fetch(src, { credentials: 'include' })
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
  const canvasSrcs = () => {
    const found = []
    for (const node of document.querySelectorAll('canvas')) {
      if (!looksSquare(node.width, node.height)) continue
      try {
        const src = node.toDataURL('image/png')
        if (src.length >= 1024) found.push(src)
      } catch {}
    }
    return found
  }
  const imgSrcs = () => {
    const found = []
    for (const node of document.querySelectorAll('img')) {
      const src = node.getAttribute('src') || ''
      if (!/^(data:image\\/|https?:\\/\\/)/i.test(src)) continue
      if (src.startsWith('data:image/') && src.length < 512) continue
      if (!qrHint(node) && !looksSquare(node.naturalWidth || 0, node.naturalHeight || 0)) continue
      found.push(src)
    }
    return found
  }
  let converting = false
  const publish = () => {
    if (window.__MODEL_PORT_QR__ !== undefined || converting) return
    for (const src of canvasSrcs()) { window.__MODEL_PORT_QR__ = src; return }
    const imgs = imgSrcs()
    for (const src of imgs) {
      if (/^data:image\\//i.test(src)) { window.__MODEL_PORT_QR__ = src; return }
    }
    if (imgs.length === 0) return
    converting = true
    ;(async () => {
      for (const src of imgs) {
        const data = await toDataUrl(src)
        if (data !== '') { window.__MODEL_PORT_QR__ = data; break }
      }
      converting = false
    })()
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
        return await accountChannelManager.rpc(
          channel === 'doubao' ? 'doubao.addAccount' : 'mimo.addAccount',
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
