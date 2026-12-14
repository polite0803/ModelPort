/**
 * Model catalogue normalisation for account channels.
 *
 * The pack's `model.list` RPC is the only place that knows a model's **credit
 * weight**: there is no numeric field for it, the multiplier is appended to the
 * display name. The formats in the vendored tree are:
 *
 *   `MiniMax M3 · x4.0`          rate only            (loomy / lobsterai / qoder)
 *   `GLM-5-3-Flash · x0.2→x0.1`  base → effective     (qoder promo / raccoon)
 *   `Qwen3.8-Flash · 免费`       free                 (qoder / cline / raccoon)
 *
 * So the parser below is the single place that turns those labels into
 * `{ name, weight, baseWeight, free }`. Everything else (UI badges, `/v1/models`
 * display names) reads the parsed shape.
 *
 * ⚠️ 缺失 `weight` 一律保持 undefined（= 不知道），绝不回落成 0：minimax / zcode /
 * gemini / codearts / comate 这些渠道的目录里根本没有倍率字段，把「不知道」当成
 * 免费模型会让用户按免费额度选一个按量计费的模型。
 */
import type { ChannelModelInfo, ChannelModelSource } from '../../../shared/channels'
import type { ModelCapabilityHint } from '../../../shared/types.ts'
import { parseSlotBoundary, type DiscountWindow } from '../../../shared/discountWindow.ts'

/** `名称 · 免费` / `名称 · x1.5` / `名称 · x0.2→x0.1`。 */
const LABEL_SUFFIX = /^(.*?)\s*·\s*(免费|x\d+(?:\.\d+)?(?:\s*→\s*x\d+(?:\.\d+)?)?)$/

/**
 * `名称 · x0.03 SG`：倍率后面还跟着「同名变体」标记（buddy / workbuddy 在远端
 * 给两条不同 id 配同一个 name 时追加，见 `vendor/channel-pack/src/buddy-adapter.ts`
 * 的 `displaySuffix`）。
 *
 * 名字**原样保留**（含倍率与变体）：变体是这两条同名模型唯一的区分键，拆掉它，
 * `syncProviders` 的同名去重就会吞掉一条模型；只把倍率拆出来给路由用。
 */
const LABEL_SUFFIX_WITH_VARIANT =
  /^(.*?)\s*·\s*(免费|x\d+(?:\.\d+)?(?:\s*→\s*x\d+(?:\.\d+)?)?)\s+([A-Za-z0-9][A-Za-z0-9_-]*)$/

export interface ParsedModelLabel {
  name: string
  free: boolean
  weight?: number
  baseWeight?: number
}

/** 把展示名拆成「干净的名字 + 倍率」。识别不了就原样返回，不猜。 */
export function splitModelLabel(raw: unknown): ParsedModelLabel {
  const label = typeof raw === 'string' ? raw.trim() : ''
  const match = LABEL_SUFFIX.exec(label)
  if (match === null) {
    const withVariant = LABEL_SUFFIX_WITH_VARIANT.exec(label)
    if (withVariant === null) return { name: label, free: false }
    return parseRate(label, withVariant[2])
  }

  return parseRate(match[1].trim(), match[2])
}

/** 名字与倍率标记 → 归一结果。`name` 由调用方决定（变体形态保留原样）。 */
function parseRate(name: string, marker: string): ParsedModelLabel {
  if (marker === '免费') return { name, free: true, weight: 0 }

  const values = marker.split('→').map(part => Number(part.trim().slice(1)))
  if (values.some(value => !Number.isFinite(value))) return { name, free: false }

  const weight = values[values.length - 1]
  return {
    name,
    free: weight === 0,
    weight,
    ...(values.length > 1 ? { baseWeight: values[0] } : {}),
  }
}

/**
 * 把 `model.list` 的返回值归一化成目录条目。
 *
 * 畸形输入一律跳过（这是外部数据），`isFree` 照实透传 —— 上游没写就保持未知，
 * 与 `model.list` 端点「缺失即不推导」的口径一致。
 */
