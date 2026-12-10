/**
 * CodeBuddy 系产品配置。
 *
 * 这些产品同源：共用同一 CLI 内核、同一认证协议（cli-external-link）与同一套
 * ProductProvider 机制，差异全部收敛到这里，使多个 provider 共用一套实现。
 *
 * 实测依据（2026-09-14，逆向各产品 cli/product.json + 真实请求）：
 *
 * | 产品              | endpoint                    | platform       | genieVersion |
 * |-------------------|-----------------------------|----------------|--------------|
 * | CodeBuddy（中国） | https://copilot.tencent.com | ide            | —            |
 * | WorkBuddy（国际） | https://www.workbuddy.ai    | workbuddy-ai   | 5.5.2        |
 *
 * 关于「模型列表为何不能共用」：两者的**路径与响应解析完全相同**
 * （`GET /v3/config` → `data.data.models` / `data.data.agents`），
 * 差异只来自 endpoint —— 不同区域的后端返回不同的模型池
 * （中国版含 glm/hy/deepseek 系，国际版含 claude/gpt/gemini/kimi 系）。
 * 因此 endpoint 必须随产品切换，不能被当成全局常量。
 *
 * 迁移关系（重要）：
 * 本模块中与 `src/buddy.ts` / `src/buddy-auth.ts` 重名的取值，将从后者**迁移**到
 * 本模块，由本模块作为唯一真相源（single source of truth）。在后续参数化任务完成、
 * 旧常量被删除之前，本模块的这些字面量必须与 `src/buddy.ts` / `src/buddy-auth.ts`
 * 中的对应常量**保持完全一致**：任何一处取值变更都必须同步另一处，否则各产品的
 * 认证/请求行为会分叉。
 *
 * 之所以此处仍写死字面量而不 import 常量：`buddy-auth.ts` 后续任务将改为
 * `import product.ts`，若本模块反向 import `buddy-auth.ts` 会形成循环依赖；
 * 为保持一致性，这些字段全部维持字面量写法。
 */

import {
  BUDDY_CLI_FALLBACK_VERSION,
  CODEBUDDY_FALLBACK_VERSION,
  WORKBUDDY_FALLBACK_VERSION,
  buddyCliVersion,
  codebuddyClientVersion,
  workbuddyClientVersion,
} from './client-identity.js'

/** 兜底模型目录中的一个条目（字段对齐远端 `/v3/config` 的 `data.models[]`）。 */
export interface BuddyFallbackModel {
  id: string
  name: string
  /** 上下文窗口（对应远端 `maxInputTokens`）。 */
  contextWindow?: number
  /**
   * 单次请求输出上限（对应远端 `maxOutputTokens`）。
   *
   * 远端可达时以远端为准；本字段只在远端不可用或未覆盖该模型时补位。
   * 取值依据见 `deepseek-v4.1-flash` 条目的注释。
   */
  maxOutputTokens?: number
  /** 是否接受图片输入（对应远端 `supportsImages`）。 */
  supportsImages?: boolean
  /** 可选思考等级（对应远端 `reasoning.supportedEfforts`）。 */
  reasoningEfforts?: readonly string[]
  /** 默认思考等级（对应远端 `reasoning.defaultEffort`）。 */
  defaultReasoningEffort?: string
}

/** 一条「模型族 → User-Agent」覆盖规则。 */
export interface BuddyUserAgentRule {
  /** 模型 id 前缀；命中即采用本规则的 ua。 */
  match: string
  /** 命中后使用的 User-Agent。 */
  ua: string
}

export type BuddyUserAgentForm = 'intl' | 'cn'

