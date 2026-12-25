/**
 * Types for the aggregated provider catalogue.
 *
 * The catalogue holds only standard, key-based (or key-less) HTTP endpoints.
 * Browser-login account channels and the responses-only relays are not listed:
 * their availability depends on other people's accounts or on a gate this app
 * cannot satisfy, which is exactly the class of integration that was retired.
 */

import type { AggregateCostSignal } from './aggregateCost.ts'
import type { DiscountWindow } from './discountWindow.ts'
import type { AggregateCreditSnapshot } from './aggregateCredit.ts'
import type {
  AggregateQuotaExhaustionRecord,
  AggregateQuotaExhaustionSummary,
} from './aggregateQuotaExhaustion.ts'
import type { PromptCacheCapability } from './promptCache.ts'
import type { DeclaredQuotaLimit } from './declaredQuota.ts'
import type { ModelsFetchReader } from './types.ts'
import type { AmdTokenFactoryDailyConfig } from './amdTokenFactory.ts'

export type AggregateCategory = 'apikey' | 'free-tier' | 'local'

/**
 * Wire protocol of an aggregate endpoint.
 *
 * - `openai-chat` - POST `<baseUrl>/chat/completions`
 * - `anthropic-messages` - POST `<baseUrl>/messages`, translated by `adapters/anthropic.ts`
 * - `openai-responses` - POST `<baseUrl>/responses`, translated **出向** by
 *   `shared/responsesWire.ts`: the app still speaks chat internally, and this wire
 *   exists for endpoints that only expose the Responses API.
 *
 * `openai-responses` names the **outbound** half only. The inbound client entry
 * (`POST /v1/responses`, translated by `shared/responsesInbound.ts` into the chat
 * shape) is a different surface: a wire is a provider's protocol, not a client
 * endpoint, and the two never call each other.
 */
export type AggregateWire = 'openai-chat' | 'anthropic-messages' | 'openai-responses'

/**
 * How an endpoint is authenticated.
 * - apiKey: the user supplies a key, sent in the provider's auth header
 * - none: anonymous (local runtimes, free pools)
 * - unsupported: auth cannot be produced here (ADC / OAuth); the row is visible
 *   so the list is faithful, but it cannot be saved
 */
export type AggregateAuthKind = 'apiKey' | 'none' | 'unsupported'

export interface AggregateModelEntry {
  id: string
  name: string
  /**
   * 供应商自己声明的时段折扣（错峰/夜间半价这类）。
   *
   * 形状与账号渠道的 `RpcModelDiscount` 同一个（`shared/discountWindow.ts` 的
   * `DiscountWindow` + 窗口内外两个价），所以宿主侧（`effectiveCostOf`）对
   * 账号渠道与聚合条目走同一条推算 —— 渠道页、模型管理页与 auto 路由读的
   * 是同一个函数，同一时刻不会给出两个价。
   *
   * `weight` 是窗口内的价（折后），`baseWeight` 是窗口外的原价；两者都在时
   * 界面上印 `x原价→x折`。免费模型不报窗口（常态免费没有「窗口外更贵」的一侧）。
   */
  discount?: AggregateModelDiscount
}

export interface AggregateModelDiscount {
  /** 窗口内的价（折后）；缺失表示窗口只改原价不改价 */
  weight?: number
  /** 窗口外的原价 */
  baseWeight?: number
  /** 每日生效时段，钟点字符串（`"22:00"`） */
  daily: { start: string; end: string }[]
  /** IANA 时区；缺失 = 宿主本地时区 */
  timezone?: string
  validFrom?: number
  validUntil?: number
}

/** 聚合目录行的时段折扣（`AggregateModelDiscount`）→ 宿主的 `DiscountWindow`。 */
export function aggregateDiscountWindowOf(
  discount: AggregateModelDiscount | undefined,
): (DiscountWindow & { weight?: number; baseWeight?: number }) | undefined {
  if (discount === undefined) return undefined
  return {
    daily: discount.daily,
    ...(discount.timezone === undefined ? {} : { timezone: discount.timezone }),
    ...(discount.validFrom === undefined ? {} : { validFrom: discount.validFrom }),
    ...(discount.validUntil === undefined ? {} : { validUntil: discount.validUntil }),
    ...(discount.weight === undefined ? {} : { weight: discount.weight }),
    ...(discount.baseWeight === undefined ? {} : { baseWeight: discount.baseWeight }),
  }
}

