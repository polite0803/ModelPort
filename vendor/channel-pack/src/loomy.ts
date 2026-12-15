/**
 * Loomy（讯飞办公助手）协议常量与纯函数。
 *
 * ## 与既有 provider 的关系
 *
 * Loomy 是本插件第 8 个、也是**唯一一个用短信验证码登录**的 provider
 * （其余 7 个都是浏览器 URL + 轮询）。认证走讯飞 CAccount
 * （`https://account.xfinfr.com`，HMAC-SHA1 签名，见 `loomy-sign.ts`），
 * 业务/推理走 `https://loomyad.xunfei.cn/api/v1`。
 *
 * ## 三个必须记住的坑
 *
 * 1. **两套认证头**：`/chat/completions` 只认 `Authorization: Bearer`，
 *    而 `/models`、`/points/*`、`/onboarding/*` 只认 `token`。实测交叉验证：
 *    带错的那个 → HTTP 200 + `{"code":"100002","desc":"缺少 token"}`。
 *    故 `loomyChatHeaders` 两个都发。
 * 2. **倍率在 `name` 字符串里**，没有独立字段（实测搜 `credit`/`multiplier`/
 *    `price`/`factor`/`rate` 全部 0 命中），且三种括号风格混用，必须规范化。
 * 3. **没有 refresh 端点**：`session` 是登录时声明 14 天得来的，过期只能重新
 *    短信登录。故 `isLoomyRefreshable` 恒 false —— 诚实标记，不是遗漏。
 *
 * ## 为什么复用 `openai-compat.ts`
 *
 * 实测 `/chat/completions` 是**标准 OpenAI 兼容 + 标准 SSE**
 * （`data:` 帧 + 空 `data:` 终止帧，无加密、无信封、无格式转换），
 * 与 qoder 同形，正是 `openai-compat.ts` 的适用场景。
 */

/** 业务端点基址（推理 / 模型列表 / 积分 / 新手任务）。 */
export const LOOMY_API_BASE = 'https://loomyad.xunfei.cn/api/v1'

/**
 * 工作区基址（账号、积分、模型会话）。
 *
 * ⚠️ **官方 2.0 的积分账本在这里，不在 `loomyad`**（2026-12-10 抓包实测）：
 * 官方客户端读 `GET /api/workspace/auth/points-summary`，同账号在该账本里是
 * 0 分，而旧域 `loomyad /api/v1/points/records` 仍回注册奖励 5000。
 * 两者是**两套账**，渠道余额必须以官方客户端看到的为准。
 */
export const LOOMY_WORKSPACE_BASE = 'https://loomy.xunfei.cn/api/workspace'

/**
 * 官方桌面客户端版本（UA 与 `x-loomy-client` 的版本身份）。
 *
 * ⚠️ **单调下限**：低于它的值会让上游看到真实客户端不存在的组合。
 * 可用 `MODELPORT_LOOMY_VERSION` 覆盖（排障 / 上游换代时钉住确定分支）。
 */
export const LOOMY_CLIENT_VERSION = '2.0.0'

/** 讯飞账号（CAccount）基址。 */
export const LOOMY_ACCOUNT_BASE = 'https://account.xfinfr.com'

/** 业务成功码。 */
export const LOOMY_OK_CODE = '000000'

/** 登录失效码。收到它**不得重试**，应标记凭据失效并提示重新登录。 */
export const LOOMY_AUTH_ERROR_CODE = '100002'

/**
 * 服务端要求安全验证时的错误码（领取类端点）。
 *
 * 来源：官方 2.0.0 `adapters/auth/workspace-client.js` —— 当响应体
 * `code === 'FREE_REWARD_VERIFICATION_REQUIRED'` 时会带上验证码挑战字段。
 * 本模块没有验证码通道，只能如实提示用户去官方客户端完成验证。
 */
export const LOOMY_REWARD_VERIFICATION_REQUIRED_CODE = 'FREE_REWARD_VERIFICATION_REQUIRED'

/** 参数错误码（如未知 task key）。 */
export const LOOMY_BAD_REQUEST_CODE = '100001'

/** 请求超时（毫秒）。与 Loomy 客户端一致。 */
export const LOOMY_REQUEST_TIMEOUT_MS = 60_000