/**
 * 根据形态渲染 WorkBuddy / CodeBuddy UA。
 *
 * ## 官方形态（2026-12-01 按官方 5.11.3.43806934 安装包逐字核对）
 *
 * 官方 CLI 内核的 UA 由 `UserAgentHttpInterceptor.buildUserAgent()` 生成
 * （`codebuddy-lite-wb.mjs`）：
 *
 * ```js
 * async buildUserAgent(t = "") {
 *   let i = t ? [t] : []
 *   const n = await this.clientInfoProvider.get() || {}
 *   const c = n.applicationName || n.productName
 *   c && i.unshift(`${c}/${n.productVersion || "unknown"}`)
 *   n.platform && i.unshift(`${n.platform}/${n.platformVersion || "unknown"}`)
 *   n.userAgentExtension && i.push(n.userAgentExtension)
 *   return i.join(" ")
 * }
 * ```
 *
 * 三个槽的取值**全部**来自 `clientInfoProvider.get()`，而它的 `platform` /
 * `platformVersion` / `productVersion` / `userAgentExtension` 会被**桌面端注入的
 * `CLIENT_INFO_*` 环境变量覆盖**（`client-info-env.js::getCachedBaseEnv`：
 * `CLIENT_INFO_PLATFORM='WorkBuddy'`、`CLIENT_INFO_PLATFORM_VERSION=<桌面端版本>`、
 * `CLIENT_INFO_PRODUCT_VERSION=<桌面端版本>`、`CLIENT_INFO_USER_AGENT_EXTENSION='CLI/<cliVer>'`）。
 *
 * ⇒ **桌面端托管形态**（真实流量形态，官方 IDE 的 CLI 子进程一律走这条）的 UA 是
 * **三段**：`WorkBuddy/<桌面端版本> WorkBuddy/<桌面端版本> CLI/<cliVer>`。
 *
 * ⚠️ **不要**改成「platform 在前的两段式」。那是**独立 CLI**（不经桌面端托管）
 * 的形态，而该形态下官方 `product.json` **没有定义 `platformVersion` /
 * `productVersion`**，按上面的算法会渲染成
 * `CLI/unknown WorkBuddy/unknown` —— 含 `unknown` 的 UA 不是真实客户端会发的东西。
 * 官方 IDE 的 CLI 子进程永远带 `CLIENT_INFO_*` 覆盖，故三段式才是可对齐的形态。
 *
 * @param form   'intl' → 国际版（产品名 `WorkBuddy AI`）；'cn' → 国内版（`WorkBuddy`）
 * @param version 动态客户端版本号（由 client-identity.ts 供给）
 */
export function buddyUserAgent(form: BuddyUserAgentForm, version: string): string {
  const productName = form === 'intl' ? 'WorkBuddy AI' : 'WorkBuddy'
  // 第一段 = platform（桌面端注入 `CLIENT_INFO_PLATFORM='WorkBuddy'`），
  // 第二段 = productName（国际版 `WorkBuddy AI` / 国内版 `WorkBuddy`），
  // 第三段 = `CLI/<cliVer>`（桌面端注入 `CLIENT_INFO_USER_AGENT_EXTENSION`）。
  return `${BUDDY_IDE_PLATFORM}/${version} ${productName}/${version} CLI/${buddyCliVersion().version}`
}

/**
 * 官方桌面端注入的**平台类型**（`X-IDE-Type` 头、`UA` 第一段共用）。
 *
 * 取自官方桌面端主进程 `client-info-env.js` 的常量
 * `CLIENT_INFO_PLATFORM = CLIENT_INFO_IDE_TYPE = 'WorkBuddy'`。
 *
 * ⚠️ 官方 CLI 内核的**默认值**常量是 `"CLI"`（`codebuddy-lite-wb.mjs` 模块
 * 57893 导出的 `Vo`），那是**独立 CLI** 形态下的取值。桌面端托管时
 * `CLIENT_INFO_IDE_TYPE` 会把它覆盖成 `'WorkBuddy'`，而模型请求取的是
 * `ideType`（`getIDEType(platform)` → env 优先）⇒ 真实流量发 `'WorkBuddy'`。
 */
export const BUDDY_IDE_PLATFORM = 'WorkBuddy'

/**
 * 官方 CLI 内核的版本号（UA 末段的版本槽）—— **动态取值**，不在这里写死。
 *
 * 取值链见 `client-identity.ts::buddyCliVersion()`：本机安装的
 * `cli/package.json`（`@genie/agent-cli` 的 `version`）→ 兜底常量。
 *
 * ⚠️ 曾经把它写死成常量 `2.165.0`，那会随官方客户端升级而过期 —— 官方 UA
 * 末段用的是 CLI 自己的版本，过期即「客户端形态不符」，会回 11128。
 */

/**
 * 国际版（WorkBuddy AI）模型线 → UA 分档规则。
 *
 * 判据来自 IDE 客户端形态：国际版产品名是 `WorkBuddy AI`，其客户端出站 UA
 * 遵循官方三段式 `<产品名>/<ver> <产品名>/<ver> CLI/<cliVer>`。
 * GPT / Gemini 系仅在国际版池中提供，归入国际版形态；国内系模型
 * （glm/hy/kimi/minimax）虽在国际版池中也可见，但仍沿用国内客户端形态
 * （产品名 `WorkBuddy`），与 realm 无关。
 */
