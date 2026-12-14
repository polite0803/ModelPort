/**
 * LobsterAI 上游错误分类。
 *
 * 移植自 `lobsterai2api/internal/upstream/classify.go`（Go）的 `Classify()`：
 * 把 HTTP 状态码 + 响应体文本判定成有限几类，供上层决定「该换号还是该报错」。
 *
 * ## 与 Go 版的**关键分歧**：只移植「分类」，不移植「冷却状态机」
 *
 * Go 的 `internal/pool` 会在分类之后自动执行
 * `Cooldown(CoolHard, 12h)` / `Disable(uid)` —— 表现为账号被**静默停用**，
 * 用户只能从 `/status` 的一个 `reason` 字段里看到原因。
 *
 * 本插件刻意不这样做：账号池只有 `modelRateLimits`（模型级重置时间）与
 * 用户手工的 `enabled` 开关，Channel Pack 面板上有具体的限流徽章与「重测 / 重置」
 * 按钮。设计哲学是「如实展示 + 用户可主动验证」（见 `src/account-probe.ts`
 * 模块头注释），把自动禁用搬进来会与这套 UI 语义冲突。
 *
 * 因此本模块**只有纯函数**，无副作用；`hard-credit` 的识别尤其重要 ——
 * 它是 LobsterAI 最主要的失败模式（免费积分用尽）。
 */

/**
 * 上游错误类别。
 *
 * 顺序与 Go 版 `ErrKind` 常量一致，但这里用字符串字面量而非数字：
 * 字号在日志与测试断言里可读性差，且本插件不做数值比较。
 */
export type LobsteraiErrorKind =
  /** 成功（HTTP < 400 且未命中任何关键词）。 */
  | 'none'
  /** 余额/积分不足 → Go 侧会做长冷却（12h）。本插件只标记限流。 */
  | 'hard-credit'
  /** 429 软限流 → Go 侧短冷却（60s）。 */
  | 'soft-rate'
  /** 会话终止：refresh_token 被拒（40100 / 40101），只能重新登录。 */
  | 'session-dead'
  /**
   * 上游明确表示不再为**这个账号**服务（要求走官方客户端）。终态：重试、换号
   * 或重新登录都无法恢复，必须停在当前账号。
   */
  | 'service-stopped'
  /**
   * 账号级风控处置（异常 / 违规 / 审核中）。与 `service-stopped` 同样不换号：
   * 再发一遍请求只会把这批账号一起拖进处置范围。
   */
  | 'account-risk'
  /** 上游偶发 404。Go 侧短冷却且**不累计** errCount（防雪崩）。 */
  | 'not-found'
  /** 5xx 上游故障。 */
  | 'server'
  /** 其他 4xx / 业务错误。 */
  | 'client'

/**
 * 余额不足关键词（对齐 `classify.go:55-60` 的 `hardMarkers`）。
 *
 * 中英双通道是必需的：LobsterAI 是网易有道系产品，同一后端在不同场景下
 * 会返回中文或英文文案（实测两种都出现过），只匹配一种会漏判。
 *
 * 比较策略（见 {@link classifyLobsteraiError}）：英文走 `/i` 不区分大小写，
 * 中文走原文包含 —— 中文没有大小写概念，统一转小写再比也等价，
 * 但保留原文比较可避免极端情况下 `toLowerCase()` 改变字符数量的干扰。
 */
export const LOBSTERAI_HARD_CREDIT_MARKERS: readonly string[] = [
  'insufficient credit', 'no credit', 'credit exhausted', 'out of credit',
  'quota exceeded', 'quota exhaust', 'payment required', 'credit not enough',
  'not enough credit', 'freecreditsused', 'free credits used',
  // 2026-09 补充（真实缺陷，用户报障）：额度耗尽的**实际文案**是
  // 「免费额度已用完，请升级套餐」，而早期表里只有「额度用尽」「积分用完」
  // ——「已用完」与「用尽」字面不同，于是这个最主要的失败模式判成 `none`
  // （不换号、不记徽章），用户看到「一个账号用完出错但没有切换」。
  // 英文侧同理补上同类文案。
  'free quota', 'quota used up', 'upgrade your plan', 'upgrade to continue',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分', '积分耗尽',
  '额度已用完', '升级套餐',
]

