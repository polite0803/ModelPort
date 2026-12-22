/**
 * PhanthyCode Token Plan 的产品常量与静态模型基线。
 *
 * 官方 CLI（`phanthy-codeo`）源码逐字给出的端点与身份头：
 * - `W_A = "https://code.phanthy.com"`，`J26 = "phanthy-code-cli"`
 * - `AiA = { authorize: "/oauth/authorize", token: "/oauth/token",
 *     profile: "/api/oauth/profile", models: "/api/phanthy_code/models",
 *     messages: "/v1/messages" }`
 * - `Ak = { product: "X-Phanthy-Product", clientSource: "X-Phanthy-Client-Source" }`
 *
 * 这是**浏览器 OAuth 账号渠道**，全站没有可复制的 API Key：`org:create_api_key`
 * 只是 OAuth scope 名，不存在面向用户的 Key 管理入口。凭据是
 * `{ access_token, refresh_token?, expires_in, scope? }`，走 PKCE S256 授权码流，
 * `grant_type=refresh_token` 静默续期。
 *
 * 模型目录以 `GET /api/phanthy_code/models` 的在线清单为准；`FALLBACK_MODELS`
 * 转录自官方 token-plan 页「支持模型阵容」，只在目录尚未拉到时兜底。
 */
import type { PhanthyRemoteModel } from './phanthy.js'

export interface PhanthyProduct {
  readonly id: 'phanthy'
  readonly displayName: string
  readonly vendor: string
  readonly defaultCredentialRef: string
  readonly clientId: string
  readonly origin: string
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly profileUrl: string
  readonly modelsUrl: string
  readonly usageUrl: string
  readonly apiBaseUrl: string
  readonly product: string
  readonly clientSource: string
  readonly command: string
  readonly cliVersion: string
  readonly clientEntrypoint: string
  readonly scopes: readonly string[]
  readonly manualRedirectUri: string
}

export const PHANTHY: PhanthyProduct = {
  id: 'phanthy',
  displayName: 'PhanthyCode Token Plan',
  vendor: 'Phanthy',
  defaultCredentialRef: 'PHANTHY_ACCESS_TOKEN',
  clientId: 'phanthy-code-cli',
  origin: 'https://code.phanthy.com',
  authorizeUrl: 'https://code.phanthy.com/oauth/authorize',
  tokenUrl: 'https://code.phanthy.com/oauth/token',
  profileUrl: 'https://code.phanthy.com/api/oauth/profile',
  modelsUrl: 'https://code.phanthy.com/api/phanthy_code/models',
  /** 官方积分余额窗口读数：`current_plan.remaining_credits` 是月度套餐剩余积分。 */
  usageUrl: 'https://code.phanthy.com/api/oauth/usage',
  apiBaseUrl: 'https://code.phanthy.com/v1',
  // 与官方 CLI `nM4` 一致：删掉 x-api-key，注入下面两个产品头 + Bearer。
  product: 'phanthy_code',
  clientSource: 'cli',
  command: 'phanthy-codeo',
  cliVersion: '0.2.21',
  /** 官方 CLI `PHANTHY_CODEO_CLIENT` 的默认值是 `"cli"`（`WE.withDefault("cli")`），不可猜成 `"desktop"`。 */
  clientEntrypoint: 'cli',
  scopes: [
    'org:create_api_key',
    'user:profile',
    'user:inference',
    'user:sessions:claude_code',
    'user:mcp_servers',
    'user:file_upload',
  ],
  /** 官方 CLI 无桌面浏览器时的授权成功页，code 与 state 在 URL 片断或查询串里。 */
  manualRedirectUri: 'https://code.phanthy.com/oauth/code/success',
} as const

/** 官方 token-plan 页「支持模型阵容」；仅 `Phai-A1` 标注「限时免费」。 */
export const FALLBACK_MODELS: readonly PhanthyRemoteModel[] = [
  { id: 'Phai-A1', name: 'Phai-A1', free: true },
  { id: 'glm-5.4', name: 'GLM-5.4', nameSuffix: ' · x0.38' },
  { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', nameSuffix: ' · x0.04' },
  { id: 'glm-5.3', name: 'GLM-5.3', nameSuffix: ' · x0.38' },
  { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash (1017)', nameSuffix: ' · x0.10' },
  { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', nameSuffix: ' · x0.67' },
  { id: 'kimi-k3', name: 'Kimi K3', nameSuffix: ' · x1.00' },
  { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', nameSuffix: ' · x0.31' },
  { id: 'Phana-5.2f', name: 'Phana 5.2f', nameSuffix: ' · x1.33' },
  { id: 'Phana-5.5o', name: 'Phana 5.5o', nameSuffix: ' · x0.67' },
  { id: 'Phana-5.5s', name: 'Phana 5.5s', nameSuffix: ' · x0.33' },
  { id: 'Phano-6a', name: 'Phano 6a', nameSuffix: ' · x1.67' },
  { id: 'Phano-6.1s', name: 'Phano 6.1s', nameSuffix: ' · x0.33' },
  { id: 'Phano-6.2s', name: 'Phano 6.2s', nameSuffix: ' · x0.33' },
  { id: 'Phano-6.2a', name: 'Phano 6.2a', nameSuffix: ' · x1.33' },
  { id: 'Phano-6.3a', name: 'Phano 6.3a', nameSuffix: ' · x1.33' },
  { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash (1214)', nameSuffix: ' · x0.10' },
]

/**
 * 按官方 CLI `z26` 选该模型的协议线。
 * `phana*` / `claude*` / `phanthy-pro` / `phanthy-ultra` 走 Anthropic Messages，
 * `phano*` / `gpt*` 走 OpenAI Chat Completions，其余走 OpenAI 兼容线。
 */
export function wireOfModel(modelId: string): 'messages' | 'chat' {
  const lower = modelId.toLowerCase()
  if (lower.startsWith('phana') || lower.includes('claude')
    || lower === 'phanthy-pro' || lower === 'phanthy-ultra') return 'messages'
  return 'chat'
}
