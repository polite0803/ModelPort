/**
 * Browser-login host contract shared by the gateway and the console shell.
 *
 * Both hosts need the same tiny capability bag to run Doubao / MiMo QR login:
 * the gateway registers the IPC handlers, while the shell wants the same
 * in-process session from `ipcMain`. The contract lives in `shared/` so the
 * shell never has to import the gateway module tree (`tests/build/shell-entries`).
 *
 * No Electron import here: progress events only carry phase / QR image /
 * message, never cookies or tokens.
 */

/**
 * Electron Cookie 的最小形状（浏览器登录只需要这几项，避免为了一个类型 import electron）。
 */
export interface BrowserCookie {
  name: string
  value: string
  domain?: string
}

/**
 * 浏览器登录进度。绝不包含 Cookie 或其它凭据：事件会跨 IPC/SSE 送到渲染层，
 * 只有完成后的 Cookie 头留在主进程里直接交给渠道包。
 */
export interface BrowserLoginProgress {
  phase: 'starting' | 'qr' | 'sms' | 'browser' | 'success' | 'cancelled' | 'timeout' | 'failed'
  /** 官方页面已切到手机号短信分支（短信框已出现），仅 `phase === 'sms'` 时出现；窗口已弹到前台让用户输手机号收验证码。 */
  smsReady?: boolean
  /** 官方页面自己生成的二维码 data URL，仅 `phase === 'qr'` 时出现。 */
  qrDataUrl?: string
  message?: string
}

export interface BrowserLoginOptions {
  url: string
  partition: string
  timeoutMs?: number
  hidden?: boolean
  cookieDomains: readonly string[]
  sessionCookieNames: readonly string[]
  /**
   * 等登录完成的目标。
   *
   * - `cookies`（默认）：等官方站点种下的登录 Cookie（豆包 / 小米）；
   * - `oauth-code`：等 PhanthyCode 官方成功页展示的授权码（`code#state`）。
   *   该模式不读 Cookie，授权码只在主进程内交给渠道包，绝不进进度事件。
   */
  mode?: 'cookies' | 'oauth-code'
  onProgress?(event: BrowserLoginProgress): void
}

/** 浏览器登录会话完成后交回调用方的数据。Cookie 与授权码都只留在主进程。 */
export interface BrowserLoginResult {
  cookies: BrowserCookie[]
  /** 仅 `mode: 'oauth-code'`：从官方成功页捕获的 `code#state` 原文。绝不进进度事件。 */
  oauthCode?: string
}

/**
 * 一次性的浏览器登录会话：桌面端用隔离的 BrowserWindow 实现。
 */
export interface BrowserLoginSession {
  /** 等用户在官方页面完成登录，返回结果；关窗、取消、超时以 Error 拒绝。 */
  waitForSession(): Promise<BrowserLoginResult>
  /** 把隐藏窗口显示出来，用于短信/滑块等必须交互的官方登录分支。 */
  reveal(): void
  /** 主动取消：结束等待、关闭窗口并清空内存 partition。 */
  cancel(): void
  /** 关闭窗口、清空内存 partition；无论成功、取消还是超时都必须调用。 */
  dispose(): Promise<void>
}

/** Raised by a desktop-only action on a headless host; carried into both IPC and RPC. */
export class DesktopOnlyError extends Error {
  readonly code = 'desktop-only'

  constructor(action: string) {
    super(`"${action}" needs a desktop install: this host has no window, tray or dialog.`)
    this.name = 'DesktopOnlyError'
  }
}

/** 只含登录会话能力的宿主接口，供 shell 登录桥使用。 */
export interface BrowserLoginHost {
  push(channel: string, payload?: unknown): void
  desktop?: {
    openBrowserLogin(options: BrowserLoginOptions): BrowserLoginSession
    saveBrowserLoginCredential(channel: 'doubao' | 'mimo' | 'phanthy', payload: unknown): Promise<unknown>
  }
}
