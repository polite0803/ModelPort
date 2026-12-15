/**
 * 豆包工作账号的浏览器自动登录（桌面端专用）。
 *
 * 旧流程：用户自己开浏览器登录豆包，F12 复制整串 Cookie，粘到表单里，
 * 由 `doubao.addAccount` RPC 校验并写入凭据库。手工作业容易漏字段、
 * Cookie 过期后还要重来一遍。
 *
 * 新流程：点「扫码登录」→ 主进程开一个**隐藏、临时、非持久化**的 Electron
 * 窗口加载豆包官方网页，让官方 JS 自己生成二维码并完成轮询；二维码 data URL
 * 经进度事件送到界面显示，用户用抖音 APP 扫码确认（或点「打开网页登录」
 * 走短信等官方交互分支）→ 主进程只在该窗口 session 出现 `sessionid` 后把
 * doubao.com Cookie 交给调用方写凭据库 → 关闭窗口、清空临时 session。
 *
 * 没有安装豆包桌面客户端的前提；这里只有官方网页。网关也不代替用户认证，
 * 不重实现 passport 的签名/轮询协议。
 *
 * 窗口本身由 `runtime/electronHost.ts` 通过 host 能力提供，本文件处于共享 handler
 * 闭包内，绝不直接 import electron —— 无头 daemon 仍可加载本模块。
 *
 * 不写任何 gateway-authored text：这里所有字符串都是 UI / 日志文案，不进模型对话。
 */
import {
  getHost,
  requireDesktop,
  type BrowserCookie,
  type BrowserLoginProgress,
  type BrowserLoginSession,
} from './host'
import { IpcChannels } from '../ipc/channels'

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

/** 登录进度事件的载荷。只含状态与二维码图片，绝不携带 Cookie。 */
export interface DoubaoLoginProgress extends BrowserLoginProgress {
  jobId: string
}

interface LoginJob {
  session: BrowserLoginSession
  /** 唯一的 waitForSession 调用，start 时就启动；finish 只 await 这一份结果。 */
  result: Promise<DoubaoLoginResult>
}

/** 当前在等的登录任务；一个时刻只允许一个豆包登录对话框。 */
const activeJobs = new Map<string, LoginJob>()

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
 * 启动豆包官方网页登录。返回的 jobId 用来收进度和取消。
 *
 * 桌面专用，`requireDesktop` 在无头宿主直接抛错；进程外不持有 Cookie。
 */
export function startDoubaoBrowserLogin(
  publishOverride?: (payload: unknown) => void,
): string {
  const desktop = requireDesktop('doubao-browser-login')
  const jobId = `doubao-login-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const publish = (event: BrowserLoginProgress): void => {
    // push 在没有窗口/没有 SSE 订阅者时是 no-op，不能让它阻断登录流程。
    if (publishOverride !== undefined) {
      publishOverride({ jobId, ...event })
      return
    }
    getHost().push(IpcChannels.DOUBAO_LOGIN_PROGRESS, { jobId, ...event } satisfies DoubaoLoginProgress)
  }
  const session = desktop.openBrowserLogin({
    url: DOUBAO_LOGIN_URL,
    partition: DOUBAO_LOGIN_PARTITION,
    hidden: true,
    cookieDomains: ['doubao.com'],
    sessionCookieNames: [...SESSION_COOKIE_NAMES],
    onProgress: publish,
  })
  const result = session.waitForSession()
    .then(({ cookies }) => {
      // Cookie 只存在这个 Promise 的结果里，不进进度事件，也不写日志。
      return { cookieHeader: buildDoubaoCookieHeader(cookies) }
    })
    .catch((error: unknown) => {
      // 防止 start 之后 UI 一直不 finish 时留下未处理 rejection。
      throw error
    })
  activeJobs.set(jobId, { session, result })
  // 成功的结果必须留给 finish 消费：success 进度事件先发给界面，finish
  // 随后跨进程到达，若在这里顺手删任务，finish 永远查无此单——扫码成功后
  // 必报「登录失败」（2026-12-15 用户实测）。失败路径就地清理即可。
  void result.catch(() => {
    if (activeJobs.get(jobId)?.result === result) activeJobs.delete(jobId)
  })
  return jobId
}

/** 完成登录：await start 已经启动的那一次等待，成功后才把 Cookie 交给调用方。 */
export async function finishDoubaoBrowserLogin(jobId: string): Promise<DoubaoLoginResult> {
  const job = activeJobs.get(jobId)
  if (job === undefined) throw new Error('登录任务不存在或已结束，请重新发起')
  // 消费完再删：成功路径的任务由 finish 收尾，失败路径由上面的 catch 清理。
  const value = await job.result
  activeJobs.delete(jobId)
  return value
}

/** 显示同一个官方网页窗口，供短信/滑块等必须交互的登录分支使用。 */
export function revealDoubaoBrowserLogin(jobId: string): void {
  activeJobs.get(jobId)?.session.reveal()
}

/** 取消登录：结束等待并销毁隐藏窗口，清掉内存 partition。 */
export function cancelDoubaoBrowserLogin(jobId: string): void {
  const job = activeJobs.get(jobId)
  if (job === undefined) return
  job.session.cancel()
  void job.session.dispose()
}
