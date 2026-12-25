/**
 * 流内重复退化读数。
 *
 * 网关原来只把 `finish_reason=length` 且客户端未请求上限当作 degraded。这一次
 * WorkBuddy 的 agent 会话里，退化的流全部是 `finish_reason=tool_calls` 的正常 200
 * （模型每轮从客户端注入的摘要重新盘点任务清单），而把流掐掉的是客户端自己的
 * REASONING_LOOP 守卫 —— 在评分上它等于 `client_abort`，既不加分也不扣分，于是
 * 粘性下一轮照样把会话送回同一家。这里补的就是「内容退化但协议正常」这一类信号。
 *
 * ⚠️ 只覆盖**流式**：非流式请求没有逐块过程，正文又只在开 body 日志时才留，
 *    所以那条路明确不判，界面上也这么写。
 *
 * 口径故意与客户端守卫对齐（尾部行去重率 + 连续循环字符量），两边的数才能对账。
 */

export interface RepetitionGuardSettings {
  /** Off means the reading is not even computed. */
  enabled: boolean
  /** Short answers legitimately repeat lines (paired `}` in code), so they are never judged. */
  minLines: number
  /** Unique lines / total lines at or below this counts as degenerate. */
  maxDedupRatio: number
  /**
   * 早放行字数：正文到这个量之后，连续两窗去重率不下降就交付，不再等回合结束。
   *
   * responses 入口必须押着正文才能「整发丢弃重发」，代价是带工具却纯正文的回合
   * 要等到最后一刻。1200 字时模型早已越过「前 ~2000 字还是可读计划」的塌陷前区，
   * 两窗稳定就说明它不是在复读。0 = 关，退回「压到工具调用或流结束」。
   */
  earlyReleaseMinChars: number
  /**
   * hold 的硬上限（毫秒）：到点无论判据如何都交付。
   *
   * 宁可晚交付也不无限压着 —— 上游慢预热 + 长正文的回合不该被这个防复读闸门
   * 变成无限等待。0 = 关。
   */
  holdTimeoutMs: number
}

/**
 * 出厂阈值来自 2026-11-03 那次 WorkBuddy agent 会话的实测分布（99 段真实 reasoning）：
 * 健康段的中位去重率是 **1.000**，p10 在 0.648-0.982 之间；0.80 命中 9/99 段，
 * 分布在四家模型上，而表现最干净的 `raccoon/sn-sensenova-6-8-flash-lite`（最低 0.982）
 * 一段都不中招。客户端守卫是在 0.35 中止的，网关仍比它宽松，不抢在客户端之前定罪。
 */
export const DEFAULT_REPETITION_GUARD: RepetitionGuardSettings = {
  enabled: true,
  minLines: 40,
  maxDedupRatio: 0.8,
  earlyReleaseMinChars: 1_200,
  holdTimeoutMs: 45_000,
}

/** How many trailing lines the verdict is computed over. */
export const REPETITION_TAIL_LINES = 128

/**
 * 单行内部重复的字符下限：一旦尾窗里有一行连续滚了这么长，就被判为复读。
 *
 * 依据（2026-11-20 09:54:44 `chatcmpl-mwobthji-kpo7nq`，实测）：一轮 83,358 字、
 * 65,536 token 撞满输出上限、零工具调用，`runChars` 81,892 —— 模型在一行里把
 * 同一段话反复输出了整轮。当时判据给出的结论是 `notJudged: too_short`（只有 8 行，
 * 不到 `minLines: 40`），而去重率 0.875 又高于 `maxDedupRatio: 0.8`：两道门同时
 * 放过它，客户端收到的是一整轮车轱辘话。
 *
 * 阈值与跑飞判据同源（`RUNAWAY_MIN_CHARS`），避免同一形态出现两把尺。
 */
export const REPETITION_RUN_CHARS_LIMIT = 6_000

export interface StreamRepetitionReading {
  /** Lines actually inspected (≤ {@link REPETITION_TAIL_LINES}). */
  lines: number
  uniqueLines: number
  dedupRatio: number
  /**
   * Longest run of consecutive identical lines, in characters.
   * Reported as evidence; deliberately **not** a judgement input - in the
   * reference session the long consecutive runs appeared mostly in healthy
   * blocks, so requiring one would have flagged almost nothing.
   */
  runChars: number
  /** True when this reading crosses the guard's thresholds. */
  degraded: boolean
  /** Present when the answer was too short to judge, so `degraded` is not a clean verdict. */
  notJudged?: 'too_short'
}

