/**
 * 视觉读图两段式（PLAN-vision-relay，2026-11-19 用户批准）。
 *
 * 触发条件是「这一轮**真正服务的模型**不能收图」，不是「请求带图」：
 * - 目标已标注 vision=yes（路由池里有视觉候选 / 具名目标是视觉模型）→ 直发，本模块零介入；
 * - 路由池视觉候选为空、或钉住的模型收不下图、或具名目标 vision≠yes → 先把全部图片
 *   部件交给一个**免费**视觉模型转述成自解释文本标记，再按原文本目标继续。
 *
 * 只读判据、不新造：能不能收图复用选路同一套标注层（`capabilityOfCandidate`），
 * 本模块只做「转述」这件事。
 *
 * 铁律边界：图片**全部转述、绝不删除**（当轮 + 历史 + 工具结果）。1.8.29 的事故是
 * 「静默丢图」；替换成带出处的文本标记是合法形态。同一张图按内容哈希缓存转述文本，
 * 历史前缀逐字节稳定，prompt cache 不受措辞漂移影响。
 *
 * 隔离：转述请求走 `probe: true` 通路（不占 AIMD、不进 Bandit/冷却、独立 `kind:'probe'`
 * 日志行），usage 不并入主请求。主响应带 `X-ModelPort-Vision-Relay`。
 *
 * ⚠️ 模块加载纪律：`store` / `autoRouter` / `forwarder` 只做**动态导入**。它们带着
 * 无扩展名的值导入，Node 原生 TS 剥壳的单测一旦静态加载整条链就 `ERR_MODULE_NOT_FOUND`；
 * 纯判据部分（收集/触发/替换/读图器链）保持零重依赖，测试才能直接 import 本文件。
 */
import { createHash, randomUUID } from 'node:crypto'
import { capabilityOfCandidate, profileRequest } from './autoRouting.ts'
import type { PoolStrategyCandidate } from './autoRouting.ts'
import { isUpstreamCatalogMissError, parseRetryAfterSeconds } from './failover.ts'
import { isCatalogMissCoolingDown } from './modelCatalogCooldown.ts'
import { getAggregateEntry } from '../providers/aggregate/registry.ts'
import { aggregateCostOf } from '../../shared/aggregateCost.ts'
import { normalizeVisionRelay, type VisionRelaySettings } from '../../shared/visionRelayConfig.ts'
import type { ChatCompletionRequest, ChatMessage, ForwardResult } from './types.ts'
import type { AutoRouteDecision } from './autoRouter'
import type { RequestLogEntry } from '../../shared/types.ts'

/** 转述指令（GATEWAY-TEXT: vision-relay-prompt）。固定模板：只报告图片内容，不回答问题。 */
const RELAY_PROMPT = 'Transcribe all visible text in this image verbatim, then describe its layout, colors, objects, charts and data precisely. Do not answer any question about the image; only report what it shows.'
/** 模板版本：改 RELAY_PROMPT 必须递增，否则旧缓存会冒充新模板的产物。 */
const RELAY_TEMPLATE_VERSION = 1
const RELAY_MAX_TOKENS = 2048
/** 整条 hop 的墙钟上限（含全部读图器与多图）。 */
const RELAY_WALL_CLOCK_MS = 30_000
/** 单个读图器单次尝试的墙钟上限（现网唯一能成的 WorkBuddy 单次约 11–16 s，留出余量）。 */
const RELAY_READER_TIMEOUT_MS = 20_000
/** 429 / 目录缺失的读图器冷却：默认 60 s，显式 Retry-After 更长时取它（封顶 5 min）。 */
const RELAY_FAILURE_COOLDOWN_MS = 60_000
const RELAY_FAILURE_COOLDOWN_MAX_MS = 5 * 60_000
/** 转述缓存：LRU 64 条。 */
const RELAY_CACHE_LIMIT = 64

const relayCache = new Map<string, string>()
/**
 * 读图器短时冷却表（纯内存，不进选路状态）：键为 `${providerId}\u0000${displayName}`。
 *
 * 2026-12 现网教训：OVH 两个免费视觉模型按 per-IP 限流持续 429、ModelScope 两个
 * 模型报 `has no provider supported`；转述 hop 是 `probe: true`，这些失败不进
 * `accountRuntime` / `modelCatalogCooldown`，于是每个带图请求都把相同的坏读图器
 * 排在链首，逐个重试 3 次（5s + 15s 退避）烧掉 50 s，最后只剩 10 s 给唯一能
 * 成功的 WorkBuddy 读图器（单次约 15 s）→ 60 s 超时 → 503 `vision required`。
 *
 * 这里只记忆「这一家此刻供不了读图」，到期自动回池；成功立即清除；绝不碰选路、
 * 账号冷却或 `/v1/models` 广告口径。
 */
