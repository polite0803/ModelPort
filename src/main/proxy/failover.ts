/**
 * 换家（failover）的共享纯函数：工具数超限识别 + 流首事件等待。
 *
 * 单独成模块的原因与 `retryPolicy.ts` 同：forwarder.ts 背着 electron 侧的
 * store / 渠道管理器，node --test 拉不动；这两个判据是 auto 换家语义的核心，
 * 必须能被真实单测钉住，不能只靠源码文本断言。
 */
import type { Readable } from 'stream'
import type { AutoAttemptFailure } from '../../shared/types'
import { DEFAULT_FIRST_EVENT_TIMEOUT_MS } from './retryPolicy.ts'
import { extractStreamErrorFrame, type StreamErrorFrame } from './stream.ts'

/**
 * 工具数量超限类 400 的识别。
 *
 * ## 为什么这类 400 要允许「换下一家」（用户报障 2026-10-30）
 *
 * harness（内置工具 + MCP）一发就是上百个工具，部分上游网关（cline 背后的
 * Vercel AI Gateway）硬性限制 `tools ≤ 128`，直接 400：
 * `Invalid value for 'tools': maximum number of items is 128.`
 *
 * 这是**渠道能力不匹配**，不是客户端请求写错：同样的请求换一家没有该限制的
 * 渠道就能成。auto 候选逐个尝试本来就该跳过装不下的渠道，否则整个 auto
 * 会话被钉死在第一个撞上限的渠道上。
 *
 * ⚠️ 识别口径必须**窄**：要求文案同时出现 tools 语境与数量超限短语，避免把
 * 无关 400 误判成可换家。
 */
export function isToolOverflowError(message: string | undefined): boolean {
  if (!message) return false
  return /tools/i.test(message)
    && (/maximum number of items/i.test(message) || /too many (tools|items)/i.test(message))
}

/**
 * 「这次的请求装不进这一家的上下文窗口」类 400 的识别（2026-11-03 排查 Codex
 * 长会话时确认的缺口）。
 *
 * ## 为什么这类 400 也必须「换下一家」
 *
 * 长上下文请求撞上的 400 说的是**这一家的窗口**，不是客户端写错了什么：
 * OpenAI 侧 `This model's maximum context length is 8192 tokens ...`（code
 * `context_length_exceeded`），Anthropic 侧 `prompt is too long: 1000000 tokens >
 * 200000 maximum`，各家自研网关侧 `上下文长度超限`。同一份请求发给窗口更大的
 * 候选就能成。
 *
 * 原先 400 一律终止（AGENTS.md 的换家状态口径），所以第一个候选装不下时，
 * `auto` 整场失败，客户端读到「这个路由不可用」，而真正的事实是「这一家装不下,
 * 池里还有装得下的」。这与工具数超限、目录里没有这个模型是同一类：**这一家
 * 供不了这次请求，账号本身健康**，所以不记冷却、不计账号失败，换下一家。
 *
 * 与 new-api 的差别：它把 `context_length_exceeded` 归进 perf 的
 * `OutcomeIgnored`（`pkg/perf_metrics/outcome.go:119`，明确不影响重试/禁用），
 * 也就是分类但不行动；这里要的是行动。
 *
 * ⚠️ 识别口径必须**窄**：只认成串的上下文超限说法，不认单独的 `token` /
 * `too long` —— 正常正文与别的错误里都可能出现这两个词。
 */
const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context_length_exceeded/i,
  /maximum context length/i,
  /context (?:length|window)[^.\n]{0,40}?\b(?:exceed|too long|larger than|over)/i,
  /\bexceeded[^.\n]{0,40}?context (?:length|window)/i,
  /prompt is too long/i,
  /input[^.\n]{0,30}tokens[^.\n]{0,30}exceed/i,
  /上下文(?:长度|窗口)?[^.\n]{0,12}(?:超出|超过|过长|不足)/,
  /(?:超过|超出)(?:了)?(?:该?模型)?(?:的)?(?:上下文|窗口)(?:长度)?/,
  // ModelScope / 阿里系推理服务（用户报障 2026-11-19）：
  // `<400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 258048]`。
  /range of input length should be \[\s*\d+\s*,\s*\d+\s*\]/i,
]

export function isContextOverflowError(message: string | undefined): boolean {
  if (!message) return false
  return CONTEXT_OVERFLOW_PATTERNS.some(pattern => pattern.test(message))
}

/**
 * 上游在 overflow 报文里给出的「合法输入区间上界」。
 *
 * 只有明确写出区间的那一类才有这个数（ModelScope 的
 * `Range of input length should be [1, N]`）。它比目录窗口更可信 —— 目录是转述，
 * 这个数是上游自己对这次请求的判决（2026-11-19：目录 262,144，实际 258,048）。
 * 没写区间的不返回，由调用方回落到模型自己的已知窗口，绝不猜比例。
 */
export function measuredContextLimitFromError(message: string | undefined): number | undefined {
  if (!message) return undefined
  const match = /range of input length should be \[\s*\d+\s*,\s*(\d+)\s*\]/i.exec(message)
  if (match === null) return undefined
  const limit = Number.parseInt(match[1] ?? '', 10)
  return Number.isFinite(limit) && limit > 0 ? limit : undefined
}

/**
 * 「历史 assistant 消息缺 reasoning_content」类 400 的识别（用户报障 2026-10-31）。
 *
 * ## 为什么这类 400 也要允许「换下一家」
 *
 * cline 背后的 Vercel AI Gateway 对部分推理模型（`reflection/beam-free`）强制
 * 校验：多轮对话的**每一条历史 assistant 消息**都必须回传当轮的思考内容，缺任一
 * 即 400：`Missing required parameter: 'messages[6].reasoning_content'. This
 * model needs the reasoning of every earlier assistant message…`。
 *
 * 历史里之所以会缺，是无解的：思考内容由**上一轮响应方**产出，客户端不存
 * （reasoning_content 是 DeepSeek 风格的非标字段，多数客户端不回传）、上一轮由
 * 非推理模型/其它渠道响应、或思考被 max_tokens 截断 —— 任何一种都凑不齐
 * beam-free 要的全套历史。重试同一家只会原样再撞一次，上游自己也只能建议
 * 「consider starting a new session」。
 *
 * 这是**模型特性与客户端历史的不匹配**（与工具数超限同类：换一家没有该要求的
 * 渠道就能成），不是账号故障：不记冷却、不计账号失败，换下一家继续试。
 *
 * ⚠️ 识别口径必须**窄**：要求文案同时出现 `reasoning_content` 字段名与
 * `Missing required parameter` 短语 —— 正常正文不会同时带这两者。DeepSeek 官方
 * 只说「必须回传」，所以第二种句式单独认（同样要求字段名，见函数内注释）。
 */
export function isMissingReasoningHistoryError(message: string | undefined): boolean {
  if (!message) return false
  // 两种上游文案：Vercel AI Gateway 的 `Missing required parameter:
  // 'messages[6].reasoning_content'`，以及 DeepSeek 官方的
  // `The reasoning_content in the thinking mode must be passed back to the API.`
  // （2026-11-07 实测，聚合 deepseek 线）。两句都同时带字段名，口径不变。
  return /reasoning_content/i.test(message)
    && (/missing required parameter/i.test(message) || /must be passed back/i.test(message))
}

/**
 * 「这一家不接受这段历史的工具调用顺序」类 400 的识别（2026-11-12 16:39 现网
 * `codex-deepseek` 路由实测，MiniMax）。
 *
 * 上游原文：`invalid params, tool call result does not follow tool call (2013)`。
 * 它说的是**消息序列里 tool 结果没有紧跟产生它的那条 assistant(tool_calls)**。
 * 根因在入向翻译：Responses 的 `input` 是一次调用一个 item，原先逐 item 各落一条
 * assistant，并行调用就变成 `assistant(A) / assistant(B) / tool(A) / tool(B)`
 * —— A 的结果前面隔着 B。已在 `shared/responsesInbound.ts::pushToolCall` 修成
 * 「同批并进一条 assistant」。
 *
 * 判据保留的意义有两层：① 修不全的其它来路（老客户端自己拼坏了历史）不该让整条
 * 链在第一家就 `fatal`；② 同一账号重发同样形状只会原样再撞一次，这不是账号故障，
 * 不该记冷却/计账号失败。
 *
 * 单模型路径仍按原样把 400 交回客户端：用户点名了这一家，换家等于替他改需求。
 *
 * ⚠️ 识别口径必须**窄**：要求同时出现 `tool call result` 与
 * `does not follow tool call` 两段，正常正文不会这么写。
 */
export function isToolCallOrderingError(message: string | undefined): boolean {
  if (!message) return false
  return /tool\s*call\s*result/i.test(message)
    && /does\s+not\s+follow\s+(?:its\s+)?tool\s*call/i.test(message)
}

