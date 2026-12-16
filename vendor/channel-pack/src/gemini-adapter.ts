import { withQueueAccountRotation } from './queue-rotation.js'
import { checkQueuedResponse } from './model-queue.js'
/**
 * Gemini（Cloud Code Assist）模型适配器。
 *
 * 协议实现（信封构造、SSE 消费）在 `gemini-messages.ts`，
 * 认证在 `gemini-auth.ts`，配额在 `gemini-credits.ts`。
 *
 * ## ⚠️ 本适配器独有的四件事（照 `docs/GEMINI-PORT-PLAN.md` §3.1/§3.2）
 *
 * 1. **两层救场**：先换端点（廉价兜底），再换账号（主救场）。
 *    ⚠️ 端点差异**未获实验支持**（404 / project 两类错误两端点行为完全一致），
 *    换端点零成本无害，但**不能当 quota 的有效解法**。
 * 2. **签名回填 + 去签重试**：`functionCall` 上的 `thoughtSignature` 由
 *    `gemini-sigstore.ts` 落盘缓存，下一轮按「工具名 + 规范化参数」回填；
 *    上游仍拒签名时**去签重试一次**。
 * 3. **图片两跳**：先 `projectRequestImage`（插件侧缩放，640,000 px），
 *    拿不到才 `readImage`（原图）。两者都拿不到**抛错**，绝不静默丢图。
 * 4. **`toolChoice` 恒 AUTO**：`@deepseek-ai/dsh-llm` 的 `GenerateOptions`
 *    **没有** `toolChoice` 字段（实测 `lib/types/types.d.ts:380-416`），
 *    故不传；`translateGeminiRequest` 内部默认走 `AUTO`。
 */

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { providerCatalogVisible, type AccountPool } from './account-pool.js'
import { collectImages, httpErrorCode } from './openai-compat.js'
import { projectRequestImage } from './image-budget.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { reportLedgerAccount } from './token-ledger.js'
import {
  GEMINI,
  GEMINI_CATALOG_TTL_MS,
  GEMINI_DEFAULT_PROJECT,
  GEMINI_EFFORT_IDS,
  GEMINI_ENDPOINTS,
  // ⚠️ 漏 import 时 esbuild 不报错（bundle 不做类型检查），运行时才 ReferenceError，
  // 目录永远落兜底表（2026-12-16 线上 `GEMINI_FETCH_MODELS_PATH is not defined`）。
  GEMINI_FETCH_MODELS_PATH,
  GEMINI_IDLE_TIMEOUT_MS,
  GEMINI_MAX_IMAGE_BYTES_INLINE,
  GEMINI_MAX_REQUEST_BODY_BYTES,
  GEMINI_SESSION_LANE_INFER,
  GEMINI_STREAM_PATH,
  GEMINI_UPSTREAM_FLASH,
  geminiCanonicalModelId,
  geminiFallbackEntries,
  geminiHeaders,
  geminiModelSpec,
  geminiReasoningInfo,
  isGeminiExpired,
  marshalAlphabetical,
  newGeminiRequestId,
  normalizeBase64,
  type GeminiCredential,
  type GeminiModelEntry,
  type GeminiProduct,
} from './gemini.js'
import {
  collapseGeminiTiers,
  deduplicateGeminiCatalog,
  geminiCatalogFamilies,
  geminiCatalogTieredFamilies,
  parseGeminiAvailableModels,
} from './gemini-models.js'
import { consumeGeminiSse, translateGeminiRequest } from './gemini-messages.js'
import { persistGeminiProject, resolveGeminiProject } from './gemini-project.js'
import { isAccountStoppedMessage, parkStoppedAccount } from './account-stop.js'
import {
  GEMINI_ACCESS_GATE_ERROR_CODE,
  classifyGeminiAccessGate,
  geminiAccessGateMessage,
} from './gemini-access-gate.js'
import type { GeminiSigStore } from './gemini-sigstore.js'

/** 最多换几个账号（含起始账号）。 */
const GEMINI_MAX_ROTATE = 3
/** 429 命中后原账号的冷却时长（计划 §3.1）。 */
const GEMINI_RATE_LIMIT_COOLDOWN_MS = 60_000
/** 401 命中后原账号的冷却时长（计划 §3.1）。 */
const GEMINI_AUTH_COOLDOWN_MS = 300_000

/**
 * 判定「签名被上游拒绝」（原版 `IsSignatureError` 的口径）。
 *
 * ⚠️ 必须**宽**：上游对签名问题的报错文案不统一（`thought_signature`、
 * `Invalid signature`、`signature is required`…），而漏判的后果是
 * 用户看到一次莫名其妙的 400；误判的后果只是多发一次不带签名的请求
 * （那条路径本来就要试）。
 */
export function isGeminiSignatureError(text: string): boolean {
  const lower = text.toLowerCase()
  if (lower.includes('signature')) return true
  return lower.includes('thought') && lower.includes('invalid')
}

/** 400 的正文是否指向配额/权限类问题（决定「先换端点再换账号」）。 */
function isGeminiSwitchableText(text: string): boolean {
  const lower = text.toLowerCase()
  return ['quota', 'permission', 'unsupported', 'project'].some((word) => lower.includes(word))
}

/** 400 的正文是否明确是配额耗尽（归类 `QUOTA_EXCEEDED`）。 */
function isGeminiQuotaText(text: string): boolean {
  const lower = text.toLowerCase()
  return ['quota', 'resource_exhausted', 'resource exhausted', 'rate limit', 'exceeded']
    .some((word) => lower.includes(word))
}