const DELTA_FIELDS = ['content', 'reasoning', 'reasoning_content'] as const

/**
 * 读取侧归一：缺字段回出厂值，脏值（负数、`NaN`、字符串、>1 的比例）收敛到合法区间。
 * 一个写坏的比例会让所有流都被判成退化，或让这条判据永不生效。
 */
export function normalizeStreamRepetitionGuard(value: unknown): RepetitionGuardSettings {
  const raw = (value ?? {}) as Partial<RepetitionGuardSettings>
  const minLines = Number(raw.minLines)
  const maxDedupRatio = Number(raw.maxDedupRatio)
  const early = Number(raw.earlyReleaseMinChars)
  const holdTimeout = Number(raw.holdTimeoutMs)
  return {
    enabled: raw.enabled !== false,
    minLines: Number.isFinite(minLines) && minLines >= 1 ? Math.round(minLines) : DEFAULT_REPETITION_GUARD.minLines,
    maxDedupRatio:
      Number.isFinite(maxDedupRatio) && maxDedupRatio >= 0 && maxDedupRatio <= 1
        ? maxDedupRatio
        : DEFAULT_REPETITION_GUARD.maxDedupRatio,
    // 早放行不得超过跑飞判据的字数：超过就等于「永远等满判据再放」，配置失去意义。
    earlyReleaseMinChars: Number.isFinite(early) && early >= 0
      ? Math.min(RUNAWAY_MIN_CHARS, Math.round(early))
      : DEFAULT_REPETITION_GUARD.earlyReleaseMinChars,
    holdTimeoutMs: Number.isFinite(holdTimeout) && holdTimeout >= 0
      ? Math.min(600_000, Math.round(holdTimeout))
      : DEFAULT_REPETITION_GUARD.holdTimeoutMs,
  }
}

/**
 * Pulls the assistant-visible text out of an upstream SSE body.
 *
 * Anything that is not a `data:` frame with a parseable JSON payload contributes
 * nothing - `[DONE]`, `: PING` comments and malformed tails are skipped rather
 * than counted as text, because counting them would let a truncated stream look
 * like a repeated one.
 */
export function* chatDeltasInSse(sse: string): Generator<Record<string, unknown>> {
  for (const rawLine of sse.split('\n')) {
    const line = rawLine.trimEnd()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    let frame: unknown
    try {
      frame = JSON.parse(payload)
    } catch {
      continue
    }
    const delta = (frame as { choices?: Array<{ delta?: Record<string, unknown> }> }).choices?.[0]?.delta
    if (delta) yield delta
  }
}

export function extractStreamText(sse: string): string {
  const parts: string[] = []
  for (const delta of chatDeltasInSse(sse)) {
    for (const field of DELTA_FIELDS) {
      const value = delta[field]
      if (typeof value === 'string' && value !== '') parts.push(value)
    }
  }
  return parts.join('')
}

function longestRepeatedRunChars(lines: readonly string[]): number {
  let best = 0
  let index = 0
  while (index < lines.length) {
    const current = lines[index]
    if (current === '') {
      index += 1
      continue
    }
    let run = 1
    while (index + run < lines.length && lines[index + run] === current) run += 1
    best = Math.max(best, run * current.length)
    index += run
  }
  return best
}

/**
 * Judges the trailing window of one streamed answer.
 *
 * The ratio is measured over the tail, not the whole answer: an agent turn that
 * starts clean and then degenerates is exactly the case this guard exists for,
 * and averaging over the whole body would dilute it.
 */
export function measureStreamRepetition(
  sse: string,
  settings: RepetitionGuardSettings = DEFAULT_REPETITION_GUARD,
): StreamRepetitionReading | null {
  if (!settings.enabled) return null
  return measureTextRepetition(extractStreamText(sse), settings)
}

/**
 * 同一把尺子量「已拼好的正文」。非流式响应没有逐块过程，正文是 JSON 里的一个字符串；
 * 衰退判据（下面 {@link judgeRunawayTurn}）要求两条入口共用同一个去重读数，
 * 否则流式与非流式会对同一段文字给出两个结论。
 */