/**
 * Loomy 凭据。
 */
export interface LoomyCredential {
  /** 讯飞 session（32 位小写 hex）。 */
  access_token: string
  /** 讯飞用户 id（18 位数字串）。 */
  userid: string
  /** 绑定的手机号（11 位）。 */
  phone: string
  /** 展示用昵称；Loomy 无昵称接口，缺省时 UI 回退到账号 id。 */
  nickname?: string
  /**
   * 过期时间（**毫秒时间戳字符串**）。
   *
   * 由登录时刻 + 14 天推算，**不是**服务端下发的值 —— 服务端只接受
   * 登录请求里的 `expire` 参数，响应里不带到期时间。
   */
  expires_at?: string
}

/** 业务响应信封。 */
export interface LoomyEnvelope<T> {
  ok: boolean
  code: string
  message: string
  data: T | undefined
}

/**
 * 解析 Loomy 的业务信封。
 *
 * ⚠️ Loomy 的业务失败**恒返回 HTTP 200**，成败只能读 body 的 `code`。
 * 只看状态码会把「登录已失效」误判成成功。
 */
export function parseLoomyEnvelope<T>(payload: unknown): LoomyEnvelope<T> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, code: '', message: '响应不是 JSON 对象', data: undefined }
  }
  const record = payload as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code : ''
  const message = typeof record.desc === 'string' && record.desc.length > 0
    ? record.desc
    : (typeof record.message === 'string' ? record.message : '')
  if (code !== LOOMY_OK_CODE) {
    return {
      ok: false,
      code,
      message: message.length > 0 ? message : `业务错误 ${code || '(缺少 code)'}`,
      data: undefined,
    }
  }
  return { ok: true, code, message, data: record.data as T }
}

/**
 * 解析工作区（`loomy.xunfei.cn/api/workspace`）的信封。
 *
 * ⚠️ **形状与业务域不同**：成功是 `{"success":true,"data":{…}}`，**没有 `code` 字段**；
 * 失败是 `{"success":false,"code":"100002","error":"会话已失效"}`，
 * 文案在 `error` 而不是 `desc`。沿用 {@link parseLoomyEnvelope} 会把每一次成功
 * 都判成「业务错误 (缺少 code)」。
 *
 * 鉴权同样认 `Authorization: Bearer <session>`（2026-12-10 用假 token 实测：
 * 无头 → `UNAUTHENTICATED`，带 Bearer → `100002 会话已失效`，说明 Bearer 被真的校验）。
 */
export function parseLoomyWorkspaceEnvelope<T>(payload: unknown): LoomyEnvelope<T> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, code: '', message: '响应不是 JSON 对象', data: undefined }
  }
  const record = payload as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code : ''
  const message = typeof record.error === 'string' && record.error.length > 0
    ? record.error
    : (typeof record.message === 'string' ? record.message : '')
  if (record.success !== true) {
    return {
      ok: false,
      code,
      message: message.length > 0 ? message : `工作区请求失败 ${code || '(缺少 code)'}`,
      data: undefined,
    }
  }
  return { ok: true, code: LOOMY_OK_CODE, message, data: record.data as T }
}

/**
 * 工作区域积分快照。
 *
 * ⚠️ 字段名以**官方 2.0.0 客户端源码**为准
 * （`resources/app/src/application/points-service.js`）：
 * ```js
 * const permanent = amount(value.permanent, true), daily = amount(value.daily, true)
 * // available = permanent + daily —— 服务端**不**返回总分，是客户端自己加的
 * ```
 * ⚠️ 2026-12-15 用户报障（讯飞积分反复修复未果）的根因就在这里：旧实现读的是
 * `permanentBalance` / `dailyBalance` / `currentBalance` —— **这三个字段名在官方
 * 客户端源码里根本不存在**（全量 grep 0 命中），于是读不到 → 走 `?? 0` → 面板
 * 永远显示 0，且选号器把账号判成「无额度」档直接剔除。
 */