/**
 * 判定「上游的**服务端会话**累计输入超过 1M」。
 *
 * ## 为什么单独成一类
 *
 * 上游按 `sessionId` 在服务端累计对话输入；长工具循环会把累计推过 1M，
 * 此后该 sessionId 的**每个**请求都 400
 * `The input token count exceeds the maximum number of tokens allowed 1048576`，
 * 直到该服务端会话过期。**削本地历史没用**（累计在服务端、按 sessionId 计），
 * 原地重试/换端点也没用 —— 唯一出路是**升代换一个全新 sessionId**。
 *
 * ⚠️ 判据逐字抄自 `Antigravity-Manager` 的 `[FIX session-1M]`
 * （`proxy/handlers/gemini.rs:983`）：`status == 400 && 正文含
 * "exceeds the maximum number of tokens"`。这是三家唯一给出**具体触发条件**的
 * 实现，且 wb 独立撞上同一现象（`SessionOverflowBump`）。
 *
 * ⚠️ 必须**先于** {@link isGeminiQuotaText} 判定：该文案里的 "exceeds" 不含
 * `isGeminiQuotaText` 的关键词 `"exceeded"`，但真出现 `exceeded` 变体时不能被
 * 误判成「配额耗尽」而触发换号 —— 换号解决不了服务端会话累计。
 */
export function isGeminiSessionOverflow(text: string): boolean {
  return text.toLowerCase().includes('exceeds the maximum number of tokens')
}

/**
 * 一次请求内最多升几代。
 *
 * ⚠️ 必须有界：若上游对**新** sessionId 也回同一条 400（例如真被按账号限死），
 * 无界升代会变成死循环。一代失败后如实透传错误，让用户看到上游原文。
 */
const GEMINI_MAX_SESSION_BUMPS = 1

/**
 * Gemini 的上下文超限措辞。
 *
 * 实测报文：
 * ```
 * {"error":{"code":400,"message":"The input token count (1200000) exceeds
 *  the maximum number of tokens allowed (1048576).","status":"INVALID_ARGUMENT"}}
 * ```
 *
 * ⚠️ 判据要求「token count」+「exceeds the maximum」两个特征同时出现，
 * 避免把别的内容类 400 误判成溢出（宽泛措辞会误判，代价见上）。
 */
const GEMINI_TOKEN_COUNT_OVERFLOW =
  /\btoken\s+count\b[\s\S]{0,60}?\bexceeds?\s+the\s+maximum\b/i

/**
 * 判定 400 是否表示**上下文超限**（应归 `CONTEXT_WINDOW_EXCEEDED`）。
 *
 * ## 为什么必须单独判（与 {@link isGeminiSessionOverflow} 是**两条不同的路**）
 *
 * | 情形 | 病因 | 处置 |
 * |---|---|---|
 * | 服务端**按 sessionId 累计**超 1M | 上游会话记账 | **升代**换新 sessionId |
 * | 本地历史把**单次请求**撑过窗口 | 本请求太大 | **压缩上下文**后重发 |
 *
 * 前者升代就够（新会话记账归零）；后者升代**没用** —— 请求体本身还是那么大。
 * 所以两条判据不能互相替代。
 *
 * ⚠️ 上游对这两种情形回的是**同一句话**（都是「input token count exceeds …
 * 1048576」），无法从报文区分。因此实际处置是**升级式**的：
 * 先升代（便宜），升过仍失败就归 `CONTEXT_WINDOW_EXCEEDED` 交给 harness 压缩
 * （贵但能根治）。见 `gemini-adapter.ts` 里两个判据的**先后顺序**。
 *
 * ## 归错码的代价是**不对称**的
 *
 * `dsh-compaction-basic` 的 request-error listener 第一行是
 * `if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE) return next()` —— 归成
 * `INVALID_REQUEST`（`httpErrorCode` 的 400 兜底）就**连一次压缩的机会都没有**，
 * 长会话越过窗口后每轮都报废、用户只能开新会话。
 * 归成溢出的最坏结果只是一次无效的压缩尝试。方向取「宁可多判一次溢出」。
 */
function isGeminiContextOverflow(text: string): boolean {
  return isContextWindowExceededError(text) || GEMINI_TOKEN_COUNT_OVERFLOW.test(text)
}

/** {@link GeminiAdapter} 的构造选项。 */
export interface GeminiAdapterOptions {
  /** 与登录、续期共用的渠道出网能力。 */
  fetchImpl?: typeof fetch
  /** 单凭据回退 ref（无账号池时）。 */
  credentialRef: CredentialRef
  /** 解析当前可用凭据。 */
  resolveCredential: (modelId?: string) => Promise<GeminiCredential | undefined>
  /** 凭据失效时的处理（续期或换号，由接线侧决定）。 */
  refresh: (accountId?: string, reason?: 'auth') => Promise<void>
  /** 账号池（目录门控、黑名单、限流切号）。 */
  accountPool?: AccountPool
  /**
   * 续期身份头的版本/changelist（由 `index.ts` 接线：判 TTL → 打更新站 → 发布）。
   *
   * ⚠️ 适配器**不直接 import** `gemini-hub-manifest.ts` / `gemini-identity.ts` 的值：
   * 那两个模块要保持值层面零导入才能被 `node --test` 直接单测。取不到时本回调不该抛，
   * 目录路径不能为一行版本号失败。
   */
  refreshHubRelease?: () => Promise<void>
  /**
   * 内联一张图片为**原始字节**（由调用方桥接 `ctx.attachments.readImage`）。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string }>
  /**
   * 取**请求版本**图片（附件服务按目标尺寸缩放）。
   *
   * ⚠️ 契约与 `readImage` **相反**：不可用时返回 `undefined`（不是抛错）——
   * 缩放是优化，拿不到就发原图（见 `image-budget.ts:151`）。
   */
  readImageRequest?: (
    attachment: unknown,
    target: { width: number; height: number; maxBytes: number },
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** `thoughtSignature` 缓存（未提供则每轮都不带签名）。 */
  sigStore?: GeminiSigStore
  /**
   * 覆盖上行会话 id。
   *
   * ⚠️ 缺省**不传**（走内容派生：`project` + 首条 user 文本 + `sessionLane`）。
   * 只有复刻历史抓包/联调才钉固定值 —— 恒定值会让所有对话共用一个会话。
   */
  sessionId?: string
  /**
   * 会话派生标签。推理路径用 {@link GEMINI_SESSION_LANE_INFER}（缺省），
   * 冒烟/探测路径用 {@link GEMINI_SESSION_LANE_SMOKE}。
   */
  sessionLane?: string
  /**
   * 覆盖信封里的 `project`（缺省**自动探测**，见 `gemini-project.ts`）。
   *
   * ⚠️ 缺省不是「恒为 `aicode-consumers`」—— 那是探测为空时的兜底。
   * 只有联调/复刻历史抓包才显式钉值。
   */
  project?: string
  /**
   * 项目号探测结果缓存（键 = 凭据身份）。
   *
   * ⚠️ 由接线侧**长期持有并复用**（不要每次调用现造）—— 现造等于没有跨请求缓存，
   * 每轮推理都会多打一次 `loadCodeAssist`。不传则退化为单次请求内缓存。
   */
  projectCache?: Map<string, string>
  /** 探测用的 fetch（测试注入；缺省全局 `fetch`）。 */
  projectFetcher?: typeof fetch
  /**
   * 把探测到的项目号回写凭据（跨启动缓存，best-effort）。
   *
   * ⚠️ 只回写**探测到的真值**，不回写兜底串 —— 理由见 `persistGeminiProject`。
   */
  persistProject?: (value: string) => Promise<void>
  /** 回写失败时的告警出口（可选）。 */
  logger?: { warn(message: string): void }
  /** 产品配置；默认 {@link GEMINI}。 */
  product?: GeminiProduct
}

/** Gemini（Cloud Code Assist）模型适配器。 */
export class GeminiAdapter extends LlmAdapter {
  private readonly product: GeminiProduct

