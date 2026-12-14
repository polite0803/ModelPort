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
  type BrowserLoginSession,
  type SystemCapabilities,
  type WindowAction,
} from './host'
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
function openBrowserLogin(options: {
  url: string
  partition: string
  timeoutMs?: number
}): BrowserLoginSession {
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

  return {
    async waitForSession() {
      // 每次启动都清干净：上一次取消若留下 sessionid，本次一进页面就会误判为已登录。
      await ses.clearStorageData({ storages: ['cookies'] })
      window = new BrowserWindow({
        width: 1_024,
        height: 768,
        minWidth: 800,
        minHeight: 600,
        title: '第三方账号登录',
        webPreferences: {
          partition: options.partition,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      })
      // 第三方登录页里点外部链接可能想开新窗；一律拒绝，避免留下无法回收的窗口。
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      try {
        await window.loadURL(options.url)
        const cookies = await new Promise<Awaited<ReturnType<typeof ses.cookies.get>>>((resolve, reject) => {
          let settled = false
          const finish = (error?: Error, value?: Awaited<ReturnType<typeof ses.cookies.get>>): void => {
            if (settled) return
            settled = true
            clearInterval(poller)
            clearTimeout(timer)
            current.off('closed', onClosed)
            if (error !== undefined) reject(error)
            else resolve(value ?? [])
          }
          const current = window!
          const onClosed = (): void => finish(new Error('登录窗口已关闭，未获取到登录态'))
          current.on('closed', onClosed)
          const timer = setTimeout(() => finish(new Error('登录超时，请重试')), timeoutMs)
          timer.unref?.()

          const poller = setInterval(() => {
            void (async () => {
              if (current.isDestroyed()) return
              const found = await ses.cookies.get({ domain: 'doubao.com' })
              if (!found.some(item => ['sessionid', 'sessionid_ss'].includes(item.name) && item.value !== '')) return
              // 等辅助 Cookie 落定，避免刚抓到 sessionid 时 msToken 还没写进来。
              await new Promise(done => setTimeout(done, 600))
              finish(undefined, await ses.cookies.get({ domain: 'doubao.com' }))
            })().catch(() => {
              // 单次读取失败（进程关闭等）不算登录失败；下一轮再来。
            })
          }, 1_000)
          poller.unref?.()
        })
        return { cookies }
      } finally {
        await dispose()
      }
    },
    dispose,
  }
}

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
