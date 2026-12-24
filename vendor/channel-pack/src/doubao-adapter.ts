/**
 * 豆包工作 LLM 适配器基础。
 *
 * 只实现「协议层 → LlmAdapter 契约」的桥接，尚未接线（index.ts 由主会话处理）。
 * 铁律：
 * - 只发客户端原文（经 `toDoubaoPrompt` 纯拼接，不写角色标签/前缀/提示词）；
 * - 上游无 usage，`extra.usage` 一律不产出、不编造；
 * - 错误码语义原样保留，确定性错误（任务运行时不可用 / 输入过长 / 系统错误）
 *   绝不原地重试打满；
 * - 多轮历史靠服务端 `conversation_id` 保真，网关不往文本里塞历史说明。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'

/**
 * 精简的 LLM 契约类型：真包 `@deepseek-ai/dsh-llm` 会导出这些名字，宿主 compat
 * 垫片当前只导出基类/错误类。这里用本地别名保证在无真包的类型检查下也能通过；
 * 接线到真包时这些名字与真包同形，可直接互换。
 */
interface GenerateOptions {
  model: string
  messages: readonly { role?: string; content?: unknown }[]
  system?: string
  sessionId?: string
  reasoningEffort?: unknown
  maxTokens?: number
  signal?: AbortSignal
}
interface LlmProviderInfo { id: string; name: string }
interface LlmResolvedModelInfo {
  provider: string
  id: string
  name: string
  inputModalities: readonly string[]
  context?: { contextWindow: number }
}
interface LlmModelInfo {
  provider: string
  id: string
  name: string
  inputModalities: readonly string[]
}
type StreamChunk =
  | { type: 'block-start'; index: number; blockType: 'text' }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'block-end'; index: number; block: { type: 'text'; text: string } }
  | { type: 'finish'; reason: { kind: 'stop' | 'tool-calls' } }
import { registerAdapterIdempotent } from './llm-register-compat.js'
import type { AccountPool } from './account-pool.js'
import { isAccountStoppedMessage, parkStoppedAccount } from './account-stop.js'
import { DOUBAO } from './doubao-product.js'
import {
  DOUBAO_ERROR,
  doubaoFailureKind,
  toDoubaoPrompt,
  type DoubaoCredential,
  type DoubaoRemoteModel,
} from './doubao.js'
import { DoubaoSession } from './doubao-session.js'

export const PROVIDER = DOUBAO.id

export interface DoubaoAdapterOptions {
  credentialRef: CredentialRef
  resolveCredential: (modelId?: string) => Promise<DoubaoCredential | undefined>
  refresh?: (accountId?: string) => Promise<DoubaoCredential | void>
  fetchRemoteModels?: () => Promise<DoubaoRemoteModel[]>
  fetchImpl?: typeof fetch
  accountPool?: AccountPool
}

/** 模型 id → 是否工作任务模式（agent_mode=1，外部会话确定性不可用）。 */
function taskModeOf(entry: DoubaoRemoteModel | undefined): boolean {
  return entry?.isTaskMode === true
}

/** 思考强度菜单：默认取数字最大的一档（对齐网页版默认）。 */
function reasoningOf(entry: DoubaoRemoteModel | undefined, requested: unknown): number {
  const options = entry?.reasoning ?? []
  const ids = options.map((row) => row.level).filter((level) => level !== '')
  const numeric = ids
    .map((level) => ({ level, value: Number(level) }))
    .filter((row) => Number.isFinite(row.value))
    .sort((a, b) => b.value - a.value)
  const chosen = numeric.length > 0 ? numeric[0].level : ids[ids.length - 1]
  const wanted = requested === undefined || requested === null ? '' : String(requested)
  const picked = ids.includes(wanted) ? wanted : chosen
  const value = picked === undefined ? Number.NaN : Number(picked)
  return Number.isFinite(value) ? value : 3
}

export class DoubaoAdapter extends LlmAdapter {
  private readonly fetchImpl: typeof fetch
  private remoteModels: DoubaoRemoteModel[] | undefined
  /** 每个账号一个会话；conversation_id 让多轮历史走服务端，不靠网关写文本。 */
  private readonly sessions = new Map<string, DoubaoSession>()

  constructor(private readonly options: DoubaoAdapterOptions) {
    super()
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : DOUBAO.id
    return { id, name: DOUBAO.displayName }
  }

