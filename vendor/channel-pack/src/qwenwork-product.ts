/**
 * 「千问办公」(qwenwork) 产品配置。
 *
 * 本文件只描述产品常量与兜底模型，不含登录、签名或网络逻辑；接线时可按需引用。
 * 上下文 1,000,000、输出 32,000 与官方桌面端实测一致。
 */

/** 兜底模型条目：上游目录拉取失败时使用。 */
export interface QwenworkFallbackModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
}

/** 产品常量。测试通过源码正则识别此声明（两空格缩进的 `id: 'qwenwork'`）。 */
export const QWENWORK: {
  id: 'qwenwork'
  displayName: string
  apiBase: string
  clientId: string
  fallbackModels: readonly QwenworkFallbackModel[]
} = {
  id: 'qwenwork',
  displayName: '千问办公',
  apiBase: 'https://gateway.qwenwork.cn',
  clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
  fallbackModels: [
    { id: 'pro', name: '高级 · Pro', contextWindow: 1_000_000, maxTokens: 32_000, supportsImages: true },
    { id: 'flash', name: '标准 · Qwen3.8-Flash', contextWindow: 1_000_000, maxTokens: 32_000, supportsImages: true },
    { id: 'frontier-1', name: 'Qwen4-Max 预览', contextWindow: 1_000_000, maxTokens: 32_000, supportsImages: true },
    { id: 'qwen3.8-max-preview', name: 'Qwen3.8-Max 预览', contextWindow: 1_000_000, maxTokens: 32_000, supportsImages: true },
  ],
}

export const PROVIDER = QWENWORK.id
export const PRODUCT = QWENWORK