const WORKBUDDY_UA_INTL = 'WorkBuddy AI/{v} WorkBuddy AI/{v} CLI/{c}'
const WORKBUDDY_UA_CN = 'WorkBuddy/{v} WorkBuddy/{v} CLI/{c}'

/** 一个 CodeBuddy 系产品的全部差异配置。 */
export interface BuddyProduct {
  /** provider 标识：注册到 ctx.llm 的路由名，也是账号列表的 provider 字段值 */
  id: 'buddy' | 'workbuddy'
  /** auth/state 的 platform 查询参数 */
  platform: string
  /**
   * API endpoint（含协议），所有 `/v2/plugin/*`、`/v3/config` 与 chat 请求
   * 都以此为基址。**这是不同区域产品之间最关键的差异**：模型池由它决定。
   */
  endpoint: string
  /**
   * 用于 `X-Domain` 请求头的域名（通常等于 endpoint 的主机名）。
   * 注意与 `endpoint` 分开：历史实现里该头传的是不带协议的域名。
   */
  apiDomain: string
  /** 设置页展示名 */
  displayName: string
  /** X-Product-Code 请求头值 */
  productCode: string
  /**
   * 默认 User-Agent（无按模型分档命中时使用）。
   *
   * 腾讯后台的「使用端」列按出站 UA 归因，故该值必须**含对应产品品牌字样**
   * （`WorkBuddy/...`；2026-11-05 起 CodeBuddy（腾讯）已更名为 WorkBuddy
   * （国内版），不再发 `CodeBuddyIDE/...`），否则账单显示为 `-`。
   */
  userAgent: string
  /**
   * 按模型族覆盖 User-Agent 的规则表（先命中先返回）。
   *
   * 为什么需要按模型分档：国际版与国内版共用同一后端协议，但模型池分属不同
   * 产品线 —— 实测同一账号下，走 `gpt-*` 系与走 `glm-*` 系时官方客户端形态
   * 并不一致，后台按 UA 归因的「使用端」也随之不同。仅用一个全局 UA 无法让
   * 两类模型都归因正确。
   *
   * 匹配规则：`match` 为模型 id 前缀（大小写敏感，与模型 id 一致）；
   * 空数组或未提供时全部回退到 {@link BuddyProduct.userAgent}。
   */
  userAgentByModelFamily?: readonly BuddyUserAgentRule[]
  /**
   * 归属头名（`X-IDE-Name` / `X-IDE-Type` / `X-Product` 三头共用同一取值）。
   *
   * 注意语义：`X-Product` 是**用量归属名**，不是部署类型 —— 历史实现把它发成
   * `SaaS`（部署类型语义）导致后台归因不到产品，故此处按产品名下发。
   */
  attributionName: string
  /** `X-IDE-Version` 头取值（客户端形态版本号） */
  clientVersion: string
  /**
   * CLI 内核版本的**兜底值**。
   *
   * ⚠️ 实际发出去的 UA 第一段版本走 `client-identity.ts::buddyCliVersion()`
   * 的动态取值链（本机安装 → 兜底常量），不读这个字段 —— 它只在没有本机
   * 安装可读时作为参考基线保留。写死它会随官方客户端升级而过期。
   */
  cliVersion: string
  /** 默认凭据 ref（无账号池时的单凭据回退） */
  defaultCredentialRef: string
  /**
   * 远端模型列表不可用时的**兜底模型目录**。
   *
   * 为什么需要它：各产品的模型池只由服务端按认证上下文下发，而插件的
   * CLI token 未必能取到完整集合（实测 WorkBuddy 国际版经 CLI token 只能
   * 拿到 13 个别名，拿不到 GPT 系列）。此表是 IDE 自身也在用的机制 ——
   * IDE 的 `product.json` 内置静态模型表，远端配置只是覆盖层。
   *
   * 取值来自 IDE 的本地缓存（`~/.workbuddy-ai/local_storage/*.info`，
   * 由 `WorkbuddyAuthProductCoordinator` 写入），即 IDE 输入框实际使用的清单。
   */
  fallbackModels?: readonly BuddyFallbackModel[]
  /**
   * 登录 URL 是否需要追加 `version` 与 `loginSessionId`。
   * CodeBuddy 不需要；WorkBuddy 需要（对齐 workbuddy-desktop 认证配置）。
   */
  appendSessionParams: boolean
  /** 追加到登录 URL 的版本号（appendSessionParams 为 true 时使用） */
  pluginVersion?: string
  /**
   * 单张请求图片的像素预算（issue !IKITT9）。
   *
   * 适配器据此把附件派生成**缩放后的请求版本**再内联，而不是直接发原图。
   * 背景：网关对「单次请求的图片视觉 token 总量」另有约 100,000 的限制，
   * 与模型上下文窗口（这里声明的是 1,000,000）是两回事 —— 一张 1721×997
   * 的截图就值 ≈2,781 token，攒到 36 张顶穿后整个会话每轮都失败且不可恢复。
   *
   * 取值口径与「为什么是每张固定预算而非按张数分摊」记在 `src/image-budget.ts`。
   * 未配置时适配器使用 `DEFAULT_IMAGE_PIXEL_BUDGET`（640,000 px）。
   */
  imagePixelBudget?: number
}

