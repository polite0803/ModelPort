
import type { BadgePreference } from './badge-preferences.js'
import type { TokenLedgerSnapshot, TokenLedgerHistoryDay, TokenLedgerModelRow } from './token-ledger.js'

/**
 * ========================================
 * ProviderAccountEntry 与多账号相关类型
 * ========================================
 */

/** 每个模型的重置时间信息 */
export interface RateLimitInfo {
  /** 模型 ID（如 'deepseek-v4-flash'） */
  modelId: string
  /** 重置时间戳（毫秒）；0 或缺失 = 不在重置期 */
  resetAtMs: number
}

/** 账号索引条目（存于 ctx.settings，非 credentials） */
export interface ProviderAccountEntry {

  id: string

  provider: string
  /** 用户可读昵称 */
  nickname: string
  /** 是否启用（停用不参与自动切换） */
  enabled: boolean

  credentialRef: string
  /** 创建时间（毫秒时间戳） */
  createdAt: number
  /** 凭据过期时间（毫秒时间戳），用于展示 */
  expiresAt?: number
  /** 是否可静默续期 */
  refreshable: boolean
  /** 每个模型的重置时间，key=模型ID（毫秒时间戳） */
  modelRateLimits?: Record<string, number>
  /**
   * **opencode** 账号的出口代理（空/缺省 = 直连）。
   *
   * ⚠️ 代理是**账号维度**的：一个 NAT 后的多台 PC 共享同一出口 IP，而
   * OpenCode Zen 的匿名通道按**出口 IP** 限流、认证通道按**账号**限流，
   * 故「让各账号真正分开」只能给各账号各配一条出口。
   *
   * 空串是合法值（= 用户显式清除了代理，回到「与其它无代理账号共享本机
   * 出口」），**不可**用 falsy 判据把它与「未设置」混为一谈 ——
   * 那会让面板上的「清除代理」点了没反应。
   */
  opencodeProxy?: string
  /**
   * 掩码后的出口代理，`account.list` 返回前现算、**不落盘**。
   *
   * 池里存的是原始 URL（可能带 `user:pass@`），面板只需要看到形状；掩码统一走
   * `normalizeProxy().label`，与 `opencode.setProxy` 的响应同源，不另写截断规则。
   * 缺省 = 该账号没有配置代理（直连）。
   */
  proxyLabel?: string
  /**
   * Upstream has stopped serving this account and said so in the response body.
   *
   * Set by the LobsterAI adapter when a response classifies as `service-stopped`
   * (the upstream tells us to use its official client). The account is disabled
   * in the same write, so the pool stops selecting it and the daily claim /
   * balance passes stop poking an account that is already under review.
   *
   * `text` keeps the upstream wording verbatim: it is the only evidence of
   * *which* enforcement hit this account, and a paraphrase would lose that.
   */
  serviceStopped?: { at: number; text: string }
  /**
   * 账号级风控隔离记录（如 buddy 11140 安全策略拦截反复命中）。
   *
   * 与模型级 `modelRateLimits` 不同：这里跨模型生效，7 天内命中次数逐次升级
   * 冷却（30 分钟 → 2 小时 → 24 小时），第三次起同时置 `enabled: false`，
   * 避免网关继续拿同一账号撞上游风控。用户显式重新启用时清除。
   */
  riskControl?: {
    hits: number
    windowStartedAt: number
    lastAt: number
    until: number
    parked: boolean
    text: string
  }
  /**
   * 用户自由分组标签（仅做展示与过滤）。
   *
   * ⚠️ **不参与任何选路逻辑**：自动选号、限流换号、粘性锚点都只看
   * `enabled` 与凭据状态，绝不读这个字段 —— 它是给人看的分组便利，
   * 不是给算法看的候选拓扑。写入口径（trim / 去空 / 去重 / 上限）由
   * `account.update` 的归一化层统一执行，这里只声明形状。
   */
  tags?: string[]
}

/** 账号详细状态（返回给 Client 展示） */
export interface ProviderAccountStatus extends ProviderAccountEntry {
  /** 最近刷新错误 */
  refreshError?: string
  /** 来源（env/file 等） */
  source?: string
  /**
   * 账号名（用户名，如 `mylzscy4`）。
   *
   * ## 为什么不在 `ProviderAccountEntry` 上
   *
   * 账号池（`channel-pack/state.json`）的条目**不存**这个值 —— 它只在**凭据**里
   * （`user_info.displayName`）。本字段是 `account.list` 在返回前**现从该账号
   * 自己的 credential ref 里读出来**的派生值，故属于「状态」而非「存储」。
   *
   * 为什么不写回池：凭据可能被用户在别处更新（换账号名）、且池的
   * `sanitizeAccounts`（`src/channel-pack-store.ts:173-191`）只保留
   * `id`/`provider`/`credentialRef` 三个字段，写进去也会被丢掉。
   */
  accountName?: string
  /**
   * 脱敏手机号（`159****0100`）。
   *
   * ⚠ 由 17 位 `user_id` 前 11 位**派生**（上游不下发手机号字段），
   * 取不到合法前缀时**不设该字段** —— 宁可不显示，也不猜。详见
   * `src/zcode.ts` 的 `phoneFromUserId`。
   */
  phone?: string
}

/** Channel Pack 在 ctx.settings 中的 schema */
export interface ChannelPackConfig {
  accounts: ProviderAccountEntry[]
  /**
   * 模型黑名单：provider id → 模型 id → true。
   *
   * **黑名单制**：只有键存在且为 true 的模型被隐藏，未记录的模型默认打开。
   */
  disabledModels?: Record<string, Record<string, boolean>>
}

/** RPC 端点请求/响应类型 */
export interface RpcListAccountsRequest {
  provider: string
}
export interface RpcListAccountsResponse {
  accounts: ProviderAccountStatus[]
}

export interface RpcCreateAccountRequest {
  provider: string
  /**
   * 手机号（**仅 Loomy 需要**）。
   *
   * 其余 7 个 provider 是「返回 loginUrl 让用户在浏览器里授权」，
   * 不需要手机号；Loomy 走**短信验证码**登录，故须由前端先收集。
   */
  phone?: string
  /**
   * 登录渠道（**仅 ZCode 需要**）。
   *
   * ZCode 服务端支持两个 OAuth provider，凭据落点不同（见
   * `zcode-login.ts` 的 `ZCODE_LOGIN_PROVIDER` 注释）：
   *
   * - `'bigmodel'`（缺省）：智谱开放平台（国内），授权页 `bigmodel.cn`
   * - `'zai'`：z.ai 国际版，授权页 `chat.z.ai`
   *
   * ⚠️ **缺省必须视为 `'bigmodel'`**：既有调用方不传该字段，
   * 行为必须逐字节不变。
   */
  zcodeProvider?: 'bigmodel' | 'zai'
}
export interface RpcCreateAccountResponse {
  accountId: string
  /**
   * 登录页地址。
   *
   * ⚠️ `loginMode === 'sms'` 时为**空串** —— 短信登录没有可打开的 URL，
   * 前端必须据此渲染验证码表单而不是弹窗。
   */
  loginUrl: string
  /**
   * 登录交互形态。
   *
   * - `'url'`（或缺省）：前端 `window.open(loginUrl)` 并轮询 `login.poll`。
   * - `'sms'`：前端渲染手机号 + 验证码表单，走 `login.sendSms` / `login.submitSms`。
   *
   * ⚠️ **缺省必须视为 `'url'`**：既有 7 个 provider 不传该字段，
   * 行为必须逐字节不变。
   */
  loginMode?: 'url' | 'sms'
  /**
   * 本次「添加账号」**没有新建条目**，而是复用了池里已有的账号。
   *
   * ## 现状（2026-10-05 起 zcode 不再产生它）
   *
   * 曾经 ZCode 会「复用本机官方客户端写的凭据」而返回该值；那条能力已随
   * 「不读本机 IDE 数据」的决策整体删除 ⇒ **当前没有任何 provider 会返回
   * `true`**。
   *
   * ⚠️ 字段与前端的 `res.reused` 分支**仍然保留**：那是**契约防御** ——
   * 判据写成「后端若声明复用，则 `loginUrl` 为空串是正常的」，
   * 比反过来假设「空串必是错误」更稳，且不必为一次能力下线去改前端渲染分支。
   */
  reused?: boolean
}

export interface RpcPollLoginRequest {
  accountId: string
  provider: string
}
export interface RpcPollLoginResponse {
  done: boolean
  success?: boolean
  error?: string
  /** 登录成功、但该账号已在池中：本次新建条目已被移除，未重复添加。 */
  duplicate?: boolean
  /** `duplicate` 为真时，保留的那个既有账号 id。 */
  existingAccountId?: string
}

/**
 * PhanthyCode 粘码提交的响应：授权码换取成功时同步落盘并返回；
 * 若该身份已在池中，如实回报 `duplicate` 与保留的既有账号 id。
 */
export interface RpcSubmitLoginCodeResponse {
  accepted: boolean
  done: boolean
  success: boolean
  duplicate?: boolean
  existingAccountId?: string
}

export interface RpcUpdateAccountRequest {
  accountId: string
  /**
   * `tags` 放宽进可写集合：由 `account.update` 的归一化层统一校验
   * （字符串数组 / trim / 去空 / 去重 / 上限 8 个 × 32 字符）；空数组
   * 表示清除全部标签，非法类型整体拒绝。
   */
  patch: Partial<Pick<ProviderAccountEntry, 'nickname' | 'enabled' | 'tags'>>
}

export interface RpcDeleteAccountRequest {
  accountId: string
}

/**
 * RPC: 重排某 provider 的账号顺序（Channel Pack 拖拽排序）。
 *
 * 传该 provider **全部**账号 id 的目标顺序；服务端据此重写数组顺序，
 * 该顺序即自动选号/限流换号的候选优先级（见 `AccountPool.reorderAccounts`）。
 */
export interface RpcReorderAccountsRequest {
  provider: string
  /** 该 provider 全部账号 id，按目标顺序排列。 */
  orderedIds: string[]
}

export interface RpcRefreshAccountRequest {
  accountId: string
}
export interface RpcRefreshAccountResponse {
  /**
   * ⚠️ **只可能为 `true`**：续期失败**不回**本响应，而是回
   * `{ok:false, error:{code:'bad-request', message}}`（Gitee issue IKJOZA）。
   *
   * 此前失败被包成 `{ok:true, value:{success:false}}`，而客户端
   * `unwrapRpcResult` 只判 `ok` —— 只判 `ok` 的调用方会把失败读成成功
   * （报告方一个工具因此把 17/18 次失败显示成「✅」）。
   *
   * ⇒ 判定失败**只有一个**判据：顶层 `ok === false`（或 catch 住 `unwrapRpcResult`
   * 抛出的 `Error`，其 `message` 即 `error.message`）。
   */
  success: boolean
}