const readerCooldowns = new Map<string, number>()

function readerKeyOf(reader: RelayReader): string {
  return `${reader.providerId}\u0000${reader.displayName}`
}

/** 读图器是否在短时冷却里。 */
export function isRelayReaderCoolingDown(reader: RelayReader, now: number = Date.now()): boolean {
  const until = readerCooldowns.get(readerKeyOf(reader))
  if (until === undefined) return false
  if (until <= now) {
    readerCooldowns.delete(readerKeyOf(reader))
    return false
  }
  return true
}

/** 读图器失败后的短时避让时长（纯函数，供测试对拍）。 */
export function relayFailureCooldownMs(
  status: number | undefined,
  error: string | undefined,
  retryAfter: string | undefined,
): number {
  let ms = RELAY_FAILURE_COOLDOWN_MS
  if (status === 429) {
    const seconds = parseRetryAfterSeconds(retryAfter)
    if (seconds !== undefined) {
      ms = Math.min(RELAY_FAILURE_COOLDOWN_MAX_MS, Math.max(ms, Math.round(seconds * 1000)))
    }
  }
  // 目录缺失 / 模型暂无可用推理服务是确定性失败，不因短 60 s 反复撞墙：
  // 无论上游把这句话装在 400、403 还是 5xx 里，都给更长的冷却。
  if (isUpstreamCatalogMissError(error)) {
    ms = 10 * 60_000
  }
  return ms
}

/** 读图器短时失败冷却；显式 Retry-After 优先（封顶 5 min）。 */
export function coolDownRelayReader(
  reader: RelayReader,
  status: number | undefined,
  error: string | undefined,
  retryAfter: string | undefined,
  now: number = Date.now(),
): void {
  readerCooldowns.set(readerKeyOf(reader), now + relayFailureCooldownMs(status, error, retryAfter))
}

/** 仅测试用：清空读图器短时冷却。 */
export function clearRelayReaderCooldowns(): void {
  readerCooldowns.clear()
}

function cacheKeyOf(url: string, reader: string): string {
  return createHash('sha256')
    .update(`${RELAY_TEMPLATE_VERSION}\u0000${reader}\u0000${url}`)
    .digest('hex')
}

function cacheGet(key: string): string | undefined {
  const hit = relayCache.get(key)
  if (hit === undefined) return undefined
  // LRU：命中的条目移到队尾
  relayCache.delete(key)
  relayCache.set(key, hit)
  return hit
}

function cacheHas(key: string): boolean {
  return relayCache.has(key)
}

function cacheSet(key: string, value: string): void {
  if (relayCache.size >= RELAY_CACHE_LIMIT) {
    const oldest = relayCache.keys().next().value
    if (oldest !== undefined) relayCache.delete(oldest)
  }
  relayCache.set(key, value)
}

/** 仅测试用：清空转述缓存。 */
export function clearVisionRelayCache(): void {
  relayCache.clear()
}

/** 转述替换标记（GATEWAY-TEXT: vision-relay-marker）：自解释、无任何行为指令。 */
export function relayMarkerText(reader: string, description: string): string {
  return `[Image relayed via ${reader}: ${description}]`
}

/** 一个待转述的图片部件。 */
export interface RelayImageRef {
  messageIndex: number
  partIndex: number
  url: string
}

const RELAYABLE_PART_TYPES = new Set(['image_url', 'input_image', 'image'])
/** 这些部件也算「视觉输入」，但读图器转述不了：出现即整条 hop 放弃（走原 503）。 */
const UNRELAYABLE_VISION_TYPES = new Set(['file', 'file_url', 'video_url'])

