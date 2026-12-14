/**
 * 豆包工作产品配置。
 *
 * `DOUBAO` 常量的声明形状（`export const DOUBAO: DoubaoProduct = {` + 两空格缩进的
 * `id: 'doubao',`）供 `tests/channels/catalogue.test.ts` 的扫描正则识别；
 * 这个文件本身不接线（index.ts / catalogue.ts 由主会话另行处理）。
 */

export interface DoubaoFallbackModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
  /** 工作任务模式：运行时在豆包客户端进程里，外部会话确定性不可用。 */
  isTaskMode: boolean
}

export interface DoubaoProduct {
  id: 'doubao'
  displayName: string
  credentialRef: string
  fallbackModels: readonly DoubaoFallbackModel[]
}

export const DOUBAO: DoubaoProduct = {
  id: 'doubao',
  displayName: '豆包工作',
  credentialRef: 'DOUBAO_COOKIE',
  // 仅作离线兜底：真实目录来自 /alice/slot/action_bar_v3/brief_list。
  // id 是上游 model_item_key；「工作任务」条目默认 isTaskMode=true，外部会话不可用。
  fallbackModels: [
    { id: '0', name: '豆包对话', contextWindow: 256000, maxTokens: 8192, supportsImages: false, isTaskMode: false },
  ],
}

export const PRODUCT = DOUBAO