/**
 * 「渠道目录里没有这个模型」类 404 的识别（用户报障 2026-11-01，`auto` 命中
 * `opencode/qwen3.8-max` 后整场 404）。
 *
 * ## 为什么这一类也必须「换下一家」
 *
 * 宿主侧的可路由名单来自渠道包的 `model.list`，而它优先取适配器的
 * `listAllModels()` —— **不套身份档**（`opencode-adapter.ts`：只有匿名槽时
 * `listModels` 只放免费模型，全量表里 6 条付费模型照样在 `model.list` 里）。
 * 渠道 worker 的请求前校验读的却是**分档后**的 `listModels`
 * （`src/main/channelPack/worker.ts`），于是宿主把「目录说有、请求时不认」的
 * 模型广告成候选，`auto` 给它打了最高分（窗口大、tools/reasoning 齐全）。
 *
 * 后果原先是致命的而不是可绕的：404 不属于 `isFailoverEligibleStatus`，换家
 * 循环在第一个候选就 `return last`，同池另外 4 家一次都没被试到，客户端把
 * 「这一家供不了」读成「`auto` 不可用」。
 *
 * 判据与工具数超限同类：**这一家供不了这个模型，换一家就能成**，而账号本身
 * 是健康的（请求在生成之前就被自己的进程拒掉，零上游调用、不烧积分）——
 * 所以换下一家继续试，同时不记冷却、不计账号故障。
 *
 * ⚠️ 识别口径必须**窄**：这句文案是渠道 worker 自己抛出的原文
 * （`模型不存在或已停用`），不是上游文本；按普通 404 的语义继续直接失败。
 */
export function isChannelModelUnavailableError(message: string | undefined): boolean {
  if (!message) return false
  return message.includes('模型不存在或已停用')
}

/**
 * 「这一家的上游目录里没有这个模型」类 400 的识别（用户报障 2026-11-03，
 * 192.168.85.131 的 `daily` 路由实测两笔）。
 *
 * ## 为什么这一类必须「换下一家」
 *
 * 与 {@link isChannelModelUnavailableError} 同一性质，但**文案来自上游本身**，
 * 不是渠道 worker 抛的：聚合条目（ModelScope / BazaarLink 这类多厂商网关）的
 * 静态目录是编译期快照，上游下架或改名模型后它不会自己跟着变，于是宿主把
 * 「目录说有、请求时不认」的模型广告成候选并给了高分。真机实测两笔：
 *
 * - `modelscope/Tencent-Hunyuan/Hy3` → `Model id : Tencent-Hunyuan/Hy3 , has no
 *   provider supported`（上游 2026-11-03 的 `/v1/models` 只有 37 个模型，
 *   `Tencent-Hunyuan/*` 一条都没有）；
 * - `bazaarlink/mimo-v2.5-pro` → `Unknown model: mimo-v2.5-pro. This model is
 *   not in our catalog.`（上游已改成 `mimo-v2.6-pro` / `mimo-v2.6-flash`）。
 *
 * 后果原先是致命的而不是可绕的：400 不属于 `isFailoverEligibleStatus`，换家
 * 循环在第一个候选就 `return last`，同池另外 4 家一次都没被试到（真机日志里
 * `auto.failures` 只有一个 `kind: fatal`），客户端把「这一家供不了这个模型」
 * 读成「整条路由不可用」。
 *
 * 判据与工具数超限同类：**这一家供不了这个模型，换一家就能成**，而账号本身
 * 是健康的（请求在生成之前就被拒，零上游调用、不烧积分）—— 所以换下一家继续试，
 * 并且**不计账号故障、不进账号退避**。
 *
 * ⚠️ 两类「冷却」要分清：账号级退避（`accountRuntime`）确实不记，但
 * **(provider, model) 级的目录缺失冷却必须记**（`modelCatalogCooldown`，默认 6h）。
 * 2026-11-12 的现网教训：`codex` 线路 50 笔里 26 笔 503，其中 20 笔的最后一家就是
 * `cline: model not supported` 与 `not available in your region` —— 因为这一类原先
 * 只换家、不留模型级冷却，每一笔新请求都把同一家再撞一遍，白付 0.1–3.5s 往返，
 * 并把候选链拖到 12–16 跳。判据命中即记冷却，到期自动回池，不需要人工干预。
 *
 * ⚠️ 识别口径必须**窄**：只认「目录里没有这个模型」这一个语义，且要求文案里
 * **点名了模型**（否则「你传的参数不对」之类也会命中）。`model not found`
 * 这类**客户端写错名字**的说法不在此列 —— 换家没有意义，客户端点名了一个
 * 不存在的模型，该由客户端自己改。
 */
const UPSTREAM_CATALOG_MISS_PATTERNS: readonly RegExp[] = [
  // ModelScope：`Model id : Tencent-Hunyuan/Hy3 , has no provider supported`
  /has\s+no\s+provider\s+supported/i,
  // ModelScope / 同型聚合平台：账号处罚通知的原文是「频繁调用暂无可用推理服务
  // 的模型」。模型当前没有可用推理服务（或说 no available inference service）
  // 是模型级确定性结论，不是账号健康度：继续换账号/原地重试只会把同一行反复
  // 打给平台并放大风控。口径收窄到明确点出「推理服务不可用」的短语。
  /暂无可用推理服务/,
  /(?:no|not?\s+any)\s+available\s+inference\s+service/i,
  /\binference\s+service\s+(?:is\s+)?unavailable\b/i,
  /\b(?:model|provider)\s+has\s+no\s+available\s+inference\s+service\b/i,
  // BazaarLink：`Unknown model: mimo-v2.5-pro. This model is not in our catalog.`
  /(?:unknown|invalid)\s+model\b/i,
  /\bnot\s+in\s+(?:our|the)\s+catalog\b/i,
  // 2026-11-12 01:18–01:48 现网补的两条（`codex` 线路 26 笔 503 里的 20 笔）：
  // - `cline: model not supported`（×9）—— 这一家的目录里就没有这个模型；
  // - `This model is not available in your region.`（×11，open_router）—— 这一家
  //   对**本账号所在地区**供不了这个模型。
  // 这两句不点名模型，但语义唯一：说的都是「这个模型这一家供不了」。上面「要求点名
  // 模型」的约束是为了挡「你传的参数不对」，这两句没有那种歧义，所以允许例外。
  /\bmodel\s+not\s+supported\b/i,
  /not\s+available\s+in\s+your\s+region/i,
]

export function isUpstreamCatalogMissError(message: string | undefined): boolean {
  if (!message) return false
  return UPSTREAM_CATALOG_MISS_PATTERNS.some(pattern => pattern.test(message))
}

/**
 * 「这一家的凭据已经不能用，要人来处理」类失败的识别
 * （2026-11-01 192.168.85.131 实测：27 笔失败属于这一类）。
 *
 * ## 为什么它必须与普通 502 分开
 *
 * 普通 5xx 走 15s 起的指数退避（`accountRuntime`），意图是「过一会儿再试同一类
 * 故障」。但凭据类故障**不会自己好**：
 * - `qoder: no usable credential; log in first`（登录态过期/被登出）；
 * - `凭据未配置，请先登录`（渠道有占位账号但没有可用凭据）；
 * - `opencode: 没有可用通道`（匿名槽按出口 IP 限，本机这一档已耗尽）。
 *
 * 短退避的实际后果是每一笔新请求都再撞一遍，而每一遍都要先付一次完整加密
 * prefill + 排队等待 —— 实测这三条各自的等待是 214s / 244s / 245s，`auto` 更被
 * 一笔拖到 **525s**。所以：换下一家照做（502 本来就 eligible），但冷却按
 * 「需要人工介入」那一档给（`accountRuntime.recordCredentialFailure`），宿主层
 * 也不再重试第二次。
 *
 * ⚠️ 识别口径必须**窄**：三条都是渠道包/适配器抛出的原文短语
 * （`account-pool.ts` / `opencode-adapter.ts` / 各家 `*-adapter.ts` 的
 * `MISSING_CREDENTIAL`），正常正文不会出现「no usable credential」「凭据未配置」
 * 「没有可用通道」这类字样。
 */
export function isChannelCredentialFailure(message: string | undefined): boolean {
  if (!message) return false
  return /no usable credential/i.test(message)
    || message.includes('凭据未配置')
    || message.includes('没有可用通道')
}

/**
 * 「这一家不接受强制 tool_choice」类 400 的识别（2026-11-01 实测 3 笔，`att=1`
 * 直接整场失败）。
 *
 * `tool_choice: "required"`（或指名某个函数）撞上只支持 `auto`/`none` 的网关
 * （Cline 背后的 Vercel AI Gateway、MiniMax 的 `MiniMax-M3.1-Flash`）会得到
 * `only tool_choice auto and none are supported`。这与工具数超限同类：**换一个
 * 候选就能成**，而请求在生成之前就被拒，账号健康、不烧积分 —— 所以按 capability
 * 类换下一家，不记冷却、不计账号失败。
 *
 * 单模型路径**保持原样直接 400**：用户点名了这一家，换成别家等于替他改需求。
 *
 * ⚠️ 识别口径必须**窄**：要求文案同时出现 `tool_choice` 与「只支持 auto/none」
 * 短语，正常正文不会同时带这两者。
 */
export function isForcedToolChoiceUnsupported(message: string | undefined): boolean {
  if (!message) return false
  return /tool_choice/i.test(message)
    && /only\s+.{0,40}auto\s+and\s+none\s+are\s+supported/i.test(message)
}

