/**
 * 产品内置的声明额度模板（2026-12-02 逐条核对官方页面后加入）。
 *
 * 与 `declaredQuota.ts` 里的用户模板是两类数据：
 * - 这里只读、随代码发布，每条带 `sourceUrl` / `verifiedAt` / `note`，可审计；
 * - 用户模板存在 `AppConfig.declaredQuotaTemplates`，走 `config:update`，可增删改。
 *
 * 两者都**只是填表助手**：选中只把 `limits` 填进当前表单，不写盘、不参与任何判定；
 * 真正挡发车的是落盘在账号上的 `declaredQuota`（`evaluateDeclaredQuota`）。
 *
 * 分类：
 * - `official`：官方页面逐字公布的请求次数档位；数字与来源一并写死，平台改口径时
 *   必须同步更新本文件、`verifiedAt` 与测试断言。
 * - `skeleton`：官方没有可核实的固定数字（只给比例、按模型不同、或文档有登录墙）。
 *   `limit: 1` 是**占位值而不是额度**；界面必须提示用户填入实际数字，否则填表保存后
 *   第二次请求就会被挡住。绝不把比例（如 20% / 50%）伪装成额度。
 *
 * 口径提醒：本应用的 `week` / `month` 走 UTC 自然边界（`declaredQuota.ts::anchoredWindow`），
 * 而各家官方可能按北京时间或订阅日开始日；模板只是数字起点，`note` 里逐条写明。
 */
import type { DeclaredQuotaTemplate } from './declaredQuota'

export interface DeclaredQuotaBuiltinTemplate extends DeclaredQuotaTemplate {
  /** 官方文档 URL：每条档位都必须能回溯到出处。 */
  sourceUrl: string
  /** 核对日期（YYYY-MM-DD）：数字是这一天的快照，不是永久承诺。 */
  verifiedAt: string
  /** official = 官方逐字公布的数字；skeleton = 只有窗口骨架，limit 是占位值。 */
  kind: 'official' | 'skeleton'
  /** 口径说明：单位、重置规则、时区差异、占位警告。 */
  note: string
  /** skeleton 的窗口若也不是官方公布的（只是常见套餐窗口），显式标 false。 */
  windowsAreVerified?: boolean
}