export function measureTextRepetition(
  text: string,
  settings: RepetitionGuardSettings = DEFAULT_REPETITION_GUARD,
): StreamRepetitionReading | null {
  // 关掉守卫就不产出读数：留一行「没判」比留一行假的健康读数诚实。
  if (!settings.enabled) return null
  const all = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  if (all.length === 0) {
    return { lines: 0, uniqueLines: 0, dedupRatio: 1, runChars: 0, degraded: false, notJudged: 'too_short' }
  }
  const tail = all.slice(-REPETITION_TAIL_LINES)
  const uniqueLines = new Set(tail).size
  const dedupRatio = Number((uniqueLines / tail.length).toFixed(3))
  const runChars = longestRepeatedRunChars(tail)

  // 字符量判据必须排在行数门槛**之前**：2026-11-20 09:54 那一轮把 8.19 万字挤进
  // 8 行（模型在一行内反复输出同一句），行数不足 40 就直接 `too_short` 放行，
  // 而它的去重率 0.875 本来也高于 0.8 —— 两道判据同时失明。
  if (runChars >= REPETITION_RUN_CHARS_LIMIT) {
    return { lines: tail.length, uniqueLines, dedupRatio, runChars, degraded: true }
  }

  if (tail.length < settings.minLines) {
    return { lines: tail.length, uniqueLines, dedupRatio, runChars, degraded: false, notJudged: 'too_short' }
  }

  return {
    lines: tail.length,
    uniqueLines,
    dedupRatio,
    runChars,
    degraded: dedupRatio <= settings.maxDedupRatio,
  }
}

/**
 * 「这一发什么都没做」的读数 —— 第三类退化。
 *
 * ## 为什么去重率判据盖不住它（2026-11-12 现网 `chatcmpl-mwcghqtq-td1xm6`）
 *
 * 去重率读尾部行的重复度，而那一发是 176 KB、`[DONE]` 正常收尾、**行数为 0**：
 * 模型把 1108 个 output token 全花在思考上（OpenRouter 的 `reasoning_details` 是
 * 对象数组，不在 {@link extractStreamText} 认的三个字符串字段里），正文与工具调用
 * 都是空。客户端（Codex）拿到一个 `finish` 正常、却没有任何可执行动作的回合，界面
 * 就停在上一句「先确认当前 shell 位置」的承诺上，而网关这行记的是 `success`。
 *
 * 判据只看「本轮有没有交付任何东西」，不看思考量，因此没有阈值可调 —— 也调不出来：
 * 任何去重率都会把「零行」判成健康（`notJudged: too_short`）。
 */
export interface StreamEmptyTurnReading {
  /** 助手可见正文的字符数（`delta.content`，字符串与内容段数组都计入）。 */
  contentChars: number
  /** 工具调用增量的条数（`delta.tool_calls`）。 */
  toolCallDeltas: number
  /** 客户端本轮带了工具。没带工具时「只说不做」是合法答案，不判空。 */
  toolsOffered: boolean
  /** true = 带了工具、却既无正文也无工具调用 —— 这一轮不会产生任何动作。 */
  empty: boolean
  /** 正文最后一个非空白字符；没有正文时缺省。 */
  lastChar?: string
  /**
   * true = 带了工具、零工具调用、**有**正文且正文以冒号收尾 —— 「宣布接下来要做」
   * 却就地结束回合（第四类退化，2026-11-12 现网 `chatcmpl-mwcmniyx-797qi1`：
   * `cline/nemotron-3.5-lightning-free` 连发三句「现在我将修改 X：」然后 `stop`，
   * 零工具调用，84 个 output token）。
   *
   * 与 {@link StreamEmptyTurnReading.empty} 是互补的两格：`empty` 抓「一个字都没给」，
   * 这里抓「给了一句承诺、没给动作」。两者都只在 `done` 收尾上判（见
   * `streamOutcomePolicy.ts`）—— 被掐断的流零内容是**被掐**造成的，不判。
   */
  announcedStop: boolean
}

interface AssistantDeltaTally {
  contentChars: number
  toolCallDeltas: number
  lastChar?: string
  /** 正文前若干字符，只给「像不像一句承诺」用；超出上限后不再累积。 */
  textHead: string
}

/** 「像一句承诺」的正文上限：更长的正文按正常答复处理，不进这一判。 */
export const ANNOUNCEMENT_MAX_CHARS = 400