/**
 * 这个条目有没有一个「能问出账号级额度」的上游端点。
 *
 * 目录事实，和 `modelsUrl` 同类：它回答的是"上游有这么一个接口"，不是"我们算得出余额"。
 * 声明进目录而不是进 `aggregateQuota.ts`，因为那份是脚本从取证回执生成的产物（明令不得手改），
 * 把一个 URL 掺进数值生成器里会让两边都对不上账。
 *
 * 路径是**相对**的：抓取时以用户记录里的 `apiEndpoint` 为基址拼接，所以聊天流量去哪个 host、
 * 额度查询就去哪个 host，用户改了 baseUrl 时两件事不会分家。
 */
export interface AggregateQuotaProbe {
  /** 相对条目 baseUrl 的路径，以 `/` 开头，如 `/key` */
  path: string
  /** 用哪个解析器读这份报文；只有目录里真实存在过的两种 */
  reader: 'openrouter-key' | 'siliconflow-user-info'
  /** 这个端点是从哪份官方文档记下的 */
  docUrl: string
  /** 核对日期 */
  asOf: string
}

/**
 * 端点路径里的账号级占位符。
 *
 * 有些上游把账号写进 URL 本身（Cloudflare Workers AI 的
 * `.../accounts/{account_id}/ai/v1`，Vertex 的 `{project_id}/{location}`），
 * 目录没法凭空填。声明成 `pathVars` 之后，值随**每把 Key**存在
 * `account.credentials[<name>]`，请求时展开 —— 换账号换 Key 时地址自然跟着换。
 */
export interface AggregatePathVar {
  /** 与 baseUrl 里的 `{name}` 同名，也是 credentials 里的键 */
  name: string
  label: string
  helpText?: string
}

/**
 * 只读「今日用量」的查询端点（AMD Token Factory 的 `GET /v1/usage`）。
 *
 * 与 `quotaProbe` 刻意分开：那边是美元 / 人民币余额，会参与选路与停用闸门；
 * 这边是每日 pts 用量与重置时间，只供详情页展示和可选的首调判断，绝不参与选路、
 * 停用或 `aggregateCredit` 快照。路径相对条目 baseUrl，跟随用户配置的 `apiEndpoint`。
 */
export interface AggregateUsageProbe {
  /** 相对条目 baseUrl 的路径，以 `/` 开头 */
  path: string
  /** 用哪个严格解析器读这份报文；目前只有 AMD Token Factory */
  reader: 'amd-tokenfactory-usage'
  /** 这个端点是从哪份官方文档记下的 */
  docUrl: string
  /** 核对日期 */
  asOf: string
}