export interface LoomyWorkspaceCreditSnapshot {
  /** 永久积分（`permanent`）。 */
  permanent: number
  /** 每日赠送池余额（`daily`）。 */
  daily: number
  /** 可用总分（**服务端不返回**，本模块按 `permanent + daily` 计算）。 */
  total: number
  /** 今日签到状态（`dailyCheckIn.status`）：`available` = 可领取未领取。 */
  dailyCheckInStatus?: string
  /** 今日签到可领额度（`dailyCheckIn.amount`）—— 服务端下发的额度上限。 */
  dailyQuota?: number
  /** 额度所属业务日（`dailyCheckIn.businessDate`）。 */
  dailyCycleDate?: string
  /** 下次重置时刻（`dailyCheckIn.resetsAt`）。 */
  dailyResetsAt?: string
}

/** 把任意值读成有限数字；非法返回 undefined（不编造 0）。 */
function readFinite(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 今日签到态（工作区 `dailyCheckIn`）。
 *
 * 官方 2.0.0 的判读规则（`application/points-service.js:49-55`）：
 * `status ∈ {available, claimed, inactive}`，`amount` 是**服务端下发的额度上限**
 * （所以**不需要**硬编码 5000），`businessDate` 是 `YYYY-MM-DD` 的业务日，
 * `resetsAt` 是下次重置时刻。四个字段缺一即视为**无有效签到态**。
 */
export interface LoomyDailyCheckInState {
  /** `available` = 今日额度可领取未领取；`claimed` = 已领取；`inactive` = 未开放。 */
  status: string
  /** 今日额度上限（服务端下发）。 */
  amount: number
  /** 业务日（`YYYY-MM-DD`）。 */
  businessDate: string
  /** 下次重置时刻。 */
  resetsAt: string
}

const LOOMY_BUSINESS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 从响应里读 `dailyCheckIn` 状态；形状不对返回 `null`。
 *
 * ⚠️ 判据与官方一致（`dailyCheckInState`）：状态必须是三个已知值之一，
 * `amount` 必须是**非负安全整数**，`businessDate` 必须是 `YYYY-MM-DD`，
 * `resetsAt` 必须是可解析的时刻。任一不满足 ⇒ 不认这个签到态。
 */
export function readLoomyDailyCheckIn(value: unknown): LoomyDailyCheckInState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const status = record.status
  if (status !== 'available' && status !== 'claimed' && status !== 'inactive') return null
  const amount = readFinite(record.amount)
  if (amount === undefined || amount < 0 || !Number.isSafeInteger(amount)) return null
  const businessDate = record.businessDate
  if (typeof businessDate !== 'string' || !LOOMY_BUSINESS_DATE_RE.test(businessDate)) return null
  const resetsAt = record.resetsAt
  if (typeof resetsAt !== 'string' || !Number.isFinite(Date.parse(resetsAt))) return null
  return { status, amount, businessDate, resetsAt }
}

/**
 * 从工作区域积分响应里读出两个池。
 *
 * 真实样本（2026-12-15 活体抓包，官方 2.0.0 客户端）：
 * ```
 * {"success":true,"data":{"permanent":0,"daily":0,
 *  "dailyCheckIn":{"status":"available","amount":5000,
 *                  "businessDate":"2026-12-15","resetsAt":"2026-12-15T16:00:00.000Z"}}}
 * ```
 *
 * ⚠️ **没有** `permanentBalance` / `currentBalance` / `dailyQuota` /
 * `dailyConsumed` / `dailyCycleDate` 这些字段（那是旧实现的臆造）。
 * 总分由 `permanent + daily` 得出 —— 服务端不返回总分。
 *
 * 两个池都读不到时返回 `null`（形状不对），**绝不**把「读不到」写成 0。
 */
export function readLoomyWorkspaceCredit(data: unknown): LoomyWorkspaceCreditSnapshot | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  const permanent = readFinite(record.permanent)
  const daily = readFinite(record.daily)
  // ⚠️ **任一池读不到 ⇒ 整个快照读不到**（返回 null），**不**把缺的那池补 0。
  //
  // 官方 2.0.0 的判据（`points-service.js:97`）：
  // `available: permanent === null || daily === null ? null : amount(permanent + daily)`
  // —— 缺一个就**没有**可用积分，而不是「另一个池是 0」。
  //
  // 这正是本次缺陷的形态：字段名读错 → 两个池都 undefined → 旧实现 `?? 0`
  // 把「读不到」写成了 0 ⇒ 面板永远显示「剩余积分 0」，且选号器把账号判成
  // `none` 档**直接从候选里剔除**。故此处必须返回 null（= 查不到），
  // 由调用方如实报「读不到」，**绝不**显示 0。
  if (permanent === undefined || daily === undefined) return null
  const checkIn = readLoomyDailyCheckIn(record.dailyCheckIn)
  return {
    permanent,
    daily,
    total: permanent + daily,
    ...checkIn !== null
      ? {
          dailyCheckInStatus: checkIn.status,
          dailyQuota: checkIn.amount,
          dailyCycleDate: checkIn.businessDate,
          dailyResetsAt: checkIn.resetsAt,
        }
      : {},
  }
}

