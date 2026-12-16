/**
 * MiMo（小米）账号的浏览器自动登录（桌面端专用）。
 *
 * 旧流程要求用户先装小米 MiMo 客户端，再从凭据库里抄
 * `passToken/cUserId/userId` 三个 Cookie；这里改为打开官方 Web Studio 的
 * 小米账号登录页，让官方 JS 完成二维码/短信/密码认证，主进程只在隔离
 * 的 Electron session 里读取登录后的 Cookie。
 *
 * 进度事件只携带登录状态和官方二维码图片，绝不携带 Cookie。Cookie
 * 最终交给渠道包的 `mimo.addAccount` RPC 校验并写入账号池。
 */
import {
  getHost,
  requireDesktop,
  type BrowserCookie,
  type BrowserLoginProgress,
  type BrowserLoginSession,
} from './host'
import { IpcChannels } from '../ipc/channels'

/** 官方 Web Studio 登录入口：302 到小米账号登录，完成后回到 MiMo Studio。 */
const MIMO_LOGIN_URL = 'https://aistudio.xiaomimimo.com/open-apis/v1/genLoginUrl?currentPath=/?forcePage=claw'
/** 内存 partition：不持久化，进程退出即消失。 */
const MIMO_LOGIN_PARTITION = 'modelport-mimo-login'
/** 小米账号登录域与 MiMo 业务域都要读取；`passToken` 落在业务域。 */
const MIMO_COOKIE_DOMAINS = ['xiaomimimo.com', 'mimo.mi.com', 'xiaomi.com'] as const
/** 登录态判据：passToken 非空才是 MiMo 可重试的凭据。 */
const MIMO_SESSION_COOKIE_NAMES = ['passToken'] as const

export interface MimoLoginResult {
  /** 可直接交给 `mimo.addAccount` 序列化的 MiMo 凭据。 */
  credential: {
    passToken: string
    cUserId?: string
    userId?: string
    savedAtMs: number
    /**
     * `passToken` 实际所在的 Cookie 域。
     *
     * ⚠️ 必须带上：小米�� `passToken` 是 **host-only cookie**，只对签发它的
     * host 有效。登录入口是 `mimo.mi.com`（它 302 过去），而 API 在
     * `mimo-server-cn.xiaomimimo.com` —— 两个域不在同一棵树下。把域记下来，
     * 取数时才种到正确的域上；否则上游永远 401，却被误报成
     * 「凭据未配置或缺少 passToken」（2026-12-15 用户报障）。
     */
    cookieDomain?: string
    /**
     * 登录窗口在 `mimo.mi.com` 上自然持有的全部会话 cookie（名 → 值）。
     *
     * ⚠️ 官方 Studio Web 只靠同源 cookie 鉴权（`credentials:"same-origin"`），
     * 积分端点只认该域的真实会话 cookie；只留三个命名 cookie 时积分永远
     * 读不到（2026-12-16 官方 bundle 实证）。与凭据其余字段一样经
     * `mimo.addAccount` 落盘，绝不进进度事件。
     */
    studioCookies?: Record<string, string>
  }
}

/** 登录进度事件的载荷。只含状态与二维码图片，绝不携带 Cookie。 */
export interface MimoLoginProgress extends BrowserLoginProgress {
  jobId: string
}

interface LoginJob {
  session: BrowserLoginSession
  /** start 时只调用一次 waitForSession，finish 等待同一份结果。 */
  result: Promise<MimoLoginResult>
}

/** 当前在等的登录任务；一个时刻只允许一个 MiMo 登录对话框。 */
const activeJobs = new Map<string, LoginJob>()

/**
 * 持久化 MiMo 业务所需的三个 Cookie，并在 `mimo.mi.com` 上额外保留
 * 登录窗口自然持有的全部会话 cookie（`studioCookies`）。
 *
 * ⚠️ 只留三个命名 cookie 是积分读不到的根因：官方 Studio Web 只靠
 * 同源 cookie 鉴权（`credentials:"same-origin"`，无 token 头），积分端点
 * 只认该域的真实会话 cookie（2026-12-16 官方 bundle 实证）。其余小米
 * 登录域（`xiaomi.com`）的 cookie 不写进凭据。
 */
