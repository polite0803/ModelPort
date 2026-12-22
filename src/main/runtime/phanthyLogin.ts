/**
 * PhanthyCode Token Plan 的隔离浏览器登录（桌面端专用）。
 *
 * PhanthyCode 没有 API Key，只有浏览器 PKCE OAuth：`account.create` /
 * `login.relogin` 返回一次性 `loginUrl`，用户在官方页面登录后，成功页
 * `https://code.phanthy.com/oauth/code/success` 展示 `<pre>code#state</pre>`。
 *
 * 旧流程把 loginUrl 丢给系统浏览器（`openExternal` / `window.open`）：系统浏览器
 * 共享 code.phanthy.com 的 Cookie，打开的永远是同一个账号的登录页，拿到的授权码
 * 永远是第一个账号的（2026-12-22 用户报障）。
 *
 * 新流程：主进程开一个**隔离、临时、非持久化**的 Electron 窗口加载 loginUrl，
 * 内存 partition 不共享系统浏览器的 Cookie；用户在窗口里完成登录后，主进程
 * 从成功页读取 `<pre>code#state</pre>`（或回调 URL 里的 `#code=…&state=…`），
 * 直接调 `login.submitCode` 换取令牌落盘。授权码与 token 只在主进程内出现，
 * 绝不进进度事件、日志或页面。
 *
 * 窗口本身由 `runtime/electronHost.ts` 通过 host 能力提供，本文件处于共享
 * handler 闭包内，绝不直接 import electron —— 无头 daemon 仍可加载本模块。
 *
 * 不写任何 gateway-authored text：这里所有字符串都是 UI / 日志文案，不进模型对话。
 */
import {
  getHost,
  requireDesktop,
  type BrowserLoginProgress,
  type BrowserLoginSession,
} from './host'
import { IpcChannels } from '../ipc/channels'

/** 内存 partition：不持久化，进程退出即消失；与系统浏览器完全隔离。 */
const PHANTHY_LOGIN_PARTITION = 'modelport-phanthy-login'

/** 登录进度事件的载荷。只含状态，绝不携带授权码或令牌。 */
export interface PhanthyLoginProgress extends BrowserLoginProgress {
  jobId: string
}

export interface PhanthyLoginInput {
  /** `account.create` / `login.relogin` 返回的一次性授权 URL。 */
  loginUrl: string
  /** 占位账号（新建）或既有账号（重新登录）的 id，`login.submitCode` 用它定位挑战。 */
  accountId: string
}

interface LoginJob {
  session: BrowserLoginSession
  accountId: string
  /** 唯一的 waitForSession 调用，start 时就启动；finish 只 await 这一份结果。 */
  result: Promise<{ oauthCode: string }>
}

/** 当前在等的登录任务；一个时刻只允许一个 PhanthyCode 登录对话框。 */
const activeJobs = new Map<string, LoginJob>()

/**
 * 启动 PhanthyCode 隔离登录窗口。返回的 jobId 用来收进度和取消。
 *
 * 桌面专用，`requireDesktop` 在无头宿主直接抛错；授权码只存在这个 Promise 的
 * 结果里，不进进度事件，也不写日志。
 */
export function startPhanthyBrowserLogin(input: PhanthyLoginInput): string {
  const desktop = requireDesktop('phanthy-browser-login')
  const jobId = `phanthy-login-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const publish = (event: BrowserLoginProgress): void => {
    // push 在没有窗口/没有 SSE 订阅者时是 no-op，不能让它阻断登录流程。
    getHost().push(IpcChannels.PHANTHY_LOGIN_PROGRESS, { jobId, ...event } satisfies PhanthyLoginProgress)
  }
  const session = desktop.openBrowserLogin({
    url: input.loginUrl,
    partition: PHANTHY_LOGIN_PARTITION,
    // 用户必须在窗口里输入账号密码，窗口必须可见，不能藏起来等二维码。
    hidden: false,
    cookieDomains: [],
    sessionCookieNames: [],
    mode: 'oauth-code',
    onProgress: publish,
  })
  const result = session.waitForSession()
    .then(({ oauthCode }) => {
      // 授权码只存在这个 Promise 的结果里，不进进度事件，也不写日志。
      if (typeof oauthCode !== 'string' || oauthCode === '') {
        throw new Error('未从登录窗口读到授权码，请重新登录')
      }
      return { oauthCode }
    })
  activeJobs.set(jobId, { session, accountId: input.accountId, result })
  // 成功的结果必须留给 finish 消费：success 进度事件先发给界面，finish
  // 随后跨进程到达，若在这里顺手删任务，finish 永远查无此单——登录成功后
  // 必报「登录失败」。失败路径就地清理即可。
  void result.catch(() => {
    if (activeJobs.get(jobId)?.result === result) activeJobs.delete(jobId)
  })
  return jobId
}

/**
 * 完成登录：await start 已经启动的那一次等待，拿到授权码后由调用方交给
 * `login.submitCode`。授权码只在主进程内出现，绝不跨 IPC 回到页面。
 */
export async function finishPhanthyBrowserLogin(jobId: string): Promise<{ accountId: string; oauthCode: string }> {
  const job = activeJobs.get(jobId)
  if (job === undefined) throw new Error('登录任务不存在或已结束，请重新发起')
  // 消费完再删：成功路径的任务由 finish 收尾，失败路径由上面的 catch 清理。
  const value = await job.result
  activeJobs.delete(jobId)
  return { accountId: job.accountId, oauthCode: value.oauthCode }
}

/** 显示同一个官方登录窗口，供用户切换账号或重试。 */
export function revealPhanthyBrowserLogin(jobId: string): void {
  activeJobs.get(jobId)?.session.reveal()
}

/** 取消登录：结束等待并销毁隔离窗口，清掉内存 partition。 */
export function cancelPhanthyBrowserLogin(jobId: string): void {
  const job = activeJobs.get(jobId)
  if (job === undefined) return
  job.session.cancel()
  void job.session.dispose()
}