/**
 * 从展示名抽出倍率。
 *
 * 认**两种**形态，因为本模块同时处理「远端原值」与「已规范化的兜底表名」：
 *
 * 1. **远端原值**：倍率在末尾括号里，全角半角都认、括号前后空格可有可无
 *    —— 实测三种风格混用：`MiniMax M3 （x4.0）` / `Qwen 3.8 Max (x12.0)` /
 *    `GLM 5.3 Flash(x0.8)`。
 * 2. **已规范化形态** `{name} · x{n}`：兜底表（`loomy-product.ts`）存的就是
 *    这个形态。**必须支持**，否则 `resolveModel` 无法从兜底表名里去掉倍率
 *    （真实缺陷：`resolveModel` 会返回 `Spark X2.5 · x0.1` 而非 `Spark X2.5`）。
 *
 * ⚠️ 因此本函数**幂等**：`splitLoomyRate(loomyDisplayName(x))` 与
 * `splitLoomyRate(x)` 结果一致。单测锁死了这一点。
 *
 * 只认**末尾**的倍率（中间的括号属于模型名本身）。
 *
 * @returns `rate` 为**空串**表示该模型无倍率（如生图模型）。
 */
export function splitLoomyRate(rawName: string): { name: string; rate: string } {
  const original = typeof rawName === 'string' ? rawName.trim() : ''
  if (original.length === 0) return { name: '', rate: '' }

  // 形态 1：末尾括号 `（x1.0）` / `(x1.0)`
  const bracketed = original.match(/^(.*?)\s*[（(]\s*(x\s*[\d.]+)\s*[)）]\s*$/i)
  if (bracketed !== null) {
    const name = String(bracketed[1] ?? '').trim()
    const rate = String(bracketed[2] ?? '').replace(/\s+/g, '').toLowerCase()
    // 主体为空说明整个 name 就是个括号（畸形数据）：原样保留，不产出空名字。
    if (name.length > 0) return { name, rate }
    return { name: original, rate: '' }
  }

  // 形态 2：已规范化的 `{name} · x1.0`
  const normalized = original.match(/^(.*?)\s*·\s*(x\s*[\d.]+)\s*$/i)
  if (normalized !== null) {
    const name = String(normalized[1] ?? '').trim()
    const rate = String(normalized[2] ?? '').replace(/\s+/g, '').toLowerCase()
    if (name.length > 0) return { name, rate }
  }

  return { name: original, rate: '' }
}

/**
 * 最终展示名：`MiniMax M3 · x4.0`。
 *
 * ⚠️ 倍率必须拼进 `name`（**不是** `description`）：composer 的模型切换菜单
 * 只渲染 `name`，`description` 仅用于 `/model` 弹窗。无倍率时不追加分隔符，
 * 避免出现「模型名 · 」这种孤立分隔符。
 */
export function loomyDisplayName(rawName: string): string {
  const { name, rate } = splitLoomyRate(rawName)
  return rate.length > 0 ? `${name} · ${rate}` : name
}

/**
 * 是否为可对话的 chat 模型。
 *
 * ⚠️ 判据是 `type === 'chat'`。**不要**改用 `output_modalities` ——
 * 实测 5 个 chat 模型的 `input_modalities` 含 `image`（能看图），
 * 那是输入多模态，与「是不是生图模型」无关。
 */
export function isLoomyChatModel(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
  const record = entry as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  return id.length > 0 && record.type === 'chat'
}

