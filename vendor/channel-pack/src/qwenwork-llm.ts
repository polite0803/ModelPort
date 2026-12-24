/**
 * 千问办公 → dsh-llm 适配器桥接。
 *
 * `qwenwork-adapter.ts` 只负责协议层（COSY 签名、SSE、raw_usage），本文件把它
 * 包装成 `LlmAdapter` 契约，并接入账号池。要点：
 * - 不读本机 DPAPI / %APPDATA% / 凭据文件：machineId 取自凭据本身，cosyVersion
 *   由调用方显式注入；
 * - usage 只透传上游 `raw_usage` 解析结果，缺失时不产出 usage 事件；
 * - 不写任何角色标签或 gateway-authored 文本：messages/system 是客户端原文。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { QWENWORK } from './qwenwork-product.js'
import { isQwenworkCredentialUsable, type QwenworkCredential } from './qwenwork.js'
import { QwenworkProtocolAdapter } from './qwenwork-adapter.js'
import { QwenworkCatalogStore } from './qwenwork-catalog.js'
import { QwenworkSignerSession } from './qwenwork-session.js'
import { allAccountsRateLimitedForModel } from './account-pool.js'
import { isAccountStoppedMessage, parkStoppedAccount } from './account-stop.js'
import type { AccountPool } from './account-pool.js'
import {
  isModelSaturationError,
  isRateLimited,
  parseRateLimitError,
  RATE_LIMIT_FALLBACK_MS,
} from './rate-limit.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'

/**
 * 精简的 LLM 契约类型：真包会导出这些名字，宿主 compat 垫片当前只导出基类/
 * 错误类。与 `doubao-adapter.ts` / `mimo-adapter.ts` 同形，可直接互换。
 */
interface GenerateOptions {
  model: string
  messages: readonly { role?: string; content?: unknown }[]
  system?: string
  sessionId?: string
  maxTokens?: number
  signal?: AbortSignal
}
interface LlmProviderInfo { id: string; name: string }
interface LlmModelInfo {
  provider: string
  id: string
  name: string
  inputModalities: readonly string[]
}
interface LlmResolvedModelInfo {
  provider: string
  id: string
  name: string
  inputModalities: readonly string[]
  context?: { contextWindow: number }
}
type StreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' }
  | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
  | { type: 'block-end'; index: number; block: { type: 'text' | 'reasoning'; text: string } }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } }
  | { type: 'finish'; reason: { kind: 'stop' | 'max-tokens' } }

/** 请求级协议错误：带上机读的 code/status，供限流判定与宿主透传共用。 */
type QwenworkFailure = Error & { code?: string; status?: number; retryAfterMs?: number }

function qwenworkFailure(
  message: string,
  code?: string,
  status?: number,
  retryAfterMs?: number,
): QwenworkFailure {
  const error: QwenworkFailure = new Error(message)
  if (code !== undefined) error.code = code
  if (status !== undefined) error.status = status
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  return error
}

/**
 * 千问办公限流文案（现网原文：「今日文本额度已用完，当前处于限速模式：每 5 分钟
 * 可请求 1 次，请于 21:27:06 后重试」）。通用限流判据见 `rate-limit.ts`；这里
 * 只补它没覆盖的中文额度措辞，并解析裸时刻作解禁时间。
 */
const QWENWORK_LIMIT_PATTERN =
  /额度已用完|今日.*已用完|限速模式|请于\s*\d{1,2}:\d{2}:\d{2}\s*后重试/i
const QWENWORK_RESET_CLOCK_PATTERN = /请于\s*(\d{1,2}):(\d{2}):(\d{2})\s*后重试/
const QWENWORK_MAX_ROTATE = 5

function qwenworkRateLimited(error: unknown): error is QwenworkFailure {
  if (!(error instanceof Error)) return false
  const e = error as QwenworkFailure
  if (e.status === 429 || e.code === QUOTA_EXCEEDED_CODE) return true
  if (isModelSaturationError(e.status, e.message)) return false
  return isRateLimited(e.message, e.status) || QWENWORK_LIMIT_PATTERN.test(e.message)
}