export interface AggregateEntry {
  id: string
  name: string
  category: AggregateCategory
  authKind: AggregateAuthKind
  /** Where the user obtains the key */
  authUrl?: string
  /** Environment variable the upstream registry uses for the key */
  envVar?: string
  /** Default endpoint; null means the user has to supply one */
  baseUrl: string | null
  /** `{name}` placeholders this baseUrl needs; each value is stored per account. */
  pathVars?: readonly AggregatePathVar[]
  /** Documents which baseUrl variable the user may override */
  baseUrlOverrideEnv?: string
  wire: AggregateWire
  models: AggregateModelEntry[]
  /** Endpoint that lists models; absent means discovery is unavailable */
  modelsUrl?: string
  /**
   * Endpoint used to validate an API key. Defaults to `modelsUrl ?? '/models'`;
   * declare it when `modelsUrl` is a public catalogue that answers 200 anonymously,
   * otherwise any bogus key would look valid.
   */
  keyProbeUrl?: string
  /**
   * /models 载荷的读取器。'auto'（缺省）逐个尝试已知读取器；上游把 chat 与
   * embedding/decision 等辅助类型混在一张清单里时，声明 'openai-chat-list' 只留
   * chat 条目（无 type 字段的条目保留），否则非 chat id 会以「每个请求都失败」
   * 的行落到模型页。
   */
  modelsReader?: ModelsFetchReader
  /**
   * 火山方舟开放接口 ListArkAgentPlanModel 的套餐版本。声明后，当 /models 读不到
   * 且环境提供了 Access Key 时，同步改走该在线接口（厂商自己的清单，authoritative）。
   */
  planCatalog?: { edition: 'personal' | 'enterprise' }
  /**
   * 该条目的模型清单（`/models` 或声明的 `modelsUrl`）是**平台全量目录**，而不是
   * 本 Key / 套餐的权限集：京东云的 plan 端点例如会吐全平台几百个模型 id，套餐未
   * 覆盖的逐个调用一律 403 No permission。声明后在线同步不出网，直接把模型账本
   * 对齐到目录基线 `models` —— 此前同步进来的目录模型全部移除、基线原样保留，
   * 清单来源按 `catalog` 上报。
   */
  platformWideModelList?: boolean
  /**
   * 账号级实时额度的查询端点；缺席 = 这家问不到，界面上的按钮也不会出现。
   * 目录里目前只有两家真实存在（`open_router` / `siliconflow`）。
   */
  quotaProbe?: AggregateQuotaProbe
  /**
   * 只供展示与可选的每日首调判断的用量端点；缺席 = 这家不提供。
   * 与 `quotaProbe` 分开，读出结果不落盘、不参与选路。
   */
  usageProbe?: AggregateUsageProbe
  headers?: Record<string, string>
  notes?: string
  website?: string
  /** Ids the upstream project marks as free on a shared pool */
  freeModelsHint?: string[]
  /**
   * 免验证条目的自动开通标记。为 true 且 authKind 为 'none' 的条目在启动期
   * 自动创建聚合记录并启用（免 key 本就无凭据可填），随后并入上游模型清单；
   * 用户在界面上删过的条目记入 `dismissedAutoProviders`，不再复活。
   */
  autoProvision?: boolean
  /**
   * 请求体字段剥离规则，供 schema 比 OpenAI 更严的上游使用。
   *
   * 形态只有三种：
   * - `key`：删除该顶层字段；
   * - `key=value`：仅当该字段的值相等时删除（如 `tool_choice=auto`，auto 是默认值，删掉不改变语义）；
   * - `tools[].function.strict`：删除每个 tool 的 `function.strict`（它不是顶层字段）。
   *
   * 规则在转发前、每模型参数合并之后执行，因此用户覆盖也挡不住剥离 ——
   * 被剥离的字段对上游就是非法字段，留着只会换回一个 400。
   */
  dropParams?: readonly string[]
  /**
   * Prompt-cache behaviour, only where the vendor documents it. Absent means
   * `unknown` — the gateway will not place markers, synthesise a cache key, or
   * apply a cache-first compression policy for this entry.
   */
  promptCache?: PromptCacheCapability
  /**
   * 这个端点自己执行 Anthropic 的服务端 Auto mode 审核（`safeguards`）。
   *
   * 只有声明了它的条目，`/v1/messages` 才会把 `safeguards` 字段与
   * `anthropic-beta: dangerous-tool-use-2026-09-03` 搬上出站请求，并把判决表
   * `safeguard_results` 原样回给客户端。缺席 = **不搬**：审核要由上游真的执行，
   * 送到不做审核的第三方既拿不到判决，也把会话现场（路径、用户名、git 状态）
   * 白送了出去。判据与搬运点见 `shared/anthropicSafeguards.ts`。
   */
  serverSideSafeguards?: boolean
}

/** Per-entry state merged from the stored provider record, for the catalogue UI. */
export interface AggregateEntryState {
  configured: boolean
  enabled: boolean
  hasApiKey: boolean
  /** Number of stored keyed accounts; more than one means requests rotate over them. */
  apiKeyCount: number
  baseUrl: string | null
  modelCount: number
  /**
   * Upstream model ids the record currently exposes. The config dialog seeds
   * its list from this, so a dialog save never reverts a synced list back to
   * the shipped catalogue.
   */
  modelIds?: string[]
  /** Per-model request parameter overrides keyed by upstream model id. */
  modelParameters?: Record<string, AggregateModelParams>
}