/**
 * 「这一家不接受 `reasoning_effort`」类 400 的识别（2026-11-03 实测：`daily` 路由把
 * WorkBuddy 的请求派给 OVH 的 `Meta-Llama-3_3-70B-Instruct`，上游回
 * `feature 'reasoning_effort for this model' is not currently supported`，`att=1`
 * 整轮终止）。
 *
 * 与强制 `tool_choice`、工具数超限同一类：**换一个候选就能成**，请求死在生成之前，
 * 账号健康。而这类模型常常**没有推理标注**（OVH 那条就是 `reasoning:'unknown'`），
 * 所以路由侧的硬筛拦不住它 —— 只有认这条文案才能把整轮救回来。
 *
 * ⚠️ 识别口径必须**窄**：要求文案同时出现 `reasoning_effort` 与「不支持」短语。
 * 单模型路径仍按原样把 400 交回客户端：用户点名了这一家，换家等于替他改需求。
 */
export function isReasoningEffortUnsupportedError(message: string | undefined): boolean {
  if (!message) return false
  return /reasoning[_ ]effort/i.test(message)
    && /(not\s+currently\s+supported|not\s+supported|unsupported|does\s+not\s+support)/i.test(message)
}

/**
 * 「这一家要求一个我们没发的会话亲和头」类 400 的识别（2026-11-11 16:51 实测：
 * `codex` 线路按分数首选 `opencode_go/kimi-k3.1-pro`，上游回 400
 * `Request is missing x-opencode-session and cannot be routed efficiently`，
 * `att=1`、`outcome: fatal`，其后 9 个候选一个没试，整轮打死）。
 *
 * 与强制 `tool_choice`、`reasoning_effort`、工具数超限同一类：**说的是这一家的
 * 接入契约，不是客户端写错了什么**。请求死在生成之前，账号健康、不烧积分，换一个
 * 候选就能成。
 *
 * ⚠️ 本判据只救「整轮被打死」，**不让 `opencode_go` 变得可用**：聚合这一路
 * （`forwarder.ts::buildHeaders`）拿不到会话键，所以那个头至今没人发。要让它成为
 * 真候选，得把会话键从路由侧穿到 `buildHeaders`，并按 `channelPack` 里
 * `vendor/channel-pack/src/opencode.ts` 的既有口径成组发出
 * （`x-opencode-session` / `x-opencode-session-id` / `x-session-affinity` /
 * `x-session-id` 同值 + `x-opencode-project` + `x-opencode-client`，且**不能发
 * `x-opencode-request`**，那是 v1 专用头，v2 收到即 403）。
 *
 * 单模型路径仍按原样把 400 交回客户端：用户点名了这一家，换家等于替他改需求。
 *
 * ⚠️ 识别口径必须**窄**：要么点名 `x-opencode-session` 这个头，要么同时出现
 * `session` 与「cannot be routed efficiently」这句 —— 客户端自己漏传会话参数
 * 的正常报错不会带这句上游文案。
 */
