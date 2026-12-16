/**
 * LobsterAI（有道龙虾）协议常量、凭据结构与纯函数。
 *
 * ## 协议速览（来源：`lobsterai2api`，实证见 docs/lobsterai-integration-plan.md §4）
 *
 * | 用途 | 方法 | 路径 | 认证 |
 * |---|---|---|---|
 * | 换 token | POST | `/api/auth/exchange` | 无 |
 * | 续期 | POST | `/api/auth/refresh` | 无（**不带 Authorization**） |
 * | 对话 | POST | `/api/proxy/v1/chat/completions` | Bearer |
 * | 模型列表 | GET | `/api/models/available` | Bearer |
 * | 积分余额 | GET | `/api/user/profile-summary` | Bearer |
 *
 * **统一信封** `{code, msg, data}`：`code !== 0` 即失败。
 * 唯一例外是 chat 端点 —— 它返回**裸 SSE，不套信封**。
 */

import { createHash, randomBytes } from 'node:crypto'
import { jwtExpiresAtMs } from './credential-expiry.js'
import type { LobsteraiProduct } from './lobsterai-product.js'

// ── 端点路径 ──

/** 授权码换 token。 */
export const LOBSTERAI_EXCHANGE_PATH = '/api/auth/exchange'
/** 静默续期。 */
export const LOBSTERAI_REFRESH_PATH = '/api/auth/refresh'
/** 可用模型列表。 */
export const LOBSTERAI_MODELS_PATH = '/api/models/available'
/**
 * 对话端点（OpenAI 兼容，**仅支持 SSE**）。
 *
 * 积分余额端点（`/api/user/profile-summary`）刻意**不在此处**定义：
 * 唯一使用方是 `src/lobsterai-credits.ts`，常量就近定义在那里。
 * 曾经两处各定义一份同名常量，端点一旦变更只改一处会让语义分叉，
 * 且没有任何测试会失败 —— 单一真相源比「集中放一起」更重要。
 */
export const LOBSTERAI_CHAT_PATH = '/api/proxy/v1/chat/completions'
/** 登录回调路径（对齐 `cmd/login/main.go:35` 的 `callbackPath`）。 */
export const LOBSTERAI_CALLBACK_PATH = '/auth/callback'

/** 控制面请求超时（毫秒）；对话流式请求不适用。 */
export const LOBSTERAI_REQUEST_TIMEOUT_MS = 30_000

/**
 * keyfrom 渠道归因值（exchange / refresh / models / profile-summary 共用）。
 *
 * **来源：官方开源客户端**（netease-youdao/LobsterAI）：
 * - `src/shared/keyfrom/constants.ts`：`DefaultKeyfrom.Official = 'official'`；
 * - `src/main/libs/keyfromAttribution.ts`：`firstKeyfrom` / `latestKeyfrom`
 *   是**发行渠道归因串**（合法形态 `^[a-z0-9_-]{1,64}$`，非法值一律归一化为
 *   `'official'`），`firstKeyfrom` 持久化首次安装时的渠道、`latestKeyfrom`
 *   随当前构建渠道更新；
 * - `src/main/main.ts` 的 `buildKeyfromPayload()`：两个字段原样进
 *   exchange / refresh 请求体与 models / profile-summary 的 query。
 *
 * ⚠️ **历史缺陷（2026-12-16 更正）**：本插件此前照 Go 桥接层
 * （lobsterai2api）把这两个字段当成**毫秒时间戳**发送。官方客户端从不发
 * 时间戳，这是与官方身份载荷最刺眼的偏差，属于风控可直接判别的特征。
 * 现恒发 `'official'`（官方默认构建的唯一渠道值）；旧凭据里残留的时间戳
 * 字段不再被读取，续期落盘时也会被归一化。
 */
export const LOBSTERAI_KEYFROM = 'official'
/** 登录流程总超时（毫秒）；对齐 `main.go:36` 的 10 分钟回调窗口。 */
export const LOBSTERAI_LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 客户端版本号缓存有效期（毫秒，12 小时）。
 *
 * 版本号是**日期式**的（如 `2026.9.4`），变更频率极低（客户端发版节奏），
 * 而签到每次都要带它 —— 不缓存会让每次签到多一次跨域请求。
 */