export const BUILTIN_DECLARED_QUOTA_TEMPLATES: readonly DeclaredQuotaBuiltinTemplate[] = [
  {
    id: 'builtin:bailian-coding-pro',
    name: '百炼 Coding Plan Pro',
    sourceUrl: 'https://help.aliyun.com/zh/model-studio/coding-plan',
    verifiedAt: '2026-12-02',
    kind: 'official',
    note: '按模型调用次数计量（一次提问可能消耗多次）：每 5 小时 6000 次、每周 45000 次、每月 90000 次。官方 5 小时档滚动恢复；周额度按北京时间周一 00:00 重置，月额度按订阅日重置 —— 本应用按 UTC 自然边界核算，与官方时刻可能不同。Lite 套餐已停止新购/续费，不内置。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 6000 },
      { window: 'week', unit: 'requests', limit: 45000 },
      { window: 'month', unit: 'requests', limit: 90000 },
    ],
  },
  {
    id: 'builtin:xunfei-efficient',
    name: '讯飞星辰高效版',
    sourceUrl: 'https://www.xfyun.cn/doc/spark/CodingPlan.html',
    verifiedAt: '2026-12-02',
    kind: 'official',
    note: '按请求次数计量：每 5 小时最多约 6000 次、每周约 45000 次、每订阅月约 90000 次。官方 5 小时流控按支付时间为起点、滑动步长 1 小时；周流控每天 08:00（UTC+8）刷新 —— 本应用按 UTC 自然边界核算，与官方时刻不同。专业版已下线，不内置。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 6000 },
      { window: 'week', unit: 'requests', limit: 45000 },
      { window: 'month', unit: 'requests', limit: 90000 },
    ],
  },
  {
    id: 'builtin:xunfei-express',
    name: '讯飞星辰速通版',
    sourceUrl: 'https://www.xfyun.cn/doc/spark/CodingPlan.html',
    verifiedAt: '2026-12-02',
    kind: 'official',
    note: '速通版只公布每订阅月最多约 30000 次请求（包含速通次数口径）；官方未公布 5 小时 / 每周固定上限，故只内置月窗口。本应用月窗口按 UTC 自然月核算，与官方订阅月（支付日起算）不同。',
    limits: [
      { window: 'month', unit: 'requests', limit: 30000 },
    ],
  },
  {
    id: 'builtin:opencode-go',
    name: 'OpenCode Go',
    sourceUrl: 'https://opencode.ai/docs/go/',
    verifiedAt: '2026-12-02',
    kind: 'skeleton',
    note: '官方只公布比例：5 小时额度 = 月度的 20%，周额度 = 月度的 50%（周一 00:00 UTC 重置），月度按订阅周期；各模型额度不同、要在 Console 查。下面的 1 是占位值不是额度，填入后请立刻按自己的实际数字改，否则第二次请求就会被挡住。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 1 },
      { window: 'week', unit: 'requests', limit: 1 },
      { window: 'month', unit: 'requests', limit: 1 },
    ],
  },
  {
    id: 'builtin:opencode-go-plus',
    name: 'OpenCode Go Plus',
    sourceUrl: 'https://opencode.ai/docs/go/',
    verifiedAt: '2026-12-02',
    kind: 'skeleton',
    note: '官方只公布比例：5 小时额度 = 月度的 20%，周额度 = 月度的 50%（周一 00:00 UTC 重置），月度按订阅周期；各模型额度不同、要在 Console 查。下面的 1 是占位值不是额度，填入后请立刻按自己的实际数字改，否则第二次请求就会被挡住。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 1 },
      { window: 'week', unit: 'requests', limit: 1 },
      { window: 'month', unit: 'requests', limit: 1 },
    ],
  },
  {
    id: 'builtin:opencode-go-teams',
    name: 'OpenCode Go Teams',
    sourceUrl: 'https://opencode.ai/docs/go/',
    verifiedAt: '2026-12-02',
    kind: 'skeleton',
    note: '按成员独立额度，官方只公布比例：5 小时 = 月度的 20%，周 = 月度的 50%（周一 00:00 UTC 重置），月度按订阅周期；各模型额度不同、要在 Console 查。下面的 1 是占位值不是额度，填入后请立刻按自己的实际数字改，否则第二次请求就会被挡住。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 1 },
      { window: 'week', unit: 'requests', limit: 1 },
      { window: 'month', unit: 'requests', limit: 1 },
    ],
  },
  {
    id: 'builtin:volcengine-agent-plan',
    name: '火山方舟 Agent Plan',
    sourceUrl: 'https://www.volcengine.com/docs/82379/1799865',
    verifiedAt: '2026-12-02',
    kind: 'skeleton',
    windowsAreVerified: false,
    note: '官方文档有登录墙，抓取不到正文；额度按 AFP 积分口径扣减，不是请求数，本应用不做积分↔请求换算。下面的窗口与 1 都是占位，不是官方口径 —— 请按自己 Console 里的实际数字改，否则第二次请求就会被挡住。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 1 },
      { window: 'week', unit: 'requests', limit: 1 },
      { window: 'month', unit: 'requests', limit: 1 },
    ],
  },
  {
    id: 'builtin:volcengine-coding-plan',
    name: '火山方舟 Coding Plan',
    sourceUrl: 'https://www.volcengine.com/docs/82379/1799865',
    verifiedAt: '2026-12-02',
    kind: 'skeleton',
    windowsAreVerified: false,
    note: '官方文档有登录墙，抓取不到正文；额度与 Key 与平台按量端点隔离，口径以 Console 为准。下面的窗口与 1 都是占位，不是官方口径 —— 请按自己 Console 里的实际数字改，否则第二次请求就会被挡住。',
    limits: [
      { window: 'fiveHour', unit: 'requests', limit: 1 },
      { window: 'week', unit: 'requests', limit: 1 },
      { window: 'month', unit: 'requests', limit: 1 },
    ],
  },
]

/** 内置模板名是保留名：用户自建模板不许重名，避免下拉里出现两个同名项。 */
export const BUILTIN_DECLARED_QUOTA_NAMES: ReadonlySet<string> = new Set(
  BUILTIN_DECLARED_QUOTA_TEMPLATES.map(template => template.name),
)

/** 按 id 查内置模板（下拉分组与保存保留名检查共用）。 */
export function findBuiltinDeclaredQuotaTemplate(id: string): DeclaredQuotaBuiltinTemplate | undefined {
  return BUILTIN_DECLARED_QUOTA_TEMPLATES.find(template => template.id === id)
}
