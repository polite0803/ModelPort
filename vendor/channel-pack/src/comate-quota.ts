/**
 * 文心快码（百度 Comate）额度查询。
 *
 * 官方 `@comate/comatecli@2.0.0` 与 `@comate/zulu@1.8.4` 把「额度状态」和
 * 「数字额度」拆成**两个**端点（2026-12-15 逐行核对 dist 后更正）：
 *
 * ```
 * GET {apiOrigin}{apiPrefix}/v2/api/models/info/autoModelCheck?key=<license>…
 *   → {status, message, data:{autoModel?, userActions?}}
 *     data.autoModel 非空 ⇒ 额度已用尽，被降级到 Auto 免费模式。
 *
 * GET {apiOrigin}{apiPrefix}/openapi/v3/agent/daily_cost?username=<license>
 *   → {status, message, data:{used_quota, month_quota_limit,
 *                              remaining_quota, request_count, is_unlimited}}
 *     TUI 的 fetchQuota() 读这个，按人民币渲染「已用 ¥229.16 / ¥1500」。
 * ```
 *
 * 上一版把数字字段错误地绑到 `autoModelCheck`，那个端点**根本不返回数字**，
 * 于是面板只能显示「已用尽/可用」状态词——这是归因错误，不是上游没有数字。
 * 现在两个端点并发查：状态来自 autoModelCheck，数字来自 daily_cost。
 * 数字端点失败只让数字缺席（绝不编造 0），不把整次查询判成失败。
 *
 * ⚠️ 本模块**零 import**（产品常量由调用方传入）：vendor 内部用 `.js` 后缀
 * 互相引用，而 Node 的原生 TS 剥离不会重写扩展名 —— 有 import 就没法被
 * `node --test` 直接 import 做单元测试。
 */

/** 主动查额度的超时（官方 CLI 用 10 s 的 `safePromise` 包住每次调用）。 */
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
 * 数字额度（官方 TUI 同款口径）。
 *
 * `daily_cost` 的 `data` 里本来就有 `used_quota` / `month_quota_limit` /
 * `remaining_quota` / `request_count` / `is_unlimited`，TUI 按人民币渲染。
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

/** 从 `daily_cost` 的 `data` 读官方 TUI 同款数字额度。 */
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
      ? limit ?? 0
      : Math.max((limit ?? 0) - (used ?? 0), 0)),
    ...requestCount !== undefined ? { requestCount } : {},
    isUnlimited,
  }
}

/** 判断响应体是否为上游约定成功（同时接受 `status: 'OK'` 与字面 `true`）。 */
function isOkBody(body: { status?: unknown }): boolean {
  return body.status === 'OK' || body.status === true
}

/** 并发请求两个端点：状态必须成功，数字失败不阻塞状态。 */
export async function fetchComateFreeQuota(
  credential: ComateQuotaCredential,
  endpoint: ComateQuotaEndpoint,
  options: { model?: string; fetcher?: typeof fetch; timeoutMs?: number } = {},
): Promise<ComateQuotaReading> {
  const fetcher = options.fetcher ?? fetch
  const timeoutMs = options.timeoutMs ?? COMATE_QUOTA_TIMEOUT_MS

  // 状态端点：官方把 license 放在 `key` 查询参数里（不是 `license`）。
  const statusUrl = new URL(`${endpoint.apiOrigin}${endpoint.apiPrefix}/v2/api/models/info/autoModelCheck`)
  statusUrl.searchParams.set('key', credential.license)
  if (options.model !== undefined && options.model.length > 0) {
    statusUrl.searchParams.set('modelKey', options.model)
  }
  statusUrl.searchParams.set('pluginVersion', endpoint.clientVersion)
  statusUrl.searchParams.set('ideName', endpoint.clientName)

  // 数字端点：TUI 的 fetchQuota() 用 license 当 username 查 daily_cost。
  const numbersUrl = new URL(`${endpoint.apiOrigin}${endpoint.apiPrefix}/openapi/v3/agent/daily_cost`)
  numbersUrl.searchParams.set('username', credential.license)

  const [statusResult, numbers] = await Promise.all([
    (async (): Promise<ComateQuotaReading> => {
      let response: Response
      try {
        response = await fetcher(statusUrl.toString(), {
          method: 'GET',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (err) {
        return { error: `额度状态查询失败：${err instanceof Error ? err.message : String(err)}` }
      }
      if (!response.ok) return { error: `额度状态查询失败：HTTP ${response.status}` }
      let body: { status?: unknown; message?: unknown; data?: unknown }
      try {
        body = await response.json() as typeof body
      } catch {
        return { error: '额度状态查询失败：响应不是合法 JSON' }
      }
      if (!isOkBody(body)) {
        return { error: `额度状态查询失败：${String(body.message ?? body.status ?? 'unknown')}` }
      }
      const data = body.data as {
        autoModel?: unknown
        userActions?: { cards?: { message?: unknown }[]; headerMessage?: unknown }
      } | null
      // 上游回 `data: null` ⇒ 该账号没有 Auto 记录，官方按 exceeded:false 处理。
      if (data === null || data === undefined) return { status: 'available' }
      const autoModel = typeof data.autoModel === 'string' ? data.autoModel : ''
      if (autoModel.length === 0) return { status: 'available' }
      // 已用尽：优先带上上游引导文案（只有上游知道具体限额原因）。
      const card = data.userActions?.cards?.[0]?.message
      const header = data.userActions?.headerMessage
      const note = typeof card === 'string' && card.length > 0
        ? card
        : typeof header === 'string' && header.length > 0
          ? header
          : `额度已用尽，已降级到 ${autoModel}`
      return { status: 'limited', note }
    })(),
    (async (): Promise<ComateQuotaNumbers | undefined> => {
      try {
        const response = await fetcher(numbersUrl.toString(), {
          method: 'GET',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) return undefined
        const body = await response.json() as { status?: unknown; data?: unknown }
        if (!isOkBody(body)) return undefined
        return parseComateQuotaNumbers(body.data)
      } catch {
        // 数字端点降级（非厂内 / 未登录 / 接口降级）不编造 0，也不拖垮状态查询。
        return undefined
      }
    })(),
  ])

  if ('error' in statusResult) return statusResult
  return { ...statusResult, ...numbers !== undefined ? { numbers } : {} }
}