export const LOBSTERAI_VERSION_CACHE_TTL_MS = 12 * 60 * 60 * 1000

// ── 凭据数据结构 ──

/**
 * 持久化的 LobsterAI 凭据。
 *
 * ## 与 `StoredTokenCredential` 的关键结构差异
 *
 * LobsterAI 的 **refresh 请求体不是只带 refreshToken**，还要带
 * `firstKeyfrom` / `latestKeyfrom` / `uuid`（`auth.go:37-50` +
 * `client.go:112-147`）。这三个字段必须随凭据一起持久化 —— 丢了就续期失败、
 * 只能让用户重新登录。这是两边最大的差异，也是最容易漏掉的地方。
 */
export interface LobsteraiCredential {
  /** 访问令牌（`Authorization: Bearer <access_token>`）。 */
  access_token: string
  /** 刷新令牌。
   * 由 exchange/refresh 返回。注意 Go 版把它当作「可缺失」处理
   * （`Parse` 不校验），故这里也保持必填但允许空串，
   * `isRefreshable` 以长度判定。
   */
  refresh_token: string
  /**
   * 过期时间（**毫秒时间戳字符串**）。
   *
   * 统一存毫秒字符串而非秒/ISO：与 `StoredTokenCredential.expires_at` 的存储约定
   * 保持一致，`credentialExpiresAtMs` 一套解析逻辑可通用于两者。
   */
  expires_at?: string
  /** 用户唯一 ID（账号池去重、候选排序的标识）。 */
  uid?: string
  /**
   * refresh / models 身份载荷里的 `userId`。
   *
   * 官方 `getAuthUserId()`（main.ts）的取值顺序是 **`user.yid` 优先**、
   * 其次 `user.userId` —— 与 `uid`（本地账号标识）不是同一回事。
   */
  user_id?: string
  /** 昵称（UI 展示）。 */
  nickname?: string
  /**
   * 安装 UUID（exchange/refresh 必带）。
   *
   * 登录时由客户端生成（对齐 `main.go:166` `newUuid()`），
   * 之后每次续期原样回传。**不能每次刷新都重新生成** ——
   * 它是服务端识别「同一安装」的依据。
   */
  uuid?: string
  /** 首次渠道归因（恒为 {@link LOBSTERAI_KEYFROM}；旧凭据可能是历史遗留的时间戳，读取时忽略）。 */
  first_keyfrom?: string
  /** 当前渠道归因（恒为 {@link LOBSTERAI_KEYFROM}；旧凭据可能是历史遗留的时间戳，读取时忽略）。 */
  latest_keyfrom?: string
}

// ── 手机号脱敏（账号展示名）──

/**
 * 把手机号（完整或已脱敏）统一掩码为**只露末 2 位**的形态。
 *
 * ## 为什么需要它（用户要求 2026-09-27）
 *
 * > lobsterai 的用户名字显示的手机号尾号漏出 4 位，现在也改为只漏出 2 位
 *
 * 故这里做**归一化**而非改某个 `slice(-4)`：两种输入都收敛到同一形态，
 * 因此**幂等**（已归一化的值再跑一次结果不变），老账号也无需重新登录。
 *
 * | 输入 | 输出 |
 * |---|---|
 * | `13011111100`（完整号码） | `130******00` |
 * | `130****1100`（服务端脱敏，露 4 位） | `130******00` |
 * | `130******00`（已归一化） | `130******00`（幂等） |
 * | `测试账号` / `用户26815487395` | 原样返回（非手机号形态） |
 *
 * ⚠️ **只对「像手机号」的输入生效**：判据是 11 位纯数字（`1` 开头），或
 * `3 位数字 + 星号 + 数字` 的脱敏形态。绝不能泛化到任意字符串 ——
 * 那会把真实昵称（如 `用户26815487395`）也掩码掉。
 *
 * 星号个数按**原串总长**推算（`总长 - 3 - 2`），故对非 11 位的号码也自洽。
 *
 * @param visibleTail 保留的末位位数；默认 **2**（用户要求的展示口径）
 */