/**
 * ========================================
 * 限流标记重测 / 重置
 * ========================================
 */

/** 单个模型的探测结果。 */
export interface ProbeModelResult {
  modelId: string
  ok: boolean
  /** 失败时的可读原因（限流文案 / HTTP 状态等）。 */
  message?: string
  /**
   * 探测发现「仍受限」时，上游给出的**新重置时刻**（epoch ms）。
   */
  resetTimeMs?: number
}

/** 单个账号的重测结果。 */
export interface ProbeAccountResult {
  accountId: string
  nickname?: string
  /** 探测的模型数；0 表示该账号没有限流标记，无需重测。 */
  tested: number
  /** 确认恢复正常、标记已清除的模型。 */
  cleared: string[]
  /** 仍受限的模型。 */
  stillLimited: ProbeModelResult[]
  /** 探测过程中的异常（凭据不可用、网络失败等）。 */
  error?: string
}

/** 重测单个账号（使用该账号自己的凭据发送探测消息）。 */
export interface RpcRetestAccountRequest {
  accountId: string
}
/** 重测该 provider 下的全部账号（**包含已停用账号**）。 */
export interface RpcRetestAllRequest {
  provider: string
}
/** 重测结果（单账号与全部共用同一响应结构）。 */
export interface RpcRetestResponse {
  accounts: ProbeAccountResult[]
  /** 汇总：清除的限流标记总数。 */
  clearedCount: number
}

/**
 * 「测试」单个账号：**无条件**真发一次请求（不依赖是否存在限流标记）。
 *
 * 与 {@link RpcRetestAccountRequest} 的区别是**触发条件**：重测只测那些已经有
 * `modelRateLimits` 标记的模型（无标记即零请求），测试则不看标记、直接挑一个
 * 模型发出去。它补齐的是「账号到底还能不能用」在没有历史 429 时**没有手动
 * 探活入口**的缺口。
 */
export interface RpcTestAccountRequest {
  accountId: string
  /** 指定要测的模型 id；省略则由服务端推断（见 `testAccount` 的 `testModelFor`）。 */
  modelId?: string
}

/**
 * 「测试」结果。
 *
 * ⚠️ 它**不带** `cleared` / `tested` 字段，这是刻意的：测试不写任何存储
 * （不清标记、不写回新的重置时刻），所以没有「清除了几条」可报。
 * 结果里的 `resetTimeMs` 仅供展示。
 */
export interface RpcTestAccountResponse {
  accountId: string
  nickname?: string
  /** 实际发出请求用的模型 id；推断失败时为空串。 */
  modelId: string
  /** 服务端接受并完成了这次请求。 */
  ok: boolean
  /** 失败时的可读原因（`仍受限：…` / `无法确认：…`）。 */
  message?: string
  /** 失败且上游给出重置时刻时带出（**不落盘**）。 */
  resetTimeMs?: number
}

/** 重置单个账号的限流标记（不测试，直接清除）。 */
export interface RpcResetAccountRequest {
  accountId: string
}
/** 重置该 provider 下全部账号的限流标记（**包含已停用账号**）。 */
export interface RpcResetAllRequest {
  provider: string
}
/** 重置结果。 */
export interface RpcResetResponse {
  /** 清除的限流标记总数。 */
  clearedCount: number
  /** 实际被清除了标记的账号数。 */
  accountCount: number
}

/**
 * ========================================
 * 每日签到（积分领取）
 * ========================================
 */

/** RPC: 查询签到状态请求 */
export interface RpcCreditsStatusRequest {
  provider: string
}
/** 单个账号的签到状态 */
export interface RpcCreditsAccountStatus {
  accountId: string
  nickname: string
  /** 状态查询失败（网络错误/凭据损坏）时为 null */
  status: import('./credits.js').CheckinStatus | null
}
/** RPC: 查询签到状态响应 */
export interface RpcCreditsStatusResponse {
  accounts: RpcCreditsAccountStatus[]
}

/**
 * RPC: 读取 TRAE 签到设备号候选（只读）。
 *
 * 上游只认官方客户端登记过的 16 位设备号，自己生成的号 claim 恒回 9074。
 * 传 `accountId` 时一并回该账号当前凭据里的设备号，供面板对照。
 */
export interface RpcTraeDevicesRequest {
  accountId?: string
}

/** RPC: TRAE 设备号候选响应 */
export interface RpcTraeDevicesResponse {
  /** 官方客户端 `storage.json` 里登记过的设备号（已去重）。 */
  devices: Array<{ deviceId: string; source: string }>
  /** 实际检查过的路径（含不存在的），排障用。 */
  searched: string[]
  /** 该账号当前凭据里的 `device_id`；未传 `accountId` 时为 `null`。 */
  current: string | null
}

/** RPC: 给某个 TRAE 账号写入真设备号请求 */
export interface RpcSetTraeDeviceRequest {
  accountId: string
  /** 16 位纯数字；非法值直接拒绝，不写凭据。 */
  deviceId: string
}

/** RPC: 给某个 TRAE 账号写入真设备号响应 */
export interface RpcSetTraeDeviceResponse {
  deviceId: string
}

/** RPC: 一键领取积分请求 */
export interface RpcCreditsClaimAllRequest {
  provider: string
}
/** 单个账号的领取结果 */
export interface RpcCreditsClaimAccountResult {
  accountId: string
  nickname: string
  outcome: import('./credits.js').ClaimOutcome
}
/** 领取汇总 */
export interface RpcCreditsClaimSummary {
  claimed: number
  totalCredit: number
  alreadyClaimed: number
  inactive: number
  failed: number
  /**
   * 其中**能证明「今天这一轮已被处理」**的条数（`claimed` + `alreadyClaimed`
   * 里 `coversToday !== false` 的那些）。
   *
   * ⚠️ 它**不是** `claimed + alreadyClaimed`：那两项里可能混着「刷新前那一轮」的
   * 痕迹（Qoder 活动 10:00 UTC+8 才刷新），拿它们记账会导致当天新额度整天漏领。
   * 判据见 `src/credits.ts` 的 `ClaimOutcomeCommon.coversToday`。
   */
  coversToday: number
  /**
   * 本次结果里是否有「今天还要再试」的账号（`ClaimOutcome.retryLater`）。
   *
   * 与 `failed > 0` 的区别：`failed` 是请求真的失败了；本字段表示「没失败，
   * 但现在还不是今天的额度」（Qoder 每日 10:00 UTC+8 才刷新）。自动签到据此
   * 把该渠道保留为当天待办，稍后自动再跑一轮，而不是记成今天已完成。
   */
  retryLater: boolean
  /**
   * ★ **按单位分组**的领取合计（2026-10-04）。
   *
   * ## 为什么必须有它（真实缺陷，用户报障）
   *
   * 用户报障原文：
   * > 插件的这个一键签到，Zcode 获得的是 token 数量，但是这里显示成获得积分。
   * > 正文「…ZCode（智谱）+100000000（共 +100000100）」
   * > 应当显示为「…ZCode（智谱）+100Mtoken（共 +100Mtoken, +100积分）」
   *
   * 根因是 {@link totalCredit} 这个标量**把不同量纲加在了一起**：ZCode 的额度
   * 单位是 token、其余渠道是积分，1 亿 token + 100 积分 = `100000100`，
   * 而下游拿到的只有一个数、只能标成「积分」。故单位必须在**汇总这一层**
   * 就分开保留。
   *
   * ⚠️ 两个键**恒存在**（没有该单位的领取时为 `0`），不要写成可选 ——
   * 消费方（`auto-checkin.ts` / 两个客户端面板）都要读它，可选字段会让
   * 「宿主旧版本没这个字段」与「本次真的没有 token」混为一谈。
   *
   * ⚠️ {@link totalCredit} **保留**：它是既有字段，且对**单一单位**的渠道
   * （其余 11 个）语义完全正确。消费方若只需一个数，应先确认本次只有一个单位。
   */
  totalByUnit: import('./credits.js').ClaimTotalsByUnit
}
/** RPC: 一键领取积分响应 */
export interface RpcCreditsClaimAllResponse {
  results: RpcCreditsClaimAccountResult[]
  summary: RpcCreditsClaimSummary
}

/**
 * ========================================
 * 积分余额（Credits Balance）
 * ========================================
 */

/** RPC: 查询某 provider 下全部账号的积分余额请求 */
export interface RpcCreditsBalancesRequest {
  provider: string
  /** 用户刷新或账号写入后查询时跳过支持该选项的渠道缓存。 */
  force?: boolean
}

/**
 * RPC: Loomy「锁定永久积分」开关的读写请求。
 *
 * ⚠️ 该开关是 **Loomy 全局**的（不分账号）：锁定后选号只允许消耗今日赠送额度，
 * 永久积分不参与 —— 只剩永久积分的账号在锁定期间等同于不可用。
 *
 * `locked` 省略表示**只读查询**；给出布尔值表示写入。
 */
export interface RpcLoomyPermanentLockRequest {
  locked?: boolean
}

/** RPC: Loomy「锁定永久积分」开关响应。 */
export interface RpcLoomyPermanentLockResponse {
  /** 当前是否已锁定。 */
  locked: boolean
}

/**
 * RPC: 通用「锁定永久积分」开关的读写请求（**provider 维度**）。
 *
 * ## 为什么不是 Loomy 那个单字段开关的扩展
 *
 * 「锁定永久积分」这件事**三个 provider 都有**，但「什么算永久积分」各不相同：
 *
 * `locked` 省略表示**只读查询**；给出布尔值表示写入。
 */
export interface RpcPermanentLockRequest {

  provider: string
  locked?: boolean
}

/** RPC: 通用「锁定永久积分」开关响应。 */
export interface RpcPermanentLockResponse {
  /** 回显请求的 provider（前端并发切换时据此对号）。 */
  provider: string
  /** 当前是否已锁定。 */
  locked: boolean

  windowDays?: number
}

/**
 * 单个账号的积分余额。
 *
 * 与签到状态的设计取舍不同：余额**带回每个包的明细**而不只是总数 ——
 * 用户看到「347.87」时通常还想知道它由哪些包构成、各自何时到期（实测一个
 * 账号常同时有「Bonus Pack」与「Free Plan Subscription」两个周期不同的包）。
 * 明细只有几项，一次带回比让前端再发一次请求更划算。
 */