/**
 * 会话终止标记（对齐 `classify.go:63` 的 `sessionDeadMarkers`）。
 *
 * `40100` / `40101` 是 LobsterAI 刷新被拒的业务码 —— 终态，重试无意义。
 */
export const LOBSTERAI_SESSION_DEAD_MARKERS: readonly string[] = [
  '40100', '40101', 'token rejected', 'refresh token was rejected',
]

/**
 * Enforcement markers: the upstream refuses to serve this account any more and
 * points at its official client. Observed body (user report, 2026-11-04):
 * `账号已停止提供服务。请通过官方渠道使用有道龙虾；如有异议，请联…`
 *
 * Checked **before** every other class, including HTTP 402: an account-level
 * stop is a stronger statement than a balance reading, and the same response
 * can carry both (the credit markers would otherwise swallow it into
 * `hard-credit` and rotate the identical conversation body onto other accounts).
 *
 * Deliberately narrow - `官方渠道` / `停止…服务` / `official channel` are what
 * the upstream writes. Words like `forbidden` or `unauthorized` are left out
 * because ordinary 403s carry them and a misfire here disables a working
 * account.
 */
export const LOBSTERAI_SERVICE_STOPPED_MARKERS: readonly string[] = [
  '停止提供服务', '已停止服务', '不再提供服务', '官方渠道',
  'service has been stopped', 'stopped providing service', 'no longer provide',
  'official channel', 'official app', 'account suspended', 'account disabled',
]

/**
 * 账号级风控标记：上游在封禁前通常先回「违规 / 异常 / 风控」这类处置文案。
 *
 * 单独成表、且**只在确认是账号级措辞时命中**，是为了不把按请求的内容审核也
 * 误判成封号（`内容违规` 这类字眼既有账号级也有单条消息级，不能裸匹配）。
 * 命中的处理与 `service-stopped` 相同：停在当前账号，不把同一段对话重放到
 * 池里的下一个账号 —— 重放正是把一个已被盯上的账号扩散成多个的常见放大器。
 */
export const LOBSTERAI_ACCOUNT_RISK_MARKERS: readonly string[] = [
  '账号异常', '账号违规', '账号存在风险', '账号风险', '账号异常行为', '账号风险行为', '账号存在异常行为',
  '违反用户协议', '账号违规操作', '账号已被限制', '账号被限制',
  'account at risk', 'account under review', 'suspicious activity',
  'unusual activity detected on this account', 'unusual activity on this account', 'terms of service violation',
]

/** HTTP 402 Payment Required：最直接的「余额不足」信号。 */
const HTTP_PAYMENT_REQUIRED = 402
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_NOT_FOUND = 404

/**
 * 按 HTTP 状态码 + 响应体判定错误类别。
 *
 * **判定顺序即优先级**（对齐 `classify.go:66-93`，只有第 1 条是本插件后加的
 * 账号级终态），不要重排：
 *
 * 1. body 含 service-stopped 标记 → service-stopped（账号级终态，先于状态码）
 * 2. `402` → hard-credit（状态码最权威）
 * 3. body 含 hard 关键词 → hard-credit
 * 4. body 含 session-dead 标记 → session-dead
 * 5. `429` → soft-rate
 * 6. `404` → not-found
 * 7. `>= 500` → server
 * 8. `>= 400` → client
 * 9. 否则 none
 *
 * 为什么 body 关键词要**排在状态码之前**（除 402）：实测上游用 400 + 中文
 * 「积分不足」表达余额耗尽，只按状态码会把这类错误误判成 `client`（可重试），
 * 于是反复重试一个永远不会成功的账号。
 *
 * 又为什么 session-dead 要排在 429/404 之前：40100/40101 可能与 4xx 同时出现，
 * 会话已死时任何「换号重试」都没意义（该账号需重新登录），
 * 必须优先识别出来。
 *
 * @param status - HTTP 状态码
 * @param body - 响应体原文（JSON 或纯文本均可，只做子串匹配）
 */