/** 一把已存 Key 的展示信息；密钥本身只以掩码出现。 */
export interface AggregateKeyInfo {
  id: string
  name: string
  /** `sk-ab••••wxyz` 形式的预览，永远不是完整密钥 */
  maskedKey: string
  status: 'active' | 'inactive' | 'expired' | 'error'
  createdAt: number
  lastUsed?: number
  errorMessage?: string
  /**
   * 这把 Key 携带的端点路径变量（Cloudflare 的 Account ID）。它们决定请求发去
   * 谁的账号，所以在 Key 行上如实显示：只有占位符、看不到值的界面没法让人核对。
   */
  pathVars?: Record<string, string>
  /**
   * 用户为这把 Key 声明的额度窗口（第五层证据）。
   *
   * 聚合条目的 Key 就是普通 Account 记录，声明额度本来就落在这里；本字段只是让
   * **聚合详情页**能就地显示与编辑，不必跳到供应商页的账号管理。
   * 缺省 = 没有任何声明（不渲染那几行，也不挡发车）。
   */
  declaredQuota?: DeclaredQuotaLimit[]
}

/**
 * 聚合条目的一条模型目录行（按上游模型 id 索引，也是每模型参数的键）。
 *
 * `cost` 是这一行的消耗分类（免费 / 套餐内 / 按量 / 未知）。它由
 * `shared/aggregateCost.ts` 按三种证据算出，**界面不得自己从价格判**：
 * 订阅端点上的零价是"含在套餐里"，不是免费。
 */
export interface AggregateModelInfo {
  /** 上游模型 id，也是每模型参数的键 */
  id: string
  /** 对外暴露的名字，`<entryId>/<id>` */
  displayName: string
  served: boolean
  source: 'builtin' | 'fetched' | 'custom'
  params?: AggregateModelParams
  cost: AggregateCostSignal
}

/** 详情面板所需的全部数据：条目状态、Key、模型目录、本应用计量，与上一次实时额度快照。 */
export interface AggregateDetail {
  entryId: string
  state: AggregateEntryState
  keys: AggregateKeyInfo[]
  models: AggregateModelInfo[]
  quotaUsage?: AggregateQuotaUsage
  /**
   * 逐模型「本应用账本实测」读数，只给有官方估算字段的模型。
   * 与 `quotaUsage` 并列：那是六指标取最高账号，这是 5h / 月的请求与 token 数。
   * 只供聚合详情的展示对比与软告警，不参与任何额度判定或选路。
   */
  estimatedUsage?: AggregateModelEstimateUsage[]
  /**
   * 用户手点出来的那一次余额读数（可能已经过期，过期时界面标出来）。
   * 它与五态徽章无关，也绝不参与 `quotaViewOf` 的判定。
   */
  credit?: AggregateCreditSnapshot
  /**
   * 「上游亲口说没额度」的现场记录，逐 `(账号, 模型)` 一行，已剔除过期行。
   * 与 `credit` 并列不合并：那条是钱的余额，这条是一次真实调用被拒的证词。
   */
  quotaExhaustions?: AggregateQuotaExhaustionRecord[]
  /** planCatalog 条目是否已存 IAM AK/SK（在线目录可用）。非 planCatalog 条目缺省。 */
  planCatalogConfigured?: boolean
  /** AMD Token Factory 的每日首调开关与本地防重台账（仅该条目返回）。 */
  amdDailyActivation?: AmdTokenFactoryDailyConfig
}

/** Key / 模型变更的结果；`detail` 是变更后重新读取的面板数据。 */
export interface AggregateMutationResult {
  success: boolean
  reason?: string
  message?: string
  detail?: AggregateDetail
}

/**
 * 网络层失败归到的层：界面拿它出对应人话文案（技术细节留在 `detail` 与 app 日志里）。
 * 未归类的走 `unknown`，界面退回原始 detail。
 */
export type AggregateNetworkErrorKind =
  | 'connection_refused'
  | 'dns_failed'
  | 'timeout'
  | 'connection_reset'
  | 'tls_failed'
  | 'unknown'

/** 单模型真实请求测试的结果。 */
export interface AggregateModelTestResult {
  success: boolean
  latencyMs?: number
  detail?: string
  reason?: string
  /** `reason` 为网络类失败时给出，见 {@link AggregateNetworkErrorKind}。 */
  errorKind?: AggregateNetworkErrorKind
}