export interface RpcCreditsBalanceAccount {
  accountId: string
  nickname: string
  /**
   * 该账号当前是否启用（停用只影响账号池的自动选择，余额照常返回供列表展示）。
   *
   * 宿主计算**渠道总额**时只应累计启用账号 —— 否则启停一个号渠道总额纹丝
   * 不动（2026-10-30 缺陷：总额始终含停用账号，「关掉没钱/开启有积分的号」
   * 在渠道卡片上看不出任何变化）。
   * 缺省按 `true` 处理（向后兼容旧 worker 的响应）。
   */
  enabled?: boolean
  /** 余额查询失败（网络/凭据/响应异常）时为 null —— 与「余额为 0」严格区分。 */
  balance: import('./credits.js').CreditBalance | null
  /**
   * 非积分数字的**额度百分比**读数（`0..100`），与 `balance` 互斥。
   *
   * 用于小米这类只暴露「还剩百分之几」、但计费单位确实是积分的渠道：
   * 百分比不是积分数量，绝不能塞进 `balance.total` 再标 `unit:'credit'` ——
   * 面板会把它汇总成「剩余积分 85.5」，而用户无从知道那其实是百分比。
   */
  remainingPercent?: number
  /**
   * 无数字余额时的额度状态。
   *
   * - `no-record`＝从无可观测记录（发一条消息即可观测到）；
   * - `no-endpoint`＝该渠道没有可查询的余额端点，面板不显示猜测数字。
   *
   * ⚠️ 「查不到」不是状态：查询失败与凭据缺失走 `error` 字段。
   */
  status?: 'limited' | 'available' | 'no-record' | 'no-endpoint'
  /** 状态说明（上游文案 / 最近一次请求结果）。 */
  note?: string
  /** 最近一次能证明该状态的请求时刻（毫秒）。 */
  lastAt?: number
  /** 查询失败的原因，供 UI 提示（成功时为 undefined）。 */
  error?: string
  /**
   * 与余额**并列**的附加读数（不属于余额语义，故不塞进 `CreditBalance`）。
   *
   * 目前只有 Gemini 用：它的「账号规格」（Google AI Pro / Free）来自
   * `loadCodeAssist`，与配额是两个端点，但搭同一次 `credits.balances` 回来。
   * 缺省 = 该 provider 没有附加读数 / 这次没取到 ⇒ 面板不渲染对应行。
   */
  extra?: RpcCreditsBalanceExtra
}

/**
 * 逐账号附加读数。
 *
 * ⚠️ 用**对象**而不是把字段平铺到 {@link RpcCreditsBalanceAccount} 上：
 * 平铺会让 `usage-badge.ts` / 卡片里所有逐账号形状的断言都跟着膨胀，
 * 而这类读数注定还会增加（每加一个 provider 就多一批字段）。
 */
export interface RpcCreditsBalanceExtra {
  /**
   * 账号规格短标签（`Pro` / `Free` / `Ultra`）。
   *
   * `title` 放上游原文（`Google AI Pro（g1-pro-tier）`），hover 才看得到
   * —— 面板空间只够一个词。
   */
  accountTier?: { label: string; title: string }
}

/** RPC: 查询积分余额响应 */
export interface RpcCreditsBalancesResponse {
  accounts: RpcCreditsBalanceAccount[]
  /**
   * 无数字余额时的渠道级额度状态（取值语义同 {@link RpcCreditsBalanceAccount.status}）。
   */
  status?: 'limited' | 'available' | 'no-record' | 'no-endpoint'
  /** 渠道级状态说明（上游文案 / 最近一次请求结果）。 */
  note?: string
  /**
   * 面板据此把每个资源包分成临时 / 长期两桶显示（`credit-expiry.js`），
   * 且必须在**渲染时**用当前时刻现算 —— 分类是时间的函数，把结果存下来就会
   * 让越线的包继续被当成长期（宿主长期开着，时间只向前流）。
   */
  windowDays?: number
}

/**
 * ========================================
 * Cline 订阅额度与请求记录
 * ========================================
 *
 * 与 `credits.balances`（余额）**语义不同，两个端点不能互相替代**：
 *
 * | | 余额 | 订阅额度 | 请求记录 |
 * |---|---|---|---|
 * | 回答的问题 | 还剩多少钱 | 各时间窗用掉百分之几 | 每一笔请求花了多少 |
 * | 端点 | `/users/{id}/balance` | `/users/me/plan/usage-limits` | `/users/{id}/usages` |
 *
 * 参考实现：`github.com/codeOct/dsh-cline-pass` 的额度管理与请求记录部分
 * （见 `src/cline-quota.ts` 的模块头注释）。
 */

/** RPC: 查询某 provider 的**订阅额度窗口**（当前只有 Cline 支持）。 */
export interface RpcClineQuotaRequest {
  provider: string
}

/**
 * 单个账号的订阅额度读数。
 *
 * ⚠️ **`ok:false` 与「窗口为 0 个」是两件不同的事**：前者是查询失败
 * （凭据失效、网关报错），后者是「账号确实没有任何额度窗口」。
 * 面板对两者的文案必须不同 —— 把失败显示成「无额度」会让用户
 * 以为额度没了（与本仓库「查不到不显示成 0」的一贯约定同源）。
 */
export interface RpcClineQuotaAccount {
  accountId: string
  nickname: string
  ok: boolean
  /** 窗口按网关原序透传（网关新增窗口类型时无需改插件）。 */
  windows: Array<{ type: string; percentUsed: number; resetsAt: string }>
  error?: string
}

/** RPC: 订阅额度响应。 */
export interface RpcClineQuotaResponse {
  accounts: RpcClineQuotaAccount[]
}

/**
 * RPC: 查询**请求记录**（本插件自己发出的推理请求流水，按时间倒序）。
 *
 * ⚠️ **不是**网关的 `/users/{id}/usages`（那是该账号在官方所有渠道的
 * 消费账单：没有延迟/首块时间，表格字段也对不齐参考实现）。见
 * `src/cline-request-log.ts`。
 *
 * `accountId` 必传：面板用**同一个**翻页索引同时切「额度窗口」与
 * 「请求记录」，两个区域必须看同一个账号。
 */
export interface RpcClineRequestLogRequest {
  provider: string
  accountId: string
  /** 最多返回多少条（省略用上限）。 */
  limit?: number
}

/** 请求记录的一行。 */
export interface RpcClineRequestLogRow {
  /** 请求**发起**时刻（毫秒时间戳）。 */
  ts: number
  /** 模型 id（wire 上的 `model`）。 */
  model: string
  /**
   * 真正服务这笔请求的**上游渠道**（网关下发的路由元数据，如 `alibaba`）。
   *
   * ⚠️ 与「模型命名空间」（`cline-pass` / `cline-free`）**不是一回事**：
   * 后者是订阅通道，甚至可能是厂商名（`deepseek/…`）。网关本次没报路由时
   * 这里回落到命名空间 —— 取值顺序见 `src/cline-routing.ts` 与 RPC 侧注释。
   */
  upstream: string
  /**
   * 是否收到过 usage 帧。
   *
   * ⚠️ 与「token 为 0」不是一回事：网关没发 usage 时（abort / 上游提前断开）
   * 必须显示 `—`，给 0 会被读成「瞬间完成、没花 token」（参考实现同约定）。
   */
  usageReported: boolean
  /** 输入 token（未命中缓存的部分）。 */
  inputTokens: number
  /** 输出 token。 */
  outputTokens: number
  /** 缓存命中的输入 token（表格的 ⚡ 那一项；缺失时省略）。 */
  cacheReadTokens?: number
  /** 思考 token（表格的 🧠 那一项；缺失时省略）。 */
  reasoningTokens?: number
  /**
   * 本次请求的**推理强度**（DSH 注入的 `options.reasoningEffort`）。
   *
   * ⚠️ 空串 = 本次没指定，展示层据此**整行不渲染**（参考实现同约定）；
   * 不要改成 `'auto'` —— 那会被读成「确实选了自动这一档」。
   */
  effort: string
  /** 首个内容块耗时（毫秒）—— 解释「为什么等了这么久才出字」。 */
  ttftMs: number
  /**
   * 首个**正文**块耗时（毫秒；0 = 本次没有任何正文/工具调用块）。
   *
   * ⚠️ 「输出速率」必须让分子分母落在**正文阶段**：分子 =
   * `outputTokens − reasoningTokens`（思考 token 计入 `completion_tokens`，
   * 且产生于 `ttftMs` 之前），分母 = `totalMs − ttfcMs`。缺这个字段，
   * 速率会把思考 token 除进正文窗口 → 虚高到物理不可能的值（用户报障）。
   */
  ttfcMs: number
  /** 全程耗时（毫秒）。 */
  totalMs: number
  /** 失败原因；成功行省略。 */
  error?: string
}

/** RPC: 请求记录响应（最新在前）。 */
export interface RpcClineRequestLogResponse {
  rows: RpcClineRequestLogRow[]
}

/**
 * ========================================
 * 短信验证码登录（仅 Loomy）
 * ========================================
 *
 * Loomy 是唯一**没有 loginUrl** 的 provider（短信登录），故不能复用
 * `login.poll` 那套轮询流程，需要两个专用端点。
 */

/** RPC: 为某个待登录账号下发短信验证码（Loomy **备用**登录路径）。 */
export interface RpcSendSmsRequest {
  accountId: string
  provider: string
  /**
   * 手机号。
   *
   * ⚠️ **由本请求自己携带**，不从 `account.create` 的中间态取 ——
   * 主路径是**微信扫码**，`account.create` 不再收集手机号
   * （那正是「新建账号失败：Loomy 短信登录需要手机号」那个**顺序死锁**
   * 缺陷的成因：表单要等 `account.create` 返回才渲染，却要求它先有手机号）。
   */
  phone: string
}
/** RPC: 下发短信验证码的响应。 */
export interface RpcSendSmsResponse {
  /** 服务端返回的 msgid（服务端已缓存在占位条目上，前端只需知道已发出）。 */
  msgid: string
}

/** RPC: 提交短信验证码完成登录。 */
export interface RpcSubmitSmsRequest {
  accountId: string
  provider: string
  code: string
}
/** RPC: 提交验证码的响应。 */
export interface RpcSubmitSmsResponse {
  /** 登录是否完成（凭据已写入）。 */
  done: boolean
  /** 失败原因（`done: false` 时给出）。 */
  error?: string
}