export function maskLobsteraiPhoneTail(value: string, visibleTail = 2): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) return trimmed

  /** 按原串总长保持长度不变地重建掩码。 */
  const rebuild = (prefix: string, totalLength: number, tail: string): string => {
    const starCount = totalLength - prefix.length - tail.length
    // 后缀已经比要保留的还短（异常输入）：不制造负数星号，原样返回。
    return starCount < 0 ? trimmed : `${prefix}${'*'.repeat(starCount)}${tail}`
  }

  // 形态 1：完整手机号（11 位纯数字，1 开头）。
  if (/^1\d{10}$/.test(trimmed)) {
    return rebuild(trimmed.slice(0, 3), trimmed.length, trimmed.slice(-visibleTail))
  }

  // 形态 2：服务端已脱敏 —— 3 位数字 + 星号 + 若干位后缀。
  const masked = /^(\d{3})(\*+)(\d+)$/.exec(trimmed)
  if (masked !== null) {
    const [, prefix, stars, suffix] = masked
    const totalLength = prefix.length + stars.length + suffix.length
    return rebuild(prefix, totalLength, suffix.slice(-visibleTail))
  }

  // 非手机号形态（真实昵称 / 账号 id）：原样返回，绝不误伤。
  return trimmed
}

/**
 * LobsterAI 账号在 Channel Pack 里的**展示名**：昵称经手机号掩码归一化。
 *
 * 服务端把**手机号本身**当昵称下发（见 {@link maskLobsteraiPhoneTail}），
 * 故这里统一收敛到「只露末 2 位」；非手机号形态的昵称原样保留。
 * 昵称为空时退回账号 id（与登录路径既有行为一致）。
 */
export function lobsteraiDisplayNickname(
  credential: Pick<LobsteraiCredential, 'nickname'> | undefined,
  fallbackId: string,
): string {
  const nickname = typeof credential?.nickname === 'string' ? credential.nickname.trim() : ''
  if (nickname.length === 0) return fallbackId
  return maskLobsteraiPhoneTail(nickname)
}

// ── 统一信封 ──

/** 信封解析成功。 */
export interface LobsteraiEnvelopeSuccess {
  ok: true
  data: Record<string, unknown>
}
/** 信封解析失败（业务码非 0，或 data 缺失/非对象）。 */
export interface LobsteraiEnvelopeFailure {
  ok: false
  /** 业务码；无法读出时为 -1。 */
  code: number
  /** 可读原因（优先服务端 msg，缺失时给出本地的结构性说明）。 */
  message: string
}
export type LobsteraiEnvelopeResult = LobsteraiEnvelopeSuccess | LobsteraiEnvelopeFailure

/** 从 JSON 安全读取字符串字段（兼容后端把数字返回成 number）。 */
export function readStringField(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** 从 JSON 安全读取数字字段（兼容字符串形态的数字）。 */
export function readNumberField(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value)
  return undefined
}

/**
 * 解析 `{code, msg, data}` 信封。
 *
 * 三条判定（对齐 `main.go:143-150` 与 `sigin.py:44-48` 的双重校验）：
 *
 * 1. 响应体必须是对象；
 * 2. `code` 必须为 `0`；
 * 3. `data` 必须是**对象** —— 非对象一律视为失败。
 *
 * 第 3 条尤其重要：`sigin.py:46-47` 用它判定「accessToken 可能已失效」——
 * 上游在凭据失效时倾向于返回 `code:0` 但 `data:null`，
 * 只看 code 会把这种情况当成成功，随后在解引用时崩在更远的地方。
 */
export function parseLobsteraiEnvelope(body: unknown): LobsteraiEnvelopeResult {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, code: -1, message: '响应不是 JSON 对象' }
  }
  const record = body as Record<string, unknown>
  const code = readNumberField(record, 'code') ?? -1
  const message = readStringField(record, 'msg') || readStringField(record, 'message')
  if (code !== 0) {
    return { ok: false, code, message: message.length > 0 ? message : `code=${code}` }
  }
  const data = record.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return {
      ok: false,
      code,
      message: message.length > 0 ? message : 'data 为空（accessToken 可能已失效）',
    }
  }
  return { ok: true, data: data as Record<string, unknown> }
}