/** 本应用账本计量（不是上游账单）里的一家用量，按窗口。 */
export interface AggregateQuotaUsage {
  rpm: number
  rpd: number
  tpm: number
  tpd: number
  monthlyTokens: number
}

/** 仅用于「官方估算 vs 本地账本」展示与软告警；估算数字永不写进这里。 */
export interface AggregateModelEstimateUsage {
  modelId: string
  fiveHour: { requests: number; tokens: number }
  month: { requests: number; tokens: number }
}

export interface AggregateListResult {
  entries: AggregateEntry[]
  states: Record<string, AggregateEntryState>
  /**
   * 各家的本应用用量。同一聚合条目可以配多把 Key（按账号轮询），出现多把时取用量最高的那把，
   * 因此它回答的是"至少有一把 Key 到了这个数"，不是"所有 Key 合计"。
   */
  quotaUsage?: Record<string, AggregateQuotaUsage>
  /**
   * 各家的「上游说没额度」折叠（条数 + 最近一条），只含还活着的记录。
   * 与 `quotaUsage` 并列不合并：那个是我们自己数的量，这个是上游亲口拒的原话。
   */
  quotaExhaustions?: Record<string, AggregateQuotaExhaustionSummary>
}

/**
 * 用户为某个模型配置的请求参数覆盖，按上游模型 id 索引。
 * 这些值在转发前并入上游请求体，并覆盖客户端传来的同名字段。
 */
export type AggregateModelParams = Record<string, unknown>

/**
 * 每模型参数不允许覆盖的请求骨架字段：改写它们会把请求本身改坏
 * （model 由映射决定、messages 是对话本体、stream 决定响应形状）。
 */
export const AGGREGATE_RESERVED_PARAM_KEYS: readonly string[] = ['model', 'messages', 'stream']

/**
 * 归一化每模型参数：丢弃保留字段与空值，空的模型条目整条去掉；
 * 给出 `allowedModelIds` 时只保留其中的模型（模型清单变化后清掉孤儿参数）。
 */
export function normalizeAggregateModelParams(
  input: Record<string, AggregateModelParams> | undefined,
  allowedModelIds?: ReadonlySet<string>
): Record<string, AggregateModelParams> {
  const result: Record<string, AggregateModelParams> = {}
  for (const [modelId, rawParams] of Object.entries(input ?? {})) {
    if (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams)) continue
    if (allowedModelIds && !allowedModelIds.has(modelId)) continue
    const params: AggregateModelParams = {}
    for (const [key, value] of Object.entries(rawParams)) {
      if (AGGREGATE_RESERVED_PARAM_KEYS.includes(key)) continue
      if (value === null || value === undefined || value === '') continue
      params[key] = value
    }
    if (Object.keys(params).length > 0) result[modelId] = params
  }
  return result
}

/**
 * 归一化一次保存携带的 Key 列表：去空白、去重、丢空行。
 * 两个字段都没给时返回 undefined（= 沿用已存的 Key，不做任何改动）。
 */