/**
 * ========================================
 * 新手任务（仅 Loomy）
 * ========================================
 *
 * ⚠️ 与 `credits.*`（每日签到）**语义独立**：新手任务是**一次性**的
 * （每号只能领一次 10000 分），故有独立端点，不参与「一键签到」遍历。
 */

/**
 * 服务端下发的任务明细。
 *
 * ⚠️ **可选字段**：Loomy / raccoon 的任务清单是本仓库侧的固定表（key→积分），
 * 而 WorkBuddy 成长中心的清单**由服务端下发**且**奖励有两个量纲**
 * （`reward_credit` 积分 + `reward_energy` 能量，实测 2026-11-08）。
 * 二者形状不同，故不为 buddy 改造上面那套 `Record<key, boolean>`，而是追加本明细：
 * 老 provider 不产出它 ⇒ 行为逐字不变（与 `ClaimOutcome` 用 `& { … }` 追加字段的先例同型）。
 *
 * ⚠️ `rewardCredit` 与 `rewardEnergy` **不得相加成一个数**，也不得折算（见
 * `buddy-growth.ts` 文件头）。展示层按域各说一句。
 */
export interface RpcOnboardingTaskItem {
  /** 服务端主键（buddy 的 `task_code`）。 */
  key: string
  title: string
  /** 怎么做（服务端原文，可能为空串）。 */
  description: string
  /** 服务端状态**原值**，不做本地翻译。 */
  status: string
  /** 服务端是否认可「现在可领」。 */
  claimable: boolean
  /** 进度；未接单时服务端下发 `null` ⇒ 本字段省略，不补 0。 */
  progress?: { current: number; target: number }
  rewardCredit: number
  rewardEnergy: number
  rewardBuddy: boolean
  locked: boolean
}

/**
 * RPC: 一键领取某渠道**全部账号**的任务奖励。
 *
 * ⚠️ 与 `onboarding.claim`（单账号）并存而不是合并：Loomy / raccoon 的界面是
 * 逐账号面板，只有 buddy 的卡片要「和每日签到那个按钮一样，点一次把池子里所有号都领一遍」。
 * provider 级循环放在渠道包里（与 `credits.claimAll` 同一位置），宿主只发一次调用 ——
 * 放到宿主侧就成了「界面自己遍历账号池」的第二份实现。
 */
export interface RpcOnboardingClaimAllRequest {
  provider: string
}

/** RPC: 一键领取任务奖励的响应。 */
export interface RpcOnboardingClaimAllResponse {
  accounts: Array<{
    accountId: string
    nickname: string
    /** 本次真领到的项数。 */
    claimed: number
    /** 清单里本来就标记为已领取的项（未发请求）。 */
    alreadyClaimed: number
    /**
     * 「还没做完」的项（未接单 / 已接单 / 进行中）—— **未发请求**。
     *
     * 单独成一项是因为它既不是失败也不是已领：界面必须能说清「这些要先去做完才领得到」，
     * 否则用户读成按钮没生效。
     */
    notClaimable: number
    /** 本次新增所得（两域分列，**不得相加成一个数**）。 */
    gained: RpcOnboardingRewardTotals
    /** 逐条失败的服务端原文。 */
    failures: { key: string; title: string; message: string }[]
    /**
     * 整号失败原因（凭据失效 / 清单读不到 / 名称非法）。
     *
     * ⚠️ 有这个字段时其余计数全为 0，界面**必须**显示这句话而不是「无可领」——
     * 「问不出结果」与「问出来了、确实没得领」是两件事。
     */
    error?: string
  }>
  summary: {
    /** 真正走到领取流程的账号数（不含整号失败的）。 */
    accounts: number
    claimedTasks: number
    failedTasks: number
    alreadyClaimedTasks: number
    notClaimableTasks: number
    /** 整号失败的账号数（`error` 非空）。 */
    errors: number
    /** 本次新增所得合计（两域分列）。 */
    gained: RpcOnboardingRewardTotals
  }
}

/**
 * RPC: 一键**接单**某渠道全部账号未接的成长任务（`not_accepted` → `accepted`）。
 *
 * ⚠️ 与 `onboarding.claimAll` 分两个方法，因为两者对用户的意义完全不同：
 * 接单**不产生任何积分**，只是让服务端开始为该任务计进度；领取是拿回已认可的结果。
 * 合成一个方法会让结果文案不得不同时说两件事，而用户最需要一个清晰的「这次有没有到账」。
 */
export interface RpcOnboardingAcceptAllRequest {
  provider: string
}

/** RPC: 一键接单的响应。 */
export interface RpcOnboardingAcceptAllResponse {
  accounts: Array<{
    accountId: string
    nickname: string
    /** 本次接上的任务数（一次 `task_codes` 批量请求）。 */
    accepted: number
    /** 清单里已在计数 / 已完成 / 已领的项数（本次未发请求）。 */
    untouched: number
    /** 整号失败原因（凭据失效 / 清单读不到 / 接单被拒）。 */
    error?: string
  }>
  summary: {
    /** 真正走到接单流程的账号数。 */
    accounts: number
    acceptedTasks: number
    untouchedTasks: number
    /** 整号失败的账号数（`error` 非空）。 */
    errors: number
  }
}

/**
 * 按量纲分组的奖励合计（**两域各自求和，永不互相折算**）。
 */
export interface RpcOnboardingRewardTotals {
  credit: number
  energy: number
}

/** RPC: 查询某账号的新手任务状态。 */
export interface RpcOnboardingStatusRequest {
  provider: string
  accountId: string
}
/** RPC: 新手任务状态响应。 */
export interface RpcOnboardingStatusResponse {
  /** 8 个 task key 的完成状态（对 buddy：**已领取**才算 true，进行中不算）。 */
  tasks: Record<string, boolean>
  /** 本地现算的已领积分。 */
  earned: number
  /** 总分（10000）。 */
  total: number
  /** task key → 中文标题（供前端渲染清单）。 */
  titles: Record<string, string>
  /** task key → 积分。 */
  points: Record<string, number>
  /**
   * ★ 服务端下发的任务明细（仅 buddy 产出；loomy / raccoon 不产出 ⇒ 行为逐字不变）。
   *
   * ⚠️ 上面的 `tasks`/`earned`/`total` 是**积分单域**口径，能量不在其中；
   * 需要按状态逐项呈现（未接单 / 进行中 / 可领 / 已领）时用本字段。
   */
  items?: RpcOnboardingTaskItem[]
  /** ★ 与 `items` 同源的两域合计（`earned`/`total` 只覆盖 `credit`）。 */
  totals?: RpcOnboardingRewardTotals
}

/** RPC: 领取某账号的全部新手任务。 */
export interface RpcOnboardingClaimRequest {
  provider: string
  accountId: string
}
/** RPC: 领取新手任务的响应。 */
export interface RpcOnboardingClaimResponse {
  /** 本次处理的任务（含幂等重放）。 */
  claimed: { key: string; title: string; points: number; energy?: number }[]
  /** 此前已完成、本次跳过的 key。 */
  skipped: string[]
  /** 领取后本地现算的**累计**已领（积分单域，见 `earned` 在状态响应里的同一口径）。 */
  earned: number
  total: number
  /**
   * ★ 本次**没领成**的任务与服务端原文（仅 buddy 产出）。
   *
   * ⚠️ 存在的理由：批量领取里「部分失败」既不该吞掉（用户以为全领到了），
   * 也不该让整个 RPC 变成 `ok:false`（其余项其实已经到账）。raccoon 只有一项，
   * 失败直接走 `ok:false`，无需本字段。
   */
  failed?: { key: string; title: string; message: string }[]
  /**
   * ★ **本次新增**所得（两域分列，仅 buddy 产出）。
   *
   * ⚠️ 与 `earned` 是**两个不同问题**：`earned` 答「累计领到多少」，`gained` 答
   * 「这次点按钮加了多少」。并排显示成同一个数会自相矛盾，故字段名分开。
   */
  gained?: RpcOnboardingRewardTotals
}

/**
 * ========================================
 * 模型列表可见性（黑名单开关）
 * ========================================
 */

/** RPC: 列出某 provider 的模型请求 */
export interface RpcModelListRequest {
  provider: string
  /**
   * 用户点了「在线更新模型」：允许适配器绕过自己那层目录 TTL 现取上游。
   *
   * 缺省是普通展示路径（读 TTL 内缓存），避免打开面板就为每个渠道打上游。
   * `model.list` 的实现只在适配器明确提供 `refreshCatalog(force)` 时才透传，
   * 其余渠道保持历史行为。
   */
  force?: boolean
}

/**
 * 定时折扣：一档在给定时段生效的倍率。
 *
 * ## 形状为什么是「时段 + 倍率」而不是「价格列表」
 *
 * 上游给的本来就是时段：qoder 的 `window_start`/`window_end`（22:00–08:00）、
 * buddy 的 `schedule.daily[]` + `timezone` + `validFrom`/`validUntil`、trae 的
 * `end_at`。把它们折算成「此刻是哪个价」再上抛，就把时间信息丢在了适配器里 ——
 * 而宿主缓存目录的时间远长于一个时段，这正是「窗口外仍显示折后价」的来路。
 *
 * 时段的**语义**（是否跨零点、时区如何换算）只在这里定义一次，宿主侧
 * `shared/discountWindow.ts` 按同一套规则推算 —— 两边各写一遍就会在跨零点
 * 或非 +8 时区的活动上分叉。
 */
export interface RpcDiscountWindow {
  /**
   * 每日时段（`HH:MM`，可多条，任一命中即生效）。小时可能不补零（实测 `7:50`）。
   *
   * 缺失 = 没有每日时段（配合 `validFrom`/`validUntil` 可用于「整段限时」）。
   */
  daily?: readonly { start: string; end: string }[]
  /** 时段的 IANA 时区（实测 `Asia/Shanghai` / `Asia/Singapore`）；缺失按 UTC。 */
  timezone?: string
  /** 活动起点（epoch ms，含）。 */
  validFrom?: number
  /** 活动终点（epoch ms，不含）。 */
  validUntil?: number
}

/**
 * 折扣的**时段**部分单独成类型：适配器手里的原始字段是一份日程，不是「一个价」。
 *
 * `buddy` 的 `schedule` 就是它（{@link RpcModelDiscount} 再配上价）；分开命名
 * 是为了让适配器在「还不知道价」的阶段也能先把日程搬出来，而不必伪造一个
 * 占位的 `weight`。
 */
