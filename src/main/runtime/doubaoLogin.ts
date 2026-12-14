/**
 * 豆包工作账号的浏览器自动登录（桌面端专用）。
 *
 * 旧流程：用户自己开浏览器登录豆包，F12 复制整串 Cookie，粘到表单里，
 * 由 `doubao.addAccount` RPC 校验并写入凭据库。手工作业容易漏字段、
 * Cookie 过期后还要重来一遍。
 *
 * 新流程：点「自动登录」→ 主进程开一个**临时、非持久化**的 Electron 窗口
 * 加载豆包网页 → 用户在窗口里扫码 / 手机号登录（仍然是用户自己的账号操作，
 * 网关不代替用户认证）→ 主进程轮询该窗口 session 的 Cookie，发现 `sessionid`
 * 或 `sessionid_ss` 后把整串 doubao.com Cookie 交给调用方写凭据库 → 关闭窗口、
 * 清空临时 session。
 *
 * 窗口本身由 `runtime/electronHost.ts` 通过 host 能力提供，本文件处于共享 handler
 * 闭包内，绝不直接 import electron —— 无头 daemon 仍可加载本模块。
 *
 * 不写任何 gateway-authored text：这里所有字符串都是 UI / 日志文案，不进模型对话。
 */
import { requireDesktop, type BrowserCookie } from './host'

/** 豆包聊天页：未登录时会自动重定向到登录页，登录后回到聊天页。 */
const DOUBAO_LOGIN_URL = 'https://www.doubao.com/chat/'
/** 内存 partition：不持久化，进程退出即消失。 */
const DOUBAO_LOGIN_PARTITION = 'modelport-doubao-login'
/** 被判定为「已登录」的 Cookie 名（与 doubao.ts::hasDoubaoSession 对齐）。 */
const SESSION_COOKIE_NAMES = new Set(['sessionid', 'sessionid_ss'])

export interface DoubaoLoginResult {
  /** 完整的 `name=value; ...` Cookie 头，可直接交给 `normalizeDoubaoCredential`。 */
  cookieHeader: string
}

/** 把 Cookie 列表拼成 HTTP Cookie 头；只收 doubao.com 域下的项。 */
export function buildDoubaoCookieHeader(cookies: readonly BrowserCookie[]): string {
  return cookies
    .filter((item) => /(^|\.)doubao\.com$/i.test(item.domain ?? ''))
    .map((item) => `${item.name}=${item.value}`)
    .join('; ')
}

/** 列表里是否已有可用的登录态 Cookie（值不能为空）。 */
export function hasDoubaoSessionCookie(cookies: readonly BrowserCookie[]): boolean {
  return cookies.some((item) =>
    SESSION_COOKIE_NAMES.has(item.name)
    && /(^|\.)doubao\.com$/i.test(item.domain ?? '')
    && item.value !== '',
  )
}

/**
 * 打开豆包登录窗口并等待登录成功，返回可直接写库的 Cookie 头。
 *
 * 用户主动关窗 = 取消；超时 = 失败；两者都以 Error 拒绝，由 IPC 层翻成人话。
 * 成功路径只返回字符串，不碰凭据库（写库由调用方走 `doubao.addAccount` RPC，
 * 复用渠道包已有的校验 / 去重逻辑）。
 */
export async function runDoubaoBrowserLogin(): Promise<DoubaoLoginResult> {
  const desktop = requireDesktop('doubao-browser-login')
  const session = desktop.openBrowserLogin({
    url: DOUBAO_LOGIN_URL,
    partition: DOUBAO_LOGIN_PARTITION,
  })
  try {
    const { cookies } = await session.waitForSession()
    return { cookieHeader: buildDoubaoCookieHeader(cookies) }
  } finally {
    // waitForSession 内部已清理；这里是关窗 / 超时 / 拼装失败时的兜底，幂等。
    await session.dispose()
  }
}
