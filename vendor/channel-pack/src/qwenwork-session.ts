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

  /** 构造推理请求 JSON（messages 必须在顶层）。 */
  buildInferBody(params: QwenworkInferBodyParams): string {
    const modelKey = params.modelKey ?? 'pro'
    const requestId = params.requestId ?? randomUUID()
    return JSON.stringify({
      request_id: requestId,
      request_set_id: requestId,
      chat_record_id: requestId,
      session_id: params.sessionId ?? `sess-${Date.now().toString(36)}`,
      stream: true,
      chat_task: 'FREE_INPUT',
      chat_context: {
        text: lastUserText(params.messages),
        features: [],
        extra: {
          context: [],
          modelConfig: { key: modelKey, source: 'system', is_reasoning: params.isReasoning === true },
          originalContent: lastUserText(params.messages),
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
        display_name: modelKey,
        model: '',
        format: 'openai',
        is_vl: params.isVl === true,
        is_reasoning: params.isReasoning === true,
        api_key: '',
        url: '',
        source: 'system',
        max_input_tokens: params.maxInputTokens ?? QWENWORK_MAX_INPUT_TOKENS,
      },
      system: params.system ?? [],
      messages: params.messages,
      tools: params.tools ?? [],
      parameters: {
        enable_thinking: true,
        max_tokens: params.maxOutputTokens ?? QWENWORK_MAX_OUTPUT_TOKENS,
        context_length: params.maxInputTokens ?? QWENWORK_MAX_INPUT_TOKENS,
      },
      business: { product: 'qoder_work', type: 'agent', stage: 'init' },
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