export interface RpcModelDiscount extends RpcDiscountWindow {
  /** 折后倍率（窗口内生效）。`0` 是合法值 = 限时免费。 */
  weight: number
  /**
   * 窗口外的原价倍率。
   *
   * 缺失 = 上游没给原价，宿主把 `weight` 当作唯一价格使用。
   */
  baseWeight?: number
}

/**
 * 单个模型在设置页的展示条目。
 *
 * `disabled` 由服务端按黑名单回填，`name` 是适配器播报的展示名 ——
 * 两者都取自**权威来源**（适配器的 listModels），而不是前端自己再拼一份
 * 模型清单，否则远端模型池变化时设置页与对话框会显示两套不同的列表。
 */
export interface RpcModelListEntry {
  id: string
  name: string
  /** true = 已关闭（不出现在对话框的模型选择里）。 */
  disabled: boolean
  /**
   * 是否为**免费额度模型**（适配器按远端 `free` 集合判定的权威标记）。
   *
   * ⚠️ **缺失 = 该适配器没报**（不是「确认收费」）：Channel Pack 的模型列表按
   * 「计费/来源」分组时，缺失项**保守归入「按量计费」**，但字段本身保持
   * 「未知」语义 —— 不编造 `false`（与全仓「未知不编造」的约定一致）。
   */
  isFree?: boolean
  /**
   * 该模型是否接受**图片输入**（多模态），取自适配器持有的权威目录
   * （远端 `modalities.input` / `display_config.multimodal` / models.dev 等）。
   *
   * ⚠️ **缺失 = 适配器没有这份信息**（不是「确认纯文本」），与 `isFree` 同一口径。
   */
  supportsImage?: boolean
  /**
   * 一档**定时生效**的折扣价（错峰折扣 / 限时促销），带它的生效时段。
   *
   * ## 为什么要有独立字段（2026-11-16）
   *
   * 二十多个适配器里已有五个真在卖两种价：qoder 22:00–08:00、buddy 夜间
   * `23:00–7:50`、trae 活动、raccoon 促销、raccoon-product 的
   * `x0.2→x0.1`。它们各自把「原价→折后价」拼进 `name`，而且**只在窗口内**
   * 才拼 —— 于是宿主在白天拿到的目录里根本没有夜间那个价，也没有任何字段
   * 说「什么时候会变」。宿主据此缓存 30s 到一周，跨窗口边界的请求就按错的
   * 那一侧定价。
   *
   * 现在窗口本身成为目录事实：宿主拿它按**本地时钟**推算此刻的生效价，
   * 渠道页与选路读同一个函数，同一个瞬间不会给出两个价。
   *
   * ⚠️ **缺失 = 该适配器没报窗口**，不是「长期不打折」。没有窗口时宿主按
   * `weight`（采集那一刻的生效价）原样使用 —— 那是当时最好的答案。
   *
   * ⚠️ 目前只有 `name` 是宿主解析倍率的唯一来源（`· x0.5→x0.2`）。字段化
   * 这一段的意义在于：宿主**不必**在窗口外也猜折后价，也不必靠名字里箭头
   * 是否出现来反推窗口。
   */
  discount?: RpcModelDiscount
  /**
   * 该模型是否已被判定为**上游下架**（`dead-models.json` 命中）。
   *
   * ⚠️ 恒为布尔值、**不省略**：缺失即 false。客户端据此灰显并给出「重新显示」
   * 入口（`model.clearDead`）。
   *
   * ⚠️ **必须显式列出失效模型而不能静默剔除**（2026-10-06 复审 !66 实测）：
   * 适配器侧会把它们从目录里过滤掉，若这里不补回，用户在设置页**连开关都摸不着**
   * —— 而失效模型用户**选不到 ⇒ 不可能再成功 ⇒ 记录永不自动清除**，等于永久失去
   * 恢复路径。这是「误判代价不对称」的必然要求：能藏，但必须能找回。
   */
  dead: boolean
}

/** RPC: 列出某 provider 的模型响应 */
export interface RpcModelListResponse {
  models: RpcModelListEntry[]
  /**
   * 目录来源。缺省 = 该渠道没有来源概念（正常上游目录）。
   *
   * 适配器在「上游接口失效、改读本机官方缓存或静态兜底」时必须置位，
   * 宿主据此在界面提醒「这份清单不是上游现取的」。
   */
  source?: 'upstream' | 'official-cache' | 'static-fallback'
  /**
   * 目录没有现取成功时的简短原因（仅用于界面提醒，不是路由判据）。
   * 缺失 = 没有可说的；有值时 `source` 一般是 `static-fallback`。
   */
  note?: string
}

/** RPC: 打开/关闭某个模型请求 */
export interface RpcModelSetDisabledRequest {
  provider: string
  modelId: string
  disabled: boolean
}

/** RPC: 打开/关闭某个模型响应（回传写入后的完整黑名单，便于前端校验） */
export interface RpcModelSetDisabledResponse {
  provider: string
  disabledModels: Record<string, boolean>
}

/**
 * RPC: 把某个模型从「已失效」表里移除（让它重新出现在目录中）。
 *
 * ## 为什么必须有这个端点（2026-10-06 复审 !66 确认）
 *
 * 失效记录的**唯一**自愈路径是 TTL 过期（默认 30 天）—— 因为模型被剔除后
 * 用户**选不到**，不可能靠「再成功一次」触发重记清除。于是**误判即永久损伤**
 * （用户连手工编辑 `dead-models.json` 都不会）。
 *
 * ⚠️ 这与 Channel Pack 已有的模型开关**不对等**：用户能一键关模型，却不能一键
 * 「复活」一个被误记的模型。故必须有显式恢复入口。
 *
 * ⚠️ `modelId` **可选**：省略则清空该 provider 的全部失效记录（「全部重新显示」）。
 * 与 `disabled` 一样**没有默认值** —— 传 `""` 视为非法，避免「字段名写错 ⇒
 * 静默清空全表」。
 */
export interface RpcModelClearDeadRequest {
  provider: string
  modelId?: string
}

/** RPC: 恢复失效模型的响应（回传该 provider 剩余的失效 id，便于前端刷新） */
export interface RpcModelClearDeadResponse {
  provider: string
  deadModels: string[]
}

/**
 * RPC: 批量打开/关闭某 provider 的全部模型请求。
 *
 * 两个方向**刻意不对称**（见 `AccountPool.setModelsDisabled` /
 * `clearDisabledModels`）：
 * - `disabled: true` 关闭全部：按当前目录逐项加入黑名单，服务端需要读目录；
 * - `disabled: false` 打开全部：直接清空该 provider 的黑名单，不读目录 ——
 *   这样「曾被关闭、后来从服务端目录里下线」的历史遗留键才能被清掉。
 *
 * `disabled` **没有默认值**：缺失或非布尔一律拒绝。若默认成 `true`，一次字段名
 * 写错的前端改动会静默关闭用户全部模型；默认成 `false` 则反向静默打开 ——
 * 两个方向都是灾难性且难察觉的。
 */
export interface RpcModelSetAllDisabledRequest {
  provider: string
  disabled: boolean
}

/** RPC: 批量打开/关闭响应（回传写入后的完整黑名单，与单条端点同结构） */
export type RpcModelSetAllDisabledResponse = RpcModelSetDisabledResponse

/**
 * RPC: 批量打开/关闭**指定的一批**模型（Channel Pack 模型列表里「按分组」的
 * 本组全开 / 本组全关）。
 *
 * 与 {@link RpcModelSetAllDisabledRequest} 的区别是**范围**：那个是「该 provider
 * 的全部模型」（且打开方向刻意顺带清掉已下线模型的历史死键），本端点只动传进来
 * 的 id —— **分组开关必须用本端点**，否则一次「本组全开」会把用户特意关着的
 * 其它组一起打开。
 *
 * ⚠️ `modelIds` **不接受空数组**：空组不该出现在界面上（前端按钮也按
 * `bulkButtonState` 禁用），服务端再拒一次，避免一次无意义的写入与广播。
 * ⚠️ `disabled` 同样**没有默认值**（与单条/全量端点同约定）。
 */
export interface RpcModelSetDisabledManyRequest {
  provider: string
  modelIds: string[]
  disabled: boolean
}

/** RPC: 分组批量开关响应（回传写入后的完整黑名单，与其它两个开关端点同结构） */
export type RpcModelSetDisabledManyResponse = RpcModelSetDisabledResponse

/**
 * 单个供应商的汇总状态（Channel Pack 左侧导航的分组与一键开关据此渲染）。
 *
 * 存在的意义：左侧要一次拿到**全部**供应商的状态才能分组，若逐个供应商调
 * `account.list` + `model.list`，8 个供应商就是 16 次往返，且每次都要走
 * 异步的凭据解析。这里一次返回，且服务端全程只用**同步的内存副本**。
 */
export interface ProviderStatus {
  /** 模型计数：total 为**不套黑名单**的全量目录条数，disabled 为其中已关闭的条数。 */
  models: { total: number; disabled: number }
  /** 账号计数：enabled 为其中处于启用状态的条数。 */
  accounts: { total: number; enabled: number }
  /**
   * 该供应商是否**已关闭**。
   *
   * 判据：`models.total > 0 && models.disabled === models.total` ——
   * **全部模型都已关闭**才算关闭。两条边界都不能省：
   * - `total > 0`：没有任何可用模型时**不算**「已关闭」（没有模型可关，
   *   就不该说它被关闭了），此时前端把开关置为不可用；
   * - `disabled === total`：只要还剩一个打开的模型，该供应商就仍是「已打开」。
   *
   * ⚠️ 与前端 `allModelsDisabled(models)`（`plugin-src/client/account-model-link.js`）
   * 的判据**语义同源、形态不同**：那个函数看的是模型**条目数组**，这里看的是计数。
   * 两者必须同步修改，否则「左侧说已关闭、账号联动说没全关」会自相矛盾。
   */
  closed: boolean
}

/** RPC: 读取多个供应商的汇总状态请求 */
export interface RpcProviderStatusRequest {
  /** 要查询的 provider id 列表（Channel Pack 一次性传全部 8 个）。 */
  providers: string[]
}

/** RPC: 读取多个供应商的汇总状态响应 */
export interface RpcProviderStatusResponse {
  /** provider id → 状态。请求里未识别的 id 不出现在结果中。 */
  statuses: Record<string, ProviderStatus>
  /**
   * 本轮查询中**抛错被跳过**的 provider id（不在 `statuses` 里）。
   *
   * 宿主必须把它们当作「状态未知」保留现状，**不得**按 `accounts.total === 0`
   * 理解成「账号全没了」而去 drop 记录（2026-12-14 1.8.46/47 回归防护）。
   */
  failed?: string[]
}