// ── 过期时间与可刷新判定 ──

/**
 * 从凭据的 `expires_at` 解析毫秒时间戳。
 *
 * 后备来源：`expires_at` 为空时回退解析 `access_token` 这个 JWT 的 `exp`。
 * Go 注释（`main.go:317`）说明「实测 HS512 access token 30 天」，
 * 故 access token 是 JWT，`exp` 是权威过期时刻。
 */
export function lobsteraiCredentialExpiresAtMs(credential: LobsteraiCredential): number | undefined {
  const raw = credential.expires_at
  if (typeof raw === 'string' && raw.length > 0) {
    if (/^\d+$/.test(raw)) {
      const value = Number(raw)
      return value > 1_000_000_000_000 ? value : value * 1000
    }
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return jwtExpiresAtMs(credential.access_token)
}

/** 凭据是否已过期；无法解析过期时间时**不**判定过期（与 Rust/Go 侧一致）。 */
export function isLobsteraiExpired(credential: LobsteraiCredential): boolean {
  const expiresAt = lobsteraiCredentialExpiresAtMs(credential)
  return expiresAt === undefined ? false : Date.now() >= expiresAt
}

/** 凭据是否携带可静默续期的 refresh_token。 */
export function isLobsteraiRefreshable(credential: LobsteraiCredential): boolean {
  return typeof credential.refresh_token === 'string' && credential.refresh_token.length > 0
}

// ── 身份载荷（exchange / refresh / models 共用） ──

/**
 * 构造 `keyfrom` 身份载荷。
 *
 * 对应官方客户端 `main.ts` 的 `buildKeyfromPayload()`：
 *
 * - `firstKeyfrom` / `latestKeyfrom` —— **渠道归因串，恒为 `'official'`**
 *   （见 {@link LOBSTERAI_KEYFROM}；不是时间戳！）；
 * - `version` —— 客户端版本号（动态真值）；
 * - `uuid` / `userId` —— 可选，缺失时不带该键（而非带空串）。
 *
 * `uuid` / `userId` 缺省时**删除键**而不是写空串：官方 `buildKeyfromPayload`
 * 就是 `...(uuid ? { uuid } : {})` 的「有才带」，空串可能被服务端当成非法值。
 *
 * 旧凭据里 `first_keyfrom` / `latest_keyfrom` 残留的时间戳**刻意不读**：
 * 那是 Go 桥接层的错误形态，原样回发只会延续错误指纹。
 */
export function lobsteraiKeyfromBody(
  credential: LobsteraiCredential,
  clientVersion: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    firstKeyfrom: LOBSTERAI_KEYFROM,
    latestKeyfrom: LOBSTERAI_KEYFROM,
    version: clientVersion,
  }
  if (credential.uuid !== undefined && credential.uuid.length > 0) body.uuid = credential.uuid
  if (credential.user_id !== undefined && credential.user_id.length > 0) body.userId = credential.user_id
  return body
}

/**
 * 构造 keyfrom 身份载荷的 query 串（models / profile-summary 共用）。
 *
 * 官方对这两个 GET 端点都走 `appendKeyfromQuery()`（main.ts:6159-6168）：
 * `firstKeyfrom` / `latestKeyfrom` / `uuid` / `userId` / `version` 全部作为
 * query 参数，空值跳过。**不含 `refreshToken`** —— 放进 query 既是信息泄露
 * （会进服务端访问日志），也不是这些端点的预期输入。
 */
export function buildLobsteraiKeyfromQuery(
  credential: LobsteraiCredential,
  clientVersion: string,
): string {
  const body = lobsteraiKeyfromBody(credential, clientVersion)
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === 'string' && value.length > 0) params.set(key, value)
  }
  return params.toString()
}