/** 否定说法：出现就退出这一判 —— 宁可漏判，也不能把「我不会执行」判成承诺。 */
const ANNOUNCEMENT_NEGATION = /(不会|不要|不用|不必|不打算|不需要|没有|暂不|先不|won't|will not|not going to)/i

/** 中文：前瞻词 + 具体动作动词（80 字以内），两段都要命中。 */
const ANNOUNCEMENT_ZH =
  /(我将|我会|我要|我先|我来|我现在|现在来|现在开始|下面我|接着我|随后我|然后我|我马上|我这就|让我|我打算|我准备|接下来|下一步|首先)[^。！？]{0,80}(执行|运行|调用|修改|创建|删除|检查|查看|读取|写入|打开|搜索|安装|卸载|构建|编译|测试|修复|跑一下|动手)/

/** 英文：同样的两段式，`I'll ... run/edit/...`。 */
const ANNOUNCEMENT_EN =
  /(I'll|I will|I'm going to|let me|next[,:]|first[,:]|now I)[^.!?]{0,80}(run|call|edit|create|delete|check|read|write|open|search|install|build|test|fix|execute)/i

/**
 * 「这句话像不像在宣布下一步」—— 2026-12-25 放宽、同时收紧后的判据。
 *
 * 原判据只认冒号收尾（「现在我将修改 X：」）。实测同一类退化常用句号收尾：
 * `mp-auto` 回「我下一步打算执行 shell 命令查看 /tmp 目录下的文件。」，零工具调用、
 * `finish_reason=stop`，客户端读到的仍是「说了一句就没下文」。所以判据改成两条并列：
 *
 * 1. 冒号收尾（原判据）—— 但句中有否定说法就不算（「我不会执行，原因如下：」）；
 * 2. 短正文 + 前瞻词 + 具体动作动词，且不含否定说法。
 *
 * 第二段为什么必须带动作动词：只认「接下来 / 我将」会把正常答复也卷进来 ——
 * 实测「我接下来不会执行任何 shell 命令，只在你确认后按你的具体需求行动。」同样
 * 零工具调用、句号收尾，但它是一句**拒绝**，重发一次只会多花一次上游额度。
 * 误判的代价在 responses 那条路上是「多发一轮」，比漏判更贵。
 */
export function looksLikeAnnouncement(text: string): boolean {
  const body = text.trim()
  if (body === '' || body.length > ANNOUNCEMENT_MAX_CHARS) return false
  const negated = ANNOUNCEMENT_NEGATION.test(body)
  if (body.endsWith(':') || body.endsWith('：')) return !negated
  if (!/[。！？.!?]/.test(body)) return false
  if (negated) return false
  return ANNOUNCEMENT_ZH.test(body) || ANNOUNCEMENT_EN.test(body)
}

/**
 * 收尾标记 —— 出现就按「这轮真干完了」处理，不重发。
 * 这些词是最终答复的语言特征，模型说计划时不会带。
 */
const FINAL_REPORT_MARKERS =
  /(已完成|完成了|已修复|已改好|已生效|已上线|已部署|全部通过|测试通过|修复完毕|改造完成|搞定|就绪|总结如下|结论如下|如下[:：]|done|completed|finished|all tests pass)/i

/** 建议口吻：模型在给用户出主意，不是宣布自己下一步 —— 不算可续写的计划句。 */
const ADVICE_MARKERS =
  /(建议|可以考虑|你可以|如需|如果需要|或者你|也可以|you can|you could|suggest)/i

/**
 * 裸动作收尾（2026-12-25 第三个现网样本）。模型省掉了「我来 / 接下来」这类前瞻词，
 * 直接在逗号后甩一个动词短语就结束：
 *
 * 「zx-ai.js 是独立文件，看 3D 编辑器 `index.html` 尾部怎么挂脚本。」
 *
 * 49 字、零工具调用、`finish_reason=stop`、上游正常 `[DONE]`（`chatcmpl-my2hprkp-ccnfsw`）。
 * 旧判据要「前瞻词 + 动作动词」两段都命中，这一句一个前瞻词都没有，整轮漏判。
 *
 * 判据只认「从某个分隔符起，整段都是一句动词短语」—— 起头不是动词的结论句
 * （「读取配置后写缓存，链路已经闭环。」）进不来。
 */
const BARE_ACTION_VERBS =
  '看|看看|看一下|查看|查|查一下|确认|核实|定位|找|找出|读|读取|翻|翻看|比对|对比|跑|跑一下|运行|改|修改|补|补齐|添加|加上|写|写好|验证|测|测试|搜|搜索|梳理|理清|搞清楚|摸清'

/** 动作短语只许占**一个**小句的尾巴：「改完了，构建通过。」不能因为「改」开头就判成没干完。 */
const BARE_ACTION_CLAUSE = `[^，。；！？,;!?]{1,40}[。！？.!?]?$`

/** 「先 / 再 / 顺便」这类副词前缀不改变「这是在说下一步」的性质。 */
const BARE_ACTION_PREFIX = '(?:先|再|顺便|同时|还要|还需要|需要|得)?'

const BARE_ACTION_TAIL = new RegExp(
  `(?:^|[，、；,;。！？.!?])\\s*${BARE_ACTION_PREFIX}(?:${BARE_ACTION_VERBS})${BARE_ACTION_CLAUSE}`,
)

/** 这一判的正文上限：再长就按正常答复处理。 */
export const UNFINISHED_STEP_MAX_CHARS = 120

/**
 * 「这一轮是不是没干完就停了」—— announcedStop 的判据全集（2026-12-25 第三次放宽）。
 *
 * 演进：冒号收尾 → 前瞻词 + 动作动词 → 现在再补「裸动作短语收尾」。三版都由现网
 * 实例推翻前一版，模型的退化说法在换，判据只能跟着长。
 *
 * 误判代价按「多发一轮上游」估，所以这里叠了四道闸：正文 ≤ 120 字、含否定说法不算、
 * 带完成收尾词不算、带建议口吻不算。真干完的回合会写「已完成 / 全部通过 / 建议你」，
 * 都挡在门外。
 */
export function looksLikeUnfinishedStep(text: string): boolean {
  const body = text.trim()
  if (body === '') return false
  if (body.length > UNFINISHED_STEP_MAX_CHARS) return false
  if (ANNOUNCEMENT_NEGATION.test(body)) return false
  if (looksLikeAnnouncement(body)) return true
  if (FINAL_REPORT_MARKERS.test(body)) return false
  if (ADVICE_MARKERS.test(body)) return false
  return BARE_ACTION_TAIL.test(body)
}

/** 正文头部累积（到判据上限就停，长回合不白攒内存）。 */
function appendTextHead(tally: AssistantDeltaTally, chunk: string): void {
  if (tally.textHead.length >= ANNOUNCEMENT_MAX_CHARS) return
  tally.textHead += chunk
}

/**
 * 一个 `delta` 对「助手可见正文 / 工具调用」的贡献。流式探测与整段读数共用这一个
 * 累加器 —— 早判（逐块）与终判（整段）数出两个不同的字符数，就是两把尺子。
 */
function accumulateAssistantDelta(tally: AssistantDeltaTally, delta: Record<string, unknown>): void {
  const content = delta.content
  if (typeof content === 'string') {
    tally.contentChars += content.length
    const trimmed = content.trimEnd()
    if (trimmed !== '') tally.lastChar = trimmed.slice(-1)
    appendTextHead(tally, content)
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        tally.contentChars += part.length
        const trimmedPart = part.trimEnd()
        if (trimmedPart !== '') tally.lastChar = trimmedPart.slice(-1)
        appendTextHead(tally, part)
      }
      else if (typeof (part as { text?: unknown })?.text === 'string') {
        tally.contentChars += (part as { text: string }).text.length
        const trimmedText = (part as { text: string }).text.trimEnd()
        if (trimmedText !== '') tally.lastChar = trimmedText.slice(-1)
        appendTextHead(tally, (part as { text: string }).text)
      }
    }
  }
  if (Array.isArray(delta.tool_calls)) tally.toolCallDeltas += delta.tool_calls.length
}