export function classifyLobsteraiError(status: number, body: string): LobsteraiErrorKind {
  const lower = body.toLowerCase()
  // An account-level stop outranks the status code: the same enforcement
  // arrives as 403 on the chat lane and as HTTP 200 + an in-stream error frame
  // on the credit lane. Anything below would file it as retryable and replay
  // the identical conversation body onto the next accounts.
  for (const marker of LOBSTERAI_SERVICE_STOPPED_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'service-stopped'
  }
  // 账号级风控先于余额/状态码：同一条封禁理由可能同时带积分措辞，先判额度会把
  // 终态降级成「可换号的暂时失败」。
  for (const marker of LOBSTERAI_ACCOUNT_RISK_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'account-risk'
  }

  if (status === HTTP_PAYMENT_REQUIRED) return 'hard-credit'

  for (const marker of LOBSTERAI_HARD_CREDIT_MARKERS) {
    // 英文走小写比较，中文走原文比较（中文无大小写，lower 后仍相等，属冗余保险）。
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'hard-credit'
  }
  for (const marker of LOBSTERAI_SESSION_DEAD_MARKERS) {
    if (body.includes(marker)) return 'session-dead'
  }

  if (status === HTTP_TOO_MANY_REQUESTS) return 'soft-rate'
  if (status === HTTP_NOT_FOUND) return 'not-found'
  if (status >= 500) return 'server'
  if (status >= 400) return 'client'
  return 'none'
}

/**
 * 判定**流内错误帧**（HTTP 200 + SSE `{error:{message}}`）的类别。
 *
 * ## 为什么不能直接复用 {@link classifyLobsteraiError}
 *
 * 该函数的优先级里**状态码排在最前**（402 / 429 / 404 / 4xx / 5xx），
 * 而流内错误的 HTTP 状态是 **200** —— 那些分支全部失效，只剩关键词表可用。
 * 传 200 进去只会得到 `none`（未命中关键词时），而 `none` 意味着
 * **不换号**，正是用户报障的行为。
 *
 * ## 真实缺陷（用户报障）
 *
 * 「lobsterai 一个账号用完出错但是没有从账号切换 …… 账号还有 2 个能用的」。
 * 额度耗尽正是以 **HTTP 200 + 流内错误帧** 表达的，而换号循环整体位于
 * `if (!response.ok)` 之内，流内错误根本走不到换号逻辑。
 *
 * ## 默认值为什么是 `client`（可轮转）而不是 `none`
 *
 * 对齐 Go `handler.go:218-243`：那个 switch 的**每个分支都以 `continue` 结尾**，
 * 含 default 分支，注释明写「轮转下一个账号，不直接返回（防雪崩）」。
 * 流内错误既然是明确的业务失败（该账号此刻没能服务这个请求），
 * 就应当换号再试，而不是把错误原地抛给用户。
 *
 * 因此本函数只做两件事：
 * 1. 命中 hard-credit / session-dead 关键词 → 返回对应类别（用于**记徽章**）；
 * 2. 其余一律 → `client`（可轮转，但**不**记徽章，见
 *    {@link recordsLobsteraiRateLimit}：徽章的含义必须是「这个模型受限」，
 *    而不是「这个账号出过错」）。
 *
 * @param message - 流内错误帧的 message 文本（**原文**，勿先改写）
 */
export function classifyLobsteraiStreamError(message: string): LobsteraiErrorKind {
  // 传 200 表示「状态码不可用」，只让关键词分支参与判定。
  const byKeyword = classifyLobsteraiError(200, message)
  return byKeyword === 'none' ? 'client' : byKeyword
}

/**
 * 该类别是否属于账号级终态：收到这类信号后再敲别的号只会加速扩散。
 *
 * 用于适配器的「不换号、尽快停车」判定；与「凭据过期」不同，这两类都不是
 * 重新登录能解决的，必须在池里留下明确标记，并停止任何自动请求。
 */
export function isLobsteraiAccountTerminal(kind: LobsteraiErrorKind): boolean {
  return kind === 'service-stopped' || kind === 'account-risk'
}