/**
 * 构造续期请求体 = keyfrom 载荷 + `refreshToken`。
 *
 * 与官方 `buildRefreshRequestBody`（main.ts:6220，
 * `JSON.stringify(withKeyfromBody({ refreshToken }))`）逐字段一致。
 *
 * 注意 `version` 由调用方传入而非在函数内取全局缓存：这样本函数是纯函数、
 * 可完整单测，也不把「版本号从哪来」这个决策硬编码进来。
 */
export function lobsteraiRefreshBody(
  credential: LobsteraiCredential,
  clientVersion: string,
): Record<string, unknown> {
  return {
    ...lobsteraiKeyfromBody(credential, clientVersion),
    refreshToken: credential.refresh_token,
  }
}

// ── 登录 / 续期响应解析 ──

/** exchange / refresh 响应的令牌部分。 */
export interface LobsteraiTokenPayload {
  accessToken: string
  refreshToken: string
  /** 相对过期秒数；缺失时为 undefined（由 JWT exp 兜底）。 */
  expiresIn?: number
  /** 用户 ID 候选（`user.id`）。 */
  userId?: string
  /** 有道 yid（`user.yid`）。 */
  yid?: string
  /** 账号 userId（`user.userId`）。 */
  accountUserId?: string
  /** 昵称。 */
  nickname?: string
}

/**
 * 解析 exchange / refresh 响应里的令牌与用户信息。
 *
 * `expiresIn` 允许缺失：Go 在缺失时回退解 JWT `exp`（`main.go:313-319`），
 * 本插件在 {@link buildLobsteraiCredential} 里做同样的兜底。
 */
export function parseLobsteraiTokenPayload(data: Record<string, unknown>): LobsteraiTokenPayload {
  const user = typeof data.user === 'object' && data.user !== null
    ? data.user as Record<string, unknown>
    : {}
  const expiresIn = readNumberField(data, 'expiresIn')
  return {
    accessToken: readStringField(data, 'accessToken'),
    refreshToken: readStringField(data, 'refreshToken'),
    ...expiresIn === undefined ? {} : { expiresIn },
    userId: readStringField(user, 'id'),
    yid: readStringField(user, 'yid'),
    accountUserId: readStringField(user, 'userId'),
    nickname: readStringField(user, 'nickname'),
  }
}

/**
 * 解析账号唯一 ID，按**四级**回退（严格对齐 `main.go:297-306`）：
 *
 * `user.id` → `user.userId` → `user.yid` → `sha256(accessToken)` 前 16 位。
 *
 * 前三者是服务端字段，不同账号形态下哪个非空并不固定（个人号与企业号不同）；
 * 末级哈希兜底保证**任何情况下都能得到一个稳定 ID** —— 否则空 uid 会让
 * 账号池里多个账号互相覆盖（`addAccount` 按 id 去重）。
 *
 * 哈希取 hex 前 16 字符，与 Go 的 `fmt.Sprintf("%x", sha256.Sum256(...))[:16]`
 * 完全一致 —— 这是与 `lobsterai2api` 生成的 `auths/lobsterai-{uid}.json`
 * 逐字节对照的前提。
 *
 * ⚠️ **刻意不在 `yid` 与哈希之间插入 JWT `sub` 回退**：Go 没有这一级，
 * 插进去会让「服务端三个 user 字段皆空」的账号在本插件得到 `sub`、
 * 而在 Go 得到 16 位哈希 —— 同一账号两种 uid，破坏上述对照能力。
 * 稀有路径上与参考实现分叉，比多兜一层更糟。
 */
export function resolveLobsteraiUid(payload: LobsteraiTokenPayload): string {
  for (const candidate of [payload.userId, payload.accountUserId, payload.yid]) {
    if (candidate !== undefined && candidate.length > 0) return candidate
  }
  return createHash('sha256').update(payload.accessToken).digest('hex').slice(0, 16)
}