/** 单个模型的限流状态（供宿主在选路前判断「该模型现在必败吗」）。 */
export interface ModelRateLimitStatus {
  /** 该模型当前全部启用账号都在限流中（发请求必失败）。 */
  limited: true
  /** 最早的解禁时刻（毫秒 epoch）；宿主可据此设置模型级冷却。 */
  resetAtMs: number
}

/** RPC: 查询某供应商一批模型当前是否「全部账号限流」的请求 */
export interface RpcModelRateLimitsRequest {
  provider: string
  /** 要查询的模型 id 列表（宿主的 auto 候选模型，通常只有 1~2 个）。 */
  models: string[]
}

/** RPC: 模型限流查询响应。未限流 / 未知的模型不出现在结果里。 */
export interface RpcModelRateLimitsResponse {
  rateLimits: Record<string, ModelRateLimitStatus>
}

/**
 * RPC: 供应商级一键开关请求。
 *
 * 语义（用户已确认）：
 * - `enabled: false`（关闭）= **先关掉它的全部模型，再停用它的全部账号**；
 * - `enabled: true`（打开）= 清空它的模型黑名单，并启用它的全部账号。
 *
 * `enabled` **没有默认值**：缺失或非布尔一律拒绝。与
 * {@link RpcModelSetAllDisabledRequest} 同理 —— 默认成 `true` 会静默打开
 * 用户特意关闭的供应商，默认成 `false` 则反向静默关闭，两个方向都难察觉。
 */
export interface RpcProviderSetEnabledRequest {
  provider: string
  enabled: boolean
}

/** RPC: 供应商级一键开关响应（回传实际变更数，供前端给出准确提示）。 */
export interface RpcProviderSetEnabledResponse {
  provider: string
  enabled: boolean
  /** 实际被写入黑名单的模型数（关闭方向）或清空的条目数（打开方向）。 */
  models: number
  /** 实际被改变的账号数（已是目标状态的账号不计入）。 */
  accounts: number
}

/**
 * RPC: 读取供应商自定义显示顺序（Channel Pack「供应商开关」弹窗的拖拽排序）。
 *
 * `order` 为空数组表示用户尚未自定义（或文档缺失该键），展示侧按 `PROVIDERS`
 * 的声明顺序渲染（见 `plugin-src/client/provider-toggle.js` 的
 * `sortOpenProvidersByOrder`）。
 */
export interface RpcGetProviderOrderResponse {
  order: string[]
}

/**
 * RPC: 写入供应商自定义显示顺序。
 *
 * 数组含**全部**供应商 id：拖拽提交时 = 拖后的「已打开」序列 + 已关闭的
 * 按声明序缀尾。展示侧对数组中不认识 / 缺失的 id 都有稳定兜底，故插件
 * 跨版本增删 provider 时不需要迁移（见 `sortOpenProvidersByOrder`）。
 */
export interface RpcSetProviderOrderRequest {
  order: string[]
}

/**
 * RPC: 本机 OpenAI 网关状态。
 *
 * ⚠️ 三个字段必须**分开回传**，不能只回一个 `enabled`：设置页里的开关读的是
 * `enabled`（用户的选择），而端口是否真的在监听取决于另外两个条件 ——
 * `blockedByEnv` 为真时，用户的选择**不会**让网关跑起来（`env` 是运维级
 * 停用，优先级更高）。只回一个布尔会让 UI 显示「已打开」而实际没监听，
 * 用户完全无从判断该改哪里。
 */
export interface RpcGatewayStatusResponse {
  /** 用户在设置页里的选择（持久化状态）。 */
  enabled: boolean
  /** 当前是否真的在监听端口。 */
  running: boolean
  /** 是否被 `DSH_OPENAI_GATEWAY_ENABLED` 显式停用（此时设置页改开关无效）。 */
  blockedByEnv: boolean
  /** 实际监听地址；未运行或被 env 停用时为 `null`。 */
  address: { host: string; port: number } | null
  /**
   * 网关正在使用的凭据。
   *
   * ⚠️ 明文密钥。网关尚未创建过实例时为 `null`（例如被 env 停用、或插件刚
   * 启动还没起过网关），此时设置页应提示「启用后自动生成」而**不是**编一个
   * 占位串 —— 复制出去必然 401，比不给更让人困惑。
   */
  apiKey: RpcGatewayApiKey | null
  /**
   * 当前可用的模型 ID 列表（`provider/模型名`）。
   *
   * 存在的理由：**有些 agent 不会主动扫描模型目录**（如 ZCode），要靠用户
   * 手工把 ID 填进它的配置。而 `/v1/models` 需要 Bearer 鉴权，浏览器地址栏
   * 直接打开只会得到 401 —— 用户在设置页外没有任何途径看到这些 ID。
   *
   * ⚠️ 无凭据的 provider 已在采集阶段被跳过，故不会出现在这里。
   */
  models: RpcGatewayModel[]
  /**
   * 目录是从哪来的 —— 用于在清单为空时**说清原因**。
   *
   * ⚠️ 这个字段存在的唯一理由：此前 `models: []` 只有一种含义，用户看到
   * 「还没有可用模型」就去检查自己的登录，而真实原因可能是宿主根本没给出任何
   * 可枚举的 provider（插件加载异常）。空状态必须能自解释。
   *
   * - `catalog`：来自 `ctx.llm.listProviders()`（权威，正常路径）
   * - `adapters`：该方法不可用，退化为用本插件已注册的适配器 key 枚举
   * - `none`：两者都拿不到，目录必然为空
   */
  modelsSource: 'catalog' | 'adapters' | 'none'
}

/** RPC: 网关可用的模型条目（设置页内嵌展示用）。 */
export interface RpcGatewayModel {
  /** 可直接填进 agent 配置的完整 ID（`provider/模型名`）。 */
  id: string
  /**
   * 该条目所属的 provider key（**采集侧给的权威拆分**，不是从 `id` 切出来的）。
   *
   * ⚠️ 存在的理由：设置页要按「一家供应商一张卡片」分组，而模型名里**允许带
   * 斜杠**（实测 Cline 的 `cline/anthropic/claude-sonnet-5.5`）。前端按首个 `/`
   * 反推 provider 在正常数据上恰好也对，但那是**巧合**而非契约 —— 一旦某家
   * provider 的模型名以 `/` 开头、或 provider key 本身含 `/`，反推就错位，
   * 表现为「模型被分到了不存在的那一家」。分组是用户的语义，故由采集侧给定。
   */
  provider: string
  /**
   * provider **内部**的模型名（不含 `<provider>/` 前缀）。
   */
  model: string
  /** 模型展示名，仅供人辨认。 */
  name: string
  /**
   * 模型接受的输入模态（如 `['text']`、`['text','image']`）。
   *
   * 设置页据此标出**哪些模型能发图片** —— 不标的话用户只能靠撞一次
   * `unsupported_content` 才知道。缺省为 `['text']`（与各适配器「不声明即
   * 保守按 text 处理」一致）。
   */
  input: readonly string[]
  /**
   * 思考档位视图（与 `/v1/models` 的 `reasoning` 字段**同一份**）。
   *
   * 存在的理由与 `models` 相同，但更硬：各 provider 的档位 id 是**上游私有值**
   * （TRAE 的 `light`/`extra_high`、LobsterAI 的 `xhigh`（界面上叫 Max）、
   * Cline 的 `max`（界面上叫 Extra）），而 OpenAI 客户端只有固定 8 档词汇。
   * 用户只能照 DSH 界面上的名字猜着填，猜错就是 400。
   * `openai_efforts` 就是「该填哪几个」的机读答案。
   *
   * 缺省表示该模型**未声明**档位（网关不下发该参数、按模型默认走），
   * 与「声明了但为空」不是一回事。
   */
  reasoning?: {
    /** 模型真实接受的 id，以及它在客户端里该写成的规范名。 */
    efforts: Array<{ id: string; name: string; canonical?: string }>
    /** 适配器配置的默认档（省略表示交给上游默认）。 */
    default?: string
    /** 可直接填进客户端的规范名清单（与 `efforts` 一一对应，无翻译损失）。 */
    openai_efforts: string[]
  }
}

/** RPC: 本机 OpenAI 网关开关写入请求。 */
export interface RpcGatewaySetEnabledRequest {
  enabled: boolean
}

/**
 * RPC: 网关凭据信息。
 *
 * ⚠️ 这是**明文凭据**，只应回传给调用方用于展示/复制，**不得**写进日志。
 * 单独成类型是为了让「拿到它」这件事在代码里显式可见，便于 review 时留意。
 */
export interface RpcGatewayApiKey {
  /** 密钥本体。 */
  value: string
  /** 是否来自 `DSH_OPENAI_GATEWAY_API_KEY`（此时 UI 不该显示文件路径）。 */
  fromEnv: boolean
  /** 密钥文件路径；`fromEnv` 为真时为 `null`。 */
  path: string | null
}

export type { StoredTokenCredential } from './credential-expiry.js'

/**
 * ========================================
 * 账号备份（导出 / 导入）
 * ========================================
 */

/** 备份文件格式标识（自包含，与 DSH 版本无关）。 */
export const BACKUP_FORMAT = 'channel-pack/backup'

/** 备份格式版本：格式演进时递增并保留迁移逻辑。 */
export const BACKUP_VERSION = 1

/**
 * 备份载荷（导出结果 / 导入输入）。
 *
 * 设计要点：
 * - `credentials` 的值保存凭据 JSON **原文字符串**（与 `ctx.credentials`
 *   存储形态一致），导入时 `set(ref, value)` 直接回写，不重新序列化，
 *   避免字段丢失或变形；
 * - `accounts` 是账号池索引（ProviderAccountEntry 原文），`disabledModels`
 *   是模型黑名单 —— 两者与 `ChannelPackState` 同构，导入后整体替换；
 * - 整个文件自包含且带 `format` / `version` 标记，因此与 DSH 版本无关：
 *   换版本后导入时按**当前版本**的存储契约重建。
 */