export function isMissingSessionAffinityError(message: string | undefined): boolean {
  if (!message) return false
  return /missing\s*['"`]?x-opencode-session/i.test(message)
    || (/session/i.test(message) && /cannot be routed efficiently/i.test(message))
}

/**
 * 「这一家的账号欠费/停用」类 400 的识别（2026-11-12 05:24 实测：`codex` 线路命中
 * `bailian/qwen3.7-max-2026-05-17`，上游回 400 `Arrearage`
 * 「Access denied, please make sure your account is in good standing…#overdue-payment」，
 * `kind: fatal` —— 一家欠费把整条链打死，后面所有候选一个没试）。
 *
 * 与窗口装不下、`reasoning_effort` 不支持同一类：**说的是这个账号的账务状态，
 * 不是客户端写错了什么**。请求在生成之前就被拒，换一个候选就能成。
 *
 * ⚠️ 这里只放行「换家」，**不**给账号记失败：400 在
 * `shouldCountAccountFailure` 里一律不记账号（客户端写坏的 400 不该连坐账号），
 * 而这条判据走的正是那条通道。后果是欠费的候选下一轮仍可能被选中、再白撞一次
 * 1.3 秒。要彻底不撞，得让账号在欠费信号上被停用 —— 那是写盘的账号动作，
 * 与 `vendor/channel-pack/src/account-stop.ts` 的「上游明说不服务」同级，
 * 属于另一个决定，这里不擅自扩。
 *
 * ⚠️ 识别口径必须**窄**：只认欠费/账务状态的明确措辞，不认泛化的
 * `access denied`（那是权限类 403 的常见说法，403 本来就会换家）。
 */
export function isAccountArrearsError(message: string | undefined): boolean {
  if (!message) return false
  return /arrearage/i.test(message)
    || /overdue[-\s]payment/i.test(message)
    || /account is in good standing/i.test(message)
    || /欠费/.test(message)
}

/**
 * 「这个账号所在的隐私区域拿不到这个模型」类 400 的识别（2026-11-19 实测：
 * `opencode_go/deepseek-v4.1-flash` 回 400
 * 「This OpenCode Go model is hosted outside Europe and the United States.
 *   Select Global at https://opencode.ai/console/org_…/settings/privacy#regions to use it.」）。
 *
 * 区域是**账号（组织）级设置**，与请求体无关：这一家供不了，同池的另一个账号
 * （自己的组织设了 Global）就能成。原先它落进「池语义的裸 400」，计入
 * `MAX_REJECTED_REQUEST_SWITCHES = 2` —— 多账号池里有两把 key 的区域没设对，
 * 第三个账号就永远轮不到。现在与欠费/会话亲和头同一类：换候选、不占换家额度、
 * 不给账号记冷却或故障。
 *
 * ⚠️ 识别口径必须**窄**：只认「hosted outside … Europe … United States」这句
 * 上游文案（两个地名都必须在），不认泛化的 region/地区措辞 —— 403 地区拦截
 * 本来就按状态码换家，把 400 也放宽会误伤客户端自己写坏的请求。
 */
export function isRegionRestrictedModelError(message: string | undefined): boolean {
  if (!message) return false
  return /hosted outside\b[^.]{0,60}\bEurope\b[^.]{0,60}\bUnited States\b/i.test(message)
    || /hosted outside\b[^.]{0,60}\bUnited States\b[^.]{0,60}\bEurope\b/i.test(message)
}

/**
 * 整条链的结局是否属于「等一会再走一遍就可能成」。
 *
 * 命中范围刻意**窄**：
 * - 上游限流 429 / 额度 402；
 * - 本地 AIMD 准入拒绝（`localAdmissionRejected`，那是自家并发满了，等就对了）；
 * - 渠道包明说的排队 / 均在限流中 / 频率超限（`isRecoverableChannelFailure`）。
 *
 * ⚠️ **不**包含欠费与未订阅（`isAccountArrearsError`、OpenCode Go 无订阅）：
 * 那些不会在 15 秒内自己变好，等一轮只是白占客户端的时间。它们该走的是
 * 换下一家（已接进 `capabilityMismatch`）与账号级停用，不是恢复等待。
 */
export function isRecoverableChainExhaustion(input: {
  status?: number
  error?: string
  localAdmissionRejected?: boolean
}): boolean {
  if (input.localAdmissionRejected === true) return true
  // 「等一轮就会好」的前提是这条拒绝会自己解开。永久性拒付（没订阅/没钱/额度窗
  // 已尽）不在这个前提里：等 5 秒再走一遍只会把同一句拒绝再付一次。
  if (permanentRefusalCooldownMs({ status: input.status, message: input.error }) !== undefined) return false
  if (input.status === 429 || input.status === 402) return true
  if (isAccountArrearsError(input.error)) return false
  return isRecoverableChannelFailure(input.error)
}

/**
 * 「这一家/这个账号在可预见的时间里拿不到额度」的冷却时长（2026-11-13 第 2 条）。
 *
 * 现网读数（11-12 20:11 → 11-13 00:21 的 223 行 + 8 笔 curl 直探）：四类终止性
 * 拒绝都只有 15 秒账号冷却 —— opencode `free_usage_limit`、cline 402「等待不会恢复」、
 * qodercn 403「需要升级」、workbuddy 400 风控。15 秒的真实后果是每一笔新请求都
 * 再把同一家撞一遍，付一次完整 prefill 与排队等待，用户读到的就是「路由又慢又
 * 莫名失败」。这里按**恢复代价**分两档，而不是按状态码：
 *
 * - **6 小时**：要人动手的（订阅/升级/充值/欠费）。6h 与 `modelCatalogCooldown`
 *   同一档：用户处理完（登录、充值、改配置）会走 `clearAccountCooldown`，不会真等满。
 * - **1 小时**：额度窗自己会复位（免费额度/日限/整池受限）。比窗口短没关系 ——
 *   到期再撞一次只付一笔，比每 15 秒撞一次便宜得多。
 *
 * ⚠️ 识别必须**窄**，且**不认裸 429**：`rate limit` / `太频繁` / 本地并发闸门都不
 * 在此列（那正是 `aggregateQuotaExhaustion` 头部第 1 条纪律）。`for your
 * subscription tier` 这类「限流发生在订阅档里」的措辞也不命中 —— 它是限流，不是
 * 没有订阅。
 *
 * 上游给了 `Retry-After` 时由调用方取更晚者（`recordFailure` 内部 max）：上游说的
 * 解禁时刻比自家估计的更权威。
 */
export function permanentRefusalCooldownMs(input: {
  status?: number
  message?: string
}): number | undefined {
  // 402 是协议层面的「要钱」，不必等文案
  if (input.status === 402) return PERMANENT_REFUSAL_COOLDOWN_MS
  const text = input.message ?? ''
  if (text.length === 0) return undefined
  if (PAYMENT_REQUIRED_PATTERN.test(text)) return PERMANENT_REFUSAL_COOLDOWN_MS
  if (SUBSCRIPTION_REQUIRED_PATTERN.test(text)) return PERMANENT_REFUSAL_COOLDOWN_MS
  if (QUOTA_WINDOW_EXHAUSTED_PATTERN.test(text)) return QUOTA_WINDOW_COOLDOWN_MS
  return undefined
}

/** 要人动手的那一档：6 小时（与目录缺失冷却同级）。 */
export const PERMANENT_REFUSAL_COOLDOWN_MS = 6 * 60 * 60 * 1000
/** 会自己复位的那一档：1 小时。 */
export const QUOTA_WINDOW_COOLDOWN_MS = 60 * 60 * 1000

/**
 * 上游「模型服务当前繁忙，请稍候」这类**瞬时拥挤**的固定冷却：15 秒。
 *
 * 与账号/模型限流的 60s→120s→…→600s 指数退避刻意分开：
 * - 限流是「这个账号/这个模型被配额闸住了」，指数退避让后续请求别再撞；
 * - 拥挤是**模型侧容量**信号，换号无益，且上游通常几十秒到几分钟内自行恢复。
 *   若套用指数退避，一次持续两三分钟的繁忙会把冷却翻到 4–10 分钟：此后即使
 *   上游早已恢复，钉住该模型的路由仍只会立刻回 `model_temporarily_unavailable`
 *   （「cooling down … retry in 120s」），用户体感就是「这个模型长期不可用」。
 *
 * 固定 15 秒仍能挡住冷却期内的重复派发（钉死路由直接短路，不派发上游），
 * 到期后放一笔真请求探测；恢复后第一次成功即由 `recordSuccess` 清除。
 */
export const MODEL_BUSY_COOLDOWN_MS = 15_000

/** 「模型服务当前繁忙」的窄判据：只认原文，不碰裸 429 与普通限流措辞。 */
const UPSTREAM_MODEL_BUSY_PATTERN = /模型服务当前繁忙|模型服务繁忙|模型繁忙[，,]\s*请稍候/i

export function isUpstreamModelBusyFailure(message: string | undefined): boolean {
  return message !== undefined && UPSTREAM_MODEL_BUSY_PATTERN.test(message)
}

/**
 * 429 + 模型服务繁忙原文 ⇒ 固定短冷却（上游若明写更晚的 Retry-After 取更晚者）。
 * 不是这一类返回 `undefined`，交给既有指数退避。
 */
export function modelBusyCooldownMs(input: {
  status?: number
  message?: string
  retryAfterMs?: number
}): number | undefined {
  if (input.status !== 429) return undefined
  if (!isUpstreamModelBusyFailure(input.message)) return undefined
  return Math.max(MODEL_BUSY_COOLDOWN_MS, input.retryAfterMs ?? 0)
}

const PAYMENT_REQUIRED_PATTERN =
  /payment required|insufficient (?:credit|credits|funds|balance)|no (?:available )?balance|余额不足|余额为 ?0|等待不会恢复|欠费|arrearage|overdue[-\s]?payment/i

const SUBSCRIPTION_REQUIRED_PATTERN =
  /subscription (?:is )?required|requires? (?:an? )?(?:active |paid )?subscription|no active subscription|not subscribed|subscription (?:expired|inactive)|订阅(?:已)?(?:过期|失效|到期)|需要订阅|请先订阅|升级(?:到|至)?(?:付费|专业|Pro)/i

const QUOTA_WINDOW_EXHAUSTED_PATTERN =
  /free[ _-]?usage[ _-]?limit|daily (?:limit|quota|count) (?:exceeded|reached)|billing daily count exceeded|exceeded your current quota|quota (?:exceeded|exhausted|reached)|usage limit (?:reached|exceeded)|(?:\d+[ -]?hour|hourly|daily|weekly|monthly) usage quota|所有通道.*均受限|所有账号均受限|账号池中的账号当前均不可用|(?:今日|当日).*额度.*(?:已用完|已用尽|耗尽)|限速模式/i

/**
 * 上游明写的额度窗复位时刻，返回距现在还有多少毫秒。
 *
 * 1 小时档是「不知道窗口多长」时的估计。上游把解禁时刻写出来时它比估计权威：
 * 不解析它的后果是冷却按 60s→10min 指数到期，每次到期放一笔真请求去撞同一堵墙、
 * 再把冷却翻倍（2026-11-15 现网：20 分钟 45 笔 `model_temporarily_unavailable`，
 * 而真实解禁在约 2 小时后）。
 *
 * 必须带显式时区：数字偏移（`+08:00`）或 `UTC`/`GMT` 字面量。`CST` 这类歧义缩写
 * 与无时区的写法都不认，不猜，退回档位估计。年份数字上游没写时按 `now` 所在年
 * 补齐——跨年错位（12 月报 12-08 而补出当年）会被 31 天上限判成超界丢弃，
 * 宁可退估计也不报假时刻。月窗最长 31 天，更远的「复位时刻」按坏数据丢弃。
 *
 * 已核实的两种上游写法（现网）：
 * - `reset at 2026-11-17T09:59:23+08:00`（WorkBuddy 免费额度）
 * - `reset at 12-08 16:00:00 UTC`（火山/百炼 Token Plan 月窗，无年份）
 */
export function quotaWindowResetMs(
  message: string | undefined,
  now: number = Date.now(),
): number | undefined {
  if (!message) return undefined
  const matched = QUOTA_RESET_AT_PATTERN.exec(message)
  if (!matched) return undefined
  // 时区必须显式：数字偏移或 UTC/GMT 字面量，其余（缺失、CST 类缩写）不猜。
  const tz = matched[5] ?? ''
  // 数字偏移统一成 ±HH:MM；UTC/GMT 字面量已是标准形状，直接用。
  const offset = /^(?:UTC|GMT)$/i.test(tz)
    ? '+00:00'
    : /^[+-]/.test(tz)
      ? tz.replace(':', '')
      : undefined
  if (offset === undefined) return undefined
  const norm = offset.length === 5 ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset
  // 无年份的写法按现在所在年补齐；跨年错位由 31 天上限丢弃（见函数注释）。
  const year = matched[1] ?? String(new Date(now).getUTCFullYear())
  const at = Date.parse(`${year}-${matched[2]}-${matched[3]}T${matched[4]}${norm}`)
  if (!Number.isFinite(at)) return undefined
  const delta = at - now
  if (delta <= 0 || delta > QUOTA_RESET_MAX_MS) return undefined
  return delta
}

const QUOTA_RESET_MAX_MS = 31 * 24 * 60 * 60 * 1000

const QUOTA_RESET_AT_PATTERN =
  /reset at (?:(\d{4})-)?(\d{2})-(\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2}:?\d{2}|UTC|GMT)\b/i

/**
 * 中文额度窗文案（2026-12-15 现网 qwenwork 原文）：
 * 「今日文本额度已用完，当前处于限速模式：每 5 分钟可请求 1 次，请于 21:27:06 后重试」。
 * 判据必须组合命中「额度用完/限速」与「后重试」两件事，裸 429 / rate limit
 * 仍然是分钟级限流，不升级成额度窗耗尽。
 */
function isChannelQuotaWindowMessage(message: string): boolean {
  if (/(?:今日|当日).*额度.*(?:已用完|已用尽|耗尽)/.test(message)) return true
  return /限速模式/.test(message)
    && /请于\s*\d{1,2}:\d{2}:\d{2}\s*后重试/.test(message)
}

/**
 * 哪些状态码值得**换下一家**。
 *
 * 对齐 new-api 的 `AutomaticRetryStatusCodeRanges`（`1xx/3xx/401-407/409-499/
 * 500-503/505-523/525-599` 可重试；`400/408/504/524` 例外），但保留本仓的
 * 「换一家」语义：
 *
 * - **400 不换**：通常是请求本身写错；能力不匹配类 400（工具超限、历史缺
 *   reasoning、强制 tool_choice）由调用方在状态码判定之前单独放行。
 * - **401/403/404/409-499 换**：这些错误在不同账号/渠道之间确实不同
 *   （凭据失效、权限/地区限制、目录漂移、冲突/限流）。旧口径只在 429/5xx
 *   换家，多账号池在第一个 401/403/404 上就整条链终止 —— 这是「错误太多」
 *   最直接的一类来源。
 * - **408/504/524 换，但不重试同一目标**：超时类故障重打同一家只会再赔一次
 *   等待；换一家才有意义（见 {@link isSameTargetRetryableStatus}）。
 * - 无状态码（网络错误、DNS、连接重置）继续换。
 */
export function isFailoverEligibleStatus(status?: number): boolean {
  if (status === undefined) return true
  if (status === 400) return false
  if (status === 408) return true
  if (status >= 401 && status <= 407) return true
  if (status >= 409 && status <= 499) return true
  return status >= 500 && status <= 599
}

