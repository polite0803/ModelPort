/**
 * 千问办公基础适配器（协议层，未接入 channel-pack）。
 *
 * 只实现模型解析与流式推理的最小闭环：凭据/签名器由调用方注入，usage 只取
 * 上游 raw_usage。未引入账号池、排队轮换与注册逻辑——那些接线留给主会话。
 */
import {
  QWENWORK_BASE_URL,
  isQwenworkCredentialUsable,
  type QwenworkCredential,
} from './qwenwork.js'
import { QWENWORK } from './qwenwork-product.js'
import type { QwenworkFallbackModel } from './qwenwork-product.js'
import { QwenworkCatalogStore, type QwenworkRemoteModel } from './qwenwork-catalog.js'
import { QwenworkSignerSession, type QwenworkInferBodyParams } from './qwenwork-session.js'
import { QwenworkSseParser, qwenworkParseFrame, qwenworkParseUsage, type QwenworkUsage } from './qwenwork-sse.js'

/** 本文件产出的流片段；与 dsh-llm 的 StreamChunk 子集兼容，接线时按主会话口径映射。 */
export type QwenworkStreamEvent =
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'usage'; usage: QwenworkUsage }
  | { type: 'finish'; reason: string | null }

export interface QwenworkAdapterOptions {
  credential: QwenworkCredential
  machineId: string
  cosyVersion: string
  endpoint?: string
  fetchImpl?: typeof fetch
  catalog?: QwenworkCatalogStore
}

/** 轻量适配器：不继承 LlmAdapter、不注册，避免误以为渠道已接线。 */
export class QwenworkProtocolAdapter {
  private readonly fetchImpl: typeof fetch
  readonly catalog: QwenworkCatalogStore

  constructor(private readonly options: QwenworkAdapterOptions) {
    if (!isQwenworkCredentialUsable(options.credential)) {
      throw new Error('qwenwork: 凭据缺少 token/machineId/user.uid')
    }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    const endpoint = options.endpoint ?? QWENWORK_BASE_URL
    this.catalog = options.catalog ?? new QwenworkCatalogStore({
      fetchImpl: this.fetchImpl,
      signRequest: (path) => this.signer().signCatalog(path),
    })
  }

  private signer(): QwenworkSignerSession {
    return new QwenworkSignerSession({
      credential: this.options.credential,
      machineId: this.options.machineId,
      cosyVersion: this.options.cosyVersion,
      endpoint: this.options.endpoint,
    })
  }

  /** 当前模型目录：未刷新时为兜底表。 */
  async listModels(): Promise<readonly (QwenworkFallbackModel | QwenworkRemoteModel)[]> {
    return this.catalog.current()
  }

  /** 刷新远端目录（TTL 由 QwenworkCatalogStore 维护）。 */
  async refreshModels(force = false): Promise<readonly QwenworkRemoteModel[]> {
    return this.catalog.refresh(force)
  }

  /** 流式推理。响应是上游 SSE 信封，逐帧转成文本/推理/usage/finish 事件。 */
  async *stream(params: QwenworkInferBodyParams & { signal?: AbortSignal }): AsyncIterable<QwenworkStreamEvent> {
    const signer = this.signer()
    const body = signer.buildInferBody(params)
    const signed = signer.signInfer(body, params.modelKey ?? 'pro')
    const response = await this.fetchImpl(signed.url, {
      method: 'POST',
      headers: signed.headers,
      body: signed.body,
      signal: params.signal,
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`qwenwork: 推理请求失败（HTTP ${response.status}）：${text.slice(0, 300)}`)
    }
    if (response.body === null) throw new Error('qwenwork: 推理响应没有 body')
    const reader = response.body.getReader()
    const parser = new QwenworkSseParser()
    let usedRawUsage = false
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        for (const payload of parser.push(value)) {
          const frame = qwenworkParseFrame(payload)
          if (frame.kind === 'error') {
            throw new Error(`qwenwork: 上游错误 ${frame.code}: ${frame.message}`)
          }
          if (frame.kind !== 'chunk') continue
          if (frame.content !== undefined) yield { type: 'text-delta', index: 0, text: frame.content }
          if (frame.reasoning !== undefined) yield { type: 'reasoning-delta', index: 0, text: frame.reasoning }
          if (frame.rawUsage !== undefined && !usedRawUsage) {
            const usage = qwenworkParseUsage(frame.rawUsage)
            if (usage !== null) {
              usedRawUsage = true
              yield { type: 'usage', usage }
            }
          }
          if (frame.finishReason !== null) yield { type: 'finish', reason: frame.finishReason }
        }
      }
      for (const payload of parser.flush()) {
        const frame = qwenworkParseFrame(payload)
        if (frame.kind === 'chunk' && frame.rawUsage !== undefined && !usedRawUsage) {
          const usage = qwenworkParseUsage(frame.rawUsage)
          if (usage !== null) {
            usedRawUsage = true
            yield { type: 'usage', usage }
          }
        }
      }
      if (!usedRawUsage) {
        // 上游没给 raw_usage：不产出 usage 事件，绝不编造。
      }
      yield { type: 'finish', reason: null }
    } finally {
      reader.releaseLock()
    }
  }
}

/** 兜底模型 id 集合，供目录过滤复用。 */
export const QWENWORK_FALLBACK_IDS = QWENWORK.fallbackModels.map((model) => model.id)