  /**
   * 上游准入表缓存（`undefined` = 这个进程还没拉到过）。
   *
   * ⚠️ 只缓存**非空**结果：空目录会把 `applyChannel` 的「有账号但没模型」判成关掉渠道。
   */
  private catalog?: { at: number; entries: readonly GeminiModelEntry[] }
  /** 共用的在途刷新：并发目录请求只打一次上游。 */
  private catalogRefresh?: Promise<void>
  /**
   * 最近一次拉取失败的可读原因（成功后清空；只用于诊断与日志）。
   *
   * ⚠️ 字段绝不可与 `catalogFailure()` 方法同名：ES class fields 语义下实例字段
   * （即使无初始化）会遮蔽原型方法，`adapter.catalogFailure` 变成 undefined，
   * 调用方直接抛 `catalogSource?.catalogFailure is not a function`（2026-12-16 线上报错）。
   */
  private catalogFailureNote?: string
  /** 失败日志节流：面板每次打开都会重试，同一条原因不该刷屏。 */
  private catalogFailureLoggedAt = 0

  constructor(private readonly options: GeminiAdapterOptions) {
    super()
    this.product = options.product ?? GEMINI
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /**
   * 目录来源：优先上游的**准入表**（`/v1internal:fetchAvailableModels`，按当前凭据
   * 回答这个账号能用哪些模型），拉不到时用静态表兜底。
   *
   * ⚠️ 2026-11-01 改：这里原先恒返回静态表（当时的拍板是「静态表，不拉远端目录」）。
   * 那条线 2026-06-18 停服之后目录**按档位变**（免费档与 Pro / Ultra 可用集不同，
   * 2026-11-02 免费档还要再下线几档），写死一行必然对一部分账号漏报、对另一部分虚报。
   *
   * ⚠️ 拉取失败或形状不认识 ⇒ **保留上一份**，没有上一份才用静态表。绝不让一次失败
   * 变成空目录 —— 空目录在 `accountChannels/manager.ts::applyChannel` 里会把整条渠道关掉。
   *
   * ⚠️ 本方法是**同步**的（`listAllModels()` 的契约要求同步），所以它只读缓存；
   * 拉取由 {@link refreshCatalog} 在异步路径里做。
   */
  private loadModels(): readonly GeminiModelEntry[] {
    const catalog = this.catalog
    return catalog !== undefined && catalog.entries.length > 0
      ? catalog.entries
      : geminiFallbackEntries()
  }

  /** 当前目录里的族名集合 —— `geminiModelSpec` 的准入表（校验与目录同源）。 */
  private catalogFamilies(): Set<string> {
    return geminiCatalogFamilies(this.loadModels())
  }

  /** 目录里真的列了档位条目的族名 —— 决定发给上游的名字带不带 `-<tier>`。 */
  private catalogTieredFamilies(): Set<string> {
    return geminiCatalogTieredFamilies(this.loadModels())
  }

  /**
   * 当前目录的真实来源。
   *
   * `static-fallback` 表示面板上那份列表是内置的那一行，**不是**这个账号的准入表；
   * 宿主据此提醒「目录可能不适用本账号」，而不是把兜底当成正常刷新结果。
   * 与 `channel-pack-rpc.ts` 的 `catalogSource?()` 契约同形。
   */
  catalogSource(): 'upstream' | 'static-fallback' {
    return this.catalog !== undefined && this.catalog.entries.length > 0
      ? 'upstream'
      : 'static-fallback'
  }

  /**
   * 最近一次目录拉取失败的原因，供 `model.list` 上抛给渠道页。
   *
   * ⚠️ 只返回本次进程里的**真实失败记录**：成功后清空、没失败过就 undefined。
   * 失败文案可能含上游原文，RPC 层写入的是独立 `note` 字段，绝不拼进展示名
   * 或模型请求体（网关不向模型对话注入自造文本）。
   */
  catalogFailure(): string | undefined {
    return this.catalogFailureNote
  }

  /** 记下失败原因；日志按分钟节流（目录在失败时会随每次页面打开重试）。 */
  private recordCatalogFailure(reason: string): void {
    this.catalogFailureNote = reason
    const now = Date.now()
    if (now - this.catalogFailureLoggedAt < 60_000) return
    this.catalogFailureLoggedAt = now
    this.options.logger?.warn(`[channel-pack] 反重力模型目录拉取失败，暂用内置兜底表：${reason}`)
  }

  /**
   * 拉上游准入表并刷新缓存（TTL 内直接返回）。
   *
   * ⚠️ 失败**不抛**：目录是优化，拉不到就用上一份/静态表，不能让一次目录故障把对话
   * 路径打断。但**必须留下原因**：此前整段失败被吞掉，用户只看到静态一行，既不知道
   * 是没账号、没出口、还是上游形状变了（2026-12 用户报障的直接成因）。
   */
  async refreshCatalog(signal?: AbortSignal, force = false): Promise<void> {
    const now = Date.now()
    if (!force && this.catalog !== undefined && now - this.catalog.at < GEMINI_CATALOG_TTL_MS) return
    if (this.catalogRefresh === undefined) {
      this.catalogRefresh = (async () => {
        // 长跑的会话也要跟上更新站 bump 的版本号：取目录（≤5 分钟一次）时顺手续一次身份。
        // ⚠️ 走**注入的回调**而不是自己 import manifest：`gemini-hub-manifest.ts` 与
        // `gemini-identity.ts` 都要保持值层面零导入才能被单测直接 `import()`，
        // 「判 TTL → 取 → 发布」的胶水只住在一个地方（`index.ts`）。
        await this.options.refreshHubRelease?.().catch(() => undefined)
        const credential = await this.options.resolveCredential().catch(() => undefined)
        if (credential === undefined || credential.access_token === '') {
          this.recordCatalogFailure('没有可用的账号凭据（先在渠道里登录一个账号）')
          return
        }
        // ⚠️ 项目号探测**必须走同一条出口**。`resolveGeminiProject` 缺省会退到
        // 全局 `fetch`，而这条线常在代理下发请求 —— 代理开启时全局 fetch 连不上
        // Google，探测失败 ⇒ project 为空 ⇒ 目录请求体变成 `{}` ⇒ 上游按空作用域
        // 回答，最终静默退回静态一行。
        let project = ''
        try {
          const probe = await resolveGeminiProject({
            credential,
            cache: this.options.projectCache,
            ...this.options.projectFetcher === undefined
              ? {}
              : { fetcher: this.options.projectFetcher },
          })
          project = probe.project
        } catch {
          project = ''
        }
        // 探测失败 ≠ 目录不能用：`fetchAvailableModels` 的 project 只是作用域提示，
        // 免费档的兜底串正是上游历次抓包里那个值。这里不因此把整次刷新放弃。
        if (project === '') project = GEMINI_DEFAULT_PROJECT
        const body = marshalAlphabetical({ project })
        let lastReason = ''
        for (const endpoint of GEMINI_ENDPOINTS) {
          try {
            const response = await (this.options.fetchImpl ?? fetch)(
              `${endpoint}${GEMINI_FETCH_MODELS_PATH}`,
              {
                method: 'POST',
                headers: geminiHeaders(credential, { includeAccept: true }),
                body,
                ...(signal === undefined ? {} : { signal }),
              },
            )
            if (!response.ok) {
              const text = await response.text().catch(() => '')
              lastReason = `${endpoint} HTTP ${response.status}${text === '' ? '' : ` — ${text.slice(0, 300)}`}`
              continue
            }
            const text = await response.text().catch(() => '')
            if (text === '') {
              lastReason = `${endpoint} 返回空响应`
              continue
            }
            // 上游准入表对不同 id 会重复用同一个 displayName（实测「Gemini 3.5
            // Flash Lite」出现 4 次），折叠档位后面板就是 4 行同名卡片。按展示名
            // 去重、保留信息最全的一条；被合并的 id 进 aliases，仍可路由。
            const entries = deduplicateGeminiCatalog(
              collapseGeminiTiers(
                parseGeminiAvailableModels(JSON.parse(text) as unknown),
                GEMINI_EFFORT_IDS,
                {
                  // 上游不报模态，所以图片能力沿用静态表的值；目录里新增的族一律 false
                  // —— **不把未知当支持**，误报图片能力会让上游直接拒图。
                  supportsImage: (family) =>
                    geminiFallbackEntries().some((entry) => entry.id === family && entry.supportsImage),
                },
              ),
            )
            // 空目录不覆盖已有缓存（见 loadModels 的注释）。
            if (entries.length === 0) {
              lastReason = `${endpoint} 返回的准入表为空或形状不认识`
              continue
            }
            this.catalog = { at: Date.now(), entries }
            this.catalogFailureNote = undefined
            return
          } catch (error) {
            // 换下一个端点再试一次；三个都失败就保留旧目录。
            lastReason = `${endpoint} ${error instanceof Error ? error.message : String(error)}`
          }
        }
        this.recordCatalogFailure(lastReason === '' ? '三个端点都没有给出目录' : lastReason)
      })().finally(() => {
        this.catalogRefresh = undefined
      })
    }
    await this.catalogRefresh
  }

  /**
   * 异步路径专用：先刷准入表（TTL 内直接返回），再读目录。
   *
   * ⚠️ 失败不影响返回 —— {@link loadModels} 自己会退到上一份缓存或静态表。
   */
  private async catalogured(): Promise<readonly GeminiModelEntry[]> {
    await this.refreshCatalog().catch(() => {})
    return this.loadModels()
  }

  /**
   * 完整目录（**不套黑名单**），供 Channel Pack「显示列表」用。
   *
   * ⚠️ **必须同步返回数组，不能是 `async`**（`minimax-adapter.ts:218-242`
   * 记录的同类缺陷：写成 async 会让 `channel-pack-rpc.ts:2041 [...all]` 与
   * `:2125 all.map` 抛 `TypeError: all is not iterable`）。
   */
  listAllModels(): readonly { id: string; name: string; supportsImage: boolean }[] {
    // 静态表逐条声明 `supportsImage`（vendor 文档），故这里恒有值。
    return this.loadModels().map((model) => ({
      id: model.id,
      name: model.name,
      supportsImage: model.supportsImage,
    }))
  }

  private inputModalitiesFor(
    entry: GeminiModelEntry | undefined,
  ): readonly ('text' | 'image')[] {
    return entry?.supportsImage === true ? ['text', 'image'] : ['text']
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠️ 无已登录账号时返回 `[]` → DSH 把整个 provider 分组隐藏。
    // **必须返回空数组而不能抛错**（抛错会多一条 provider 报错）。
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []

    const all = await this.catalogured()
    const disabled = this.options.accountPool?.disabledModelsFor(this.product.id)
    const listed = disabled === undefined || disabled.size === 0
      ? all
      : all.filter((model) => !disabled.has(model.id))

    return listed.map((model) => ({
      provider: this.product.id,
      id: model.id,
      name: model.name,
      inputModalities: this.inputModalitiesFor(model),
    }))
  }

  async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const entry = this.loadModels().find((item) => item.id === model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: this.inputModalitiesFor(entry),
    }
    // ⚠️ 未知模型不编造 context（宁可让 DSH 用默认值，也不报一个假窗口）
    if (entry !== undefined && entry.contextWindow > 0) {
      resolved.context = { contextWindow: entry.contextWindow }
    }
    // ⚠️ 远端/静态非法值必须过滤：0/负数/NaN 会让 DSH 抛
    // `INVALID_MODEL_MAX_TOKENS`，**整轮对话起不来**（不是降级，是崩）。
    // ⚠️ 先取局部变量再判：`entry.maxTokens` 是可选属性，
    // `Number.isSafeInteger` 不做类型收窄，直接连写会报 TS18048。
    const maxTokens = entry?.maxTokens
    if (maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0) {
      resolved.defaultMaxTokens = maxTokens
    }
    // ⚠️ 无档位的模型（例如用户手填的未知 id）⇒ `undefined` ⇒ **不声明**
    //（空数组会让面板显示一个点不开的空下拉框）。
    if (entry !== undefined) {
      const reasoning = geminiReasoningInfo(entry)
      if (reasoning !== undefined) resolved.reasoning = reasoning
    }
    return resolved
  }

