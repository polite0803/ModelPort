/**
 * 千问办公签名会话：把凭据 + 显式 machineId/uid/token 绑定成可复用的
 * 目录/推理签名器。
 *
 * 与官方实现不同：这里不解析本机安装目录、不读环境变量、不生成/读取 machine id，
 * 也不碰任何本地凭据文件。cosyVersion 与 machineId 都由调用方传入。
 */
import { randomUUID } from 'node:crypto'
import {
  QWENWORK_BASE_URL,
  QWENWORK_INFER_PATH,
  QWENWORK_MAX_INPUT_TOKENS,
  QWENWORK_MAX_OUTPUT_TOKENS,
  type QwenworkCredential,
} from './qwenwork.js'
import { qwenworkBuildCosyHeaders, qwenworkEncodeBody } from './qwenwork-cosy.js'

export interface QwenworkSignerOptions {
  credential: QwenworkCredential
  /** 由调用方提供（ModelPort 凭据库保存的设备 id），不能自行读写本机文件。 */
  machineId: string
  cosyVersion: string
  endpoint?: string
}

/** 签名后的请求形状。 */
export interface QwenworkSignedHttpRequest {
  url: string
  headers: Record<string, string>
  body: string
}

/** 推理 body 构造参数。 */
export interface QwenworkInferBodyParams {
  messages: unknown[]
  modelKey?: string
  tools?: unknown[]
  system?: unknown[]
  sessionId?: string
  requestId?: string
  maxInputTokens?: number
  maxOutputTokens?: number
  isVl?: boolean
  isReasoning?: boolean
  imageUrls?: string[]
  /** 官方 Qoder SDK 只有收到这些值才写入 `parameters`；不能无条件塞思考/上下文字段。 */
  reasoningEffort?: string
  contextWindow?: number
  customContext?: unknown
  sourceSessionId?: string
  patches?: Record<string, unknown>
  business?: Record<string, unknown>
  /** 目录里的原始展示名；缺省用 modelKey，与官方 `display_name ?? key` 一致。 */
  displayName?: string
  /** 目录里的 source；默认 `system`。 */
  source?: string
  /** 目录里的 format；默认 `openai`。 */
  format?: string
  customModel?: unknown
}

/** 一个账号一个签名器；无内部可变状态（除生成的随机 id），并发安全。 */
export class QwenworkSignerSession {
  readonly endpoint: string

  constructor(private readonly options: QwenworkSignerOptions) {
    this.endpoint = options.endpoint ?? QWENWORK_BASE_URL
  }

  /** 签名 GET 目录请求（body 为空串）。 */
  signCatalog(path: string): QwenworkSignedHttpRequest {
    const url = this.endpoint + path
    const { headers } = qwenworkBuildCosyHeaders({
      url,
      credential: this.options.credential,
      machineId: this.options.machineId,
      cosyVersion: this.options.cosyVersion,
      mode: 'json',
      body: '',
    })
    return { url, headers, body: '' }
  }

  /**
   * 构造推理请求 JSON（messages 必须在顶层）。
   *
   * 形状以官方 `@qoder-ai/qoder-agent-sdk` 的 `Z4e()`/`wdl()`/`ydl()` 为准：
   * - `parameters` 按真实能力填充：输出上限沿用官方 32k 兜底，思考档位与上下文
   *   窗口只有明确给出时才写。旧实现无条件塞 `enable_thinking:true` +
   *   `context_length:1_000_000`，与官方 SDK 的稀疏构造不一致，是上游 400 的可疑来源；
   * - `chat_context.extra.modelConfig` 只有 `{key,is_reasoning}`；`source` 属于
   *   `model_config`，放错层级同样不是官方形状；
   * - `business` / `custom_model` / `custom_context` / `patches` 都是可选字段，
   *   没有值就不发，避免伪造官方客户端特有的业务字段。
   */
  buildInferBody(params: QwenworkInferBodyParams): string {
    const modelKey = params.modelKey ?? 'pro'
    const requestId = params.requestId ?? randomUUID()
    const text = lastUserText(params.messages)
    const isReasoning = params.isReasoning === true

    const parameters: Record<string, unknown> = {}
    if (params.maxOutputTokens !== undefined) parameters.max_tokens = params.maxOutputTokens
    else parameters.max_tokens = QWENWORK_MAX_OUTPUT_TOKENS
    if (params.reasoningEffort !== undefined) {
      parameters.reasoning_effort = params.reasoningEffort
      parameters.enable_thinking = params.reasoningEffort !== 'none'
    }
    if (params.contextWindow !== undefined) parameters.context_length = params.contextWindow

    const customModel = params.customModel ?? null

    return JSON.stringify({
      request_id: requestId,
      request_set_id: requestId,
      chat_record_id: requestId,
      ...params.customContext === undefined ? {} : { custom_context: params.customContext },
      session_id: params.sessionId ?? `sess-${Date.now().toString(36)}`,
      ...params.sourceSessionId === undefined ? {} : { source_session_id: params.sourceSessionId },
      stream: true,
      chat_task: 'FREE_INPUT',
      chat_context: {
        text,
        features: [],
        extra: {
          context: [],
          modelConfig: { key: modelKey, is_reasoning: isReasoning },
          originalContent: text,
        },
        chatPrompt: '',
        imageUrls: params.imageUrls !== undefined && params.imageUrls.length > 0 ? params.imageUrls : null,
      },
      is_reply: true,
      is_retry: false,
      source: 1,
      version: '3',
      agent_id: 'agent_common',
      task_id: 'common',
      session_type: 'qoder_work',
      aliyun_user_type: '',
      model_config: {
        key: modelKey,
        display_name: params.displayName ?? modelKey,
        model: '',
        format: params.format ?? 'openai',
        is_vl: params.isVl === true,
        is_reasoning: isReasoning,
        api_key: '',
        url: '',
        source: params.source ?? 'system',
        max_input_tokens: params.maxInputTokens ?? QWENWORK_MAX_INPUT_TOKENS,
      },
      custom_model: customModel,
      system: params.system ?? [],
      messages: params.messages,
      tools: params.tools ?? [],
      parameters,
      ...params.patches === undefined || Object.keys(params.patches).length === 0
        ? {}
        : { patches: params.patches },
      ...params.business === undefined ? {} : { business: params.business },
    })
  }

  /** 签名推理请求：body 先 COSY 编码，签名头用编码后的字符串。 */
  signInfer(bodyJson: string, modelKey = 'pro'): QwenworkSignedHttpRequest {
    const url = this.endpoint + QWENWORK_INFER_PATH
    const wire = qwenworkEncodeBody(bodyJson)
    const { headers } = qwenworkBuildCosyHeaders({
      url,
      credential: this.options.credential,
      machineId: this.options.machineId,
      cosyVersion: this.options.cosyVersion,
      mode: 'chat',
      body: wire,
      modelKey,
    })
    return { url, headers, body: wire }
  }
}

function lastUserText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message === null || typeof message !== 'object') continue
    const record = message as Record<string, unknown>
    if (record.role !== 'user') continue
    if (typeof record.content === 'string') return record.content
    if (Array.isArray(record.content)) {
      return record.content
        .filter((part) => part !== null && typeof part === 'object' && (part as Record<string, unknown>).type === 'text')
        .map((part) => String((part as Record<string, unknown>).text ?? ''))
        .join('')
    }
  }
  return ''
}
