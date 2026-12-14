/**
 * Gemini（Cloud Code Assist / Antigravity）的**端点表**与配额失败文案。
 *
 * ## 为什么单独成模块
 *
 * 与 `gemini-identity.ts` / `gemini-hub-manifest.ts` 同款取舍：`gemini.ts` 顶部
 * 导入了 `@deepseek-ai/dsh-llm`，在 `node --test` 下不能直接 `import()`，而
 * 「配额该打哪些 host」与「403 拒绝页怎么说给用户听」都是**要能被测试钉住的
 * 判据**。这里零导入，`tests/channels/gemini-endpoints.test.ts` 可直接导入。
 *
 * ## 2026-12-10 的更正：配额不再固定 sandbox
 *
 * 原版 `baseFor(path)` 把 `loadCodeAssist` / `retrieveQuotaSummary` 固定路由到
 * sandbox，本仓照搬过。但 sandbox 是 Google 的测试环境：对**没有沙箱授权**的
 * 账号，uberproxy 在鉴权层回 `403` + **HTML 拒绝页**（不是 Google API 的 JSON
 * 错误体，页面形如 `<!DOCTYPE html><html lang=en>…`），而同一 token 打 daily /
 * prod 正常。用户报障「配额查询被拒（HTTP 403）：<!DOCTYPE html>」就是它。
 */

/** 主端点（`client.go` 的 `EndpointDaily`）。 */
export const GEMINI_ENDPOINT_DAILY = 'https://daily-cloudcode-pa.googleapis.com'
/** 沙箱端点（`client.go` 的 `EndpointSandbox`）。 */
export const GEMINI_ENDPOINT_SANDBOX = 'https://daily-cloudcode-pa.sandbox.googleapis.com'
/**
 * 生产端点（Antigravity 的 `APIEndpoint`）。
 *
 * ⚠️ 2026-11-01 新增：现役实现按**档位**选端点 ——
 * `paidTier.usesGcpTos === true`（Standard / Enterprise，走 GCP 条款的账号）打
 * `cloudcode-pa.googleapis.com`，消费者档仍打 daily。本仓此前只有 daily + daily 沙箱，
 * 所以**GCP 条款账号永远打不到自己该去的那个 host**。
 */
export const GEMINI_ENDPOINT_PROD = 'https://cloudcode-pa.googleapis.com'

/**
 * 推理端点轮换顺序。
 *
 * ⚠️ 用户 2026-10-03 澄清：**两端点的差异未获实验支持**（404 与 project 两类
 * 失败在两端点上行为完全一致）。换端点**零成本无害**，但**不能当 quota 的
 * 有效解法** —— 主救场手段是**换账号**。
 *
 * 顺序取 daily → prod → sandbox（与现役实现拉模型清单的尝试顺序一致）：消费者档
 * 第一枪就打对的 host，GCP 条款账号则在换端点时补上 prod。
 */
export const GEMINI_ENDPOINTS: readonly string[] = [
  GEMINI_ENDPOINT_DAILY,
  GEMINI_ENDPOINT_PROD,
  GEMINI_ENDPOINT_SANDBOX,
]

/**
 * 配额 / 账号档位查询的端点顺序（**不再固定 sandbox**）。
 *
 * 顺序与项目号探测（`gemini-project.ts`）一致：免费档仍先打 sandbox（原版结论对
 * 这类账号成立），没有沙箱授权的账号在一次 403 后自动落到 daily / prod。配额结果
 * 有 60 秒缓存，多试一个端点的代价可以忽略。
 *
 * ⚠️ **不要**把失败当成结论就停：200 但认不出配额桶同样要续下一个 host ——
 * 那是「这个 host 答的不是这份内容」，不是「这个账号没有额度」。
 */
export const GEMINI_QUOTA_ENDPOINTS: readonly string[] = [
  GEMINI_ENDPOINT_SANDBOX,
  GEMINI_ENDPOINT_DAILY,
  GEMINI_ENDPOINT_PROD,
]

