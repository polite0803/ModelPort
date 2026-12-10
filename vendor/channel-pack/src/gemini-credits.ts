/**
 * Gemini（Cloud Code Assist）**配额窗口**查询。
 *
 * 逐点移植自 `cmdc-pak-align-wb/internal/upstream/gemini/quota.go`。
 *
 * ## 端点与身份
 *
 * `POST {sandbox}/v1internal:retrieveUserQuotaSummary`，身份头与推理请求
 * **完全一致**（`geminiHeaders`），Bearer 用 `access_token`。
 *
 * ## ⚠️ 请求体**必须带 `project`**（2026-10-03 修正）
 *
 * 原版（`quota.go:25`）发的是空对象 `{}`，那是**单账号**抓包的结论。实测第二个
 * Google 账号（`yinghaolin521@gmail.com`）用 `{}` 会被拒：
 *
 * ```
 * 403 PERMISSION_DENIED  SUBSCRIPTION_REQUIRED (#3501)
 * "You do not have a valid license of this product."
 * ```
 *
 * 而**同一个 token、同一组身份头**，只要请求体带上 `{"project":"aicode-consumers"}`
 * 就 200 —— 唯一的变量就是 `project`。同一账号的**推理**请求本来就在信封里带
 * `project`（`gemini-messages.ts:278`），所以只有配额这条链路会 403：
 * 面板显示「凭据已失效」，而「测试」按钮照样能发请求（用户 m07113 报障）。
 *
 * 字段名是 `project`，**不是** `cloudaicompanionProject` —— 后者会 400
 * `Unknown name "cloudaicompanionProject": Cannot find field.`。值取凭据里的
 * `cloudaicompanionProject`（`loadCodeAssist` 的回报，实测恒为 `aicode-consumers`），
 * 缺失时退到 {@link GEMINI_DEFAULT_PROJECT}。
 *
 * ⚠️ 端点**按 `GEMINI_QUOTA_ENDPOINTS` 轮换**（sandbox → daily → prod），不再
 * 固定 sandbox。原版 `baseFor(path)` 把 `loadCodeAssistPath` / `retrieveQuotaPath`
 * 固定路由到 sandbox，本仓照搬过；但 sandbox 是测试环境，对**没有沙箱授权**的
 * 账号会在 uberproxy 层回 `403` + **HTML 拒绝页**，而同一 token 打 daily / prod
 * 正常（2026-12-10 用户报障，见该常量的注释）。逐端点判定、失败续下一个：
 * 免费档仍先打 sandbox，其余账号在一次拒绝后自动落到正确的 host。
 *
 * ## ⚠️ 这不是「积分余额」
 *
 * Gemini 免费线是**配额窗口**制（5 小时 / 周两个窗口的**剩余比例**），
 * 不是充值积分。面板如实显示「5 小时窗口 99% / 周窗口 99%」，
 * **不**换算成任何积分数字 —— 那会是编造。
 *
 * ## ⚠️ 桶 id 是判据，`displayName` 不是
 *
 * 响应里第三组桶（`3p-*`）属于 Claude/GPT 产品线，与本 provider 无关。
 * 只认 `gemini-5h` / `gemini-weekly` 两个 id，**不按显示名匹配** ——
 * 显示名会被上游改文案，id 不会。
 *
 * ## ⚠️ `resetTime` 解析失败 ⇒ **整条桶丢弃**
 *
 * 原版 `windowOf` 的口径：拿不到可解析的重置时间就无法表达窗口周期，
 * 编一个空串会让面板显示一个**永远不过期**的窗口。宁可少一个包，也不伪造。
 *
 * ## ⚠️ 未授权**不是错误**
 *
 * 没有 access_token 时返回 `{ balance: null, error: '尚未授权 Google 账号' }`
 * （照原版 `MessageUnauthorized`）。面板靠这条文案区分「没登录」与
 * 「查询失败」—— 把它抛成异常会让账号卡片显示成故障。
 *
 * ## 账号规格（`tier`）搭这趟车
 *
 * 面板还要显示「这是 Pro 还是 Free」。规格来自 `loadCodeAssist`，与配额是
 * **两个端点**，但**并行发在同一次调用里**（面板 30 秒刷一次，多一个独立
 * RPC 只会多一份编排）。取到的档位挂在 {@link GeminiBalanceResult.tier} 上，
 * 失败就 `undefined`（不渲染那一行），**绝不影响配额行**。
 */