/**
 * 同一个目标是否值得**原地重试**（不换家）。
 *
 * 与 {@link isFailoverEligibleStatus} 分开的原因：4xx 换家有意义（另一家的
 * 凭据/目录不同），但原地重试同一条请求没有意义；408/504/524 则是「换家有用、
 * 原地重试只会再等一遍」。`undefined`（网络错误）原地重试一次仍可能自愈。
 */
export function isSameTargetRetryableStatus(status?: number): boolean {
  if (status === undefined) return true
  if (status === 408 || status === 504 || status === 524) return false
  return status >= 500 && status <= 599
}

/**
 * 网关自己产出的两个机读错误码，`errorDetails.code` 上生效（不是上游给的）。
 *
 * 有了码，三类消费点才不用猜中文散文：`attempts[]`/请求行的 `errorCode`、
 * 客户端的错误体、以及「静默通道」快速失败的同源判定。
 */
/** 渠道在首块前零字节超时（30–44s 没开口）。 */
export const FIRST_BLOCK_TIMEOUT_CODE = 'first_block_timeout'
/** 静默通道快速失败：本轮根本没发出去（尚未探测过的那一档）。 */
export const SILENT_CHANNEL_SKIP_CODE = 'first_block_silent_skip'

/**
 * 渠道包的机读码里，**同一目标再发一次一定原样再被拒**的那一批。
 *
 * 这些码描述的是「这笔请求按现在这个样子不能服务」或「这个凭据不能用」，
 * 与排队/拥塞无关：`isSameTargetRetryableStatus` 只看状态码，所以包把它们
 * 兜成 502 之后，宿主会白打第二发（comate 2026-11-13：`INVALID_REQUEST`
 * 每笔多打一次，每次都重新建会话/任务）。重试仍然是「换一家」的合法动作，
 * 所以只停原地重试，不改状态码、不改换家判定。
 *
 * ⚠️ 只认渠道包自己的大写码。聚合/自定义上游的业务码（`invalid_request_error`
 * 等）不在此列：那一路的 4xx 本来就不会在原地重试。
 */
const DETERMINISTIC_CHANNEL_REJECTION_CODES = new Set([
  'INVALID_REQUEST',
  'UNSUPPORTED_CONTENT',
  'MISSING_CREDENTIAL',
  'AUTH',
])

export function isDeterministicChannelRejection(
  code: string | number | null | undefined,
): boolean {
  return typeof code === 'string' && DETERMINISTIC_CHANNEL_REJECTION_CODES.has(code)
}

/**
 * 这次失败是否该记到**账号**头上。
 *
 * 旧实现（`chat.ts`）对任何 `>=400` 都 `markAccountFailed`：客户端自己写错一个
 * 400、点名一个不存在的 404，都会把健康账号打进失败池，后续请求被无理由绕开。
 * 只有「换账号可能解决」的故障才记账：401/403（凭据/权限）、408/429（超时/限流）、
 * 5xx、网络错误；400/404/409-499 的其余状态与 422 不记。
 */
export function isAccountFaultStatus(status?: number): boolean {
  if (status === undefined) return true
  return status === 401
    || status === 403
    || status === 408
    || status === 429
    || (status >= 500 && status <= 599)
}

/** 账号本身有故障：状态码属于上一条，或文案命中「要人处理」的凭据/风控类。 */
export function isAccountFault(status: number | undefined, message: string | undefined): boolean {
  return isAccountFaultStatus(status) || isChannelHumanRequiredFailure(message)
}

/**
 * 同一供应商换 Key 是否可能有用。
 *
 * 只有账号级故障（凭据/权限/超时/限流/402 余额不足/5xx/网络），或错误文案明确
 * 是欠费类 400 时才轮换 Key —— 额度/欠费是按 Key 计的，同一家另一把充值过的
 * Key 就能服务。404 是模型目录问题，同一供应商的其它 Key 看到的目录通常一样，
 * 轮换只是白打；这类交给跨供应商的换家循环。
 */
export function isSameProviderRotationStatus(status?: number, errorMessage?: string): boolean {
  return isAccountFaultStatus(status) || status === 402 || isAccountArrearsError(errorMessage)
}

/**
 * 聚合条目（keyless 公共池）返回的 400，且错误体为空或只有 `Unknown error`：
 * 这是**这一家**拒绝，不是请求本身写错（OVH 2026-11-02 实测：同一路由里
 * OpenCode 404 后命中 OVH 400 Unknown error，链在第二家直接终止）。
 *
 * ⚠️ 只对 `type === 'aggregate'` 生效：账号渠道/custom 的 400 仍按普通 4xx
 * 直接失败 —— 那两类通常是请求本身有问题，或用户点名了那一家。
 */
export function isOpaqueAggregateBadRequest(
  status: number | undefined,
  message: string | undefined,
  providerType: string | undefined,
): boolean {
  if (status !== 400 || providerType !== 'aggregate') return false
  const text = (message ?? '').trim()
  return text === '' || /^unknown error$/i.test(text)
}

/** 自动路由候选耗尽时的收口形状（chat / completions 路由直接拿去回客户端）。 */
export interface AutoExhaustedResponse {
  status: 503
  type: 'service_unavailable_error'
  code: 'no_available_model'
  message: string
  /** 回给客户端的 `Retry-After` 秒数（候选侧耗尽是暂时状态，必须给等待时长而不是让它判死）。 */
  retryAfterSeconds: number
}

/**
 * 上游没给解禁时刻时的默认 `Retry-After`。
 *
 * 取余额门控的确定性缓存 TTL（`vendor/channel-pack/src/account-balance-gate.ts` 的 60 秒）：
 * 被这道门跳过的账号最快也要下一个 60 秒窗口才会重新判定，所以「60 秒后再试」不是拍的数。
 */
export const AUTO_EXHAUSTED_RETRY_AFTER_SECONDS = 60

/**
 * 回给客户端的 `Retry-After` 上限（秒）。
 *
 * 账号冷却可以很长，而且必须长：上游写明 `weekly usage quota` 的复位时刻时，
 * `markAccountCooldown` 会把 4.65 天原样记进 `coolingUntil` —— 那是**账号事实**，
 * 改成小数只会让网关反复拿真请求去撞同一堵墙。但 `Retry-After` 是**请求级**语义：
 * 「过多久回来再试一次」。客户端会照章睡满，2026-11-18 Codex 实测
 * `retrying sampling request (1/5 in 401893.998s)` —— 五次重试预算全花在等待上，
 * 这一轮等于被一句「此刻没有候选可派」判死。
 *
 * 上限取 5 分钟：与静默通道跳过窗口的上界（`accountRuntime.ts::SILENT_MAX_MS`）
 * 同一个量级 —— 网关在最坏情况下也只期望客户端等这么久。到期后客户端回来，网关
 * 重新决策一次；被钉住的候选仍在冷却时在选号阶段就剔掉，不产生任何上游调用。
 *
 * **内部冷却不经过这里**：`markAccountCooldown` 的 `retryAfterMs` 仍按上游事实走。
 */
export const CLIENT_RETRY_AFTER_CAP_SECONDS = 5 * 60

/** 把对外的等待秒数收进 {@link CLIENT_RETRY_AFTER_CAP_SECONDS}。非有限值按上限处理。 */
export function capClientRetryAfterSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return CLIENT_RETRY_AFTER_CAP_SECONDS
  return Math.min(CLIENT_RETRY_AFTER_CAP_SECONDS, Math.max(1, Math.ceil(seconds)))
}

/**
 * `Retry-After` 头值的封顶。读不懂的写法原样保留 —— 宁可让客户端按上游字面量走，
 * 也不要拿一个猜测值顶掉它。
 */
export function capRetryAfterHeader(value: string): string {
  const seconds = parseRetryAfterSeconds(value)
  if (seconds === undefined) return value
  const capped = capClientRetryAfterSeconds(seconds)
  return capped === seconds ? value : String(capped)
}

/** `Retry-After` 可以是秒数也可以是 HTTP 日期；两种都归一成秒数，读不懂就当没给。 */
export function parseRetryAfterSeconds(
  value: string | number | undefined,
): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds)
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, Math.round((at - Date.now()) / 1000))
}

/**
 * 自动路由的**候选侧**失败耗尽整条链时，不能把最后一家的状态码原样抛给客户端。
 *
 * ## 为什么判据是「试过多家 + 失败不是客户端造成的」
 *
 * - **第一家就失败**：那是上游对这条请求的真回答（模型不存在、客户端写坏的 400、
 *   这一家自己的 429），原样透传才准确，收口会把责任推给代理。
 * - **多家都失败**：客户端要的是「这一路此刻没有可服务候选」，而不是某一家渠道的
 *   错误文案。2026-11-11 的真实事故：链在第 3 家收手，最后一笔是渠道包的池空门控，
 *   被透传成 `429 insufficient_quota`，Codex 把它读成自己的订阅额度到顶
 *   （`codexErrorInfo: usageLimitExceeded`）⇒ 界面显示「你已达到使用上限」并终止这一轮，
 *   而当时池里 75 个候选大多还活着。429 在客户端是**终止**语义，503 才是**等一会再来**。
 * - **400 / 422 永不收口**：请求形状是客户端的问题，伪装成可重试会让它反复撞同一堵墙。
 *   工具数超限、`tool_choice` 不支持这类「带 400 形状但换家能成」的失败，在换家阶段
 *   就已经按可恢复类继续走了，走不到这里。
 *
 * ⚠️ 只在**确实试过多家**（`attempts > 1`）时收口 —— 普通上游 404 在第一家就是 fatal
 * （「客户端写了个不存在的模型」），见 `tests/routes/proxy-routes-catalog-404.test.ts` 的窄判据。
 */