export function buildMimoCredential(cookies: readonly BrowserCookie[]): MimoLoginResult['credential'] {
  const wanted = new Map<string, string>()
  /** cookie 名 → 它实际所在的域。 */
  const domains = new Map<string, string>()
  /** studio 域（`mimo.mi.com`，含父域 `.mi.com`）上的全部非空 cookie。 */
  const studioCookies: Record<string, string> = {}
  for (const item of cookies) {
    if (item.value === '' || item.value === 'EXPIRED') continue
    const domain = (item.domain ?? '').trim().toLowerCase().replace(/^\./, '')
    if (domain === 'mimo.mi.com' || domain === 'mi.com') {
      studioCookies[item.name] = item.value
    }
    if (!['passToken', 'cUserId', 'userId'].includes(item.name)) continue
    wanted.set(item.name, item.value)
    if (domain.length > 0 && !domains.has(item.name)) domains.set(item.name, domain)
  }
  const passToken = wanted.get('passToken') ?? ''
  if (passToken === '') throw new Error('未取得 MiMo 登录态，请重新登录')
  // 记下 passToken 的真实域：它是 host-only cookie，种错域等于没带。
  const cookieDomain = domains.get('passToken')
  return {
    passToken,
    ...wanted.has('cUserId') ? { cUserId: wanted.get('cUserId')! } : {},
    ...wanted.has('userId') ? { userId: wanted.get('userId')! } : {},
    savedAtMs: Date.now(),
    ...cookieDomain !== undefined ? { cookieDomain } : {},
    ...Object.keys(studioCookies).length > 0 ? { studioCookies } : {},
  }
}

/** 启动 MiMo 官方网页登录。返回的 jobId 用来收进度和取消。 */
export function startMimoBrowserLogin(
  publishOverride?: (payload: unknown) => void,
): string {
  const desktop = requireDesktop('mimo-browser-login')
  const jobId = `mimo-login-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const publish = (event: BrowserLoginProgress): void => {
    if (publishOverride !== undefined) {
      publishOverride({ jobId, ...event })
      return
    }
    getHost().push(IpcChannels.MIMO_LOGIN_PROGRESS, { jobId, ...event } satisfies MimoLoginProgress)
  }
  const session = desktop.openBrowserLogin({
    url: MIMO_LOGIN_URL,
    partition: MIMO_LOGIN_PARTITION,
    hidden: true,
    cookieDomains: MIMO_COOKIE_DOMAINS,
    sessionCookieNames: MIMO_SESSION_COOKIE_NAMES,
    onProgress: publish,
  })
  const result = session.waitForSession().then(({ cookies }) => ({ credential: buildMimoCredential(cookies) }))
  activeJobs.set(jobId, { session, result })
  // 成功的结果必须留给 finish 消费：success 进度事件先发给界面，finish
  // 随后跨进程到达，若在这里顺手删任务，finish 永远查无此单——扫码成功后
  // 必报「登录失败」（2026-12-15 用户实测）。失败路径就地清理即可。
  void result.catch(() => {
    if (activeJobs.get(jobId)?.result === result) activeJobs.delete(jobId)
  })
  return jobId
}

/** 完成登录：await start 已经启动的那一次等待，成功后才把凭据交给调用方。 */
export async function finishMimoBrowserLogin(jobId: string): Promise<MimoLoginResult> {
  const job = activeJobs.get(jobId)
  if (job === undefined) throw new Error('登录任务不存在或已结束，请重新发起')
  // 消费完再删：成功路径的任务由 finish 收尾，失败路径由上面的 catch 清理。
  const value = await job.result
  activeJobs.delete(jobId)
  return value
}

/** 显示同一个官方网页窗口，供短信/滑块等必须交互的登录分支使用。 */
export function revealMimoBrowserLogin(jobId: string): void {
  activeJobs.get(jobId)?.session.reveal()
}

/** 取消登录：关闭窗口、清空内存 partition，等待由窗口关闭事件 settle。 */
export function cancelMimoBrowserLogin(jobId: string): void {
  const job = activeJobs.get(jobId)
  if (job === undefined) return
  void job.session.dispose()
}