import { roundCredits, type CreditBalance, type CreditPackage } from './credits.js'
import {
  GEMINI_QUOTA_ENDPOINTS,
  describeQuotaFailures,
  quotaEndpointHost,
  quotaRejectionHint,
  type QuotaAttemptFailure,
} from './gemini-endpoints.js'
import {
  GEMINI,
  GEMINI_CREDITS_TIMEOUT_MS,
  GEMINI_DEFAULT_PROJECT,
  GEMINI_LOAD_CODE_ASSIST_BODY,
  GEMINI_LOAD_CODE_ASSIST_PATH,
  GEMINI_QUOTA_CACHE_TTL_MS,
  GEMINI_QUOTA_PATH,
  geminiHeaders,
  type GeminiCredential,
  type GeminiProduct,
} from './gemini.js'

/** 未授权时的文案（原版 `MessageUnauthorized`，面板据此区分「没登录」）。 */
export const GEMINI_UNAUTHORIZED_MESSAGE = '尚未授权 Google 账号'

/** 5 小时窗口的桶 id。 */
export const GEMINI_BUCKET_FIVE_HOUR = 'gemini-5h'
/** 周窗口的桶 id。 */
export const GEMINI_BUCKET_WEEKLY = 'gemini-weekly'

/** 面板里两个窗口的显示名（**不是**积分，故不写「积分」二字）。 */
export const GEMINI_WINDOW_LABEL_FIVE_HOUR = '5 小时窗口'
export const GEMINI_WINDOW_LABEL_WEEKLY = '周窗口'

/** 配额单位：剩余**百分比**。 */
const GEMINI_QUOTA_UNIT = '%'

/**
 * 账号规格（Google 档位）。
 *
 * ⚠️ **判据是 `paidTier`，不是 `currentTier`**：实测两个账号的 `currentTier`
 * 都是 `{id:'free-tier',name:'Antigravity'}`，**完全一样**；真正区分「有没有
 * Google AI Pro」的是 `paidTier`（`g1-pro-tier` / `Google AI Pro` 对
 * `free-tier` / `Antigravity Starter Quota`）。原版 `project.go:25-34` 的
 * `loadCodeAssistResponse` **没有 `paidTier` 字段**，所以原版做不到这件事
 * —— 这是我们的新增能力，不要"对齐原版"把它删掉。
 *
 * ⚠️ `currentTier` 只作兜底（`paidTier` 缺席时）。
 */
export interface GeminiAccountTier {
  /** 上游档位 id（`g1-pro-tier` / `free-tier`），hover 里原样展示。 */
  readonly id: string
  /** 上游档位名（`Google AI Pro`），hover 里原样展示。 */
  readonly name: string
  /** 面板上的短标签：`Pro` / `Free` / `Ultra`。 */
  readonly label: string
}

/**
 * 档位 id / 名 → 面板短标签。
 *
 * 顺序有意义：`Ultra` → `Pro` → `Free`。上游把「Pro 但已降级」也叫
 * `free-tier`（`Antigravity Starter Quota`），故不能只看 id 的 `-tier` 后缀。
 */
function tierLabel(id: string, name: string): string {
  const combined = `${id} ${name}`.toLowerCase()
  if (combined.includes('ultra')) return 'Ultra'
  if (combined.includes('pro')) return 'Pro'
  if (combined.includes('free')) return 'Free'
  return name !== '' ? name : id
}

/** 取一个 tier 对象里的 id / name；两者都空即视为不存在。 */
function pickTier(raw: unknown): { id: string; name: string } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id : ''
  const name = typeof record.name === 'string' ? record.name : ''
  if (id === '' && name === '') return undefined
  return { id, name }
}

/**
 * 从 `loadCodeAssist` 响应里解出账号规格。
 *
 * ⚠️ 只读 `paidTier` / `currentTier` 的 `id` / `name`。响应里还有
 * `description`、`privacyNotice.noticeText`（一大段英文隐私说明）、
 * `allowedTiers` —— **一个都不要展示**。
 */
export function parseGeminiAccountTier(payload: unknown): GeminiAccountTier | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const tier = pickTier(record.paidTier) ?? pickTier(record.currentTier)
  if (tier === undefined) return undefined
  return { id: tier.id, name: tier.name, label: tierLabel(tier.id, tier.name) }
}