/** 中文「请于 HH:MM:SS 后重试」按本地时钟解禁；跨日时取次日。 */
function parseQwenworkResetClock(message: string, now: number): number | undefined {
  const match = QWENWORK_RESET_CLOCK_PATTERN.exec(message)
  if (match === null) return undefined
  const at = new Date(now)
  at.setHours(Number(match[1]), Number(match[2]), Number(match[3]), 0)
  let resetAt = at.getTime()
  if (resetAt <= now) resetAt += 24 * 60 * 60 * 1000
  return resetAt
}

export interface QwenworkLlmOptions {
  credentialRef: CredentialRef
  resolveCredential: (modelId?: string) => Promise<QwenworkCredential | undefined>
  refresh?: (accountId?: string) => Promise<QwenworkCredential | undefined | void>
  fetchImpl?: typeof fetch
  /** 显式注入，不读本机安装目录或环境变量（由装配层决定来源）。 */
  cosyVersion: string
  endpoint?: string
  /** 多账号限流换号用；单凭据回退路径可以不传。 */
  accountPool?: Pick<
    AccountPool,
    'getAvailableAccount' | 'updateModelRateLimit' | 'listAccountsByProvider'
  > & Partial<Pick<AccountPool, 'updateAccount' | 'findAccountIdByIdentityField'>>
  /** 显式给出当前账号；缺省时无法把限流标记归属到池条目。 */
  currentAccountId?: (modelId: string, credential: QwenworkCredential) => Promise<string | undefined>
  /** 换号入口；缺省时用 accountPool.getAvailableAccount。 */
  nextAccount?: (
    modelId: string,
    tried: ReadonlySet<string>,
  ) => Promise<{ accountId: string; credential: QwenworkCredential } | undefined>
}

/** 目录刷新失败后的重试节流：避免每次列举模型都重新打一次失败请求。 */
const CATALOG_RETRY_MS = 60_000

export class QwenworkLlmAdapter extends LlmAdapter {
  private readonly fetchImpl: typeof fetch
  private readonly catalog: QwenworkCatalogStore
  private catalogAttemptAt = 0

  constructor(private readonly options: QwenworkLlmOptions) {
    super()
    this.fetchImpl = options.fetchImpl ?? fetch
    // 目录与具体账号无关，共享一个 TTL 缓存；签名时按当前凭据即时构造签名器。
    this.catalog = new QwenworkCatalogStore({
      fetchImpl: this.fetchImpl,
      signRequest: async (path) => this.signer(await this.requireCredential()).signCatalog(path),
    })
  }

  providerInfo(provider: string): LlmProviderInfo {
    return {
      id: typeof provider === 'string' && provider.length > 0 ? provider : QWENWORK.id,
      name: QWENWORK.displayName,
    }
  }

  private async requireCredential(): Promise<QwenworkCredential> {
    const credential = await this.options.resolveCredential()
    if (credential === undefined || !isQwenworkCredentialUsable(credential)) {
      throw new Error('千问办公：没有可用的登录凭据，请重新设备码登录')
    }
    return credential
  }

  private signer(credential: QwenworkCredential): QwenworkSignerSession {
    return new QwenworkSignerSession({
      credential,
      // machineId 属于这份凭据，绝不能用装配层的占位值覆盖。
      machineId: credential.machineId,
      cosyVersion: this.options.cosyVersion,
      ...this.options.endpoint === undefined ? {} : { endpoint: this.options.endpoint },
    })
  }

  private catalogModel(model: string) {
    return this.catalog.current().find((row) => row.id === model)
  }

  private isReasoningModel(model: string): boolean | undefined {
    const raw = this.catalogModel(model)?.isReasoning
    return typeof raw === 'boolean' ? raw : undefined
  }

  private models(): readonly { id: string; name: string; contextWindow?: number; supportsImages?: boolean }[] {
    return this.catalog.current().map((model) => ({
      id: model.id,
      name: model.name,
      ...model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {},
      supportsImages: model.supportsImages,
    }))
  }

