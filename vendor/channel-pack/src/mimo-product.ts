/** 小米 MiMo 产品配置。 */

export interface MimoFallbackModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
}

export const MIMO: {
  id: 'mimo'
  displayName: string
  apiBase: string
  defaultCredentialRef: string
  fallbackModels: readonly MimoFallbackModel[]
} = {
  id: 'mimo',
  displayName: 'MiMo (小米)',
  apiBase: 'https://mimo-server-cn.xiaomimimo.com',
  defaultCredentialRef: 'MIMO_ACCESS_TOKEN',
  fallbackModels: [
    { id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', contextWindow: 262144, maxTokens: 65536, supportsImages: true },
    { id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro', contextWindow: 262144, maxTokens: 65536, supportsImages: true },
  ],
}

export const PRODUCT = MIMO

export interface MimoRemoteModel extends MimoFallbackModel {}