/** 归一后的一个配额窗口。 */
export interface GeminiQuotaWindow {
  readonly bucketId: string
  /** 上游自报的窗口名（`5h` / `weekly`），仅诊断用。 */
  readonly window: string
  /** 窗口重置时刻（原样透传给面板的 `cycleEndTime`）。 */
  readonly resetTime: string
  /** 剩余比例 0..1（上游原值，未取整）。 */
  readonly remainingFraction: number
}

/** 一次配额查询的结果（**不抛错**，失败用 `error` 表达）。 */
export interface GeminiBalanceResult {
  balance: CreditBalance | null
  error?: string
  /**
   * 账号规格（`loadCodeAssist` 顺带取的档位）。
   *
   * ⚠️ **可选且与 `error` 无关**：档位查询失败（网络/上游改协议）绝不能让
   * 配额行跟着报错 —— 它只是一栏附注信息。拿不到就不渲染那一行。
   */
  tier?: GeminiAccountTier
}

/** {@link fetchGeminiCreditBalance} 的可选参数。 */
export interface GeminiCreditOptions {
  /** 跳过缓存（面板「刷新」按钮）。 */
  force?: boolean
  /** 时钟注入（测试用）。 */
  now?: () => number
  /** fetch 注入（测试用）。 */
  fetcher?: typeof fetch
}

/**
 * 60 秒缓存。
 *
 * 面板 30 秒刷一次，60 秒缓存既扛得住连续刷新，又不至于让「快用完了」
 * 滞后太久（原版 `quotaCacheTTL` 同值）。键用 **access_token** ——
 * 它是账号的稳定标识，且配额本身就是按 token 归属的。
 */
const cache = new Map<string, { at: number; result: GeminiBalanceResult }>()

/** 清空缓存（测试与「重置限流标记」用）。 */
export function clearGeminiCreditCache(): void {
  cache.clear()
}

/** 解析单个桶；任何硬约束不满足即返回 `undefined`（**不编造**）。 */
export function parseGeminiQuotaWindow(raw: unknown): GeminiQuotaWindow | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const bucketId = typeof record.bucketId === 'string' ? record.bucketId : ''
  if (bucketId === '') return undefined
  const fraction = record.remainingFraction
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return undefined
  const resetTime = typeof record.resetTime === 'string' ? record.resetTime : ''
  // ⚠️ 不可解析的重置时间 ⇒ 整条丢弃（见文件头注释）。
  if (resetTime === '' || Number.isNaN(Date.parse(resetTime))) return undefined
  const window = typeof record.window === 'string' ? record.window : ''
  return { bucketId, window, resetTime, remainingFraction: fraction }
}

/**
 * 从响应体里挑出两个 Gemini 桶。
 *
 * 形状（原版注释里的实测结论，**普通 JSON 不是 protobuf**）：
 * ```json
 * {"groups":[{"displayName":"Gemini Models","buckets":[
 *   {"bucketId":"gemini-weekly","window":"weekly","resetTime":"…","remainingFraction":0.99},
 *   {"bucketId":"gemini-5h","window":"5h","resetTime":"…","remainingFraction":0.99}]},
 *  {"displayName":"Claude and GPT models","buckets":[…]}]}
 * ```
 *
 * ⚠️ 按 `bucketId` 匹配，**不按 `displayName` / `window`**：显示名是文案、
 * 会变；`window` 字段在实测里出现过缺失。id 是唯一稳定判据。
 */
export function parseGeminiQuotaWindows(payload: unknown): {
  fiveHour?: GeminiQuotaWindow
  weekly?: GeminiQuotaWindow
} {
  if (typeof payload !== 'object' || payload === null) return {}
  const groups = (payload as Record<string, unknown>).groups
  if (!Array.isArray(groups)) return {}
  let fiveHour: GeminiQuotaWindow | undefined
  let weekly: GeminiQuotaWindow | undefined
  for (const group of groups) {
    if (typeof group !== 'object' || group === null || Array.isArray(group)) continue
    const buckets = (group as Record<string, unknown>).buckets
    if (!Array.isArray(buckets)) continue
    for (const bucket of buckets) {
      const parsed = parseGeminiQuotaWindow(bucket)
      if (parsed === undefined) continue
      if (parsed.bucketId === GEMINI_BUCKET_FIVE_HOUR && fiveHour === undefined) fiveHour = parsed
      if (parsed.bucketId === GEMINI_BUCKET_WEEKLY && weekly === undefined) weekly = parsed
    }
  }
  return {
    ...(fiveHour === undefined ? {} : { fiveHour }),
    ...(weekly === undefined ? {} : { weekly }),
  }
}