export interface BackupPayload {
  /** 支持当前及旧命名空间的备份标识，版本与结构仍严格校验。 */
  format: string
  version: typeof BACKUP_VERSION
  /** 导出时间（ISO 8601），用于展示与可选的新旧校验。 */
  exportedAt: string
  /** credentialRef → 凭据 JSON 原文（字符串）。 */
  credentials: Record<string, string>
  /** 账号池索引（ProviderAccountEntry 原文）。 */
  accounts: ProviderAccountEntry[]
  /** 模型黑名单：provider id → 被关闭的模型 id → true。 */
  disabledModels: Record<string, Record<string, boolean>>
  /**
   * 各 provider 的「锁定永久积分」开关：provider id → 已锁定。
   *
   * ⚠️ **可选**：老备份文件里没有该字段，导入时保持当前值（不重置）。
   * 导出时总写完整表（含空表），故新备份一律自包含。
   */
  permanentLocks?: Record<string, boolean>
  /**
   * Loomy「锁定永久积分」开关（**兼容字段**，权威值在 {@link permanentLocks}）。
   *
   * ⚠️ **可选**：老备份文件里没有该字段，导入时保持当前值（不重置），
   * 因此不需要提升 {@link BACKUP_VERSION}。
   *
   * ⚠️ 导出时**继续双写**：老版本只读这一个字段，缺了它回退版本会看到
   * 「锁定悄悄失效」——而锁定失效的后果是**真的把永久积分烧掉**，
   * 属于不可逆损失，所以宁可留一个冗余字段。
   */
  loomyPermanentLocked?: boolean
}

/** RPC: 导出备份响应。 */
export interface RpcBackupExportResponse {
  payload: BackupPayload
  /** 未能读取凭据的账号 id（凭据缺失/损坏，不中断导出）。 */
  warnings: string[]
}

/** RPC: 导入备份请求。 */
export interface RpcBackupImportRequest {
  /** 备份载荷（明文 JSON 解析后的对象；加密文件在浏览器侧解密后传入）。 */
  payload: unknown
}

/** RPC: 导入备份响应。 */
export interface RpcBackupImportResponse {
  /** 写入的凭据条数。 */
  credentialsImported: number
  /** 写入的账号数。 */
  accountsImported: number
  /** 跳过的凭据 ref（非法 ref 等）。 */
  skipped: string[]

  expiredAccounts: number
  /**
   * 导入的账号中「凭据缺失」的条数：账号条目存在，但其 credentialRef 不在
   * 备份的 credentials 字典里。这类账号导入后无凭据可用，对应 provider 的
   * 模型目录会被门控隐藏（像未登录一样）。前端据此提示用户重新登录该账号。
   */
  missingCredentials: number
}

/**
 * RPC: 查询当前账号池统计（导入前的覆盖提示用）。
 *
 * `withoutExpiry` 统计缺 `expiresAt` 的账号条目——这正是 DSH 版本切换后
 * 自动恢复（`bootstrapFromCredentialRefs`）产生的条目特征：反推只按凭据
 * ref 名重建，不读凭据值，故拿不到有效期。正常登录的账号基本都带
 * `expiresAt`。该数字用于导入前提示「有 N 个自动恢复的账号将被覆盖」。
 */
export interface RpcBackupStatusResponse {
  /** 当前账号池的账号总数。 */
  accounts: number
  /** 缺 `expiresAt` 的账号条目数（疑似自动恢复产物）。 */
  withoutExpiry: number
}

/**
 * RPC: 内部载体问「现在要不要产 param」。
 *
 * 需求位为 `false` 时 client **一次都不产**（零配额消耗）——阿里云按同设备
 * 每小时 150 次限流，白产比不产更贵（判据见 `src/captcha-supply.ts` 文件头
 * 「与预取池的区别」）。
 */
export interface RpcCaptchaDemandResponse {
  active: boolean
}

/**
 * RPC: 内部载体问「载体页在哪个地址」（评审 C1/C2）。
 *
 * ⚠ 为什么 client 不能自己拼：载体页必须待在**一个与 Host 端口不同**的回环端口上
 *   ——桌面版主进程的 `allowedNavigation()` / `onBeforeRequest` 都以
 *   `isApplicationHost(url)` 拒绝「端口相同 + 主机相同/回环」的地址
 *   （DSH Desktop 0.2.0-rc.2，`app.asar/lib/main.js`）。
 *   端口由 server 运行时挑（`src/captcha-carrier-server.ts`）⇒ 只能问。
 *
 * ⚠ `null` = **现在没有可用地址**（env 关掉 / 候选端口全被占）。client 拿到它就
 *   安静退出（本轮不建 guest、不导航）；这不是错误，别当异常报。
 */
export interface RpcCaptchaCarrierUrlResponse {
  url: string | null
}

/**
 * RPC: 内部载体回传一个 param。
 *
 * ⚠ **故意没有** `atMs` / 任何绝对时间戳字段：产出时刻由 server 用
 * 「自己的到达时刻 − `elapsedMs`」推算（见 `channel-pack-rpc.ts` 的该 case 注释）。
 * client 传绝对时间戳会把跨端时钟漂移引进时效闸 —— 快了永不判过期、
 * 慢了一投放就过期，两种都表现为**内部载体静默不可用**。
 */
export interface RpcCaptchaContributeRequest {
  /** guest 里 SDK 产出的 param。空串/全空白一律不收。 */
  param: string
  /**
   * client 侧「开始产 → 发这条 RPC」的**相对耗时**（毫秒）。
   *
   * 相对耗时是同机单向差值，比绝对时钟可靠；非法值（负数、非整数、
   * ≥ 5 分钟）一律退回 0，即按到达时刻记账。
   */
  elapsedMs?: number
  /**
   * 这一发是不是被降级成了**交互式验证**（评审 I2）。
   *
   * ⚠ 这是内部载体**唯一**的设备信誉预警：chromium 那条腿在
   *   `ZcodeAuth.captchaPoolInstance()` 里已经会 `warn`，而内部载体这段此前
   *   只打进 client 控制台 —— host 侧看不到，等于没有预警。
   * 缺省 / 非 `true` 一律当「无感通过」（不要把缺字段说成有）。
   */
  interactive?: boolean
}

/** RPC: 内部载体回传 param 的结果（`false` = 没进槽，client 可决定要不要重试）。 */
export interface RpcCaptchaContributeResponse {
  accepted: boolean
}

/**
 * ========================================
 * 用量徽标（模型选择器旁）
 * ========================================
 *
 * 一个端点回答「当前选中的渠道还剩多少」，供会话输入区那枚徽标使用：
 * 折叠态给一个数字（订阅优先 / 积分兜底），展开后给逐账号明细。
 *
 * ⚠️ 与 `credits.balances` 的关系：**读数是同一份**（本端点内部直接复用
 * `credits.balances` 的实现），差别有三处 ——
 * 1. 只返回**启用**账号（停用账号不计入合计，另给 `disabledCount` 说明）；
 * 2. 多带一份订阅读数（窗口 / 套餐），形状由 `badge-subscription.ts` 判定；
 * 3. 结果带**宿主侧 TTL 缓存**（`cached` 标出来），因为徽标会按分钟轮询，
 *    而余额是逐账号打上游的（见 `collectCreditBalances` 的「顺序查询」）。
 */

/** RPC: 读取用量徽标读数。 */
export interface RpcUsageBadgeRequest {
  /** 渠道 id（与 provider id 同名，即模型选择器里的路由 id）。 */
  provider: string
  /** `true` = 绕过宿主 TTL 缓存（手动刷新、签到之后用）。 */
  force?: boolean
}

/**
 * 套餐读数（**折叠态只显示一条**，故每个账号先折算成一条）。
 *
 * ⚠️ 与窗口式订阅（Cline）是**两种形态**，不要合并：
 * 窗口答「各时间窗用掉百分之几」，套餐答「这份套餐还剩多少额度」。
 */
export interface RpcUsageBadgePlanReading {
  /** 展示名：套餐包名，或「整个余额即套餐」时的固定名（见 `badge-subscription.ts`）。 */
  name: string
  remaining: number
  total: number
  /** 额度单位（`credits` / `token`），渲染标签与数字格式化都按它走。 */
  unit: string
  /** 扣费截止（毫秒）；缺省 = 服务端未下发（**不是**已过期）。 */
  deductionEndTime?: number
}

/** 套餐读数：一个账号一条（`plan` 为 `null` = 该账号没有可用套餐包）。 */
export interface RpcUsageBadgePlanAccount {
  accountId: string
  nickname: string
  plan: RpcUsageBadgePlanReading | null
  /** 余额本身查询失败时的原因（与 `plan: null` 严格区分）。 */
  error?: string
}

export type RpcUsageBadgeSubscription =
  | { kind: 'windows'; accounts: RpcClineQuotaAccount[] }
  | { kind: 'plan'; accounts: RpcUsageBadgePlanAccount[] }

/** RPC: 用量徽标读数响应。 */
export interface RpcUsageBadgeResponse {
  /** 回显请求的渠道（前端并发切换时据此对号，避免把 A 的读数画到 B 上）。 */
  provider: string
  /** 宿主**生成**这份读数的时刻（毫秒）；UI 的「更新于」用它，不用到达时刻。 */
  generatedAt: number
  /** `true` = 命中宿主 TTL 缓存（这一轮没有真的打上游）。 */
  cached: boolean
  /** 逐账号余额（**仅启用账号**），形状与 `credits.balances` 一致。 */
  accounts: RpcCreditsBalanceAccount[]
  /** 被停用而**未计入**的账号数（弹窗脚注说明用；为 0 时不渲染脚注）。 */
  disabledCount: number
  /** 临时 / 长期分桶的窗口天数（沿用 `credits.balances` 的口径）。 */
  windowDays?: number
  /** 订阅读数；该渠道没有订阅数据、或订阅查询失败时**整个字段缺席**。 */
  subscription?: RpcUsageBadgeSubscription
  /** 当前生效的显示偏好（顺带回传，省一次往返）。 */
  preference: BadgePreference
  /**
   * 「每日首次启动自动签到」的实时状态（顺带回传，供弹窗右上角那盏状态灯）。
   *
   * ⚠️ 与 `preference` 同理**不进 TTL 缓存**：`running` / `ranToday` 会在宿主
   * 后台任务跑起来后变化，缓存住会让界面一直停在旧状态（看起来像「开关点了没反应」）。
   */
  autoCheckin: RpcUsageAutoCheckinState
}

/**
 * RPC: 读写「用量徽标显示偏好」。
 *
 * ⚠️ `preference` **省略 = 只读**；给出时必须是 `auto` / `subscription` /
 * `credits` 三者之一 —— 非法值一律 `bad-request`，**不做**静默回落
 *（回落会让「设置没生效」看起来像「保存成功」）。读取侧的容错在
 * `sanitizeBadgePreference`，那里面对的是**磁盘上的脏数据**，不是用户输入。
 */