export function measureStreamEmptyTurn(sse: string, toolsOffered: boolean): StreamEmptyTurnReading {
  const tally: AssistantDeltaTally = { contentChars: 0, toolCallDeltas: 0, textHead: '' }
  for (const delta of chatDeltasInSse(sse)) accumulateAssistantDelta(tally, delta)
  const { contentChars, toolCallDeltas, lastChar } = tally
  return {
    contentChars,
    toolCallDeltas,
    toolsOffered,
    empty: toolsOffered && contentChars === 0 && toolCallDeltas === 0,
    ...(lastChar === undefined ? {} : { lastChar }),
    // 判据要求「有工具、零调用、有正文、像一句承诺」四条同时成立，少任何一条都不判
    // —— 那可能是合法的最终答复。收尾标点与意图词的细则见 looksLikeAnnouncement：
    // 2026-12-25 实测模型常常用句号收尾（「我下一步打算执行 shell 命令查看 /tmp 目录
    // 下的文件。」），只认冒号会把这类整轮漏判。
    announcedStop: toolsOffered
      && toolCallDeltas === 0
      && contentChars > 0
      && looksLikeUnfinishedStep(tally.textHead),
  }
}

/**
 * 逐块累积的同一份读数 —— 给「发到一半就得判」的路径用。
 *
 * 整段读数（{@link measureStreamEmptyTurn}）只能等流结束；而 2026-11-19 那次跑飞
 * （`执行。` 复读到 16384 字才被输出上限截断，客户端等满 5 分钟）如果等到结束才判，
 * 截断已经发到客户端了。这里把同一个累加器搬到增量口：每块喂进来，随时能读。
 * 尾部没换行的残片留在 carry 里，等下一块补全再解析 —— 半个 JSON 不算数。
 */