export function autoExhaustedResponse(
  status: number | undefined,
  routeName: string,
  lastError: string | undefined,
  attempts: number,
  upstreamRetryAfterSeconds?: number,
  /**
   * 单模型作用域下的服务模型名。给了它就把「候选」写成「这个模型的账号」——
   * 架构 A 的诚实失败要求模型名出现在错误里：用户看到 503 时得知道是哪个模型
   * 现在接不了，而不是「路由坏了」。
   */
  model?: string,
): AutoExhaustedResponse | null {
  if (attempts <= 1) return null
  if (status === 400 || status === 422) return null
  // 若上游明确返回 code: "503"（如 qwenwork 的 Model catalog unavailable），
  // 视同客户端不可控的上游事实，不计入候选耗尽收口，如实透传。
  if (lastError !== undefined && /"code"\s*:\s*"503"/.test(lastError)) return null
  const candidateSide = status === 404
    || isRecoverableChannelFailure(lastError)
    || status === 401
    || status === 403
    || status === 429
    || (status !== undefined && status >= 500)
  if (!candidateSide) return null
  return {
    status: 503,
    type: 'service_unavailable_error',
    code: 'no_available_model',
    message: model === undefined
      ? `Route '${routeName}' exhausted all ${attempts} candidates (last: ${lastError ?? status ?? 'no status'})`
      : `Route '${routeName}' exhausted all ${attempts} accounts of '${model}' (last: ${lastError ?? status ?? 'no status'})`,
    retryAfterSeconds: capClientRetryAfterSeconds(
      upstreamRetryAfterSeconds ?? AUTO_EXHAUSTED_RETRY_AFTER_SECONDS,
    ),
  }
}

/**
 * 可恢复类失败的识别：渠道/模型**暂时不可服务**（排队、当日额度用尽、限流），
 * 但请求本身没问题 —— 换下一家候选往往就能成。
 *
 * ## 为什么它决定换家上限（PLAN-auto-routing-freellmapi P0-1）
 *
 * 换家按错误类分级：
 * - **账号故障类**（5xx / 网络错误）：撞满基础上限（autoRouting.maxAttempts，
 *   默认 3 家）就收手 —— 积分账号每次失败都可能烧钱，5xx 通常意味着系统性问题，
 *   多试只是多烧；
 * - **可恢复类**（本函数命中的排队/额度/限流，外加工具数超限）：请求被上游
 *   在生成**之前**拒绝，几乎不烧积分，且换家命中率真实存在 —— 不受基础上限约束，
 *   由**整条候选链走完**与墙钟预算 {@link AUTO_WALL_CLOCK_BUDGET_MS} 收口。
 *   2026-11-04 起候选链不再在选号阶段裁成「基础上限 + 3 家」，所以这里没有另一个
 *   家数常量了：链有多长，可恢复类就能换多长，最长不超过墙钟。
 *
 * ⚠️ 识别口径必须**窄**（与 {@link isToolOverflowError} 同一纪律）。渠道错误
 * 跨桥时只带 `message`/`status`（bridge.ts 只透传这两个字段，LlmError 的 code
 * 到不了宿主），所以只能按文案匹配 —— 关键词取各家适配器实际抛出的原文：
 * - 排队：`ModelQueuedError` 的 message 是「模型排队中」；排队 JSON 体
 *   （`10605`/`isQueued`）可能原样出现在 message 里；
 * - 额度：qoder 110「Billing daily count exceeded」、buddy「所有账号均受限」、
 *   BazaarLink「requires more credits … can only afford 0」、其余上游的 quota/credits
 *   字样（错误文案里出现 quota/credits 几乎必然是配额问题，正常内容不会进 error 字段）。
 */
/**
 * 「额度用尽」类文案：积分/credits/余额类上游（BazaarLink 的 402 等）。
 *
 * 口径要窄：光看 `credit` 这个词不够（"credit card" 与额度毫无关系），
 * 必须同时出现「不足」语义。所以拆成两支：
 * - `不足词 + credits`：insufficient credits / not enough credits / out of credits /
 *   exhausted credits / requires more credits …
 * - `can only afford N`：BazaarLink 402 的原话（2026-11-03 用户报障）。
 */
const CREDIT_EXHAUSTED_PATTERN = new RegExp(
  [
    '(insufficient|not\\s+(?:have\\s+|has\\s+)?enough|out\\s+of|exhausted|depleted'
      + '|no\\s+more|requires?\\s+more|lack(?:s|ing)?|too\\s+low)'
      + '\\s*[\\w-]*\\s*credits?',
    'credits?\\s+(?:balance\\s+)?(?:is\\s+)?(?:exhausted|depleted|insufficient|empty|zero|too\\s+low)',
    'credit\\s+balance\\s+(?:is\\s+)?(?:too\\s+low|insufficient|exhausted|empty|zero)',
    // 2026-11-12 现网补：**只说 balance、不说 credit** 的两家 ——
    // siliconflow 402 `Sorry, your account balance is insufficient`、
    // ppio 403 `not enough balance`。它们和 credits 用尽是同一件事（账号没钱了），
    // 但文案里没有 `credit` 这个词，前面的三支都盖不住；盖不住就会被当成
    // 「这一家的能力/凭据问题」记进能力轴，并占掉账号故障上限。
    '(?:account\\s+)?balance\\s+(?:is\\s+)?(?:too\\s+low|insufficient|exhausted|empty|zero|depleted)',
    '(?:not\\s+enough|insufficient)\\s+balance',
    'can\\s+only\\s+afford',
  ].join('|'),
  'i',
)

export function isRecoverableChannelFailure(message: string | undefined): boolean {
  if (!message) return false
  return /排队|isQueued|10605/.test(message)
    || /quota/i.test(message)
    || CREDIT_EXHAUSTED_PATTERN.test(message)
    || /billing\s+daily\s+count\s+exceeded/i.test(message)
    || /所有账号均受限/.test(message)
    // 渠道包在**发请求之前**就报「该模型全部启用账号都在限流中」（`index.ts` 的
    // `QUOTA_EXCEEDED`，带 429 + 解禁时刻）。它自己写着「无需重新登录」，所以这是
    // 定时限流而不是人工介入：零上游调用、不烧积分，换下一家就能成。
    // 按普通 502 计入账号故障上限的话，三家限流就把整条链判死，而池里其余候选
    // 其实都活着（2026-11-01 远程日志：这一类在真流量里排第 2 多）。
    || /均在限流中|频率超限/.test(message)
    || isChannelQuotaWindowMessage(message)
    // opencode 匿名槽的同义文案：「所有通道对该模型均受限（…(free_usage_limit)）」。
    // 与 buddy 的「所有账号均受限」同义，只是多了「通道」二字 —— 原先只认
    // 「所有账号均受限」这一支，于是它被当成普通 502 账号故障，白白吃掉
    // 账号故障上限的一家（2026-11-03 DSH 那笔 402 的链就是这样在第 3 家收手的）。
    || /所有通道.*均受限/.test(message)
    // 渠道包的池空门控：「Cline：账号池中的账号当前均不可用（余额为 0、已停用或凭据不可用）…」。
    // 它抛出时带 code `QUOTA_EXCEEDED` + status 403（`vendor/channel-pack/src/index.ts`），但桥接层
    // 只透传 message/status，code 到不了宿主，所以只能按原文认这一支。2026-11-11 codex 路由那笔
    // 就是这样：两家撞上它再加一家 502 就吃满账号故障上限，而池里 75 个候选当时都活着，
    // 客户端读到的是 Codex 自己的「你已达到使用上限」。
    || message.includes('账号池中的账号当前均不可用')
    || isChannelCredentialFailure(message)
}

/**
 * 「这一家的账号被上游风控挡住，要人或时间去处理」类失败的识别。
 *
 * 腾讯系（CodeBuddy / WorkBuddy）的安全策略拦截：业务码 `11140`、
 * `msg: "request illegal"`、`displayMsg` 的「安全审核」文案。渠道包 2026-09-27 的
 * 逐账号实测已经推翻「这是内容问题」的初判 —— **同一份请求体**发往池里 7 个账号
 * 得到 2×200 / 4×403 / 1×429，拦截按**账号**生效。所以：
 * - 它不是「客户端请求写错」：换一个候选就能成 ⇒ `auto` 必须继续往下试，
 *   而不是在第一个候选就 `return last`（2026-11-01 实测 3 笔 `auto` 因此整场 400）；
 * - 它也不会自己好得快：渠道包内部就给它定了 30 分钟的账号冷却 ⇒ 宿主侧用
 *   「人工介入」那一档，而不是 15s 起（`accountRuntime.recordCredentialFailure`）。
 *
 * 状态码两边都有（远程日志里 400 与 502 各 7 / 2 笔），所以判据只看文案。
 */