export interface RpcUsageBadgePreferenceRequest {
  preference?: BadgePreference
}

/** RPC: 用量徽标显示偏好响应（回显写入后的生效值）。 */
export interface RpcUsageBadgePreferenceResponse {
  preference: BadgePreference
}

/**
 * RPC: 读取 **Token 账本**快照（「Token 用量」面板的唯一数据源）。
 *
 * 数据来自进程内存的 `src/token-ledger.ts`：记账点在注册收敛层
 * （`llm-register-compat.ts` 的包装适配器），渠道由网关侧打标区分。
 * **重启即丢**（第 1 期不持久化），UI 需说明这一点而不是伪装成历史报表。
 */
export interface RpcUsageTokenLedgerRequest {
  /** 明细最多多少条；省略 = 服务端上限（`TOKEN_LEDGER_LIMIT`）。 */
  limit?: number
}

/** Token 账本快照响应（形状直透 `TokenLedgerSnapshot`，不另造一份平行类型）。 */
export interface RpcUsageTokenLedgerResponse {
  snapshot: TokenLedgerSnapshot
}

/**
 * RPC: 读取 **历史日聚合**（第 4 期 · 「Token 用量」弹窗的历史视图）。
 *
 * 数据源是落盘的日聚合（重启保留），与内存明细是两份独立数据 ——
 * 历史答「本周/本月用了多少」，明细答「每一笔长什么样」。
 */
export interface RpcUsageTokenLedgerHistoryRequest {
  /**
   * 只看最近 N 天（**含今天**，UTC+8 日界）；省略 = 全部历史
   * （服务端钳到 `TOKEN_LEDGER_HISTORY_MAX_DAYS`）。
   */
  sinceDays?: number
}

/** 历史日聚合响应（形状直透，不另造平行类型）。 */
export interface RpcUsageTokenLedgerHistoryResponse {
  history: TokenLedgerHistoryDay[]
  /** 所选窗口的合计（按日累加，均值按全部样本 Σ/份数计算）。 */
  totals: Omit<TokenLedgerModelRow, 'model'>
}

/**
 * 「每日首次启动自动签到」的实时状态。
 *
 * 语义要点（用户 2026-10-02 的需求：「每日第一次打开 DSH 可以按照这个状态是否
 * 自动签到，并记录签到状态，不多次重复触发」）：
 * - 开关是**全局**的（不分渠道），作用范围是**全部有账号的渠道**；
 * - 「今天」按 **UTC+8** 日界算（各渠道的每日额度都按 UTC+8 结算）；
 * - `lastDate` 就是「不多次重复触发」的凭据：等于今天 ⇒ 当天不再自动跑。
 */
export interface RpcUsageAutoCheckinState {
  /**
   * 开关是否打开。**默认关闭**，且只认用户亲手拨过的选择
   *（`auto-checkin.ts` 的 `sanitizeAutoCheckin`：`decidedBy === 'user'`）。
   * 默认值 2026-11-05 从「打开」翻转为「关闭」—— 一轮自动签到是
   * 「渠道数 × 账号数」次无人值守的认证请求，不该替用户默认发起。
   */
  enabled: boolean
  /** 上次**完成**自动签到的 UTC+8 日期（`YYYY-MM-DD`）；空串 = 从未跑过。 */
  lastDate: string
  /** 今天是否已经自动签到过（`lastDate` 等于今天）。 */
  ranToday: boolean
  /** 正在执行中（刚打开开关会立刻跑一轮，此时为 true）。 */
  running: boolean
  /** 上次结果摘要（中文短句，展示在状态灯提示里）。 */
  lastResult: string
  /** 上次跑完的时刻（毫秒）；0 = 从未跑过。面板上的时间戳用它。 */
  lastAt: number
  /**
   * 今天仍未处理完的渠道数（0 = 今天的轮次已完成）。
   *
   * 「未处理完」包含：请求失败、以及渠道自己声明 `retryLater` 的轮次
   *（Qoder 每日 10:00 UTC+8 刷新前）。自动签到会按周期只重跑这些渠道，
   * 已完成的渠道当天不会再发请求。
   */
  pending: number
  /** 今天仍未处理完的渠道 id（逐渠道文本见 {@link channels}）。 */
  pendingProviders: string[]
  /** 下一次自动重试的时刻（毫秒）；0 = 没有排定。 */
  nextRetryAt: number
  /**
   * **逐渠道**结果（顺序即遍历顺序，文本形如 `2 个 +800` / `今天已领` /
   * `无签到接口` / `出错`）。
   *
   * 用户 2026-10-02：「自动签到状态下，下方应该也显示文字状态，这样才能够知道
   * 各个渠道的签到状态」—— 汇总句看不出是哪个渠道，故这里给逐渠道明细。
   */
  channels: Array<{ provider: string; text: string }>
  /**
   * 用户是否已手动关闭那行**常驻**的自动签到状态文字。
   *
   * ⚠️ 判据是「关闭的是当前这一轮」：新一轮跑出结果后自动变回 `false`
   *（否则用户关过一次就再也看不到新结果了）。
   */
  dismissed: boolean
}

/**
 * RPC: 读写「每日首次启动自动签到」开关，以及关闭常驻状态文字。
 *
 * ⚠️ `enabled` 与 `dismiss` 都**省略 = 只读**；给出时必须是布尔值 —— 非法值一律
 * `bad-request`，**不做**静默回落（与本仓库 `usage.badgePreference` 同口径：
 * 回落会让「设置没生效」看起来像「保存成功」）。磁盘脏数据的容错在
 * `sanitizeAutoCheckin`。
 * ⚠️ 打开开关时宿主会**立刻尝试一轮**（今天已跑过则内部拦住）：否则用户今天点了
 * 开关要等到明天才有动作，看起来像没生效。
 * ⚠️ `dismiss: true` 只关掉**当前这一轮**的状态文字（下一轮结果会重新出现）——
 * 手动签到的结果提示是按时自动消失的，两者语义不同，别合并。
 */
export interface RpcUsageAutoCheckinRequest {
  enabled?: boolean
  dismiss?: boolean
}

/** RPC: 自动签到开关响应（回显写入后的生效状态）。 */
export interface RpcUsageAutoCheckinResponse {
  autoCheckin: RpcUsageAutoCheckinState
}

/**
 * RPC: 「自动领取已完成的成长任务」状态（**独立开关**，与自动签到互不影响）。
 *
 * ⚠️ 与 {@link RpcUsageAutoCheckinState} 分开的理由不是形状，而是**动作语义**：
 * 签到是每号每天一次的固定请求；成长任务的领取是「服务端已认定完成」后的写请求。
 * 两者共用一个开关会让用户以为打开的是同一件事。
 *
 * ⚠️ **本执行体绝不接单**（`accept` 会改变账号状态），只领 `completed`。
 * 默认关：只有用户亲手拨过（`decidedBy === 'user'`）才算打开。
 */
export interface RpcUsageAutoGrowthState {
  enabled: boolean
  /** 上次**完成**的 UTC+8 日期；空串 = 从未跑过。 */
  lastDate: string
  /** 今天是否已经跑过并全部处理完。 */
  ranToday: boolean
  running: boolean
  /** 上次结果摘要（中文短句）。 */
  lastResult: string
  lastAt: number
  /** 今天仍未处理完的渠道数（有失败项或整号失败）。 */
  pending: number
  pendingProviders: string[]
  nextRetryAt: number
  /** 用户是否已手动关闭当前这一轮的状态文字。 */
  dismissed: boolean
}

/** RPC: 读写自动领取开关（`enabled` / `dismiss` 省略 = 只读）。 */
export interface RpcUsageAutoGrowthRequest {
  enabled?: boolean
  dismiss?: boolean
}

/** RPC: 自动领取开关响应（回显写入后的生效状态）。 */
export interface RpcUsageAutoGrowthResponse {
  autoGrowth: RpcUsageAutoGrowthState
}

// ---------------------------------------------------------------------------
// CodeArts（华为云码道）—— 2026-11-11 从上游 v2.5.1 移植
// ---------------------------------------------------------------------------

import type { DpopPrivateJwk } from './oauth.js'

/** snap-manager ticket 端点响应的传输格式。 */
export interface CodeArtsCredentialResponse {
  credential?: {
    access?: string
    secret?: string
    securitytoken?: string
    securityToken?: string
    expires_at?: string
    expiresAt?: string
  }
  result?: {
    accessKeyId?: string
    secretAccessKey?: string
    securityToken?: string
    expiration?: string
    expiresAt?: string
  }
  domain_id?: string
  user_id?: string
  user_name?: string
  error_code?: string
  error_msg?: string
}

/** 存储在 CODEARTS_ACCOUNT_* 下的归一化临时凭据。 */
export interface CodeArtsCredential {
  access_key_id: string
  secret_access_key: string
  security_token: string
  expires_at: string
  domain_id?: string
  user_id?: string
  user_name?: string
  /**
   * 华为云账号 ID / 账号名 —— 从 `refresh_token` 的 `user_profile` 解出后固化。
   *
   * 临时凭据的 `access_key_id` 每次登录都会换发，不能当身份（判重与展示都会把
   * 同一账号当成新的）；这两个字段才跨登录稳定。
   */
  account_id?: string
  account_name?: string
  /** 刷新令牌（新式 IAM OAuth 流程签发；缺失表示旧 ticket 凭据，不可静默刷新）。 */
  refresh_token?: string
  /** PKCE 验证器，刷新换取时与 refresh_token 一起提交。 */
  code_verifier?: string
  /** DPoP ES256 私钥 JWK（随凭据持久化，刷新换取时签发 DPoP JWS）。 */
  dpop_private_key_jwk?: DpopPrivateJwk
  /** 模型速率限制/重置时间（框架层附加的运行时元数据，刷新凭据时需保留）。 */
  model_rate_limits?: Record<string, unknown>
}

/** 一次登录流程的结果：已存储的凭据值及其过期时间。 */
export interface LoginFlowResult {
  access: string
  expires: number
  loginUrl: string
}

/** runLoginFlow 和 startCallbackServer 接受的选项。 */
export interface LoginFlowOptions {
  fetcher?: typeof fetch
  openBrowser?: (url: string) => void | Promise<void>
  maxAttempts?: number
  flow?: 'oauth' | 'ticket'
}