export interface ChatStreamProbe {
  push(chunk: string): void
  reading(): Pick<StreamEmptyTurnReading, 'contentChars' | 'toolCallDeltas'>
}

export function createChatStreamProbe(): ChatStreamProbe {
  let carry = ''
  const tally: AssistantDeltaTally = { contentChars: 0, toolCallDeltas: 0, textHead: '' }
  return {
    push(chunk: string): void {
      carry += chunk
      const cut = carry.lastIndexOf('\n')
      if (cut === -1) return
      for (const delta of chatDeltasInSse(carry.slice(0, cut + 1))) accumulateAssistantDelta(tally, delta)
      carry = carry.slice(cut + 1)
    },
    reading() {
      return { contentChars: tally.contentChars, toolCallDeltas: tally.toolCallDeltas }
    },
  }
}

/**
 * 「跑飞」判据：客户端带了工具、模型一个工具调用都没发、正文长到 6000 字以上，
 * 且尾部去重率已经塌到守卫阈值以下。
 *
 * 为什么不是「零工具调用 + 长」就够：Codex 在 goal 循环里每轮就是「说一句计划、
 * 结束本回合」，合法的计划独白可以到几百上千字；把这些都判成跑飞会重发掉一半
 * 正常回合。重复度才是分水岭 —— 2026-11-19 18:54 那一轮尾部 128 行里
 * `执行。/现在。/调用。` 独占，去重率 0.08，健康回合的规划独白则在 0.9 以上。
 *
 * 阈值 6000 取自同一批读数：该轮跑到 6000 字时已进入循环（前 ~2000 字还是
 * 可读的计划），再早判容易误伤「详细解释」这类合法的长正文。
 */
export const RUNAWAY_MIN_CHARS = 6000

export interface RunawayTurnReading {
  degenerate: boolean
  contentChars: number
  toolCallDeltas: number
  repetition: StreamRepetitionReading | null
}

function judgeRunaway(
  contentChars: number,
  toolCallDeltas: number,
  text: string,
  toolsOffered: boolean,
  settings: RepetitionGuardSettings,
): RunawayTurnReading {
  const repetition = measureTextRepetition(text, settings)
  return {
    degenerate: toolsOffered
      && toolCallDeltas === 0
      && contentChars >= RUNAWAY_MIN_CHARS
      && repetition?.degraded === true,
    contentChars,
    toolCallDeltas,
    repetition,
  }
}

/** 流式入口：`sse` 是这一发到目前为止收到的全部 chat SSE 原文。 */
export function judgeRunawayTurn(
  sse: string,
  toolsOffered: boolean,
  settings: RepetitionGuardSettings = DEFAULT_REPETITION_GUARD,
): RunawayTurnReading {
  const turn = measureStreamEmptyTurn(sse, toolsOffered)
  return judgeRunaway(turn.contentChars, turn.toolCallDeltas, extractStreamText(sse), toolsOffered, settings)
}

/** 非流式入口：正文与工具调用已经在 JSON 里，读数从字段直接来。 */
export function judgeRunawayText(
  text: string,
  toolCallCount: number,
  toolsOffered: boolean,
  settings: RepetitionGuardSettings = DEFAULT_REPETITION_GUARD,
): RunawayTurnReading {
  return judgeRunaway(text.length, toolCallCount, text, toolsOffered, settings)
}