/**
 * CodeBuddy（腾讯 CodeBuddy，中国版），platform = ide。
 *
 * 以下字段与既有常量重复，属**待删除的重复定义**（等后续参数化任务把
 * `src/buddy.ts` / `src/buddy-auth.ts` 改为从本模块取值后即可删除）：
 * - `platform: 'ide'`          ↔ `src/buddy.ts:24`  `PLATFORM`
 * - `productCode: 'codebuddy'` ↔ `src/buddy.ts:79`  `BUDDY_PRODUCT_CODE`
 * - `userAgent: 'WorkBuddy/5.9.3 ...'` ↔ `src/buddy.ts` `BUDDY_USER_AGENT`
 * - `defaultCredentialRef: 'BUDDY_ACCESS_TOKEN'` ↔ `src/buddy-auth.ts:27`  `BUDDY_CREDENTIAL_REF`
 * - `endpoint`/`apiDomain`     ↔ `src/buddy.ts:20/86`  `API_ENDPOINT` / `API_DOMAIN`
 *
 * 迁移完成前两处取值必须保持一致，改动需同步（见文件头「迁移关系」）。
 */
/**
 * CodeBuddy（中国版）的内置模型目录。
 *
 * 数据来源：`/v3/config` 的 `craft` agent 白名单，并**逐个用真实请求验证可用**
 * （`POST /v2/chat/completions`，stream 模式）。只收录实测返回可用的模型 ——
 * 远端 `data.models` 里另有一批 `code=11102 service info not found` 的条目
 * （glm-4.6/4.7/5.0、minimax-m2.5、kimi-k2.5/k2.8-preview、hunyuan-* 等），
 * 列进选择器只会让用户选中后报错，故一律不收录。
 */