export function isChannelRiskControlFailure(message: string | undefined): boolean {
  if (!message) return false
  if (/"code"\s*:\s*11128\b|\bcode\s+11128\b/.test(message)) return false
  return /"code"\s*:\s*11140\b/.test(message)
    || /request illegal/i.test(message)
    || message.includes('请求被拦截')
    || /安全审核|safety review/i.test(message)
    // 上游明确对账号级停止/风控处置（与 channel-pack account-stop.ts 同口径）。
    || /停止提供服务|停止服务|不再提供服务/.test(message)
    || /账号(?:已被|被)?封禁|账号已封停|账号已被冻结|账号已被停用|违规使用|违反用户协议/.test(message)
    || /账号异常|账号违规|账号存在风险|账号风险|账号存在异常行为|账号违规操作|账号已被限制|账号被限制/.test(message)
    || /account suspended|account banned|account disabled|account terminated|abuse detected|account at risk|account under review|suspicious activity|unusual activity (?:detected )?on this account|terms of service violation|service has been stopped|stopped providing service/i.test(message)
}

/**
 * 「要人来处理或要时间恢复」的渠道级故障：凭据类与风控类的并集。
 *
 * 两者共同点决定了宿主该做的三件事一致：重试无意义（同一家同一笔等待再付一遍）、
 * 换下一家能成、冷却按人工介入档给。区别只在给客户端的 `code`
 * （`channel_relogin_required` / `channel_risk_control`），所以那个仍在
 * `errorMapping.ts` 里分开判。
 */
export function isChannelHumanRequiredFailure(message: string | undefined): boolean {
  return isChannelCredentialFailure(message) || isChannelRiskControlFailure(message)
}

/**
 * 换家的墙钟总预算（毫秒）：整条候选链耗掉这么多时间就不再继续换家。
 *
 * 自 2026-11-04 起它是可恢复类失败的**唯一**家数之外的收口：候选链不再在选号阶段
 * 裁短（原先的 `maxAttempts + 3` 上限把几百个模型的池折叠成 6 家），所以一条全在
 * 排队/额度里的长链最坏会跑到这里为止，而不是跑到某个家数上限。
 */
export const AUTO_WALL_CLOCK_BUDGET_MS = 90_000

/** 上游文案进日志时的截断长度（一条日志里最多 20 次失败，各 200 字符封顶）。 */
export const ATTEMPT_REASON_MAX_CHARS = 200

/**
 * 把一次「被跳过的候选」写成日志记录（分类判据与 forwarder 循环用的完全是
 * 同一批谓词，所以日志里的 `kind` 就是当时换家逻辑实际走的分支）。
 *
 * 为什么要单独记：请求日志只有**最终赢家**，`attempts: 4` 说明试了四家，
 * 但前三家各自答了什么无处可查 —— 一个天天全错的通道（目录不认模型、
 * 凭据过期）与一个只是暂时排队的通道，在日志里长得一模一样。
 */
export function describeAttemptFailure(input: {
  candidate: string
  error?: string
  status?: number
  /** 只有聚合条目会把「不透明 400」当可换家；缺省按账号渠道处理 */
  providerType?: string
  /**
   * 换家循环把这一发裸 400 当作「这家拒收这次请求」并继续往下试了（池语义，
   * 见 `FailoverBudget.switchOnRejectedRequest`）。缺省 false：裸名链的 400 是终局。
   */
  rejectableRequest?: boolean
  /** 预算读数，原样落到日志（见 `AutoAttemptFailure` 的注释）。 */
  budgetElapsedMs?: number
  attemptDeadlineMs?: number
}): AutoAttemptFailure {
  const reason = (input.error ?? '').trim().slice(0, ATTEMPT_REASON_MAX_CHARS)
  const kind: AutoAttemptFailure['kind'] = isToolOverflowError(input.error)
    || isMissingReasoningHistoryError(input.error)
    || isChannelModelUnavailableError(input.error)
    || isUpstreamCatalogMissError(input.error)
    || isForcedToolChoiceUnsupported(input.error)
    // 这两条漏在这里就会让日志说谎：换家循环实际往下试了，`kind` 却记成 `fatal`
    // （本函数的口径就是「kind 必须与当时实际走的分支一致」）。
    || isContextOverflowError(input.error)
    || isReasoningEffortUnsupportedError(input.error)
    // 这两条同样是「kind 必须与当时实际走的分支一致」：换家链里已经接了它们
    // （`forwarder.ts::capabilityMismatch`），这里漏掉就会让日志把一笔实际**继续往下试**
    // 的尝试记成 `fatal`（2026-11-12 补）。
    || isMissingSessionAffinityError(input.error)
    || isAccountArrearsError(input.error)
    // 区域限制同因（2026-11-19 opencode_go）：换家循环按「这个账号的组织没开
    // Global」继续往下试且不记账号故障，漏在这里会让日志把这一面试成 fatal。
    || isRegionRestrictedModelError(input.error)
    // 普通 404 同因：换家循环按「这一家供不了这个模型」继续往下试且不记账号故障
    // （`forwarder.ts` 的 `capabilityMismatch` 里有这一条），漏在这里就会把同一笔
    // 尝试在 `attempts[].outcome`（capability）与 `auto.failures[].kind`（failover）
    // 两处记成两种结论。
    || input.status === 404
    ? 'capability'
    : isChannelHumanRequiredFailure(input.error)
      // 风控类落的是 400，按纯状态码会被记成 `fatal`，而换家循环实际是**继续往下试**
      // （见 forwarder 的人工介入分支）—— 日志里的 kind 必须与当时走的分支一致。
      ? 'failover'
      : isOpaqueAggregateBadRequest(input.status, input.error, input.providerType)
        ? 'failover'
        // 池语义的裸 400 同样是「换下一家试过了」：按状态码它会落进 fatal，
        // 而日志与实际分支必须一致（见 `rejectableRequest`）。
        : input.rejectableRequest === true
          ? 'failover'
          : isFailoverEligibleStatus(input.status)
            ? 'failover'
            : 'fatal'
  return {
    candidate: input.candidate,
    kind,
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(reason.length > 0 ? { reason } : { reason: '上游未给出错误文本' }),
    ...(input.budgetElapsedMs === undefined ? {} : { budgetElapsedMs: input.budgetElapsedMs }),
    ...(input.attemptDeadlineMs === undefined ? {} : { attemptDeadlineMs: input.attemptDeadlineMs }),
  }
}

/**
 * 等流首事件的超时（毫秒）。
 *
 * ## 为什么必须有它（用户报障 2026-10-30「auto 假死空转」）
 *
 * qoder/qfmodel 三次请求 HTTP 200 但**零字节**（无首块、无首错），分别挂了
 * 165s / 285s / 625s。墙钟预算 {@link AUTO_WALL_CLOCK_BUDGET_MS} 只在换家循环
 * 的**尝试之间**检查 —— 单次尝试永不返回时预算形同虚设。渠道包的流是延迟流
 * （`openStream` 立刻可用，成败要等首个事件），而上游假死时首个事件永远不来，
 * `firstStreamEvent` 原先无限等下去。给「等首事件」本身加上时间上限：超时按
 * 失败处理（forwarder 转 504 参与换家），并销毁源流让 worker 中止上游请求。
 * 60s 的取值：正常渠道首帧零延迟（首帧即 role delta），而推理模型静默思考
 * 很少超过 30s —— 再长的沉默就该按假死对待了。
 */
// 取值本体在 `retryPolicy.DEFAULT_FIRST_EVENT_TIMEOUT_MS`（等待侧的唯一决策点）；
// 实际等待另受 `planRequestDeadlines()` 的 `min(本值, 请求超时)` 收窄。
export const FIRST_EVENT_TIMEOUT_MS = DEFAULT_FIRST_EVENT_TIMEOUT_MS


/** 是否还该尝试下一个候选（纯函数，供单测钉住分级语义；forwarder 循环调用）。 */
export function shouldTryNextAutoCandidate(input: {
  /** 已完成的尝试次数（含成功与失败） */
  attempts: number
  /** 其中账号故障类（5xx/网络）失败的次数 */
  accountFailures: number
  /** 账号故障类的尝试上限（autoRouting.maxAttempts） */
  baseCap: number
  /** 总尝试上限（整条候选链的长度；选号阶段不再裁短） */
  extendedCap: number
  /** 距请求开始的已耗时（毫秒） */
  elapsedMs: number
  /** 墙钟预算（毫秒） */
  budgetMs: number
}): boolean {
  // 首个候选永远要试：预算被预检等前置步骤耗光时，零尝试会变成莫名 503
  if (input.attempts <= 0) return true
  // 账号故障类撞满基础上限就收手 —— 哪怕中间夹过可恢复类失败
  if (input.accountFailures >= input.baseCap) return false
  if (input.attempts >= input.extendedCap) return false
  if (input.elapsedMs >= input.budgetMs) return false
  return true
}

/**
 * 块间静默看门狗（流式**首块之后**的停摆检测）。
 *
 * ## 为什么单独成函数
 *
 * 判据本体要能被真实单测钉住：装它的 `channelPack/bridge.ts` import 了 electron，
 * `node --test` 拉不动；而这条时间轴（每一帧续一次、静默到点才炸）恰恰是
 * 「首块一到就记成功、之后停摆的流永远不返回」这类假死的唯一防线（2026-11-01
 * 实测两笔 `auto` 流式请求各挂 120s 零字节）。
 *
 * 语义三条，逐条有断言：
 * - **只在被 arm 之后计时**：首块到达前归 `firstStreamEvent` 管，两处都炸只会
 *   让错误文案变模糊；
 * - **每一帧续期**：量的是相邻两帧之间的静默，长回答永远不会被掐；
 * - **到点只炸一次**，之后必须显式 `arm()` 才会重新计时（不会自己连发）。
 */