export function readModelList(value: unknown): ChannelModelInfo[] {
  const models = (value as { models?: unknown } | undefined)?.models
  if (!Array.isArray(models)) return []

  const out: ChannelModelInfo[] = []
  for (const entry of models) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (id.length === 0) continue

    const label = splitModelLabel(record.name ?? id)
    const declaredFree = record.isFree === true
    // 渠道包上抛的定时折扣（`RpcModelDiscount`）：窗口 + 窗口内的价。地址是
    // **外部数据**，逐字段收敛，读不懂的字段一律丢弃 —— 一个被误读的时段会
    // 让宿主整天按折后价计分（`discountWindow.ts` 把「读不懂」读成「一直生效」）。
    const discount = readDiscount(record.discount)
    // 免费的**唯一判据是消耗权重为 0**：上游的 `isFree` 只在没有倍率标注时
    // 等义为权重 0；一旦展示名里写了 `x2`，就以权重为准（权重与标记冲突时
    // 权重优先），否则会把按量计费的模型标成免费。
    const weight = label.weight ?? (declaredFree ? 0 : undefined)
    // 窗口内生效的价：渠道包明确上抛的那个最权威；只报了 `x0.5→x0.2` 而没报窗口
    // 时，展示名里的折后价就是窗口价（那是渠道自己印的）。两者都没有 = 没有时变价。
    const promoWeight = discount?.weight ?? (discount === undefined ? undefined : weight)
    // 原价：同样以渠道包为准。展示名里的箭头只在窗口**开着**时印出来，所以窗口外
    // 采集的目录根本看不到原价 —— 恰好 `discount.baseWeight` 补上这一半。
    const baseWeight = discount?.baseWeight ?? label.baseWeight
    out.push({
      id,
      name: label.name,
      free: weight === 0,
      disabled: record.disabled === true,
      dead: record.dead === true,
      ...(weight === undefined ? {} : { weight }),
      ...(baseWeight === undefined ? {} : { baseWeight }),
      ...(promoWeight === undefined ? {} : { promoWeight }),
      ...(discount?.window === undefined ? {} : { discountWindow: discount.window }),
      // 模态同样「缺失即未知」，不推导。
      ...(typeof record.supportsImage === 'boolean' ? { supportsImage: record.supportsImage } : {}),
      // `model.list` 目前不带窗口；两种拼写都认，为的是同一份归一化代码也能吃
      // `/v1/models` 视图（见 `attachContextWindows`）。非正整数一律当没说。
      ...positiveInt(record.context_window ?? record.contextWindow) !== undefined
        ? { contextWindow: positiveInt(record.context_window ?? record.contextWindow) }
        : {},
      // 输出上限同窗口口径：只认上游明说的数，缺失保持未知。
      ...positiveInt(
        record.max_output_tokens ?? record.maxOutputTokens ?? record.max_completion_tokens,
      ) !== undefined
        ? {
            maxOutputTokens: positiveInt(
              record.max_output_tokens ?? record.maxOutputTokens ?? record.max_completion_tokens,
            ),
          }
        : {},
    })
  }
  return out
}

/**
 * Read the catalogue origin the pack reports alongside `models`.
 *
 * Anything outside the known union is treated as **absent** (normal upstream
 * path): a typo in a future pack must not make the UI warn about a fallback
 * that did not happen.
 */
export function readModelListSource(value: unknown): ChannelModelSource | undefined {
  const source = (value as { source?: unknown } | undefined)?.source
  return source === 'upstream' || source === 'official-cache' || source === 'static-fallback'
    ? source
    : undefined
}

/** 读渠道包上抛的目录失败原因；只认非空字符串，避免外部数据撑爆面板。 */
export function readModelListNote(value: unknown): { note?: string } {
  const note = (value as { note?: unknown } | undefined)?.note
  return typeof note === 'string' && note.trim() !== ''
    ? { note: note.slice(0, 600) }
    : {}
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

/**
 * 渠道包上抛的 `RpcModelDiscount` → 宿主的 `{ weight, window }`。
 *
 * 这是**外部数据**（渠道包是 vendored 的另一套代码，将来还会变），所以逐字段
 * 收窄，读不懂就丢。宁可当作「没有时变价」，也不要把一个半懂的窗口交给
 * `discountWindow.ts` —— 那里「读不懂的时段」按「一直生效」处理，一个残缺窗口
 * 会让整天的价都按折后算。
 */
function readDiscount(value: unknown): {
  weight?: number
  baseWeight?: number
  window?: DiscountWindow
} | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>

  const weight = typeof raw.weight === 'number' && Number.isFinite(raw.weight) && raw.weight >= 0
    ? raw.weight
    : undefined
  const baseWeight = typeof raw.baseWeight === 'number' && Number.isFinite(raw.baseWeight)
    && raw.baseWeight >= 0
    ? raw.baseWeight
    : undefined

  const window: {
    daily?: { start: string; end: string }[]
    timezone?: string
    validFrom?: number
    validUntil?: number
  } = {}
  if (Array.isArray(raw.daily)) {
    const daily: { start: string; end: string }[] = []
    for (const entry of raw.daily as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue
      const slot = entry as Record<string, unknown>
      // 两侧都必须能解析成钟点，否则整个时段丢掉（不是「当成整天」）。
      if (parseSlotBoundary(slot.start) === undefined || parseSlotBoundary(slot.end) === undefined) continue
      daily.push({ start: String(slot.start).trim(), end: String(slot.end).trim() })
    }
    if (daily.length > 0) window.daily = daily
  }
  if (typeof raw.timezone === 'string' && raw.timezone.trim().length > 0) {
    window.timezone = raw.timezone.trim()
  }
  const validFrom = epochMs(raw.validFrom)
  if (validFrom !== undefined) window.validFrom = validFrom
  const validUntil = epochMs(raw.validUntil)
  if (validUntil !== undefined) window.validUntil = validUntil

  const hasWindow = Object.keys(window).length > 0
  if (weight === undefined && baseWeight === undefined && !hasWindow) return undefined
  return {
    ...(weight === undefined ? {} : { weight }),
    ...(baseWeight === undefined ? {} : { baseWeight }),
    ...(hasWindow ? { window } : {}),
  }
}

function epochMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/**
 * 把 `/v1/models` 视图里的 `context_window` 合并进 `model.list` 目录。
 *
 * ## 为什么要两个源
 *
 * `model.list` 是唯一知道**倍率**与 `disabled`/`dead` 的地方，但它不带上下文窗口；
 * `bridge.models()`（OpenAI 形状）反过来带 `context_window` 却没有倍率。少任何一边
 * 都会瞎：只用前者，`auto` 路由会把所有渠道看成 64K 装不下（实测 TRAE 单请求
 * 503K 且 0 错误），只用后者则会把按量计费模型显示成免费。
 *
 * ## 匹配口径
 *
 * 渠道内部 id 形如 `<channel>/<model>`，视图里也可能是同样形态或已剥前缀，所以
 * 同时按「原样 id」与「去掉 `<channel>/` 后的裸 id」两把钥匙找，命中即取。
 * 视图缺某个模型（未启用、被裁剪）时该条**保持未知**，不回落默认值。
 *
 * 返回新数组，绝不原地改入参。
 */
export function attachContextWindows(
  models: readonly ChannelModelInfo[],
  view: readonly Record<string, unknown>[],
): ChannelModelInfo[] {
  const limits = new Map<string, { contextWindow?: number; maxOutputTokens?: number }>()
  const register = (key: string, value: { contextWindow?: number; maxOutputTokens?: number }): void => {
    const existing = limits.get(key) ?? {}
    limits.set(key, {
      ...(value.contextWindow === undefined ? {} : { contextWindow: value.contextWindow }),
      ...(value.maxOutputTokens === undefined ? {} : { maxOutputTokens: value.maxOutputTokens }),
      ...existing,
    })
  }
  for (const entry of view) {
    if (typeof entry !== 'object' || entry === null) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const contextWindow = positiveInt(entry.context_window ?? entry.contextWindow)
    const maxOutputTokens = positiveInt(
      entry.max_output_tokens ?? entry.maxOutputTokens ?? entry.max_completion_tokens,
    )
    if (id.length === 0 || (contextWindow === undefined && maxOutputTokens === undefined)) continue
    const value = {
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    }
    register(id, value)
    const slash = id.indexOf('/')
    if (slash > 0) register(id.slice(slash + 1), value)
  }
  if (limits.size === 0) return [...models]

  // `model.list` 给的是**裸 id**，而视图建表时同时登记了「完整 id」与「剥掉
  // `<channel>/` 的裸 id」，所以这里一次查得到；若目录条目本身已带前缀也能命中。
  return models.map(model => {
    const found = limits.get(model.id)
    if (found === undefined) return { ...model }
    return {
      ...model,
      ...(found.contextWindow === undefined ? {} : { contextWindow: found.contextWindow }),
      ...(found.maxOutputTokens === undefined ? {} : { maxOutputTokens: found.maxOutputTokens }),
    }
  })
}