/** 剩余比例 → 百分比整数（0..100，越界收敛）。 */
function percentOf(window: GeminiQuotaWindow): number {
  const clamped = Math.min(1, Math.max(0, window.remainingFraction))
  return Math.round(clamped * 100)
}

/** 一个窗口 → 一个 {@link CreditPackage}（单位是百分比，不是积分）。 */
function makeQuotaPackage(label: string, window: GeminiQuotaWindow): CreditPackage {
  const remaining = percentOf(window)
  return {
    name: label,
    unit: GEMINI_QUOTA_UNIT,
    remaining,
    total: 100,
    used: 100 - remaining,
    active: true,
    cycleStartTime: '',
    cycleEndTime: window.resetTime,
    expiredTime: '',
  }
}

/**
 * 两个窗口 → 插件统一的 {@link CreditBalance}。
 *
 * ⚠️ `total` 取两窗口剩余百分比的**平均**（面板顶部的汇总数字）——
 * 对照 `src/cline-credits.ts:110` 的 `toClineCreditBalance` 口径：
 * 它那里只有一个数字可用，这里有两个，取平均是最不误导的汇总
 * （取 min 会把「周窗口 99% / 5 小时窗口 20%」显示成 20%，
 * 让用户以为整条线快用完了）。
 *
 * ⚠️ `expiredTotal` 恒 0：配额窗口没有"过期积分"这个概念。
 */
export function toGeminiCreditBalance(
  fiveHour?: GeminiQuotaWindow,
  weekly?: GeminiQuotaWindow,
): CreditBalance {
  const packages: CreditPackage[] = []
  if (fiveHour !== undefined) packages.push(makeQuotaPackage(GEMINI_WINDOW_LABEL_FIVE_HOUR, fiveHour))
  if (weekly !== undefined) packages.push(makeQuotaPackage(GEMINI_WINDOW_LABEL_WEEKLY, weekly))
  if (packages.length === 0) return { total: 0, packages: [], expiredTotal: 0 }
  const sum = packages.reduce((acc, item) => acc + item.remaining, 0)
  return {
    total: roundCredits(sum / packages.length),
    packages,
    expiredTotal: 0,
  }
}

/**
 * 查询配额窗口。
 *
 * ⚠️ **本函数不抛错**（与 `fetchClineCreditBalance` / `fetchMinimaxCreditBalance`
 * 同契约）：批量查询时单账号失败不得中断其余账号。
 *
 * @param credential - 目标账号凭据。
 * @param _product - 为与其余 provider 的 `fetch*CreditBalance(credential, product)`
 *   签名保持一致而保留（配额端点是全局固定的，不需要产品配置）。
 */
export async function fetchGeminiCreditBalance(
  credential: GeminiCredential,
  _product: GeminiProduct = GEMINI,
  options: GeminiCreditOptions = {},
): Promise<GeminiBalanceResult> {
  const token = credential.access_token ?? ''
  // ⚠️ 未授权**不是错误**：面板据此显示「尚未授权 Google 账号」。
  if (token === '') return { balance: null, error: GEMINI_UNAUTHORIZED_MESSAGE }

  const now = options.now?.() ?? Date.now()
  if (options.force !== true) {
    const cached = cache.get(token)
    if (cached !== undefined && now - cached.at < GEMINI_QUOTA_CACHE_TTL_MS) return cached.result
  }

  const result = await requestQuota(credential, options.fetcher ?? fetch)
  cache.set(token, { at: now, result })
  return result
}

/** 真正发一次请求并映射结果（**内部，不抛错**）。 */
async function requestQuota(
  credential: GeminiCredential,
  fetcher: typeof fetch,
): Promise<GeminiBalanceResult> {
  const project = credential.cloudaicompanionProject ?? GEMINI_DEFAULT_PROJECT
  // ⚠️ 档位与配额**并行**发，且档位失败绝不污染配额结果（`catch` 吞成
  // `undefined`）：面板的「账号规格」是一栏附注，不能因为它挂了就把整行
  // 变成错误 —— 那正是「测试能发请求、配额却报错」那类误报的翻版。
  const [quota, tier] = await Promise.all([
    requestQuotaSummary(credential, fetcher, project),
    requestAccountTier(credential, fetcher).catch(() => undefined),
  ])
  return tier === undefined ? quota : { ...quota, tier }
}