/**
 * 由令牌载荷组装可持久化的凭据。
 *
 * `expires_at` 的取值顺序（**与 Go 一致**，`main.go:313-319`）：
 * 1. `expiresIn`（相对秒数）→ 以**当前时刻**为基准换算；
 * 2. 缺失时用 access token 的 JWT `exp`；
 * 3. 都拿不到则留空（`credentialExpiresAtMs` 会再尝试 JWT，仍失败则
 *    「不判定过期」——见 `isLobsteraiExpired`）。
 *
 * `uuid` 必须由调用方提供 —— 它不在响应里，而是登录流程自己生成的
 * 安装标识（见 `lobsterai-oauth.ts`）。`first_keyfrom` / `latest_keyfrom`
 * 恒写 {@link LOBSTERAI_KEYFROM}（渠道归因，见常量说明）。
 */
export function buildLobsteraiCredential(
  payload: LobsteraiTokenPayload,
  session: { uuid: string },
): LobsteraiCredential {
  const expiresAt = payload.expiresIn !== undefined && payload.expiresIn > 0
    ? String(Date.now() + payload.expiresIn * 1000)
    : (() => {
        const exp = jwtExpiresAtMs(payload.accessToken)
        return exp === undefined ? '' : String(exp)
      })()
  const uid = resolveLobsteraiUid(payload)
  return {
    access_token: payload.accessToken,
    refresh_token: payload.refreshToken,
    expires_at: expiresAt,
    uid,
    // 官方 `getAuthUserId()`：**yid 优先**，其次 userId（与旧实现相反，
    // 2026-12-16 按官方 main.ts 更正）。
    user_id: payload.yid !== undefined && payload.yid.length > 0
      ? payload.yid
      : (payload.accountUserId ?? ''),
    nickname: payload.nickname ?? '',
    uuid: session.uuid,
    first_keyfrom: LOBSTERAI_KEYFROM,
    latest_keyfrom: LOBSTERAI_KEYFROM,
  }
}

/**
 * 用续期结果更新凭据（保留服务端未返回的字段）。
 *
 * 身份字段 `uuid` / `uid` / `user_id` / `nickname` 一律沿用旧值：
 * LobsterAI 的 refresh 响应只带令牌，不含 account 对象。
 *
 * `first_keyfrom` / `latest_keyfrom` 落盘时**归一化为 `'official'`**：
 * 旧凭据里残留的时间戳是 Go 桥接层的错误形态（见 {@link LOBSTERAI_KEYFROM}），
 * 每续期一次就顺手纠正一次存储；请求侧 `lobsteraiKeyfromBody` 本就不再读它们。
 */
export function applyLobsteraiRefresh(
  previous: LobsteraiCredential,
  payload: LobsteraiTokenPayload,
  nowMs: number = Date.now(),
): LobsteraiCredential {
  const expiresAt = payload.expiresIn !== undefined && payload.expiresIn > 0
    ? String(nowMs + payload.expiresIn * 1000)
    : (() => {
        const exp = jwtExpiresAtMs(payload.accessToken)
        return exp === undefined ? (previous.expires_at ?? '') : String(exp)
      })()
  return {
    ...previous,
    access_token: payload.accessToken,
    // refresh 响应可能不返回新 refreshToken（沿用旧的），不能覆盖成空串。
    refresh_token: payload.refreshToken.length > 0 ? payload.refreshToken : previous.refresh_token,
    expires_at: expiresAt,
    first_keyfrom: LOBSTERAI_KEYFROM,
    latest_keyfrom: LOBSTERAI_KEYFROM,
  }
}

// ── 请求头 ──

/**
 * 完整 User-Agent：`LobsterAI/<clientVersion>`。
 *
 * 缺省版本时用产品兜底值（版本解析失败场景），绝不发与版本头矛盾的
 * 静态假值（历史教训见 `LOBSTERAI_USER_AGENT_PREFIX`）。
 */
export function lobsteraiUserAgent(product: LobsteraiProduct, clientVersion?: string): string {
  return `${product.userAgentPrefix}/${clientVersion ?? product.fallbackClientVersion}`
}

