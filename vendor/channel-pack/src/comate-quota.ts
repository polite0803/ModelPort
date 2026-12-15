/**
 * 文心快码（百度 Comate）额度查询。
 *
 * 端点来自官方 `@comate/comatecli` 2.0.0 的 `fetchQuota()`
 * （源码 `dist/zulu/chunk-riLt5CoU.js`）：
 *
 * ```
 * GET https://comate.baidu.com/api/v2/api/models/info/autoModelCheck
 *     ?key=<license>&modelKey=<model>&pluginVersion=<v>&ideName=<n>
 * → {status, message, data:{autoModel?, userActions?}}
 * ```
 *
 * 官方每轮会话开始都并发打一次（10 s 超时），**不消耗额度** ——
 * 这是唯一能主动读到额度状态的路径。
 *
 * 判定只有一条（官方归一为 `exceeded: !!data.autoModel`）：
 * **`data.autoModel` 非空 ⇒ 额度已用尽，已被降级到 Auto 免费模式。**
 *
 * ⚠️ 上游**没有**「剩余积分」数字。
 * `daily_cost` 端点虽然存在（2.x 新增），但它是**用户计费属性**查询，
 * 官方 CLI 自己都不消费它的返回值，拿不到额度数值 —— 把它当额度端点是
 * 错误归因（2026-12-15 核实源码后更正）。
 *
 * ⚠️ 本模块**零 import**（产品常量由调用方传入）：vendor 内部用 `.js` 后缀
 * 互相引用，而 Node 的原生 TS 剥离不会重写扩展名 —— 有 import 就没法被
 * `node --test` 直接 import 做单元测试。
 */

/** 主动查额度的超时（官方 CLI 用 10 s 的 `safePromise` 包住这次调用）。 */
export const COMATE_QUOTA_TIMEOUT_MS = 10_000

export interface ComateQuotaCredential {
  license: string
}

/** 额度查询用的端点定位信息（由调用方从 `COMATE` 产品常量注入）。 */
export interface ComateQuotaEndpoint {
  apiOrigin: string
  apiPrefix: string
  clientVersion: string
  clientName: string
}

/**
 * 额度数字（官方 TUI 同款口径）。
 *
 * `autoModelCheck` 的 `data` 里**本来就有数字**，官方 CLI 的 webview 明确读
 * `used_quota` / `month_quota_limit` / `remaining_quota` / `request_count` /
 * `is_unlimited` 并按人民币渲染「已用 ¥229.16 / ¥1500」（本包 dist/zulu/index.js
 * 与 dist/index.js，2026-12-15 核实）。此前 ModelPort 只读 `autoModel` 状态、
 * 把数字丢了，用户看到「已用尽/可用」而不是额度——这是漏读，不是上游没有。
 */
export interface ComateQuotaNumbers {
  usedQuota: number
  monthQuotaLimit: number
  remainingQuota: number
  requestCount?: number
  isUnlimited: boolean
}

/** 额度查询的结果：数字（如有）、状态、或失败原因（绝不返回「未知」）。 */
export type ComateQuotaReading =
  | { status: 'available' | 'limited'; note?: string; numbers?: ComateQuotaNumbers }
  | { error: string }

/** 读一个非负数；字符串数字也接受（官方字段可能是字符串）。 */
function readNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/** 从 `autoModelCheck` 的 `data` 读官方 TUI 同款数字额度。 */
export function parseComateQuotaNumbers(data: unknown): ComateQuotaNumbers | undefined {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  const used = readNumber(record.used_quota ?? record.usedQuota)
  const limit = readNumber(record.month_quota_limit ?? record.monthQuotaLimit)
  const remaining = readNumber(record.remaining_quota ?? record.remainingQuota)
  if (used === undefined && limit === undefined && remaining === undefined) return undefined
  const requestCount = readNumber(record.request_count ?? record.requestCount)
  const isUnlimited = record.is_unlimited === true || record.isUnlimited === true
  return {
    usedQuota: used ?? 0,
    monthQuotaLimit: limit ?? 0,
    remainingQuota: remaining ?? (isUnlimited
      ? 0
      : Math.max((limit ?? 0) - (used ?? 0), 0)),
    ...requestCount !== undefined ? { requestCount } : {},
    isUnlimited,
  }
}

export async function fetchComateFreeQuota(
  credential: ComateQuotaCredential,
  endpoint: ComateQuotaEndpoint,
  options: { model?: string; fetcher?: typeof fetch; timeoutMs?: number } = {},
): Promise<ComateQuotaReading> {
  const fetcher = options.fetcher ?? fetch
  const timeoutMs = options.timeoutMs ?? COMATE_QUOTA_TIMEOUT_MS
  const url = new URL(`${endpoint.apiOrigin}${endpoint.apiPrefix}/v2/api/models/info/autoModelCheck`)
  // 官方把 license 放在 `key` 查询参数里（不是 `license`）。
  url.searchParams.set('key', credential.license)
  if (options.model !== undefined && options.model.length > 0) {
    url.searchParams.set('modelKey', options.model)
  }
  url.searchParams.set('pluginVersion', endpoint.clientVersion)
  url.searchParams.set('ideName', endpoint.clientName)

  let response: Response
  try {
    response = await fetcher(url.toString(), {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { error: `额度查询失败：${err instanceof Error ? err.message : String(err)}` }
  }
  if (!response.ok) {
    return { error: `额度查询失败：HTTP ${response.status}` }
  }
  let body: { status?: string; message?: string; data?: unknown }
  try {
    body = await response.json() as { status?: string; message?: string; data?: unknown }
  } catch {
    return { error: '额度查询失败：响应不是合法 JSON' }
  }
  if (body.status !== 'OK') {
    return { error: `额度查询失败：${body.message ?? body.status ?? 'unknown'}` }
  }
  const data = body.data as {
    autoModel?: unknown
    userActions?: { cards?: { message?: unknown }[]; headerMessage?: unknown }
  } | null
  // 上游回 `data: null` 表示「该账号没有记录」——官方同样按 `exceeded:false`
  // 处理。那是**可观测事实**，不是查询失败。
  if (data === null || data === undefined) return { status: 'available' }
  const numbers = parseComateQuotaNumbers(data)
  const autoModel = typeof data.autoModel === 'string' ? data.autoModel : ''
  if (autoModel.length === 0) return { status: 'available', ...numbers !== undefined ? { numbers } : {} }
  // 额度已用尽。优先带上上游给的引导文案（只有上游知道具体限额原因）。
  const card = data.userActions?.cards?.[0]?.message
  const header = data.userActions?.headerMessage
  const note = typeof card === 'string' && card.length > 0
    ? card
    : typeof header === 'string' && header.length > 0
      ? header
      : `额度已用尽，已降级到 ${autoModel}`
  return { status: 'limited', note, ...numbers !== undefined ? { numbers } : {} }
}
