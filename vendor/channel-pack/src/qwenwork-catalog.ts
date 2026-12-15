/**
 * 千问办公模型目录：解析 `/algo/api/v2/model/list?Encode=1` 响应，
 * 提供 5 分钟 TTL 的内存缓存（并发拉取去重）。
 *
 * 目录只暴露纯协议能力：签名与 fetch 由调用方注入，本模块不读凭据库。
 */
import { QWENWORK_CATALOG_PATH, QWENWORK_CATALOG_TTL_MS } from './qwenwork.js'
import { QWENWORK } from './qwenwork-product.js'
import type { QwenworkFallbackModel } from './qwenwork-product.js'

/** 上游目录条目规范化后的形状。 */
export interface QwenworkRemoteModel extends QwenworkFallbackModel {
  description?: string
  upstreamDisabled?: boolean
  isDefault?: boolean
  /** 目录原文里的可选字段，构造 `model_config` 时必须沿用官方口径。 */
  source?: string
  format?: string
  isReasoning?: boolean
  serverScene?: string
}

/** 上游 scene 优先顺序：实测 qwork 是唯一有内容的场景。 */
export const QWENWORK_CATALOG_SCENES = ['qwork', 'app', 'chat'] as const

/** 解析目录 payload；返回第一个非空 scene 的去重模型列表。 */
export function qwenworkParseCatalog(payload: unknown): QwenworkRemoteModel[] {
  if (payload === null || typeof payload !== 'object') return []
  const root = payload as Record<string, unknown>
  for (const scene of QWENWORK_CATALOG_SCENES) {
    const list = root[scene]
    if (!Array.isArray(list)) continue
    const out: QwenworkRemoteModel[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const entry = toCatalogEntry(item)
      if (entry === null || seen.has(entry.id)) continue
      seen.add(entry.id)
      out.push(entry)
    }
    if (out.length > 0) return out
  }
  return []
}

function toCatalogEntry(item: unknown): QwenworkRemoteModel | null {
  if (item === null || typeof item !== 'object') return null
  const raw = item as Record<string, unknown>
  const id = typeof raw.key === 'string' ? raw.key.trim() : ''
  if (id === '') return null
  const contextWindow = positive(raw.max_input_tokens) ?? defaultContextWindow(raw.context_config)
  return {
    id,
    name: nonEmpty(raw.display_name) ?? id,
    contextWindow,
    maxTokens: 32_000,
    supportsImages: raw.is_vl === true,
    ...nonEmpty(raw.description) === undefined ? {} : { description: raw.description as string },
    ...raw.enable === false ? { upstreamDisabled: true } : {},
    ...raw.is_default === true ? { isDefault: true } : {},
    ...nonEmpty(raw.source) === undefined ? {} : { source: raw.source as string },
    ...nonEmpty(raw.format) === undefined ? {} : { format: raw.format as string },
    ...raw.is_reasoning === true ? { isReasoning: true } : {},
    ...nonEmpty(raw.server_scene) === undefined ? {} : { serverScene: raw.server_scene as string },
  }
}

function defaultContextWindow(config: unknown): number {
  const values: number[] = []
  if (config !== null && typeof config === 'object') {
    for (const value of Object.values(config as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object') continue
      const tokens = positive((value as Record<string, unknown>).token_count)
      if (tokens !== undefined) values.push(tokens)
    }
  }
  values.push(1_000_000)
  return Math.max(...values)
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 已签名请求的形状（签名由调用方提供）。 */
export interface QwenworkSignedRequest {
  url: string
  headers: Record<string, string>
}

export interface QwenworkCatalogOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  /** 签名 GET 目录请求；url 以 QWENWORK_CATALOG_PATH 结尾。 */
  signRequest: (path: string) => Promise<QwenworkSignedRequest> | QwenworkSignedRequest
}

/** 带 TTL + 并发去重的目录缓存。 */
export class QwenworkCatalogStore {
  private models: readonly QwenworkRemoteModel[] = QWENWORK.fallbackModels
  private fetchedAt = 0
  private inflight: Promise<readonly QwenworkRemoteModel[]> | undefined

  constructor(private readonly options: QwenworkCatalogOptions) {}

  /** 当前模型列表（未成功拉取时为兜底表）。 */
  current(): readonly QwenworkRemoteModel[] {
    return this.models
  }

  lastFetchedAt(): number {
    return this.fetchedAt
  }

  isFallback(): boolean {
    return this.fetchedAt === 0
  }

  shouldRefresh(force = false): boolean {
    const now = this.options.now?.() ?? Date.now()
    return force || now - this.fetchedAt >= QWENWORK_CATALOG_TTL_MS
  }

  /** 刷新目录；空结果不覆盖已有列表。并发调用共享同一个 Promise。 */
  async refresh(force = false): Promise<readonly QwenworkRemoteModel[]> {
    if (this.inflight !== undefined) return this.inflight
    if (!this.shouldRefresh(force)) return this.models
    const run = (async () => {
      const signed = await this.options.signRequest(QWENWORK_CATALOG_PATH)
      const doFetch = this.options.fetchImpl ?? globalThis.fetch
      const response = await doFetch(signed.url, { method: 'GET', headers: signed.headers })
      if (!response.ok) throw new Error(`qwenwork: model list HTTP ${response.status}`)
      const parsed = qwenworkParseCatalog(await response.json())
      if (parsed.length === 0) throw new Error('qwenwork: model list returned no usable models')
      this.models = parsed
      this.fetchedAt = this.options.now?.() ?? Date.now()
      return this.models
    })()
    this.inflight = run
    try {
      return await run
    } finally {
      if (this.inflight === run) this.inflight = undefined
    }
  }
}