/**
 * 生成 W3C `traceparent`（`00-<32hex traceId>-<16hex spanId>-01`）。
 *
 * 官方客户端对**每一个**发往 `/api/proxy/v1/*` 的请求都带该头 ——
 * 没有 Cowork 会话的请求也会现场生成 trace/span id（`openclawTokenProxy.ts`
 * 的 `createProxyRequestTrace`：「Requests outside a traced run still get ids
 * so client and server logs match」）。本插件没有会话概念，与官方「无会话
 * native run」的形态一致：每次请求生成一对新 id。
 */
export function createLobsteraiTraceparent(): string {
  return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`
}

/**
 * 构造带 Bearer 的通用请求头。
 */
export function lobsteraiAuthHeaders(
  credential: LobsteraiCredential,
  product: LobsteraiProduct,
  accept = 'application/json',
  clientVersion?: string,
): Record<string, string> {
  return {
    Authorization: `Bearer ${credential.access_token}`,
    Accept: accept,
    'Content-Type': 'application/json',
    'User-Agent': lobsteraiUserAgent(product, clientVersion),
  }
}

/**
 * 构造对话请求头。
 *
 * 比 {@link lobsteraiAuthHeaders} 多 `X-LobsterAI-Client-*` 两个头与
 * `traceparent`，`Accept` 为 SSE。与官方 `buildUpstreamRequestHeaders`
 * （`openclawTokenProxy.ts:1626-1654`）对齐：
 * `Capabilities` 声明客户端支持的协议能力（完整五项，见产品配置），
 * `Version` 是客户端版本号（动态真值），`traceparent` 每请求生成。
 */
export function lobsteraiChatHeaders(
  credential: LobsteraiCredential,
  product: LobsteraiProduct,
  clientVersion: string,
): Record<string, string> {
  return {
    ...lobsteraiAuthHeaders(credential, product, 'text/event-stream, application/json', clientVersion),
    'X-LobsterAI-Client-Capabilities': product.clientCapabilities,
    'X-LobsterAI-Client-Version': clientVersion,
    traceparent: createLobsteraiTraceparent(),
  }
}

/**
 * 构造**模型列表**请求头（`GET /api/models/available`）。
 *
 * 与 {@link lobsteraiChatHeaders} 同样带两个 `X-LobsterAI-Client-*` 头，
 * 只是 `Accept` 为 JSON 而非 SSE。
 *
 * **这两个头在本端点是必需的，不是可有可无的元数据**（2026-09-17 实测）：
 * 服务端按 `X-LobsterAI-Client-Capabilities` 声明的能力**过滤模型集合** ——
 * 不带该头时 `kimi-k3` 不会出现在返回里（25 个模型），带上 `kimi-k3-agentic-v1`
 * 才返回 26 个。IDE 侧走的就是 `buildServerModelCapabilityHeaders`，
 * 与本函数同形。
 *
 * 早先的实现用 {@link lobsteraiAuthHeaders}（只有 4 个基础头）请求本端点，
 * 因此即使解析正确也会**永久缺少 kimi-k3**。`X-LobsterAI-Client-Version`
 * 同理用动态真值。
 */
export function lobsteraiModelsHeaders(
  credential: LobsteraiCredential,
  product: LobsteraiProduct,
  clientVersion: string,
): Record<string, string> {
  return {
    ...lobsteraiAuthHeaders(credential, product, 'application/json', clientVersion),
    'X-LobsterAI-Client-Capabilities': product.clientCapabilities,
    'X-LobsterAI-Client-Version': clientVersion,
  }
}

/**
 * 构造无认证请求头（exchange / refresh 用）。
 *
 * 这两个端点**不需要** `Authorization` —— 换 token 时还没有 token，
 * 续期时服务端只认请求体里的 `refreshToken`（`auth.go:104-108` 的
 * `authHeaders` 同样不设该头）。
 */
export function lobsteraiAnonymousHeaders(
  product: LobsteraiProduct,
  clientVersion?: string,
): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': lobsteraiUserAgent(product, clientVersion),
  }
}

// ── 客户端版本号 ──

/**
 * 校验并解析日期式版本号。
 *
 * 正则对齐 `sigin.py:16-18` 的 `version_key`：
 * `^(\d+(?:\.\d+)*)(?:-[0-9A-Za-z.-]+)?$` —— 主干为点分数字，
 * 允许一个可选的预发布后缀（如 `2026.9.4-beta.1`）。
 *
 * 之所以要**校验**而不是直接采信：版本号是签到接口的必填 query 参数，
 * 若上游返回 `null` / 空串 / HTML 错误页，把它拼进 URL 会让签到以一个
 * 更费解的错误失败。提前拒绝能给出「版本格式异常」这种可读原因
 * （对齐 `sigin.py:27-28` 的 `RuntimeError`）。
 *
 * @returns 归一化后的版本字符串；格式非法时返回 undefined。
 */
export function parseClientVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!/^(\d+(?:\.\d+)*)(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) return undefined
  return trimmed
}

/**
 * 从更新接口的响应体里取出 `data.value.version`。
 *
 * 该响应的结构与业务接口**不同**（见 `LOBSTERAI_CLIENT_VERSION_API` 说明）：
 * `code`/`msg` 在外层，载荷在 `data.value`。实测形状：
 * `{data:{value:{version:"2026.9.4", date, windowsX64:{url}, ...}}, code:0, msg:"OK"}`。
 */
export function parseClientVersionFromUpdate(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const outer = (body as Record<string, unknown>).data
  if (typeof outer !== 'object' || outer === null) return undefined
  const value = (outer as Record<string, unknown>).value
  if (typeof value !== 'object' || value === null) return undefined
  return parseClientVersion((value as Record<string, unknown>).version)
}

/**
 * 客户端版本号解析器（带进程内缓存与兜底）。
 *
 * 抽取成类而非模块级单例：模块级可变状态会让单元测试互相污染
 * （某个用例写入缓存后，后续用例就再也不会走到真实拉取分支）。
 * 生产侧在 `src/lobsterai-auth.ts` 里持有一个实例即可。
 */
export class LobsteraiClientVersionResolver {
  private cached: string | undefined
  private cachedAt = 0

  constructor(
    private readonly options: {
      /** 缓存有效期；默认 {@link LOBSTERAI_VERSION_CACHE_TTL_MS}。 */
      ttlMs?: number
      /** 注入的 fetch（测试用）。 */
      fetcher?: typeof fetch
      /** 注入的时钟（测试用）。 */
      now?: () => number
    } = {},
  ) {}

  /**
   * 解析当前客户端版本号。
   *
   * 顺序：进程内缓存（未过期）→ 请求上游更新接口 → 兜底常量。
   *
   * **失败不回退到抛错**（与 `sigin.py:73-76` 的「整个脚本放弃签到」不同）：
   * 返回 `fallbackClientVersion` 并在返回值里标出 `source`，
   * 让调用方能决定是否记日志。理由见 `LOBSTERAI_FALLBACK_CLIENT_VERSION` 说明。
   */
  async resolve(product: LobsteraiProduct): Promise<{ version: string; source: 'cache' | 'remote' | 'fallback' }> {
    const now = this.options.now?.() ?? Date.now()
    const ttl = this.options.ttlMs ?? LOBSTERAI_VERSION_CACHE_TTL_MS
    if (this.cached !== undefined && now - this.cachedAt < ttl) {
      return { version: this.cached, source: 'cache' }
    }
    const fetched = this.options.fetcher ?? fetch
    try {
      const response = await fetched(product.clientVersionApi, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': lobsteraiUserAgent(product) },
        signal: AbortSignal.timeout(LOBSTERAI_REQUEST_TIMEOUT_MS),
      })
      if (response.ok) {
        const version = parseClientVersionFromUpdate(await response.json() as unknown)
        if (version !== undefined) {
          this.cached = version
          this.cachedAt = now
          return { version, source: 'remote' }
        }
      }
    } catch {
      // 网络/解析失败：走兜底。刻意不缓存兜底值 ——
      // 缓存会让一次瞬时故障在 TTL 内持续影响后续请求。
    }
    return { version: product.fallbackClientVersion, source: 'fallback' }
  }

  /** 清空缓存（测试与「强制刷新版本号」场景用）。 */
  clear(): void {
    this.cached = undefined
    this.cachedAt = 0
  }
}