function partTypeOf(part: unknown): string | undefined {
  if (typeof part !== 'object' || part === null) return undefined
  const type = (part as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}

function partUrlOf(part: unknown): string | undefined {
  if (typeof part !== 'object' || part === null) return undefined
  const record = part as Record<string, unknown>
  const imageUrl = record.image_url
  if (typeof imageUrl === 'object' && imageUrl !== null) {
    const url = (imageUrl as { url?: unknown }).url
    if (typeof url === 'string' && url.length > 0) return url
  }
  const url = record.url
  return typeof url === 'string' && url.length > 0 ? url : undefined
}

/**
 * 收集请求里**全部**图片部件（当轮 + 历史 + 工具结果）。
 * 返回 `null` = 不能转述：没有图片、或有读图器处理不了的视觉部件（file/video）。
 */
export function collectRelayImages(request: ChatCompletionRequest): RelayImageRef[] | null {
  const images: RelayImageRef[] = []
  for (let mi = 0; mi < request.messages.length; mi++) {
    const content = request.messages[mi]?.content
    if (!Array.isArray(content)) continue
    for (let pi = 0; pi < content.length; pi++) {
      const type = partTypeOf(content[pi])
      if (type === undefined) continue
      if (UNRELAYABLE_VISION_TYPES.has(type)) return null
      if (!RELAYABLE_PART_TYPES.has(type)) continue
      const url = partUrlOf(content[pi])
      if (url === undefined) return null
      images.push({ messageIndex: mi, partIndex: pi, url })
    }
  }
  return images.length === 0 ? null : images
}

/**
 * 路由路径的触发判据：`select` 自己就是「这一轮服务谁」的权威答案，与派发同源。
 * 候选非空 = 有能收图的候选（硬过滤保证）⇒ 不介入；
 * 候选为空且缺的正是 vision（整池或钉住的模型）⇒ 值得一次转述。
 */
export function routeDecisionNeedsVisionRelay(
  decision: Pick<AutoRouteDecision, 'profile' | 'candidates' | 'missing' | 'pinBlocked'>
): boolean {
  if (!decision.profile.needsVision) return false
  if (decision.candidates.length > 0) return false
  if (decision.missing.includes('vision')) return true
  return decision.pinBlocked?.missing.includes('vision') === true
}

/**
 * 把图片部件原位替换成转述文本标记。返回**新对象**，绝不就地修改；
 * `signal` 是不可枚举属性，展开会丢，这里原样挂回去。
 */
export function replaceRelayImages(
  request: ChatCompletionRequest,
  images: readonly RelayImageRef[],
  descriptions: ReadonlyMap<string, { description: string; reader: string }>,
): ChatCompletionRequest {
  const byMessage = new Map<number, Map<number, { description: string; reader: string }>>()
  for (const image of images) {
    const replacement = descriptions.get(image.url)
    if (replacement === undefined) continue
    let parts = byMessage.get(image.messageIndex)
    if (parts === undefined) {
      parts = new Map()
      byMessage.set(image.messageIndex, parts)
    }
    parts.set(image.partIndex, replacement)
  }
  const messages: ChatMessage[] = request.messages.map((message, mi) => {
    const parts = byMessage.get(mi)
    if (parts === undefined || !Array.isArray(message.content)) return message
    const content = message.content.map((part, pi) => {
      const replacement = parts.get(pi)
      return replacement === undefined
        ? part
        : { type: 'text' as const, text: relayMarkerText(replacement.reader, replacement.description) }
    })
    return { ...message, content }
  })
  const next: ChatCompletionRequest = { ...request, messages }
  const signal = request.signal
  if (signal !== undefined) {
    Object.defineProperty(next, 'signal', { value: signal, enumerable: false, configurable: true })
  }
  return next
}

/** 读图器候选。 */
export interface RelayReader {
  providerId: string
  providerName: string
  displayName: string
  actualModelId: string
  accountId: string
  accountName: string
}

/** 目标模型收不收图（与选路/hardFilter 同一判据 `capabilityOfCandidate`）。 */
export function acceptsRelayImages(candidate: PoolStrategyCandidate): boolean {
  return capabilityOfCandidate(candidate).vision === 'yes'
}

/** 免费判据：目录免费/官方免费/手工标了免费；`included`（套餐内）不算免费。 */
function isFreeRelayCandidate(candidate: PoolStrategyCandidate): boolean {
  if (candidate.costClass === 'free') return true
  if (candidate.costClass === 'included') return false
  return candidate.costBucket === 'free'
}

/** 排序权重：官方免费证据 0 < 目录免费 1 < 元路由（随机派模型）2。 */
function relayEvidenceRank(candidate: PoolStrategyCandidate): number {
  if (candidate.providerId === 'open_router' && candidate.actualModelId === 'openrouter/free') return 2
  if (candidate.providerType !== 'aggregate') return 1
  const entry = getAggregateEntry(candidate.providerId)
  if (entry === undefined) return 1
  const signal = aggregateCostOf({
    entryId: entry.id,
    modelId: candidate.actualModelId,
    ...(entry.freeModelsHint ? { freeModelsHint: entry.freeModelsHint } : {}),
  })
  return signal.evidence === 'official' ? 0 : 1
}

/**
 * 读图器候选链（纯函数，供测试与主流程共用）。
 * - 显式 `reader`：按显示名或 `<provider>/<model>` 精确命中，必须是 vision=yes；失败不换家。
 * - 自动：vision=yes 且免费的模型，官方免费证据优先，元路由最后；同模型只留一个账号。
 */
export function relayReaderChainOf(
  pool: readonly PoolStrategyCandidate[],
  explicitReader?: string,
  options: { includePaid?: boolean } = {}
): RelayReader[] {
  const toReader = (candidate: PoolStrategyCandidate): RelayReader => ({
    providerId: candidate.providerId,
    providerName: candidate.providerName,
    displayName: candidate.displayName,
    actualModelId: candidate.actualModelId,
    accountId: candidate.accountId,
    accountName: '',
  })
  const visionCapable = pool.filter(acceptsRelayImages)
  if (explicitReader !== undefined && explicitReader.length > 0) {
    const wanted = explicitReader.trim().toLowerCase()
    const match = visionCapable.find(candidate =>
      candidate.displayName.trim().toLowerCase() === wanted
      || `${candidate.providerId}/${candidate.actualModelId}`.toLowerCase() === wanted)
    return match === undefined ? [] : [toReader(match)]
  }
  // 自动链仍只收免费模型（2026-11-19 拍板：绝不静默用付费模型）。设置页若想看
  // 全部可点名的视觉模型，用 `includePaid: true`；成本门槛是拍板语义，不随
  // `ignoreTransientAvailability` 这类诊断口径松动。
  const seen = new Set<string>()
  const deduped: PoolStrategyCandidate[] = []
  for (const candidate of visionCapable.filter(item => options.includePaid === true || isFreeRelayCandidate(item))) {
    const key = `${candidate.providerId}\u0000${candidate.displayName}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(candidate)
  }
  return deduped
    .map((candidate, index) => ({ candidate, index, rank: relayEvidenceRank(candidate) }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map(entry => toReader(entry.candidate))
}

/**
 * 自动读图链：当前可派的免费读图器在前，**正在限流的免费读图器附在末尾兜底**。
 *
 * `relayCandidatePool()` 默认会扣掉模型级限流 / 当日上限 / 冷却。那对选路是对的，
 * 但对读图 hop 是致命的：2026-11-30 20:54–20:59 的 `auto` 请求跑满 60 s 后拿到
 * 503 `vision required`，转述日志里只有 OVH 429 与 Raccoon 登录过期 —— 当时唯一
 * 能读图的 WorkBuddy 免费模型正在限流，被采集层静默剔掉，一次都没被试过。
 *
 * 这里不改成本门槛（兜底项仍由 `relayReaderChainOf` 的免费判据筛），也不把限流项
 * 抬到前面：只在可用链之后追加，只有前面的都失败才会付那笔往返。显式点名的 reader
 * 本来就按目录找（`ignoreTransientAvailability`），不走这条兜底。
 */
export function relayReaderChainWithFallback(
  availablePool: readonly PoolStrategyCandidate[],
  fullPool: readonly PoolStrategyCandidate[],
): RelayReader[] {
  const chain = relayReaderChainOf(availablePool)
  const seen = new Set(chain.map(reader => `${reader.providerId}\u0000${reader.displayName}`))
  for (const reader of relayReaderChainOf(fullPool)) {
    const key = `${reader.providerId}\u0000${reader.displayName}`
    if (seen.has(key)) continue
    seen.add(key)
    chain.push(reader)
  }
  return chain
}

/** base64 data URL 的字节数（解码后）；估算误差只在 padding，上限判断足够。 */
function dataUrlBytes(url: string): number | undefined {
  if (!url.startsWith('data:')) return undefined
  const comma = url.indexOf(',')
  if (comma < 0) return undefined
  const payload = url.slice(comma + 1)
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}

function bodyOf(result: ForwardResult): Record<string, unknown> | undefined {
  return typeof result.body === 'object' && result.body !== null
    ? result.body as Record<string, unknown>
    : undefined
}

function contentOf(result: ForwardResult): string | undefined {
  const choices = bodyOf(result)?.choices
  if (!Array.isArray(choices) || choices.length === 0) return undefined
  const message = (choices[0] as { message?: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string' && content.trim().length > 0) return content.trim()
  return undefined
}

/**
 * 这一张图此刻可用的读图器：短时冷却里的跳过，但它已经缓存过这张图的转述文本时
 * 仍可用（命中缓存不打上游）。
 */
export function activeRelayReaders(
  chain: readonly RelayReader[],
  url: string,
  now: number = Date.now(),
): RelayReader[] {
  return chain.filter(reader =>
    (!isRelayReaderCoolingDown(reader, now)
      && !isCatalogMissCoolingDown(reader.providerId, reader.actualModelId, now))
    || cacheHas(cacheKeyOf(url, reader.displayName))
  )
}

interface AttemptOutcome {
  description: string | null
  /** true = 值得换下一个读图器；false = 客户端已中止或预算耗尽，整条 hop 必须停。 */
  continueChain: boolean
}

/**
 * 一次读图尝试 = 一次上游请求，**同一读图器内不再退避重试**。
 *
 * 旧实现每个 429 读图器固定退避 3 次（5 s + 15 s），两个 OVH 就烧掉 50 s，
 * 把唯一能成功的读图器挤出 60 s 墙钟。现在失败立即写短时冷却并换下一家：
 * 冷却跨请求生效，下一笔带图请求直接跳过坏读图器，不需要在同一笔里死等。
 */
async function relayOneImage(
  reader: RelayReader,
  url: string,
  parentSignal: AbortSignal | undefined,
  deadline: number,
  maxImageBytes: number,
): Promise<AttemptOutcome> {
  const cacheKey = cacheKeyOf(url, reader.displayName)
  const cached = cacheGet(cacheKey)
  if (cached !== undefined) return { description: cached, continueChain: true }

  const bytes = dataUrlBytes(url)
  if (bytes !== undefined && bytes > maxImageBytes) {
    // 超大图不静默压缩：判失败，走原 503
    return { description: null, continueChain: true }
  }

  const remaining = deadline - Date.now()
  if (remaining <= 0 || parentSignal?.aborted === true) {
    return { description: null, continueChain: false }
  }

  // 重模块只在这里动态导入（见模块头：测试要能静态 import 本文件的纯判据）
  const [{ storeManager }, { requestForwarder }] = await Promise.all([
    import('../store/store.ts'),
    import('./forwarder.ts'),
  ])
  const account = storeManager.getAccountById(reader.accountId, true)
  const provider = storeManager.getProviderById(reader.providerId)
  if (account === undefined || provider === undefined) {
    return { description: null, continueChain: true }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.min(remaining, RELAY_READER_TIMEOUT_MS))
  const signal = parentSignal === undefined
    ? controller.signal
    : AbortSignal.any([parentSignal, controller.signal])
  const requestId = `vr_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const startedAt = Date.now()
  const relayRequest: ChatCompletionRequest = {
    model: reader.actualModelId,
    messages: [{
      role: 'user',
      // GATEWAY-TEXT: vision-relay-prompt — 读图器的固定转述指令，只进这一笔 hop 请求
      content: [
        { type: 'text', text: RELAY_PROMPT },
        { type: 'image_url', image_url: { url } },
      ],
    }],
    max_tokens: RELAY_MAX_TOKENS,
    stream: false,
    requestId,
    signal,
  }
  let result: ForwardResult
  try {
    result = await requestForwarder.forwardChatCompletion(
      relayRequest,
      account,
      provider,
      reader.actualModelId,
      {
        requestId,
        providerId: reader.providerId,
        accountId: reader.accountId,
        model: reader.actualModelId,
        actualModel: reader.actualModelId,
        startTime: startedAt,
        isStream: false,
      },
      { maxRetries: 0, probe: true },
    )
  } finally {
    clearTimeout(timer)
  }
  logRelayAttempt(storeManager, reader, provider.name ?? reader.providerId, requestId, startedAt, result)
  if (result.success) {
    const description = contentOf(result)
    if (description !== undefined) {
      readerCooldowns.delete(readerKeyOf(reader))
      cacheSet(cacheKey, description)
      return { description, continueChain: true }
    }
    // 200 但正文为空（推理耗尽预算）：读图器此刻不可用，短时避让、换下一个
    coolDownRelayReader(reader, 200, undefined, undefined)
    return { description: null, continueChain: true }
  }
  coolDownRelayReader(reader, result.status, result.error, result.retryAfter)
  return { description: null, continueChain: true }
}

/** 转述行的独立日志（`kind:'probe'`：不并入主请求统计与 usage）。 */
function logRelayAttempt(
  store: { addRequestLog: (entry: Omit<RequestLogEntry, 'id'>) => unknown },
  reader: RelayReader,
  providerName: string,
  requestId: string,
  startedAt: number,
  result: ForwardResult,
): void {
  const statusCode = result.status ?? (result.success ? 200 : 0)
  const body = bodyOf(result)
  const usage = typeof body?.usage === 'object' && body.usage !== null
    ? body.usage as { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } }
    : undefined
  store.addRequestLog({
    timestamp: startedAt,
    kind: 'probe',
    status: result.success ? 'success' : 'error',
    statusCode,
    requestId,
    method: 'POST',
    url: '/__modelport/vision-relay',
    model: reader.displayName,
    actualModel: reader.actualModelId,
    providerId: reader.providerId,
    providerName,
    accountId: reader.accountId,
    accountName: reader.accountName || reader.accountId,
    responseStatus: statusCode,
    latency: result.latency ?? Math.max(0, Date.now() - startedAt),
    isStream: false,
    ...(result.error === undefined ? {} : { errorMessage: result.error }),
    ...(result.status === undefined ? {} : { upstreamStatus: result.status }),
    ...(typeof usage?.prompt_tokens === 'number' && typeof usage?.completion_tokens === 'number'
      ? {
          usage: {
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
            ...(typeof usage.prompt_tokens_details?.cached_tokens === 'number'
              ? { cacheReadTokens: usage.prompt_tokens_details.cached_tokens }
              : {}),
            source: 'upstream' as const,
          },
        }
      : {}),
  })
}

export interface VisionRelayOutcome {
  request: ChatCompletionRequest
  reader: string
  imagesRelayed: number
}

/**
 * 主入口：执行一次（或零次）读图 hop。返回 `null` 表示保持原请求不变。
 *
 * 调用方负责先判断「这一轮服务的模型收不下图」（路由路径用
 * `routeDecisionNeedsVisionRelay`，具名路径用 `autoRouter.visionOf`），
 * 本函数只回答「图转述成功了没有」。
 */
export async function applyVisionRelay(
  request: ChatCompletionRequest,
  rawSettings: unknown,
): Promise<VisionRelayOutcome | null> {
  const settings: VisionRelaySettings | undefined = normalizeVisionRelay(rawSettings)
  if (settings === undefined || settings.enabled !== true) return null
  if (!profileRequest(request).needsVision) return null
  const images = collectRelayImages(request)
  if (images === null) return null
  const { autoRouter } = await import('./autoRouter.ts')
  // 显式点名时按「目录里有没有这个读图器」找，而不是按「它此刻是否限流」找：
  // 用户已经承担了点名的代价，限流失败会落 probe 日志，但静默跳过只会让
  // 客户端拿到一句 `vision required`，永远不知道两段式为什没跑。
  // 自动链则在可用读图器之后追加「目录里有、此刻限流」的免费读图器：全被剔掉时
  // 不是直接放弃两段式，而是把它们作为最后手段试一次（仍绝不静默用付费模型）。
  const chain = settings.reader === undefined
    ? relayReaderChainWithFallback(
        autoRouter.relayCandidatePool(),
        autoRouter.relayCandidatePool({ ignoreTransientAvailability: true }),
      )
    : relayReaderChainOf(
        autoRouter.relayCandidatePool({ ignoreTransientAvailability: true }),
        settings.reader,
      )
  if (chain.length === 0) return null

  const deadline = Date.now() + RELAY_WALL_CLOCK_MS
  const descriptions = new Map<string, { description: string; reader: string }>()
  let lastReader: string | undefined
  for (const image of images) {
    if (descriptions.has(image.url)) continue
    // 自动链按短时冷却跳过刚失败的读图器；显式点名时尊重用户选择（且只有一家，
    // 单次尝试上限 20 s，不会像旧版那样退避 3 次烧满 60 s）。
    const readers = settings.reader === undefined ? activeRelayReaders(chain, image.url) : chain
    if (readers.length === 0) return null
    let relayed = false
    for (const reader of readers) {
      const outcome = await relayOneImage(reader, image.url, request.signal, deadline, settings.maxImageBytes)
      if (outcome.description !== null) {
        descriptions.set(image.url, { description: outcome.description, reader: reader.displayName })
        lastReader = reader.displayName
        relayed = true
        break
      }
      if (!outcome.continueChain) return null
    }
    if (!relayed) return null
  }
  if (lastReader === undefined) return null
  return {
    request: replaceRelayImages(request, images, descriptions),
    reader: lastReader,
    imagesRelayed: descriptions.size,
  }
}