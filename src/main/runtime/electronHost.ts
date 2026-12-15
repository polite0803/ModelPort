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
                if (qrSent || typeof src !== 'string' || !src.startsWith('data:image/')) return
                qrSent = true
                emit({ phase: 'qr', qrDataUrl: src })
                if (qrTimer !== undefined) clearInterval(qrTimer)
                qrTimer = undefined
              })
              .catch(() => undefined)
          }, 400)
          qrTimer.unref?.()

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
  const seen = new Set()
  const publish = () => {
    for (const node of document.querySelectorAll('img,canvas')) {
      let src = ''
      if (node.tagName === 'IMG') src = node.getAttribute('src') || ''
      else if (node.tagName === 'CANVAS') { try { src = node.toDataURL('image/png') } catch {} }
      if (!/^data:image\\/(png|svg\\+xml)/i.test(src) || src.length < 512) continue
      if (seen.has(src)) continue
      seen.add(src)
      window.__MODEL_PORT_QR__ = src
    }
  }
  const observer = new MutationObserver(publish)
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] })
  window.setInterval(publish, 300)
  publish()
})()`

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000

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