/**
 * 该类别是否应当触发「换下一个账号」（而不是直接把错误抛给用户）。
 *
 * **除成功与账号级终态外的每一类都换号**，严格对齐 Go 的 `handler.go:218-243`：
 * 那个 switch 的**每一个分支都以 `continue` 结尾**（`ErrHardCredit`、
 * `ErrSoftRate`、`ErrSessionDead`、`ErrNotFound`、default 全是），
 * 也就是「任何非 2xx 都轮转到下一个账号」，最多换 `MaxRotate`(3) 次，
 * 全部失败才把 `lastErr` 抛给客户端。注释里写得很直白：
 * default 分支「轮转下一个账号，不直接返回（防雪崩）」。
 *
 * ⚠️ 曾经的实现只对 `hard-credit` / `soft-rate` 换号，并在这段注释里
 * 声称「Go 对这种错误也是不换号（靠 NoteError 累计 3 次）」—— 那是**错的**：
 * `NoteError` 之后紧跟的就是 `continue`，计数只决定「换完之后要不要冷却」，
 * 不决定「要不要换」。少换号会让一个账号的偶发错误直接暴露给用户，
 * 而参考实现靠多账号掩盖它。
 *
 * 与 D2（不照搬自动冷却状态机）不冲突：**轮转**与**冷却**是两件事 ——
 * 前者是「这次请求换个人试试」，后者是「把这个账号标记为不可用一段时间」。
 * 本插件采纳前者（对齐 Go），不用后者（复用已有的 `modelRateLimits`）。
 */
export function shouldRotateLobsteraiAccount(kind: LobsteraiErrorKind): boolean {
  // 账号级终态（`service-stopped` / `account-risk`）绝不能换号：下一个账号会
  // 收到同一段对话正文，而上游若盯的是客户端身份或行为模式，重放就是把一个
  // 被处置的账号扩散成好几个。
  return kind !== 'none' && !isLobsteraiAccountTerminal(kind)
}

/**
 * 该类别的失败是否应**记为该模型的限流标记**（让 UI 亮出「限额重置」徽章）。
 *
 * 只覆盖 Go 里真正调用 `Cooldown(...)` 的三类（`handler.go:221-237`）：
 * - `hard-credit` → `CoolHard`（12h）
 * - `soft-rate` → `CoolSoft`（60s）
 * - `not-found` → `CoolSoft`（60s）
 *
 * `session-dead` 与 default（server/client）在 Go 里分别走 `Disable` 与
 * `NoteError`，**都不写冷却时间**。本插件没有这两套机制（见 D2），
 * 因此它们只轮转、不留徽章 —— 否则一个 400 请求错误会被显示成
 * 「该模型限流 1 小时」，那是虚假信息。徽章的含义必须是
 * 「这个模型受限」，而不是「这个账号出过错」。
 */
export function recordsLobsteraiRateLimit(kind: LobsteraiErrorKind): boolean {
  // 账号级终态会被 parkStoppedAccount 以 `enabled:false` 永久移出选号，
  // 再写限流徽章毫无意义（且会把「封号」伪装成「稍后恢复」）。
  return !isLobsteraiAccountTerminal(kind)
    && (kind === 'hard-credit' || kind === 'soft-rate' || kind === 'not-found')
}

/**
 * 该类别是否属于**终态**（重试无意义，只能重新登录）。
 *
 * 用途：`LobsteraiAuth.refresh()` 据此抛 `RefreshTokenExpiredError`，
 * 让 `RefreshScheduler` 停止续期并提示重新登录；其余错误走可重试路径。
 * 这是相对 Go 版的一处改进 —— Go 只判「响应里有没有 accessToken」，
 * 把网络抖动也当成了终态。
 */
export function isLobsteraiTerminalError(kind: LobsteraiErrorKind): boolean {
  // 账号级终态也不能再走「刷新后重试」：accounts are parked, not re-login recoverable.
  return kind === 'session-dead' || isLobsteraiAccountTerminal(kind)
}

/**
 * Did upstream say it will not serve **this account** any more?
 *
 * Distinct from {@link isLobsteraiTerminalError}: a dead session is recovered
 * by logging in again, an account stop is not recovered by anything this app
 * can do. The adapter uses this to park the account instead of re-trying it.
 */
export function isLobsteraiServiceStopped(kind: LobsteraiErrorKind): boolean {
  return kind === 'service-stopped'
}