  /**
   * 目录到期就后台刷一次；渲染路径不等待网络，失败保持兜底表。
   * 失败后按 {@link CATALOG_RETRY_MS} 节流，避免每次 listModels 都重打。
   */
  private maybeRefreshCatalog(): void {
    if (!this.catalog.shouldRefresh()) return
    const now = Date.now()
    if (now - this.catalogAttemptAt < CATALOG_RETRY_MS) return
    this.catalogAttemptAt = now
    void this.catalog.refresh().catch(() => {})
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    this.maybeRefreshCatalog()
    return this.models().map((model) => ({
      provider: QWENWORK.id,
      id: model.id,
      name: model.name,
      inputModalities: model.supportsImages === true ? ['text', 'image'] : ['text'],
    }))
  }

  /**
   * 完整目录（`listAllModels` 契约要求**同步**，故只读目录缓存，不触发网络）。
   *
   * ⚠️ 外部基类 `LlmAdapter`（`@deepseek-ai/dsh-llm`）**不提供** `listAllModels`，
   * Channel Pack 的「显示列表 / provider.status 全量目录」靠它；缺了会让宿主
   * `provider.status`（一次问全部渠道）在遍历到本渠道时抛
   * `listAllModels is not a function`，把整包 RPC 打成 `ok:false`（1.8.46/47
   * 回归，全渠道账号被清空）。本方法补齐契约。
   *
   * `supportsImages` 是内部实测字段：有值就报（映射到契约的单数 `supportsImage`），
   * 没测过保持 `undefined`（宿主记未知，不编造 false）。
   */
  listAllModels(): readonly { id: string; name: string; supportsImage?: boolean }[] {
    return this.models().map((model) => ({
      id: model.id,
      name: model.name,
      ...(model.supportsImages === undefined ? {} : { supportsImage: model.supportsImages }),
    }))
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const entry = this.models().find((row) => row.id === model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: entry?.supportsImages === true ? ['text', 'image'] : ['text'],
    }
    if (entry?.contextWindow !== undefined) resolved.context = { contextWindow: entry.contextWindow }
    return resolved
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 有换号入口才开轮询：只挂了池、没有 nextAccount/currentAccountId 时无法把
    // 限流归属到账号，宁可保持原来的单凭据语义，也不猜账号、更不锁整模型。
    const rotation = this.options.accountPool !== undefined
      && (this.options.nextAccount !== undefined || this.options.currentAccountId !== undefined)
      ? { tried: new Set<string>(), marked: new Set<string>(), rounds: 0, currentId: '' }
      : undefined
    let credential = await this.options.resolveCredential(options.model)
    if (credential === undefined || !isQwenworkCredentialUsable(credential)) {
      throw new LlmError('千问办公：没有可用的登录凭据，请重新设备码登录', 'MISSING_CREDENTIAL')
    }
    if (rotation !== undefined) {
      const accountId = await this.options.currentAccountId?.(options.model, credential)
      if (accountId !== undefined && accountId !== '') {
        rotation.currentId = accountId
        rotation.tried.add(accountId)
      }
    }
    const entry = this.models().find((row) => row.id === options.model)

    // system 是客户端原文，原样放进数组，不加工、不加标签。
    const system = typeof options.system === 'string' && options.system.length > 0
      ? [options.system]
      : []

    // 限流换号只在「首字节之前」做：一旦产出过任何 chunk，重发会让客户端收到
    // 两份正文。已开流的失败照旧交给宿主做换家/恢复轮。
    while (true) {
      let produced = false
      let nextIndex = 0
      let textIndex: number | undefined
      let reasoningIndex: number | undefined
      let text = ''
      let reasoning = ''
      let finishReason: string | null = null

      try {
        for await (const event of this.protocolFor(credential).stream({
          messages: options.messages as unknown as unknown[],
          modelKey: options.model,
          system,
          sessionId: options.sessionId,
          maxOutputTokens: options.maxTokens,
          isVl: entry?.supportsImages === true,
          // 目录原始字段决定 model_config 的官方口径；缺失时用缺省值，不伪造。
          isReasoning: this.isReasoningModel(options.model),
          displayName: entry?.name,
          source: this.catalogModel(options.model)?.source,
          format: this.catalogModel(options.model)?.format,
          signal: options.signal,
        })) {
          produced = true
          if (event.type === 'text-delta') {
            if (textIndex === undefined) {
              textIndex = nextIndex++
              yield { type: 'block-start', index: textIndex, blockType: 'text' }
            }
            text += event.text
            yield { type: 'text-delta', index: textIndex, text: event.text }
          } else if (event.type === 'reasoning-delta') {
            if (reasoningIndex === undefined) {
              reasoningIndex = nextIndex++
              yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
            }
            reasoning += event.text
            yield { type: 'reasoning-delta', index: reasoningIndex, text: event.text }
          } else if (event.type === 'usage') {
            yield { type: 'usage', usage: event.usage }
          } else if (event.type === 'finish') {
            // 协议层每次都会补一个 reason:null；只记上游真正给出的那个。
            if (finishReason === null && event.reason !== null) finishReason = event.reason
          }
        }
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error)
        if (!options.signal?.aborted && isAccountStoppedMessage(rawMessage)) {
          const pool = this.options.accountPool
          let stoppedId = rotation?.currentId
          if ((stoppedId === undefined || stoppedId === '') && pool?.findAccountIdByIdentityField !== undefined) {
            const found = await pool.findAccountIdByIdentityField(QWENWORK.id, 'token', credential.token)
              .catch(() => '')
            if (found.length > 0) stoppedId = found
          }
          await parkStoppedAccount(pool, stoppedId || undefined, rawMessage)
          const status = typeof (error as { status?: unknown }).status === 'number'
            ? (error as { status: number }).status
            : 403
          throw new LlmError(
            `千问办公：上游已停止为该账号服务（${rawMessage.slice(0, 200)}）`,
            'AUTH',
            { status: status >= 400 ? status : 403, cause: error instanceof Error ? error : undefined },
          )
        }
        if (error instanceof LlmError) throw error
        // 协议层把上游信封里的机读事实挂在错误上（SSE 帧的 code/status、HTTP 状态）；
        // 只搬文案会把「上游明确说 400」变成宿主眼里的无状态 502，auto 路由随后把
        // 多家候选的 502 收口成 503 no_available_model，并错误惩罚账号。
        const upstream = error as { code?: unknown; status?: unknown; retryAfterMs?: unknown }
        const code = typeof upstream.code === 'string' && upstream.code !== '' ? upstream.code : 'UPSTREAM'
        const status = typeof upstream.status === 'number' ? upstream.status : undefined
        const failure = qwenworkFailure(
          `千问办公：${error instanceof Error ? error.message : String(error)}`,
          code,
          status,
          typeof upstream.retryAfterMs === 'number' ? upstream.retryAfterMs : undefined,
        )
        if (rotation !== undefined && !produced && qwenworkRateLimited(failure)) {
          let next
          try {
            next = await this.rotateOnRateLimit(rotation, options.model, failure)
          } catch (rotationError) {
            // 记账/换号失败不能把真正的限流吞成 TypeError；保留上游事实，
            // 交给宿主按原状态码做换家/恢复轮。
            failure.cause = rotationError instanceof Error ? rotationError : undefined
            throw new LlmError(failure.message, code, {
              ...(status === undefined ? {} : { status }),
              cause: failure,
            })
          }
          if (next !== undefined) {
            credential = next.credential
            continue
          }
          throw await this.allLimitedError(options.model)
        }
        throw new LlmError(failure.message, code, {
          ...(status === undefined ? {} : { status }),
          cause: error instanceof Error ? error : undefined,
        })
      }

      // 按块出现顺序闭合；index 是 dsh 组装块的唯一依据。
      const blocks: { index: number; block: { type: 'text' | 'reasoning'; text: string } }[] = []
      if (textIndex !== undefined) blocks.push({ index: textIndex, block: { type: 'text', text } })
      if (reasoningIndex !== undefined) blocks.push({ index: reasoningIndex, block: { type: 'reasoning', text } })
      blocks.sort((a, b) => a.index - b.index)
      for (const item of blocks) yield { type: 'block-end', index: item.index, block: item.block }

      // 上游 finish_reason 是 OpenAI 口径：只有 length 有契约对应项，其余按 stop。
      yield {
        type: 'finish',
        reason: finishReason === 'length' ? { kind: 'max-tokens' } : { kind: 'stop' },
      }
      return
    }
  }

  /**
   * 记当前账号在该模型上的限流，并换到下一个未试过的账号。
   *
   * 解禁时刻优先用上游 `retry-after` / 中文「请于 HH:MM:SS 后重试」，否则走
   * `rate-limit.ts` 的通用解析与 1h 兜底；只给真实撞限流的账号打标记，
   * 绝不因为一个账号受限就把整模型锁死。
   */
  private async rotateOnRateLimit(
    rotation: { tried: Set<string>; marked: Set<string>; rounds: number; currentId: string },
    modelId: string,
    failure: QwenworkFailure,
  ): Promise<{ accountId: string; credential: QwenworkCredential } | undefined> {
    const pool = this.options.accountPool
    if (pool === undefined || rotation.rounds >= QWENWORK_MAX_ROTATE) return undefined
    rotation.rounds += 1

    const currentId = rotation.currentId
    if (currentId !== '' && !rotation.marked.has(currentId)) {
      rotation.marked.add(currentId)
      const now = Date.now()
      const resetAtMs = failure.retryAfterMs !== undefined
        ? now + failure.retryAfterMs
        : parseQwenworkResetClock(failure.message, now)
          ?? parseRateLimitError(failure.message, modelId, failure.status)?.resetTimeMs
          ?? now + RATE_LIMIT_FALLBACK_MS
      await pool.updateModelRateLimit(currentId, modelId, resetAtMs)
    }

    let next = await this.options.nextAccount?.(modelId, rotation.tried)
    if (next === undefined) {
      const available = await pool.getAvailableAccount(QWENWORK.id, modelId, rotation.tried)
      if (available !== undefined) {
        next = {
          accountId: available.entry.id,
          credential: available.credential as unknown as QwenworkCredential,
        }
      }
    }
    if (next === undefined || rotation.tried.has(next.accountId)) return undefined
    rotation.tried.add(next.accountId)
    rotation.currentId = next.accountId
    return next
  }

  /** 全部账号都试过仍限流：上报「全受限」429 并带最早解禁时刻。 */
  private async allLimitedError(modelId: string): Promise<LlmError> {
    const pool = this.options.accountPool
    const limited = pool === undefined ? undefined : allAccountsRateLimitedForModel(
      pool.listAccountsByProvider(QWENWORK.id).filter(account => account.enabled),
      modelId,
    )
    const now = Date.now()
    return new LlmError(
      `千问办公：模型 ${modelId} 的所有账号均处于限流中，请稍后再试`,
      QUOTA_EXCEEDED_CODE,
      {
        status: 429,
        ...(limited !== undefined && limited.resetAtMs > now
          ? { providerRetryAfterMs: limited.resetAtMs - now }
          : {}),
      },
    )
  }

  /** 每个账号一个协议实例：目录共享 TTL，签名凭据按选中账号取。 */
  private protocolFor(credential: QwenworkCredential): QwenworkProtocolAdapter {
    return new QwenworkProtocolAdapter({
      credential,
      machineId: credential.machineId,
      cosyVersion: this.options.cosyVersion,
      fetchImpl: this.fetchImpl,
      catalog: this.catalog,
      ...this.options.endpoint === undefined ? {} : { endpoint: this.options.endpoint },
    })
  }
}

export function registerQwenworkLlm(ctx: Context, options: QwenworkLlmOptions): QwenworkLlmAdapter {
  const adapter = new QwenworkLlmAdapter(options)
  const llm = ctx.llm as Parameters<typeof registerAdapterIdempotent>[0]
  registerAdapterIdempotent(llm, [QWENWORK.id], adapter)
  return adapter
}