const CODEBUDDY_FALLBACK_MODELS: readonly BuddyFallbackModel[] = [
  {
    id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['high'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    id: 'hy3', name: 'Hy3', contextWindow: 192_000, supportsImages: true,
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    id: 'hy3-x', name: 'Hy3', contextWindow: 192_000, supportsImages: true,
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    // maxOutputTokens 实测（2026-09-19）：scoped 端点 128000、/v3/config 131072。
    // 取 **128000**（两个端点的较小者）：它是服务端真正接受的额度，131072 是
    // /v3/config 的声明值。取小者避免因端点差异被上游拒绝；远端可用时仍以
    // 远端下发值为准，本字段只在远端缺失时补位。
    id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'xhigh'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    // 2026-09 补录：远端 /v3/config 与 scoped 端点均返回该模型，且实测能看图
    // （纯红图问答答出「红色」）。它不在 craft/cli agent 白名单里，但可正常调用，
    // 也是适配器 DEFAULT_MODEL 的取值。
    //
    // 档位沿用适配器静态表 REASONING_EFFORTS 的既有取值 [low,high,max]（该表有
    // 实测依据：三档会显著改变返回的 reasoning_content 长度）。注意上游
    // /v3/config 声明的是 [low,high,xhigh]，与本表不一致；实测服务端对 low /
    // medium / high / xhigh / max 一律返回 200（不报非法参数），无法据此判定
    // 哪一组才真实生效，故不擅自改动既有行为，仅记录该分歧待后续验证。
    id: 'deepseek-v4-flash', name: 'Deepseek-V4-Flash', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 50_000,
  },
  {
    id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 32_000,
  },
  {
    id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['high', 'xhigh'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    // supportsImages 为 true 有实测依据：纯红图问答答出「红色」。
    // 注意 scoped 端点（/console/enterprises/personal/models）对它返回
    // supportsImages=false，与 /v3/config、IDE 缓存、wb2api 清单三处矛盾；
    // 实测以「能看到图」为准，故保留 true（远端若下发 true 则两者一致，
    // 只有 scoped 端点先命中时才会被它的 false 覆盖，见 buddy-adapter 的
    // supportsImagesFor 修正）。
    id: 'glm-5.1', name: 'GLM-5.1', contextWindow: 200_000, supportsImages: true, reasoningEfforts: ['medium'],
    maxOutputTokens: 48_000,
  },
  {
    id: 'glm-5v-turbo', name: 'GLM-5V-Turbo', contextWindow: 200_000, supportsImages: true, reasoningEfforts: ['medium'],
    maxOutputTokens: 64_000,
  },
  {
    id: 'kimi-k3-1', name: 'Kimi-K3-1', contextWindow: 1_000_000, supportsImages: true, reasoningEfforts: ['medium'],
    maxOutputTokens: 32_000,
  },
  {
    // 2026-09 补录：旧注释曾把它列为「service info not found」而排除，但实测
    // 可正常调用且能看图（纯红图问答答出「红色」），远端两端点也都在下发。
    id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    id: 'kimi-k2.7', name: 'Kimi-K2.7', contextWindow: 256_000, supportsImages: true, reasoningEfforts: ['medium'],
    maxOutputTokens: 32_000,
  },
  {
    id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 256_000, supportsImages: true, reasoningEfforts: ['medium'],
    maxOutputTokens: 32_000,
  },
  {
    id: 'minimax-m3', name: 'MiniMax-M3', contextWindow: 512_000, supportsImages: true, reasoningEfforts: ['medium'],
    maxOutputTokens: 64_000,
  },
]

export const CODEBUDDY: BuddyProduct = {
  id: 'buddy',
  platform: 'ide',
  endpoint: 'https://copilot.tencent.com',
  apiDomain: 'copilot.tencent.com',
  displayName: 'WorkBuddy (国内版)',
  productCode: 'codebuddy',
  // 2026-11-05 起官方把 CodeBuddy（腾讯）更名为 WorkBuddy（国内版）：客户端
  // 就是本机安装的 WorkBuddy 桌面端（5.9.3，endpoint www.workbuddy.cn），UA
  // 是官方两段式 `CLI/<cliVer> WorkBuddy/<v>`（platform 在前，见 `buddyUserAgent`
  // 的注释），版本号取自 client-identity.ts 的取值链。旧的 `CodeBuddyIDE/1.106.1`
  // 是改名前抓的 VS Code 基线，`CodeBuddyIDE/4.12.3` 是另一条 IDE 产品线，
  // 两者都不是现役国内客户端的形态。
  get userAgent(): string {
    return buddyUserAgent('cn', codebuddyClientVersion().version)
  },
  // 国内端点只服务国内模型池，无需按模型族分档：全部模型沿用国内客户端形态。
  userAgentByModelFamily: [],
  attributionName: 'WorkBuddy',
  clientVersion: CODEBUDDY_FALLBACK_VERSION,
  // CLI 内核版本的兜底基线；实际取值走 `buddyCliVersion()`（本机安装优先）。
  // 与 `client-identity.ts` 的常量同源，避免两套「现役版本」各自漂移。
  cliVersion: BUDDY_CLI_FALLBACK_VERSION,
  defaultCredentialRef: 'BUDDY_ACCESS_TOKEN',
  appendSessionParams: false,
  fallbackModels: CODEBUDDY_FALLBACK_MODELS,
}

/**
 * WorkBuddy 国际版的内置模型目录。
 *
 * 数据来源：IDE 的本地缓存 `~/.workbuddy-ai/local_storage/*.info`
 * （`WorkbuddyAuthProductCoordinator` 写入的 ProductManager 合并结果），
 * 即 IDE 模型选择器实际展示的清单与元数据。
 *
 * 顺序即 IDE 的展示顺序（`cli` agent 白名单顺序），不要随意重排。
 */
const WORKBUDDY_FALLBACK_MODELS: readonly BuddyFallbackModel[] = [
  // 注：以下 maxOutputTokens 全部来自 2026-09-19 对国际版 `/v3/config` 的实测
  // （`node scripts/dump-max-output.mjs`）。该值就是用户在 IDE 里实际拿到的
  // 单次输出额度，远端不可用时由本表顶替。远端未下发的模型保持 undefined。
  { id: 'default-model', name: 'Auto', contextWindow: 176_000, supportsImages: true, maxOutputTokens: 24_000 },
  { id: 'fast-model', name: 'Fast', contextWindow: 200_000, supportsImages: true, reasoningEfforts: ['medium'], maxOutputTokens: 32_000 },
  { id: 'balanced-model', name: 'Balanced', contextWindow: 256_000, supportsImages: true, reasoningEfforts: ['medium'], maxOutputTokens: 32_000 },
  { id: 'primary-model', name: 'Primary', contextWindow: 272_000, supportsImages: true, reasoningEfforts: ['high'], maxOutputTokens: 72_000 },
  { id: 'deep-model', name: 'Deep', contextWindow: 176_000, supportsImages: true, maxOutputTokens: 24_000 },
  {
    id: 'hy4-preview-f', name: 'Hy4 preview', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['high'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    // 2026-09 补录：/v3/config 的 cli agent 白名单里有它，但兜底表原先漏了，
    // 于是被 reconcileWithFallback 丢弃、模型选择器里看不到。实测能看图。
    id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['high'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  {
    id: 'hy3', name: 'Hy3', contextWindow: 192_000, supportsImages: true,
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', maxOutputTokens: 64_000,
  },
  { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, supportsImages: true, reasoningEfforts: ['high'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000 },
  {
    // 2026-09 补录：新加坡区的同代模型（-sg 后缀），远端下发且实测能看图。
    id: 'deepseek-v4.1-flash-sg', name: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['high'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-6-astra', name: 'GPT-6-Astra', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high', maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272_000, supportsImages: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high', maxOutputTokens: 72_000,
  },
  // gpt-5.3-codex：远端未下发 maxOutputTokens，故不填（保持 undefined，
  // 交由网关默认），不臆造数值。
  { id: 'gpt-5.3-codex', name: 'GPT-5.3-Codex', contextWindow: 272_000, supportsImages: true, reasoningEfforts: ['medium'] },
  { id: 'gemini-3.5-flash', name: 'Gemini-3.5-Flash', contextWindow: 1_000_000, supportsImages: true, reasoningEfforts: ['medium'], maxOutputTokens: 65_536 },
  {
    id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 48_000,
  },
  {
    id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['high', 'xhigh'], defaultReasoningEffort: 'high', maxOutputTokens: 48_000,
  },
  { id: 'kimi-k3', name: 'Kimi-K3', contextWindow: 1_000_000, supportsImages: true, reasoningEfforts: ['medium'], maxOutputTokens: 32_000 },
  {
    // 2026-09 补录：远端 /v3/config 的 cli agent 白名单里有它，兜底表原先漏了。
    id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, supportsImages: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', maxOutputTokens: 32_000,
  },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 256_000, supportsImages: true, reasoningEfforts: ['medium'], maxOutputTokens: 32_000 },
]

/**
 * WorkBuddy 国际版（腾讯 WorkBuddy AI），platform = workbuddy-ai。
 *
 * 逆向自 `C:\Users\Jet\AppData\Local\Programs\WorkBuddyAI`（5.5.2）的 cli/product.json：
 * - `applicationName` = "workbuddy-ai"
 * - `endpoint` = "https://www.workbuddy.ai"（**与中国版不同**，模型池随区域变化）
 * - `authentication.attributes.platform` = "workbuddy-ai"
 * - `prefixPath` = "/plugin"（与中国版相同）
 *
 * 该产品**没有手动签到**：它的积分是「限时每日活跃奖励」——Free 30/天、
 * Pro 50/天，系统自动发放（当天在官方客户端发起过至少一次有效对话或任务，
 * 网页端不计入；次日到账，每账号每天最多一次）。桌面包里虽然存在
 * `checkin-activity-status` / `daily-checkin` 两个字面量，但实测活动期内手动
 * 领取会被拒（`签到活动未开启或已过期`）——该走的是自动发放，不是签到按钮。
 * 因此 Channel Pack 不为它渲染「一键领取积分」按钮。
 */
export const WORKBUDDY: BuddyProduct = {
  id: 'workbuddy',
  platform: 'workbuddy-ai',
  endpoint: 'https://www.workbuddy.ai',
  apiDomain: 'www.workbuddy.ai',
  displayName: 'WorkBuddy (国际版)',
  productCode: 'workbuddy',
  // 默认档：国际版产品形态（无按模型命中时使用）。
  get userAgent(): string {
    return buddyUserAgent('intl', workbuddyClientVersion().version)
  },
  userAgentByModelFamily: [
    // 国际版独有模型线（GPT / Gemini / Claude 系）→ 国际版形态。
    { match: 'gpt-', ua: WORKBUDDY_UA_INTL },
    { match: 'gemini-', ua: WORKBUDDY_UA_INTL },
    { match: 'claude-', ua: WORKBUDDY_UA_INTL },
    // 国内系模型（glm / hy / kimi / minimax）→ 国内客户端形态。
    { match: 'glm-', ua: WORKBUDDY_UA_CN },
    { match: 'hy', ua: WORKBUDDY_UA_CN },
    { match: 'kimi-', ua: WORKBUDDY_UA_CN },
    { match: 'minimax-', ua: WORKBUDDY_UA_CN },
  ],
  attributionName: 'WorkBuddy',
  clientVersion: WORKBUDDY_FALLBACK_VERSION,
  // ⚠️ 历史上这里误填成 `5.5.2`（= 桌面产品版本，`cliVersion` 的语义是
  // `@genie/agent-cli` 的版本号）。两个产品共用同一条 CLI 取值链。
  cliVersion: BUDDY_CLI_FALLBACK_VERSION,
  defaultCredentialRef: 'WORKBUDDY_ACCESS_TOKEN',
  appendSessionParams: true,
  pluginVersion: '5.5.2',
  fallbackModels: WORKBUDDY_FALLBACK_MODELS,
}

/** 全部产品配置，供按 id 查询与遍历注册使用。 */
export const ALL_PRODUCTS: readonly BuddyProduct[] = [CODEBUDDY, WORKBUDDY]

/** 按 provider id 取产品配置；未知 id 返回 undefined。 */
export function productById(id: string): BuddyProduct | undefined {
  return ALL_PRODUCTS.find((product) => product.id === id)
}

/**
 * 按模型 id 解析该产品应使用的 User-Agent（按模型族分档）。
 *
 * 命中规则：`userAgentByModelFamily` 中**先命中先返回**（`match` 为前缀）。
 * 未命中任何规则时回退到 `product.userAgent`。这条回退链保证新模型上线时
 * 仍有一个确定的、含产品品牌字样的 UA，不会退化成框架默认的 harness UA。
 *
 * @param product - 产品配置
 * @param model - 模型 id（如 `gpt-5.6-sol` / `glm-5.2`）
 */
export function resolveUserAgent(product: BuddyProduct, model: string): string {
  const base = resolveBaseUserAgent(product, model)
  // 结构化模板渲染：{v} = 桌面端版本（`genieVersion`），{c} = CLI 内核版本
  // （`@genie/agent-cli`）。两者不同源，官方 UA 两段各用其一。
  const rendered = base
    .replaceAll('{c}', buddyCliVersion().version)
  if (product.id === 'workbuddy') {
    const version = workbuddyClientVersion().version
    if (version !== undefined) return rendered.replaceAll('{v}', version)
  } else if (product.id === 'buddy') {
    const version = codebuddyClientVersion().version
    if (version !== undefined) return rendered.replaceAll('{v}', version)
  }
  // 旧机制：split/join 回退（兼容无模板的情况）
  const version = product.id === 'workbuddy'
    ? workbuddyClientVersion().version
    : product.id === 'buddy' ? codebuddyClientVersion().version : undefined
  if (version === undefined) return rendered
  return rendered.split(product.clientVersion).join(version)
}

function resolveBaseUserAgent(product: BuddyProduct, model: string): string {
  for (const rule of product.userAgentByModelFamily ?? []) {
    if (model.startsWith(rule.match)) return rule.ua
  }
  return product.userAgent
}
