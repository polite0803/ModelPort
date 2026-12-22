/**
 * PhanthyCode Token Plan 的隔离浏览器登录（桌面端专用）。
 *
 * 旧流程把 loginUrl 丢给系统浏览器，所有账号共用 `code.phanthy.com` 的 Cookie，
 * 拿到的授权码永远属于第一个登录的账号。这里改为开一个内存 partition 的隔离
 * 窗口：清掉该 partition 的 Cookie、不注入 Node / preload、不持久化；用户在窗口
 * 里用新账号登录后，官方成功页展示 `<pre>code#state</pre>`，取码脚本把它存到
 * `window.__MODEL_PORT_PHANTHY_CODE__`，主进程轮询取走。授权码与 token 只留在
 * 主进程，绝不进进度事件，最后交给渠道包的 `login.submitCode` 换 token 落盘。
 */
import { DesktopOnlyError, type BrowserLoginHost, type BrowserLoginProgress, type BrowserLoginSession } from '../shared/browserLogin'

/** 内存 partition：不持久化，进程退出即消失，与系统浏览器完全隔离。 */
const PHANTHY_LOGIN_PARTITION = 'modelport-phanthy-login'

/** 登录进度事件的载荷。只含阶段，绝不携带授权码或 token。 */
export interface PhanthyLoginProgress extends BrowserLoginProgress {
  jobId: string
}

export interface PhanthyLoginInput {
  /** 渠道包生成的 PKCE 登录地址（每次随机 verifier/challenge/state）。 */
  loginUrl: string
  /** 目标账号 id：finish 时随授权码一起交回调用方。 */
  accountId: string
}

export interface PhanthyLoginResult {
  accountId: string
  /** 官方成功页取回的 `code#state` 原文。绝不进进度事件。 */
  oauthCode: string
}

interface LoginJob {
  session: BrowserLoginSession
  /** start 时只调用一次 waitForSession，finish 等待同一份结果。 */
  result: Promise<PhanthyLoginResult>
}

const activeJobs = new Map<string, LoginJob>()

/** 启动 PhanthyCode 隔离登录窗口。返回的 jobId 用来收进度和取消。 */
export function startPhanthyBrowserLogin(
  input: PhanthyLoginInput,
  publishOverride?: (payload: unknown) => void,
  desktopArg?: BrowserLoginHost['desktop'],
): string {
  const desktop = desktopArg
  if (desktop === undefined) throw new DesktopOnlyError('phanthy-browser-login')
  const jobId = `phanthy-login-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const publish = (event: BrowserLoginProgress): void => {
    if (publishOverride !== undefined) {
      publishOverride({ jobId, ...event })
      return
    }
  }
  // 窗口必须可见：用户要在官方页面里输入新账号的账号密码。
  const session = desktop.openBrowserLogin({
    url: input.loginUrl,
    partition: PHANTHY_LOGIN_PARTITION,
    hidden: false,
    cookieDomains: [],
    sessionCookieNames: [],
    mode: 'oauth-code',
    onProgress: publish,
  })
  const result = session.waitForSession().then(value => {
    if (typeof value.oauthCode !== 'string' || value.oauthCode === '') {
      throw new Error('未从登录窗口读到授权码，请重新登录')
    }
    return { accountId: input.accountId, oauthCode: value.oauthCode }
  })
  activeJobs.set(jobId, { session, result })
  // 失败路径就地清理；成功路径留给 finish 消费。
  void result.catch(() => {
    if (activeJobs.get(jobId)?.result === result) activeJobs.delete(jobId)
  })
  return jobId
}

/** 完成登录：await start 已经启动的那一次等待，成功后才把授权码交给调用方。 */
export async function finishPhanthyBrowserLogin(jobId: string): Promise<PhanthyLoginResult> {
  const job = activeJobs.get(jobId)
  if (job === undefined) throw new Error('登录任务不存在或已结束，请重新发起')
  const value = await job.result
  activeJobs.delete(jobId)
  return value
}

/** 显示同一个官方登录窗口，供用户回到页面继续操作。 */
export function revealPhanthyBrowserLogin(jobId: string): void {
  activeJobs.get(jobId)?.session.reveal()
}

/** 取消登录：关闭窗口、清空内存 partition，等待由窗口关闭事件 settle。 */
export function cancelPhanthyBrowserLogin(jobId: string): void {
  const job = activeJobs.get(jobId)
  if (job === undefined) return
  void job.session.dispose()
}