export function normalizeAggregateKeys(
  input: { apiKeys?: string[]; apiKey?: string } | undefined
): string[] | undefined {
  if (!input || (input.apiKeys === undefined && !input.apiKey)) return undefined
  const seen = new Set<string>()
  const keys: string[] = []
  for (const value of [...(input.apiKeys ?? []), ...(input.apiKey ? [input.apiKey] : [])]) {
    const key = (value ?? '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}

export interface AggregateSaveInput {
  id: string
  /** New keys; each line becomes one rotating account. Omitted keeps the stored ones. */
  apiKeys?: string[]
  /** Legacy single-key field, merged into `apiKeys` when both are given */
  apiKey?: string
  /** Overrides the registry baseUrl (required when the registry has none or a placeholder) */
  baseUrl?: string
  /**
   * 端点模板里 `{name}` 的值，随这批 Key 一起落库到 `account.credentials[name]`。
   * 只为 `pathVars` 声明的条目使用；有 Key 却没给全时整个保存被拒。
   */
  pathVars?: Record<string, string>
  /**
   * 火山方舟开放接口 ListArkAgentPlanModel 的 IAM Access Key（仅 planCatalog 条目）。
   * 与聊天 Bearer Key 分离，密封落在账号凭据里；同步在线目录时使用。
   */
  planAccessKeyId?: string
  planSecretAccessKey?: string
  /** Overrides which registry model ids are exposed, as raw upstream ids */
  models?: string[]
  enabled?: boolean
  /**
   * Per-model request parameter overrides keyed by upstream model id. Provided
   * (even empty) replaces the stored map, pruned to the models being saved;
   * omitted keeps the stored one.
   */
  modelParams?: Record<string, AggregateModelParams>
}

/**
 * 在线同步的模型清单对账：当前清单保持自己的顺序，上游新报告的 id 追加在后面，
 * 全程去空白、去重。
 *
 * `removeMissing: true` 是**上游自己答了清单**时的真同步：当前清单里上游没再报告的
 * id 被移除（下架/改名留下的作废项），上游新报的照常追加。顺序仍以现有清单为准，
 * 一次同步不打乱用户看到的排列。
 *
 * 默认只增不减是给第三方目录（models.dev）用的：它只能证明"上游还有哪些"，
 * 证明不了"哪些已下架"，拿它删模型等于按别人的滞后快照猜上游。
 */
export function mergeAggregateModelIds(
  currentIds: readonly string[],
  fetchedIds: readonly string[],
  options: { removeMissing?: boolean } = {}
): string[] {
  const fetched: string[] = []
  const fetchedSet = new Set<string>()
  for (const value of fetchedIds) {
    const id = (value ?? '').trim()
    if (!id || fetchedSet.has(id)) continue
    fetchedSet.add(id)
    fetched.push(id)
  }

  const merged: string[] = []
  const seen = new Set<string>()
  for (const value of currentIds) {
    const id = (value ?? '').trim()
    if (!id || seen.has(id)) continue
    if (options.removeMissing === true && !fetchedSet.has(id)) continue
    seen.add(id)
    merged.push(id)
  }
  for (const id of fetched) {
    if (seen.has(id)) continue
    seen.add(id)
    merged.push(id)
  }
  return merged
}

export interface AggregateOperationResult {
  success: boolean
  reason?: string
  detail?: string
  /** 网络类失败（`reason` 为 `network_error`）时归到的层，见 {@link AggregateNetworkErrorKind}。 */
  errorKind?: AggregateNetworkErrorKind
  /** Models the provider record exposes after the operation. */
  modelCount?: number
  /** Models the upstream list endpoint answered (sync only). */
  fetchedCount?: number
  /** Models newly added by this sync (sync only). */
  addedCount?: number
  /**
   * Models removed by this sync because the **upstream's own** list no longer
   * reports them (sync only). The models.dev fallback never removes: a missing
   * row in a third-party catalogue is not evidence that the upstream dropped it.
   */
  removedCount?: number
  /**
   * Where the synced list came from (sync only): the vendor's own list endpoint,
   * the models.dev catalogue used as a fallback, or the entry's static baseline
   * (platform-wide-list entries never sync from the network). The panel says
   * which one, so "上游没答" never looks like a successful upstream sync.
   */
  modelSource?: 'upstream' | 'models.dev' | 'catalog'
}

const AGGREGATE_PATH_VAR = /\{([a-zA-Z0-9_]+)\}/g

/** 端点地址里出现的占位符名（去重，按出现顺序）。 */
export function aggregatePathVarNames(baseUrl: string | null | undefined): string[] {
  if (!baseUrl) return []
  const names: string[] = []
  for (const match of baseUrl.matchAll(AGGREGATE_PATH_VAR)) {
    if (!names.includes(match[1])) names.push(match[1])
  }
  return names
}

/** 按记录里的凭据展开端点地址；没有值的占位符原样保留，由调用方判定缺失。 */
export function expandAggregatePathVars(
  baseUrl: string,
  values: Record<string, string | undefined>
): string {
  return baseUrl.replace(AGGREGATE_PATH_VAR, (whole, name: string) => {
    const value = (values[name] ?? '').trim()
    return value ? encodeURIComponent(value) : whole
  })
}

/** 展开之后仍然缺值的占位符名；空数组 = 地址可以直接发出去。 */
export function missingAggregatePathVars(
  baseUrl: string,
  values: Record<string, string | undefined>
): string[] {
  return aggregatePathVarNames(baseUrl).filter(name => !(values[name] ?? '').trim())
}