  /** 兼容 0.1.1-rc.2 的 `prepareCall` shim（与其余适配器同款）。 */
  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    model: LlmResolvedModelInfo
    stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 图片两跳的第一跳（缩放版）；返回 `undefined` 表示「该发原图」。 */
  private async projectImage(
    ref: unknown,
  ): Promise<{ data: Uint8Array; mediaType: string } | undefined> {
    return await projectRequestImage(ref, {
      readImageRequest: this.options.readImageRequest,
      pixelBudget: this.product.imagePixelBudget,
    })
  }

  /**
   * 收集并内联本次请求涉及的全部图片。
   */
  private async collectInlineImages(
    messages: GenerateOptions['messages'],
    entry: GeminiModelEntry | undefined,
    model: string,
  ): Promise<Map<string, { mediaType: string; data: string }> | undefined> {
    const imageRefs = new Map<string, unknown>()
    for (const message of messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    if (imageRefs.size === 0) return undefined

    // ⚠️ 先判定模型能力：DSH 按适配器播报的 `inputModalities` 决定要不要把
    // 图片投影成文本占位符。声明支持就必须真支持。
    if (entry?.supportsImage !== true) {
      throw new LlmError(
        `gemini: 模型 "${model}" 不支持图片输入`,
        'UNSUPPORTED_CONTENT',
      )
    }

    const images = new Map<string, { mediaType: string; data: string }>()
    for (const [id, ref] of imageRefs) {
      const projected = await this.projectImage(ref)
      let inline = projected
      if (inline === undefined) {
        const readImage = this.options.readImage
        if (readImage === undefined) {
          throw new LlmError(
            'gemini: 图片输入需要附件服务（readImage / readImageRequest 均未提供）',
            'UNSUPPORTED_CONTENT',
          )
        }
        try {
          inline = await readImage(ref)
        } catch (error) {
          throw new LlmError(
            'gemini: 图片附件读取失败；附件服务可能未就绪，或该对象已不存在。',
            'UNSUPPORTED_CONTENT',
            { cause: error },
          )
        }
      }
      if (inline === undefined) {
        throw new LlmError(
          'gemini: 图片附件读取不到内容；附件服务可能未就绪，或该对象已不存在。',
          'UNSUPPORTED_CONTENT',
        )
      }
      if (inline.data.byteLength > GEMINI_MAX_IMAGE_BYTES_INLINE) {
        throw new LlmError(
          `gemini: 图片体积 ${inline.data.byteLength} 字节超过上游内联上限`
          + ` ${GEMINI_MAX_IMAGE_BYTES_INLINE} 字节`,
          'UNSUPPORTED_CONTENT',
        )
      }
      const data = normalizeBase64(Buffer.from(inline.data).toString('base64'))
      if (data === undefined) {
        throw new LlmError('gemini: 图片编码不是合法 base64', 'UNSUPPORTED_CONTENT')
      }
      images.set(id, { mediaType: inline.mediaType === '' ? 'image/png' : inline.mediaType, data })
    }
    return images
  }

  /**
   * 走 **Cloud Code 流式推理** 发一次请求。
   *
   * 控制流（计划 §3.1 的完整实现）：
   * 1. 签名被拒 → 去签重试一次（同账号同端点）；
   * 2. 403/404、400(quota|permission|unsupported|project) → 先换端点一次；
   * 3. 429 第一次 → 先换端点（廉价尝试），第二次 → 换账号（主救场）；
   * 4. 401 → 先续期一次，续不动 → 换账号；
   * 5. 换账号用**局部可变**的 `currentAccountId`，`tried` 集合跨轮保留；
   * 6. 全部试完 → 抛 `QUOTA_EXCEEDED`（不无限切）。
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // ⚠️ 模型名**先查表再取凭据**：未知 id 立即拒绝（纯本地判定，零网络、
    // 零凭据成本）。放行的后果是上游对未知模型名**静默接受并落回
    // gemini-3.8-flash**（实测假名 200、正常作答 —— 名字根本不参与上游
    // 路由），用户选错模型时拿到的是错误模型的答案且无任何征兆，比报错
    // 难查得多。错误码用 INVALID_REQUEST：不在 harness 可重试集合（不白
    // 退避），也不是 AUTH/QUOTA（不触发换号/续期）。
    // ⚠️ 限流标记 / `account.test` 探测链路传来的是**带档位的名字**
    // （写标记用请求原始 id），先归一化再查表 —— 否则「测一下被限流的
    // 档位」会被误拒（探测功能回归）。
    const catalog = this.loadModels()
    const entry = catalog.find((item) => item.id === geminiCanonicalModelId(options.model))
    if (entry === undefined) {
      const available = catalog.map((item) => item.id).join('、')
      throw new LlmError(
        `gemini: 模型 "${options.model}" 不在本 provider 目录中（本账号可用：${available === '' ? GEMINI_UPSTREAM_FLASH : available}）`,
        'INVALID_REQUEST',
        // 模型名写错是确定性失败：带上 404，网关才不会把它当 502 让客户端白重试。
        { status: 404 },
      )
    }

    let credential = await this.options.resolveCredential(options.model)
    if (credential === undefined || isGeminiExpired(credential)) {
      await this.options.refresh()
      credential = await this.options.resolveCredential(options.model)
    }
    if (credential === undefined || credential.access_token === '') {
      throw new LlmError('gemini: no usable credential; log in first', 'MISSING_CREDENTIAL')
    }

    const requested = options.reasoningEffort === undefined
      ? undefined
      : String(options.reasoningEffort)
    // ⚠️ 档位合法性：与 `geminiReasoningInfo` 的产出**保持一致**
    //（否则 UI 给了选项、请求却把它丢掉 —— 用户选了「高」而模型按「中」跑）。
    const declared = entry === undefined ? undefined : geminiReasoningInfo(entry)
    const effort = requested !== undefined
      && declared?.efforts.some((item) => String(item.id) === requested) === true
      ? requested
      : undefined
    // 准入表与「哪些族带档位」必须来自同一份目录：前者决定放行，后者决定拼不拼
    // `-<tier>`（裸族拼后缀会被上游 404）。
    const spec = geminiModelSpec(options.model, effort, this.catalogFamilies(), this.catalogTieredFamilies())

    const images = await this.collectInlineImages(options.messages, entry, options.model)

    const sessionLane = this.options.sessionLane ?? GEMINI_SESSION_LANE_INFER
    const sigStore = this.options.sigStore
    const pool = this.options.accountPool

    // ⚠️ 起点账号：**局部可变**。不能每次问回调 —— 回调返回的是池的当前
    // 默认账号，换号后不跟着变，会让「换号」变成在两个账号间无限来回。
    let currentAccountId = ''
    if (pool !== undefined && credential.access_token !== '') {
      currentAccountId = await pool
        .findAccountIdByCredential(this.product.id, credential.access_token)
        .catch(() => '')
    }
    // Token 账本（第 2 期）：回报「本笔请求解析出的账号」（空串不回报）。
    if (currentAccountId !== '') reportLedgerAccount(this.product.id, currentAccountId)
    const tried = new Set<string>()
    if (currentAccountId !== '') tried.add(currentAccountId)

    // 项目号缓存：**跨账号共用一份 Map**（键是凭据身份），故放在循环外。
    // 见 `gemini-project.ts` 的三级缓存。
    const projectCache = this.options.projectCache ?? new Map<string, string>()

    let endpointIdx = 0
    let droppedSignatures = false
    let refreshedOnce = false
    let rotations = 0
    let lastFailure: { status: number; text: string } | undefined
    // 会话升代：按 **base sessionId**（不含代数）计数，只在本请求内有效。
    // 见 `deriveGeminiSessionId` 的 `generation` 段与 `isGeminiSessionOverflow`。
    //
    // ⚠️ base 由信封层算出后**经回调传进来**，这里不自己重算 —— 重算就是
    // 把派生逻辑复制成两份，两处一旦漂移，升代会换错 key（表现为升代无效）。
    const sessionBumps = new Map<string, number>()
    let lastBaseSessionId = ''
    const sessionGeneration = (base: string): number => {
      lastBaseSessionId = base
      return sessionBumps.get(base) ?? 0
    }

    try {
      while (true) {
        // 解析本轮的 project（三级缓存：内存 → 凭据字段 → 现探）。
        //
        // ⚠️ 必须在**循环内**按当前 `credential` 解析：换账号后凭据变了，
        // project 是**按账号**的，用上一个账号的会发错项目号。
        //
        // ⚠️ 探测**失败**（非「探测到空」）⇒ 不发推理。原版实测行为：
        // 注入 500 后原版只在端点间重试 LCA + quota，**不发**
        // `streamGenerateContent`（见 `gemini-project.ts` 的模块注释）。
        let project = this.options.project
        if (project === undefined) {
          const probe = await resolveGeminiProject({
            credential,
            cache: projectCache,
            ...this.options.projectFetcher === undefined
              ? {}
              : { fetcher: this.options.projectFetcher },
            // ⚠️ 透传调用方信号：否则探测自带的 30s 超时会把更短的调用方超时拖长。
            ...options.signal === undefined ? {} : { signal: options.signal },
          })
          if (probe.error !== undefined) {
            // `loadCodeAssist` 是这条线**最先**撞上 Google 闸门的地方：出口地区不受
            // 支持、个人版已停服、账号无许可都在这里以 4xx 浮现。旧实现把它一律归成
            // `SERVER`（可重试），用户只看到「项目号探测失败」这句内部话术，读不出
            // 「这条线不该再打」。判据与推理失败共用 `gemini-access-gate.ts`。
            const probeGate = classifyGeminiAccessGate(probe.errorStatus ?? 0, probe.errorText ?? '')
            if (probeGate !== undefined) {
              throw new LlmError(
                geminiAccessGateMessage(probeGate, probe.errorText ?? probe.error),
                GEMINI_ACCESS_GATE_ERROR_CODE,
                ...(probe.errorStatus === undefined ? {} : { status: probe.errorStatus }),
              )
            }
            throw new LlmError(
              `gemini: 项目号探测失败，未发推理（与原版一致）— ${probe.error}`,
              'SERVER',
            )
          }
          project = probe.project
          // 现探到**非兜底**的真值才回写凭据（best-effort，失败不影响推理）。
          // 兜底串不回写：把 `aicode-consumers` 钉进凭据会让该账号将来拿到真实
          // project 时被这个陈旧值挡住（见 `persistGeminiProject`）。
          if (probe.probed === true && this.options.persistProject !== undefined) {
            await persistGeminiProject({
              credential,
              project,
              write: this.options.persistProject,
              ...this.options.logger === undefined ? {} : { logger: this.options.logger },
            })
          }
        }

        // ⚠️ 每轮重新构造信封：`requestId` 每请求随机（原版口径），
        // 且去签重试时 `lookupSignature` 必须换成「返回 undefined」。
        // `sessionId` 由 (project, 首条 user 文本, lane) 确定性派生 —— 同一
        // 对话内稳定（保住上游 prompt cache 命中），不同对话隔离。
        const envelope = translateGeminiRequest({
          modelId: options.model,
          spec,
          messages: options.messages,
          ...options.system === undefined ? {} : { system: options.system },
          ...options.tools === undefined ? {} : { tools: options.tools },
          ...options.temperature === undefined ? {} : { temperature: options.temperature },
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
          ...this.options.sessionId === undefined ? {} : { sessionId: this.options.sessionId },
          sessionLane,
          sessionGeneration,
          project,
          requestId: newGeminiRequestId(),
          ...images === undefined ? {} : { images },
          ...droppedSignatures || sigStore === undefined
            ? {}
            : {
              lookupSignature: (name: string, argsJson: string) => {
                // 精确键（工具名 + 逐字参数）优先；miss 时回退到「该工具名最近一次
                // 签名」。参数漂移（路径/时间戳变化）在长任务里是必然事件，没有
                // 这层回退就只能走去签重试，而那条路会把整条思考链丢掉。
                return sigStore.get(name, argsJson) ?? sigStore.latestForTool(name)
              },
            },
        })

        const url = `${GEMINI_ENDPOINTS[endpointIdx] ?? GEMINI_ENDPOINTS[0]}${GEMINI_STREAM_PATH}`
        // ⚠️ 请求体上限必须**发送前**检查：超限时上游要么回一个措辞不稳定的 400，
        // 要么直接断连，两种都比本地判定难查。归类走 `CONTEXT_WINDOW_EXCEEDED`
        // 让 harness 去压缩上下文重试（而不是抛 `INVALID_REQUEST` 这条死路）。
        const wire = marshalAlphabetical(envelope)
        const wireBytes = Buffer.byteLength(wire, 'utf8')
        if (wireBytes > GEMINI_MAX_REQUEST_BODY_BYTES) {
          throw new LlmError(
            `gemini: 请求体 ${wireBytes} 字节超过上限 ${GEMINI_MAX_REQUEST_BODY_BYTES} 字节`,
            CONTEXT_WINDOW_EXCEEDED_CODE,
          )
        }
        let response: Response
        try {
          response = await (this.options.fetchImpl ?? fetch)(url, {
            method: 'POST',
            // ⚠️ 流式**刻意不带 `Accept`**（抓包一致，见 `geminiHeaders`）。
            headers: geminiHeaders(credential),
            body: wire,
            signal: options.signal,
          })
        } catch (error) {
          // 网络层失败：**如实抛 TRANSPORT**，让 harness 的退避去处理
          // （本适配器不自己重试网络错误 —— 那会与 harness 的退避叠加）。
          if (error instanceof LlmError) throw error
          throw new LlmError(
            `gemini: 请求发送失败 — ${error instanceof Error ? error.message : String(error)}`,
            'TRANSPORT',
            { cause: error },
          )
        }

        response = await checkQueuedResponse(response)
        if (response.ok) {
          if (response.body === null) {
            throw new LlmError('gemini: 响应缺少 body', 'EMPTY_RESPONSE')
          }
          const body = response.body
          try {
            yield* consumeGeminiSse({
              body,
              ...options.signal === undefined ? {} : { signal: options.signal },
              idleTimeoutMs: GEMINI_IDLE_TIMEOUT_MS,
              ...sigStore === undefined ? {} : { onSignature: (name, argsJson, sig) => sigStore.put(name, argsJson, sig) },
            })
          } finally {
            // ⚠️ 纯缓存，写失败只记日志（`flush` 内部已兜底）。
            await sigStore?.flush().catch(() => {})
          }
          return
        }

        const text = await response.text().catch(() => '')
        lastFailure = { status: response.status, text }
        const status = response.status
        if (isAccountStoppedMessage(text)) {
          await parkStoppedAccount(this.options.accountPool, currentAccountId, text)
          throw new LlmError(
            `gemini: 上游已停止为该账号服务（${text.slice(0, 200)}）`,
            'AUTH',
            { status },
          )
        }

        // 0. **确定性闸门**（出口地区不受支持 / 个人版这条线已停服 / 账号无许可）
        // → 立刻失败，不换端点也不换号。
        //
        // ⚠️ 必须排在签名重试、换端点、换号**之前**：这三条都不是「这一台机器或这一个
        // 账号」的问题。旧实现里 403 进了 `endpointFirst`，`endpointFirst` 又进了
        // `rotatable`，于是一次「这条线已经停服」要付 1 次换端点 + 最多 2 轮换号
        // （每轮都重新跨线程解析凭据、重新加密整段历史），最后仍把上游裸 JSON 端给用户。
        const gate = classifyGeminiAccessGate(status, text)
        if (gate !== undefined) {
          throw new LlmError(geminiAccessGateMessage(gate, text), GEMINI_ACCESS_GATE_ERROR_CODE, { status })
        }

        // 1. 签名被拒 → 去签重试一次（同账号同端点）。
        if (isGeminiSignatureError(text) && !droppedSignatures) {
          droppedSignatures = true
          continue
        }

        // 2. 服务端会话累计超 1M → **升代**换全新 sessionId 重发。
        //
        // ⚠️ 必须排在配额/端点判定**之前**：这条 400 的处置与它们都不同 ——
        // 削本地历史无效（累计在服务端、按 sessionId 计），换端点/换号也无效。
        // 排在后面会被 `endpointFirst`（400 + quota 类文案）先吃掉，白换一次端点。
        //
        // 只在未显式钉 sessionId 时升代：显式钉值意味着调用方要复刻特定会话，
        // 擅自换掉会让它失去意义。
        if (status === 400 && isGeminiSessionOverflow(text) && this.options.sessionId === undefined) {
          const bumped = sessionBumps.get(lastBaseSessionId) ?? 0
          if (bumped < GEMINI_MAX_SESSION_BUMPS) {
            sessionBumps.set(lastBaseSessionId, bumped + 1)
            continue
          }
          // 升过代仍报同一条：不再兜圈子，如实透传（见 GEMINI_MAX_SESSION_BUMPS）。
        }

        const endpointFirst = status === 403
          || status === 404
          || (status === 400 && isGeminiSwitchableText(text))
        const quotaLike = status === 429 || (status === 400 && isGeminiQuotaText(text))

        // 2.5 上下文超限：**不换端点、不换账号**，直接归 `CONTEXT_WINDOW_EXCEEDED`
        // 交给 harness 压缩。
        //
        // ⚠️ 必须挡在换端点/换号**之前**：请求体本身太大，换端点或换账号都
        // 减小不了它，白跑两轮。而且超限措辞里若出现 `exceeded`（`exceeds` 的
        // 变体），会被 `quotaLike` 吃掉去换号 —— 那是完全无效的动作。
        // 归 `CONTEXT_WINDOW_EXCEEDED` 才能触发 `dsh-compaction-basic` 压缩重试。
        if (status === 400 && isGeminiContextOverflow(text)) {
          throw this.classifyFailure(status, text)
        }

        // 2. 逐个换端点（廉价兜底，每个端点最多一次）。
        //
        // ⚠️ 原来是 `endpointIdx === 0 ? 1 : 0` 的二元翻转 + 一次性布尔闸门，那是
        // 端点只有两个时的写法。第三个端点（Antigravity 生产 host，GCP 条款账号该去的
        // 那个）加进来后必须按顺序前进，否则 `GEMINI_ENDPOINTS[2]` 永远打不到。
        if ((endpointFirst || status === 429) && endpointIdx + 1 < GEMINI_ENDPOINTS.length) {
          endpointIdx += 1
          continue
        }

        // 3. 401 → 先续期一次，再考虑换账号。
        if (status === 401 && !refreshedOnce) {
          refreshedOnce = true
          await this.options.refresh(undefined, 'auth').catch(() => {})
          const refreshed = await this.options.resolveCredential(options.model).catch(() => undefined)
          if (refreshed !== undefined && refreshed.access_token !== '') {
            credential = refreshed
            continue
          }
        }

        const rotatable = quotaLike || status === 401 || endpointFirst
        if (rotatable && pool !== undefined) {
          // 记限流/失效冷却：`getAvailableAccount` 会据此跳过该账号。
          if (currentAccountId !== '') {
            const cooldown = status === 401
              ? GEMINI_AUTH_COOLDOWN_MS
              : GEMINI_RATE_LIMIT_COOLDOWN_MS
            await pool
              .updateModelRateLimit(currentAccountId, options.model, Date.now() + cooldown)
              .catch(() => {})
          }
          if (rotations < GEMINI_MAX_ROTATE - 1) {
            const next = await pool.getAvailableAccount(this.product.id, options.model, tried)
            if (next !== null && next !== undefined && !tried.has(next.entry.id)) {
              rotations++
              tried.add(next.entry.id)
              currentAccountId = next.entry.id
              credential = next.credential as unknown as GeminiCredential
              // 换号后重置端点与去签状态：新账号值得从默认端点、带签名再试一次。
              endpointIdx = 0
              droppedSignatures = false
              refreshedOnce = false
              continue
            }
          }
          throw new LlmError(
            `gemini: 模型 ${options.model} 的所有账号均不可用（限流或额度耗尽），请稍后再试`,
            'QUOTA_EXCEEDED',
            { status },
          )
        }

        // 4. 切完（或没有池）仍失败 → 透传原错误，归类见下。
        throw this.classifyFailure(status, text)
      }
    } finally {
      // 中途异常也要落盘：签名缓存是「下次能命中」的唯一来源。
      await sigStore?.flush().catch(() => {})
      void lastFailure
    }
  }

  /**
   * HTTP 失败 → {@link LlmError}。
   *
   * ⚠️ 归类必须拆细（计划 §3.1）：把 quota 归成 `SERVER` 会让 harness
   * 白重试 5 次（500/1000/2000/4000/8000 ≈ 15.5 秒），而 `QUOTA_EXCEEDED`
   * **不在** `DEFAULT_RETRYABLE_CODES` 里，会立刻把控制权交还用户。
   */
  private classifyFailure(status: number, text: string): LlmError {
    const detail = text === '' ? '' : ` — ${text.slice(0, 500)}`
    const message = `gemini: HTTP ${status}${detail}`
    // ⚠️ 上下文超限必须**最先**判：`isGeminiQuotaText` 的关键词表里有
    // `exceeded` / `exceeded` 一类的措辞，超限报文很容易被它先吃掉归成
    // `QUOTA_EXCEEDED` —— 而那个码**不触发 compaction**，长会话就此报废。
    // 见 `isGeminiContextOverflow` 的注释（归错码的代价不对称）。
    if (status === 400 && isGeminiContextOverflow(text)) {
      return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE, { status })
    }
    if (status === 400 && isGeminiQuotaText(text)) {
      return new LlmError(message, 'QUOTA_EXCEEDED', { status })
    }
    if (status === 429) return new LlmError(message, 'RATE_LIMIT', { status })
    // ⚠️ 403/404 归 `SERVER`（计划 §3.1 明确），**不**用 `httpErrorCode` 的
    // `AUTH`：这两个码在 Cloud Code 上更多是「入口/模型注册表不认」，
    // 归成 AUTH 会把用户引向「去重新登录」这个无效动作。
    if (status === 403 || status === 404) return new LlmError(message, 'SERVER', { status })
    if (status === 401) return new LlmError(message, 'AUTH', { status })
    return new LlmError(message, httpErrorCode(status), { status })
  }
}

/** 在 `ctx.llm` 上注册 gemini provider 路由与适配器。 */
export function registerGeminiLlm(
  ctx: Context,
  options: GeminiAdapterOptions,
): GeminiAdapter {
  const product = options.product ?? GEMINI
  const adapter = withQueueAccountRotation(product.id, options, scoped => new GeminiAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}

/** 供接线侧构造档位 id（避免各处重复 `as ReasoningEffortId`）。 */
export function geminiEffortId(id: string): ReasoningEffortId {
  return ReasoningEffortId(id)
}