export interface IdleWatchdog {
  /** 续期（也可用于首次装载） */
  arm(): void
  /** 撤掉计时器并禁止后续触发（结算/失败时调用） */
  clear(): void
}

export function createIdleWatchdog(timeoutMs: number, onTimeout: () => void): IdleWatchdog {
  let timer: NodeJS.Timeout | undefined
  let cleared = false

  const cancel = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  return {
    arm(): void {
      if (cleared || timeoutMs <= 0) return
      cancel()
      timer = setTimeout(() => {
        timer = undefined
        if (!cleared) onTimeout()
      }, timeoutMs)
    },
    clear(): void {
      cleared = true
      cancel()
    },
  }
}

/** 一条流的首个事件：首块 / 首错 / 未产出任何数据就关闭 / 等待超时。 */
export type FirstStreamEvent =
  | { kind: 'data'; chunk: Buffer | string }
  | { kind: 'error'; error: Error }
  | { kind: 'closed' }
  | { kind: 'timeout' }

/**
 * 流头嗅探结果：`ok`（见到实质内容帧，`buffered` 是已读出的全部块，必须先于
 * pipe 原样补发给客户端）或 `error`（帧里报了错误，`message` 是错误文案）。
 */
export type SseProbeResult =
  | { kind: 'ok'; buffered: Array<Buffer | string> }
  | { kind: 'error'; message: string; details?: StreamErrorFrame }

/** 头部嗅探的安全网上限：触顶按 ok 放行，宁可漏判也不拖死正常流。 */
const PROBE_MAX_BYTES = 64 * 1024
const PROBE_MAX_FRAMES = 200
const PROBE_TIMEOUT_MS = 10_000

/**
 * 嗅探一条 OpenAI 形状 SSE 流的头部：错误帧判失败，实质内容帧判成功。
 *
 * ## 为什么需要它（用户报障 2026-10-30「错误依旧」的直接原因）
 *
 * cline 的上游是 HTTP 200 的 SSE 流：cline 后端先接下流、再转发 Vercel 网关，
 * 工具数超限的 400 **以流内错误帧浮现**（`data: {"error":{...}}`，HTTP 层全是
 * 200）。于是「等首块再定成败」拿到首块就判成功、账号记 success，auto 的换家
 * 机制依旧看不到失败。这里在首块之后继续读，按帧解析：
 * - 见到 `{"error":...}`（**无论是否带 choices 键**——OpenAI 规范错误帧就是
 *   `choices: [] + error`，见 2026-10-31 修复）→ 报错误（交给换家循环）；
 * - 见到任何带 `choices` 的帧 → 立刻 ok（正常流第一帧就是 role delta，零延迟）；
 * - 注释帧（`: ping`）/无法解析的帧跳过；流在见到内容前关闭 → 报错误；
 * - 安全网（64KB / 200 帧 / 10s）触顶按 ok 放行——宁可漏判也不能拖死正常流。
 */
export function probeSseHead(
  stream: Readable,
  firstChunk: Buffer | string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<SseProbeResult> {
  return new Promise((resolve) => {
    const buffered: Array<Buffer | string> = [firstChunk]
    let text = typeof firstChunk === 'string' ? firstChunk : firstChunk.toString('utf-8')
    let pending = ''
    let timer: NodeJS.Timeout | undefined
    let settled = false

    const finish = (result: SseProbeResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      stream.removeListener('readable', onData)
      stream.removeListener('error', onError)
      stream.removeListener('end', onClosed)
      stream.removeListener('close', onClosed)
      resolve(result)
    }

    /** 解析一行 data 载荷；true=内容帧，错误帧=结构化对象，null=跳过。 */
    const inspectDataLine = (payload: string): true | StreamErrorFrame | null => {
      const trimmed = payload.trim()
      if (trimmed === '' || trimmed === '[DONE]') return null
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return null
      }
      if (parsed === null || typeof parsed !== 'object') return null
      const record = parsed as Record<string, unknown>
      // ⚠️ 错误判据必须**先**于 choices 判据（2026-10-31 用户报障「Qoder 又出错」）：
      // OpenAI 中流错误帧的规范形状是 `choices: [] + error`（见 openai-gateway/stream.ts
      // 与 adapters/anthropic.ts），带 choices 键 —— 先判 choices 会把自家错误帧
      // 当成内容帧，嗅探放行，auto 换家机制对整类流内错误失明。内容帧绝不带
      // error 键，先判 error 零误伤。
      if (record.error !== undefined) {
        return extractStreamErrorFrame(record) ?? { message: String(record.error) }
      }
      if ('choices' in record) return true
      return null
    }

    const inspectText = (): true | StreamErrorFrame | null => {
      // SSE 帧以空行分隔；最后一段可能是半帧，留到下一块再判。
      const segments = text.split('\n\n')
      pending = segments.pop() ?? ''
      let frames = 0
      for (const segment of segments) {
        frames += 1
        if (frames > PROBE_MAX_FRAMES) return null
        for (const line of segment.split('\n')) {
          if (!line.startsWith('data:')) continue
          const verdict = inspectDataLine(line.slice(5))
          if (verdict !== null) return verdict
        }
      }
      // 半帧里已经出现完整 data 行的情况（帧边界恰好没落在 data 行中）：
      // 上面只查完整帧，半帧保守不查 —— 下一块到达或安全网兜底。
      return null
    }

    const onData = (): void => {
      for (;;) {
        const chunk = stream.read() as Buffer | string | null
        if (chunk === null) break
        buffered.push(chunk)
        text = pending + (typeof chunk === 'string' ? chunk : chunk.toString('utf-8'))
        const verdict = inspectText()
        if (verdict !== null && verdict !== true) {
          finish({ kind: 'error', message: verdict.message, details: verdict })
          return
        }
        if (verdict === true) {
          finish({ kind: 'ok', buffered })
          return
        }
        let bytes = 0
        for (const part of buffered) bytes += typeof part === 'string' ? part.length : part.length
        if (bytes > PROBE_MAX_BYTES) {
          finish({ kind: 'ok', buffered })
          return
        }
      }
    }
    const onError = (error: Error): void => {
      // 已缓冲的块里若见过内容帧（unlikely here）按 ok；否则按错误上报。
      const verdict = text !== '' ? inspectText() : null
      finish(verdict !== null && verdict !== true
        ? { kind: 'error', message: verdict.message, details: verdict }
        : { kind: 'ok', buffered })
    }
    const onClosed = (): void => {
      // 流在产出内容帧之前就结束：错误帧流（只报错就关）或空流，都按失败处理。
      const verdict = text !== '' ? inspectText() : null
      if (verdict !== null && verdict !== true) {
        finish({ kind: 'error', message: verdict.message, details: verdict })
      } else {
        finish({ kind: 'error', message: '渠道流在产出任何内容之前就结束了' })
      }
    }

    timer = setTimeout(() => finish({ kind: 'ok', buffered }), timeoutMs)
    stream.once('readable', onData)
    stream.once('error', onError)
    stream.once('end', onClosed)
    stream.once('close', onClosed)
    // 首块可能已经带上了完整判断依据，先查一次再挂监听。
    {
      const verdict = inspectText()
      if (verdict !== null && verdict !== true) {
        finish({ kind: 'error', message: verdict.message, details: verdict })
        return
      }
      if (verdict === true) {
        finish({ kind: 'ok', buffered })
        return
      }
    }
  })
}

/**
 * 等一条流的第一个事件（首块、首错、提前关闭或超时）。
 *
 * 渠道包的完成流是**延迟流**——`openStream()` 立刻可用，上游真正的成败只能
 * 等首个事件才知道。用 `readable` + `read()`（而不是 `data` 事件）保持暂停态，
 * 读到首块后原样交还，调用方再 `pipe` 接管，中间不会丢块。
 *
 * 超时见 {@link FIRST_EVENT_TIMEOUT_MS}：到点按 `{ kind: 'timeout' }` 结算并
 * 摘掉全部监听（流不被消费、不破坏 —— 处置权在调用方）。不设超时的话，上游
 * 假死会让这次尝试永远不返回，换家循环的墙钟预算永远等不到检查点。
 */
export function firstStreamEvent(
  stream: Readable,
  timeoutMs: number = FIRST_EVENT_TIMEOUT_MS
): Promise<FirstStreamEvent> {
  return new Promise((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (value: FirstStreamEvent): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      stream.removeListener('readable', onData)
      stream.removeListener('error', onError)
      stream.removeListener('end', onClosed)
      stream.removeListener('close', onClosed)
      resolve(value)
    }
    const onData = (): void => {
      const chunk = stream.read() as Buffer | string | null
      if (chunk === null) return
      finish({ kind: 'data', chunk })
    }
    const onError = (error: Error): void => finish({ kind: 'error', error })
    const onClosed = (): void => finish({ kind: 'closed' })
    timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
    stream.once('readable', onData)
    stream.once('error', onError)
    stream.once('end', onClosed)
    stream.once('close', onClosed)
  })
}