  private async loadModels(): Promise<readonly DoubaoRemoteModel[]> {
    if (this.remoteModels !== undefined) return this.remoteModels
    const fetched = await this.options.fetchRemoteModels?.()
    if (fetched !== undefined && fetched.length > 0) {
      this.remoteModels = fetched
      return fetched
    }
    return DOUBAO.fallbackModels.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      ratio: '',
      tags: [],
      reasoning: [],
      isTaskMode: model.isTaskMode,
    }))
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const all = await this.loadModels()
    return all.map((model) => ({
      provider: DOUBAO.id,
      id: model.id,
      name: model.name,
      inputModalities: ['text'],
    }))
  }

  /**
   * 完整目录（`listAllModels` 契约要求**同步**，故只读缓存，不触发远端拉取）。
   *
   * 已登录账号拉到过远端目录时读 `remoteModels`；冷缓存（尚未落地）退回静态
   * `DOUBAO.fallbackModels`。豆包是纯文本（`listModels` 用 `inputModalities:
   * ['text']`），不报 `supportsImage`。
   *
   * ⚠️ 外部基类 `LlmAdapter`（`@deepseek-ai/dsh-llm`）**不提供** `listAllModels`，
   * Channel Pack 的「显示列表 / provider.status 全量目录」靠它；缺了会让宿主
   * `provider.status`（一次问全部渠道）在遍历到本渠道时抛
   * `listAllModels is not a function`，把整包 RPC 打成 `ok:false`（1.8.46/47
   * 回归，全渠道账号被清空）。本方法补齐契约。
   */
  listAllModels(): readonly { id: string; name: string }[] {
    const source = this.remoteModels ?? DOUBAO.fallbackModels
    return source.map((model) => ({ id: model.id, name: model.name }))
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const all = await this.loadModels()
    const entry = all.find((row) => row.id === model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: ['text'],
    }
    if (entry !== undefined && entry.contextWindow > 0) {
      resolved.context = { contextWindow: entry.contextWindow }
    }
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
    const credential = await this.options.resolveCredential(options.model)
    if (credential === undefined || credential.cookieHeader.length === 0) {
      throw new LlmError('豆包工作：没有可用的登录凭据，请先粘贴 cookie', 'MISSING_CREDENTIAL')
    }
    const all = await this.loadModels()
    const entry = all.find((row) => row.id === options.model)
    if (taskModeOf(entry)) {
      // 710010702：任务运行时在豆包客户端进程里，外部会话确定性不可用。
      throw new LlmError(
        `豆包工作：模型 "${options.model}" 是工作任务模式（${DOUBAO_ERROR.RUNTIME_UNAVAILABLE}），外部会话不可用`,
        DOUBAO_ERROR.RUNTIME_UNAVAILABLE,
      )
    }

    // 只做原文拼接；系统消息是客户端原文，不是网关自造的提示词。
    const systemText = typeof options.system === 'string' ? options.system : undefined
    const prompt = toDoubaoPrompt(options.messages, systemText)
    if (prompt === '') {
      throw new LlmError('豆包工作：这一轮没有可发送的内容', 'EMPTY_PROMPT')
    }

    // harness 传来的 sessionId 直接作为服务端 conversation_id，历史由服务端保存；
    // 网关不往 prompt 写任何角色/历史说明。
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
    const accountId = await this.options.accountPool?.findAccountIdByIdentityField(
      DOUBAO.id,
      'cookieHeader',
      credential.cookieHeader,
    ) || undefined
    const accountKey = `${credential.uid ?? ''}:${sessionId}`
    let session = this.sessions.get(accountKey)
    if (session === undefined) {
      session = new DoubaoSession(credential, this.fetchImpl)
      this.sessions.set(accountKey, session)
    }
    if (sessionId !== '') session.setConversationId(sessionId)

    let blockOpened = false
    try {
      for await (const text of session.chat(prompt, {
        modelId: options.model,
        taskMode: false,
        reasoningLevel: reasoningOf(entry, options.reasoningEffort),
        conversationId: sessionId,
        signal: options.signal,
      })) {
        if (text === '') continue
        if (!blockOpened) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          blockOpened = true
        }
        yield { type: 'text-delta', index: 0, text }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!options.signal?.aborted && isAccountStoppedMessage(message)) {
        await parkStoppedAccount(this.options.accountPool, accountId, message)
        throw new LlmError(
          `豆包工作：上游已停止为该账号服务（${message.slice(0, 200)}）`,
          'AUTH',
          { status: 403, ...(error instanceof Error ? { cause: error } : {}) },
        )
      }
      if (error instanceof LlmError) throw error
      const code = error !== null && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '') : ''
      // 确定性错误保留上游 code，绝不改写成可重试的服务端错误。
      const kind = doubaoFailureKind(code)
      const mapped = code === DOUBAO_ERROR.INVALID_PARAM ? 'CONTEXT_WINDOW_EXCEEDED'
        : code === DOUBAO_ERROR.SESSION_EXPIRED ? 'AUTH'
          : kind === 'retryable' ? 'RATE_LIMITED' : 'UPSTREAM'
      throw new LlmError(`豆包工作：${message}`, mapped || 'UPSTREAM', {
        cause: error instanceof Error ? error : undefined,
      })
    }

    // 上游没有 usage，也没有 finish_reason：只补一个正常的 stop 结束块；
    // 绝不产出 usage 事件、绝不编造 0 token。
    if (blockOpened) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '' } }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function registerDoubaoLlm(ctx: Context, options: DoubaoAdapterOptions): DoubaoAdapter {
  const adapter = new DoubaoAdapter(options)
  const llm = ctx.llm as Parameters<typeof registerAdapterIdempotent>[0]
  registerAdapterIdempotent(llm, [DOUBAO.id], adapter)
  return adapter
}