/**
 * 目录条目 → `auto` 路由用的能力标注。
 *
 * 只写目录**明确说了**的字段：`supportsImage` 缺失表示渠道没给模态信息，
 * 不能写成 `no`；倍率缺失同理。没有任何已知字段时返回 `undefined`，调用方据此
 * 不写记录（保持未知）。
 *
 * `free` 有两个方向，但都必须是**证据**而不是默认值：
 * - `· 免费` 标签 / 上游 `isFree: true` → `free: true`；
 * - 明确的正倍率（`· x1.5`、`x0.2→x0.1`）→ `free: false`：按倍率扣积分就不可能
 *   同时是免费模型，这是从渠道自己的报价读出来的，不是「没标注折成 false」；
 * - 倍率缺失（trae / minimax 这类不报倍率的渠道）→ 两个都不写，保持未知。
 */
export function capabilityHintOf(model: ChannelModelInfo): ModelCapabilityHint | undefined {
  const hint: ModelCapabilityHint = {}
  if (model.supportsImage !== undefined) hint.vision = model.supportsImage ? 'yes' : 'no'
  if (model.weight !== undefined) hint.weight = model.weight
  // 原价与折后价都要带上（2026-11-16）。旧实现只写 `weight`，把渠道自己印在
  // 展示名里的 `x0.5→x0.2` 前半段丢掉了 —— 于是宿主只知道此刻的价，不知道
  // 它在窗口外是多少，也就无从在窗口边界上切换。
  if (model.baseWeight !== undefined) hint.baseWeight = model.baseWeight
  if (model.promoWeight !== undefined) hint.promoWeight = model.promoWeight
  if (model.discountWindow !== undefined) hint.discountWindow = model.discountWindow
  if (model.free) hint.free = true
  else if (model.weight !== undefined && model.weight > 0) hint.free = false
  // 窗口只在渠道包明确说了时才写。写成 0 或猜一个值，会让 `auto` 在长上下文请求上
  // 把这条渠道直接判成「装不下」而排除掉（`autoRouting.ts` 拿 `contextTokens` 硬过滤）。
  if (model.contextWindow !== undefined) hint.contextTokens = model.contextWindow
  // 输出上限同一个口径：只写明说的数。缺失不写，路由据此不罚。
  if (model.maxOutputTokens !== undefined) hint.maxOutputTokens = model.maxOutputTokens
  return Object.keys(hint).length > 0 ? hint : undefined
}

/**
 * 把模型名补成渠道 Worker 要求的 `<channel>/<model>` 形状。
 *
 * ## 为什么需要它（2026-11-01 192.168.85.131 实测 8 笔 400）
 *
 * 目录里可能留着**旧写法**的行：展示名是 `opencode/big-pickle`，`actualModelId`
 * 却是**裸** `big-pickle`（改名之前，展示名本身就是 `<channel>/<id>`，映射值只留
 * 了 id）。`channelPack/worker.ts` 的请求前校验按**第一个 `/`** 切出渠道 id 与模型
 * id，裸 id 直接 400 `模型 ID 无效：big-pickle` —— 于是一条明明还在
 * `/v1/models` 里广告的名字，每次请求都在自己进程里被拒掉，而且 400 不参与换家，
 * `auto` 撞上它就整场失败。
 *
 * 宿主手里**一直**有那条渠道的 id（provider 记录），只是转发时把它丢了。这里补回来。
 *
 * 规则（顺序即优先级）：
 * - 已经带**本渠道**前缀 → 原样（多数请求走这一格，不做任何字符串手术）；
 * - 裸名（无 `/`）→ 补 `<channelId>/`；
 * - 带的是**别家**前缀（`other/x`）→ 原样返回：那是用户自己写的映射，改它等于
 *   替他改意图；真要出错也该由那条映射的归属来解释，不在这里悄悄换掉目标。
 */
export function qualifyChannelModel(channelId: string, model: string): string {
  const trimmed = model.trim()
  if (trimmed.length === 0) return trimmed
  const slash = trimmed.indexOf('/')
  if (slash < 0) return `${channelId}/${trimmed}`
  if (trimmed.slice(0, slash) === channelId) return trimmed
  return trimmed
}

/**
 * 去掉**本渠道**前缀后的裸模型名；不是本渠道前缀就原样返回。
 *
 * 限流镜像的键必须统一成裸名：同一份读数有两个调用方 —— 预热用目录里的裸 id
 * （`hy4flash-free`），选路用映射后的 `actualModelId`（`buddy/hy4flash-free`）。
 * 两条路各写各的，镜像里就是两把键，而查询只命中其中一把：2026-11-17 实测
 * 路由页 `blocked` 对渠道限流恒为 0、账号页却在报「限流中」—— 用户读到的是
 * 一个自相矛盾的两处读数。
 */
export function bareChannelModelId(channelId: string, model: string): string {
  const trimmed = model.trim()
  const prefix = `${channelId}/`
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed
}