/**
 * 配额本体（`retrieveUserQuotaSummary`）。
 *
 * ⚠️ 按 {@link GEMINI_QUOTA_ENDPOINTS} **逐端点尝试**。sandbox 对没有沙箱授权的
 * 账号回 `403` + HTML 拒绝页（见常量注释），一个 host 被拒不等于这条线查不到额度；
 * `200` 但认不出桶也续下一个 —— 那是「这个 host 答的不是这份内容」，不是结论。
 */
async function requestQuotaSummary(
  credential: GeminiCredential,
  fetcher: typeof fetch,
  project: string,
): Promise<GeminiBalanceResult> {
  const failures: QuotaAttemptFailure[] = []
  for (const endpoint of GEMINI_QUOTA_ENDPOINTS) {
    const host = quotaEndpointHost(endpoint)
    let response: Response
    try {
      response = await fetcher(`${endpoint}${GEMINI_QUOTA_PATH}`, {
        method: 'POST',
        // ⚠️ 身份头与推理请求**完全一致**（含五个伪装头）；流式才刻意不带 Accept，
        // 配额是普通 JSON 请求，`includeAccept` 保持默认 false 与抓包一致。
        headers: geminiHeaders(credential),
        // ⚠️ 必须带 `project`（见文件头注释）：空对象 `{}` 对第二个账号会 403。
        body: JSON.stringify({ project }),
        signal: AbortSignal.timeout(GEMINI_CREDITS_TIMEOUT_MS),
      })
    } catch (error) {
      failures.push({ host, hint: `：${describe(error)}` })
      continue
    }

    const text = await response.text().catch(() => '')
    if (!response.ok) {
      failures.push({ host, status: response.status, hint: quotaRejectionHint(text) })
      continue
    }

    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      failures.push({ host, status: response.status, hint: '：配额响应不是 JSON' })
      continue
    }

    const { fiveHour, weekly } = parseGeminiQuotaWindows(payload)
    // ⚠️ 两个桶都没认出来 ⇒ 换下一个端点，**不伪造 100%**。
    // 原版此时返回空 `Quota{}`；在插件侧空余额会被面板渲染成「0」，
    // 那比「查询失败」更误导（用户会以为额度用光了）。
    if (fiveHour === undefined && weekly === undefined) {
      failures.push({ host, status: response.status, hint: '：配额响应里没有 Gemini 配额桶' })
      continue
    }
    return { balance: toGeminiCreditBalance(fiveHour, weekly) }
  }
  return { balance: null, error: describeQuotaFailures(failures) }
}

/**
 * 账号规格（`loadCodeAssist`）。
 *
 * 请求体是**逐字常量** {@link GEMINI_LOAD_CODE_ASSIST_BODY}（对齐原版
 * `project.go:97-103` 的抓包，content-length 恰为 38）—— 不要"顺手"把
 * `cloudaicompanionProject` 塞进去，原版注释明确它不带。
 *
 * 解不出档位就返回 `undefined`（面板不渲染那一行），**不编造**。
 */
async function requestAccountTier(
  credential: GeminiCredential,
  fetcher: typeof fetch,
): Promise<GeminiAccountTier | undefined> {
  // ⚠️ 与配额同一套端点：sandbox 对无沙箱授权的账号回 403 + HTML（见常量注释），
  // 固定打一个 host 会让「账号规格」那一行对这类账号永远缺席。
  for (const endpoint of GEMINI_QUOTA_ENDPOINTS) {
    try {
      const response = await fetcher(`${endpoint}${GEMINI_LOAD_CODE_ASSIST_PATH}`, {
        method: 'POST',
        headers: geminiHeaders(credential),
        body: GEMINI_LOAD_CODE_ASSIST_BODY,
        signal: AbortSignal.timeout(GEMINI_CREDITS_TIMEOUT_MS),
      })
      if (!response.ok) continue
      const text = await response.text().catch(() => '')
      if (text === '') continue
      const tier = parseGeminiAccountTier(JSON.parse(text))
      if (tier !== undefined) return tier
    } catch {
      // 换下一个端点；全失败就返回 `undefined`（面板不渲染那一行，不是错误）。
      continue
    }
  }
  return undefined
}

/** 错误 → 一行可读文案。 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
