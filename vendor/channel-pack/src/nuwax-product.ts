/**
 * Nuwax（Nuwax AI）产品配置。
 *
 * 登录方式：设备码（/api/user/codeLogin，前端 bundle 已确认）。
 * 推理端点：OpenAI 兼容 /api/v1/chat/completions。
 * 模型目录：GET /api/v1/models（需 Bearer Token 鉴权）。
 * 鉴权：登录成功后由桌面端自动注入 x-client-type + Authorization: Bearer 头。
 *
 * ⚠️ accountPool 需要从桌面端登录后的 ctx.credentials / SQLite / IndexedDB 读取。
 * 本产品不依赖用户手动粘贴 API Key，登录态由桌面应用持久化。
 */
export const PROVIDER = 'nuwax'

export const apiBase = 'https://agent.nuwax.com'

export const defaultCredentialRef = 'NUWAX_ACCESS_TOKEN'

export const product: NuwaxProduct = {
  id: PROVIDER,
  displayName: 'Nuwax',
  apiBase,
  // 兜底模型：当远端目录拉取失败时使用。目前暂无兜底表，留空表示完全依赖远端目录。
  fallbackModels: [],
  // 模型倍率拆分使用的中文字典（与 Qoder/trae 同源）。
  effortNames: {
    none: '关闭思考',
    minimal: '最小',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
  },
}

export interface NuwaxProduct {
  id: string
  displayName: string
  apiBase: string
  fallbackModels: readonly readonly { id: string; name: string; contextWindow?: number }[]
  effortNames: Readonly<Record<string, string>>
}

export const NUWAX: NuwaxProduct = {
  id: 'nuwax',
  displayName: 'Nuwax',
  apiBase: 'https://agent.nuwax.com',
  fallbackModels: [],
  effortNames: {
    none: '关闭思考',
    minimal: '最小',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
  }
}