/** 一次端点尝试的失败记录（只供最终文案使用）。 */
export interface QuotaAttemptFailure {
  readonly host: string
  readonly status?: number
  /** 以 `：` 开头的一句原因，或空串（没有可说的）。 */
  readonly hint: string
}

/** 端点 → 主机名（错误文案里要指认「是哪个 host 拒的」）。 */
export function quotaEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

/**
 * 所有端点都失败时的一句话。
 *
 * ⚠️ 不再「第一个 401/403 命中就收口」（2026-12-15 用户报障）：沙箱端点对
 * 没有沙箱授权的账号先回 403 + HTML，旧实现把这一枪当成整次查询的结论，
 * 后续 daily / prod 的结果全被吞掉。这里把每个端点的结果都列出来，用户才能
 * 看出「只是 sandbox 不服务这个账号」还是「所有端点都拒了」。
 *
 * 401/403 只决定开头的措辞（「被拒」比「失败」更需要用户留意），不决定
 * 只报哪一个 host。每条仍然点名 host，且不把整页 HTML 贴进来。
 */
export function describeQuotaFailures(failures: readonly QuotaAttemptFailure[]): string {
  if (failures.length === 0) return '配额查询失败：没有可用的端点'
  const rejected = failures.some((item) => item.status === 401 || item.status === 403)
  const prefix = rejected ? '配额查询被拒' : '配额查询失败'
  const details = failures
    .map((item) => {
      const status = item.status === undefined ? '网络失败' : `HTTP ${item.status}`
      return `${item.host}（${status}）${item.hint}`
    })
    .join('；')
  return `${prefix}：${details}`
}

/**
 * 从 403/401 的响应体里挖出一句能指向真因的话。
 *
 * 上游的 JSON 错误体是 `{"error":{"status":"PERMISSION_DENIED","details":[{"reason":
 * "SUBSCRIPTION_REQUIRED",…}]}}`。凭据真失效时通常是 `UNAUTHENTICATED` /
 * `invalid_grant`；`SUBSCRIPTION_REQUIRED` 则完全是另一回事（账号形态差异，
 * 不是凭据问题）。挖不出就把正文前 160 字附上，别吞掉现场。
 *
 * ⚠️ **HTML 拒绝页走另一条路**（2026-12-10）：uberproxy / 登录网关拒绝时回的是一整个
 * 页面，正文有 `<head>`、`<meta>` 一大串，原样贴进面板会把一行文案撑成一屏
 * （用户截图正是如此）。只取 `<title>` / `<h1>`，并说清「这里给的不是 JSON」。
 */
export function quotaRejectionHint(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith('<')) {
    const title = /<title>([^<]*)<\/title>/i.exec(trimmed)?.[1]?.trim()
    const heading = /<h1>([^<]*)<\/h1>/i.exec(trimmed)?.[1]?.trim()
    const label = title !== undefined && title !== '' ? title : heading
    return label === undefined || label === ''
      ? '：上游返回 HTML 页面而不是 JSON 错误体'
      : `：上游返回 HTML 页面而不是 JSON 错误体（${label}）`
  }
  try {
    const payload: unknown = JSON.parse(text)
    if (typeof payload === 'object' && payload !== null) {
      const error = (payload as Record<string, unknown>).error
      if (typeof error === 'object' && error !== null) {
        const record = error as Record<string, unknown>
        const details = Array.isArray(record.details) ? record.details : []
        const reason = details
          .map((item) => (typeof item === 'object' && item !== null
            ? (item as Record<string, unknown>).reason
            : undefined))
          .find((value): value is string => typeof value === 'string' && value !== '')
        const message = typeof record.message === 'string' ? record.message : ''
        if (reason !== undefined) return `（${reason}）：${message.slice(0, 160)}`
        if (message !== '') return `：${message.slice(0, 160)}`
      }
    }
  } catch {
    // 非 JSON 就走下面的兜底。
  }
  return text === '' ? '' : `：${text.slice(0, 160)}`
}