/** 解析 `expires_at`（毫秒时间戳字符串）；缺失或非法返回 undefined。 */
export function credentialExpiresAtMs(credential: LoomyCredential): number | undefined {
  const raw = credential.expires_at
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * 凭据是否已过期。
 *
 * 无 `expires_at` 时视为**不过期**：宁可用一个可能过期的凭据去试
 * （服务端会回 `100002`，我们能识别），也不要凭猜测阻止用户使用。
 */
export function isLoomyExpired(credential: LoomyCredential): boolean {
  const expiresAt = credentialExpiresAtMs(credential)
  return expiresAt !== undefined && expiresAt <= Date.now()
}

/**
 * 凭据是否可静默续期。
 *
 * ⚠️ **恒返回 `false`** —— Loomy 没有任何 refresh 端点（实测：登录请求里的
 * `expire: 1209600` 只是向服务端声明有效期，凭据里没有 refresh_token）。
 * 这是**诚实标记**：账号卡片会据此显示「凭证过期，请重新登录」，
 * 而不是假装能续期却永远失败。
 */
export function isLoomyRefreshable(_credential: LoomyCredential): boolean {
  return false
}

/**
 * 官方客户端的身份头。
 *
 * 2026-12-10 抓包实测（Loomy 2.0.0，全部 xunfei/xfinfr 请求逐字一致）：
 * - UA：`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36
 *   (KHTML, like Gecko) Loomy/2.0.0 Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36`
 * - `x-loomy-client: loomy-desktop/2.0.0`
 *
 * 这两个头缺一不可：只发 token 等于用「没有身份的裸 HTTP 客户端」访问，
 * 与官方客户端形态不同（这正是用户怀疑 UA 的那条线索）。
 */
export function loomyUserAgent(version: string = LOOMY_CLIENT_VERSION): string {
  const raw = process.env.MODELPORT_LOOMY_VERSION
  const resolved = typeof raw === 'string' && /^\d+\.\d+\.\d+$/.test(raw.trim())
    ? raw.trim()
    : version
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 `
    + `(KHTML, like Gecko) Loomy/${resolved} Chrome/144.0.7559.236 Electron/40.8.2 Safari/537.36`
}

/** 官方客户端身份头（UA + `x-loomy-client`），所有域共用。 */
export function loomyIdentityHeaders(version: string = LOOMY_CLIENT_VERSION): Record<string, string> {
  const ua = loomyUserAgent(version)
  // 与 UA 里的版本保持同一段，绝不各写一份。
  const match = /Loomy\/(\d+\.\d+\.\d+)/.exec(ua)
  return {
    'User-Agent': ua,
    'x-loomy-client': `loomy-desktop/${match?.[1] ?? version}`,
  }
}

/**
 * 业务端点请求头（`/models`、`/points/*`、`/onboarding/*`）。
 *
 * ⚠️ 这些端点**只认小写 `token` 头**，带 `Authorization: Bearer` 会被判
 * 「缺少 token」。故这里刻意不加 Authorization。
 */
export function loomyBusinessHeaders(token: string): Record<string, string> {
  return { Accept: 'application/json', token, ...loomyIdentityHeaders() }
}

/**
 * 工作区端点请求头（`/auth/points-summary`、`/points/daily-check-in`）。
 *
 * ⚠️ **两个头都发**（2026-12-15 更正）：官方 2.0.0 客户端的工作区取数走
 * `workspace-fetch.js:31` —— `headers.set('token', account.session)`，即**小写
 * `token` 头**。此前这里只发 `Authorization: Bearer`（JSDoc 还断言工作区不认
 * `token`），与官方客户端不一致。实测两种写法都返回 200，故两个都发：
 * 与官方客户端对齐，同时不冒「上游改判据」的风险。
 */
export function loomyWorkspaceHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    token,
    ...loomyIdentityHeaders(),
  }
}

/**
 * chat 端点请求头。
 *
 * ⚠️ **两个头都发**：`/chat/completions` 只认 `Authorization: Bearer`，
 * 但官方客户端（`llm-completion.js:149-151`）在 session 模式下也是两个都发，
 * 保持一致可避免上游将来改判据。
 * ⚠️ `Bearer ` 前缀**必需**：实测无前缀同样回 `100002 缺少 token`。
 */
export function loomyChatHeaders(token: string): Record<string, string> {
  return {
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    token,
    ...loomyIdentityHeaders(),
  }
}
