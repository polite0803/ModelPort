import type { 
  Provider, 
  Account, 
  ProxyStatus, 
  ProxyStatistics,
  ProviderCheckResult, 
  OAuthResult,
  AuthType,
  CredentialField,
  LogLevel,
  LogEntry,
  LoadBalanceStrategy,
  ModelMapping,
  AppConfig,
  AutoRoutingConfig,
  AutoPreference,
  ModelRoute,
  AccountStatus,
  ProviderType,
  ProviderVendor,
  ProviderStatus,
  ApiKey,
  CompressionConfig,
  CompressionAggressiveness,
  AnthropicInboundConfig,
  EffectiveModel,
  CatalogueModel,
  RequestLogEntry,
  RequestDiagnosticBundle,
  RequestAttemptTrace,
  RequestStreamTrace,
  AppLogTrendPoint,
  ModelsFetchFailure,
  ModelCapabilityHint,
  KeyModels,
  ModelListRefreshConfig,
  SchedulerTaskStatus,
  RoutePreviewResult,
  RoutePreviewSample,
  RouteMenuResult,
  RouteMenuRequest,
  RouteRateRequest,
  RouteRateResult,
  RouteSwitchRequest,
  RouteSwitchResult,
  TlsStatus,
  TlsTrustResult,
  ProviderModelTestResult,
  ProviderModelSyncResult,
} from '../../../shared/types'
import type {
  AggregateDetail,
  AggregateListResult,
  AggregateModelTestResult,
  AggregateMutationResult,
  AggregateNetworkErrorKind,
  AggregateOperationResult,
  AggregateSaveInput,
} from '../../../shared/aggregate'
import type { AggregateCreditQueryResult } from '../../../shared/aggregateCredit'
import type {
  AmdDailyActivationRunResult,
  AmdDailyActivationSetResult,
  AmdUsageQueryResult,
} from '../../../shared/amdTokenFactory'
import type { ProviderCreditSummary } from '../../../shared/creditsOverview'
import type { DeclaredQuotaLimit } from '../../../shared/declaredQuota'
import type { DockerUpdateCheck, DockerUpdateStatus } from '../../../shared/dockerUpdate'
import type { DoubaoLoginProgress, MimoLoginProgress, PhanthyLoginProgress } from '../../../shared/api'
import type {
  BackupApplyResult,
  BackupExportOptions,
  BackupExportResult,
  BackupMode,
  BackupPickResult,
  BackupUnlockResult,
} from '../../../shared/backup'
import type { ModelMetadata, ModelMetadataReport } from '../../../shared/modelMetadata'
import type {
  ModelProbeRunResult,
  ProbeJobSnapshot,
  ProbeProgressEvent,
  ProbeScope,
} from '../../../shared/modelProbe'
import type {
  CatalogAdoption,
  CatalogAdoptionField,
  CatalogCandidatesResult,
  CatalogRefreshResult,
  CatalogSnapshotStatus,
  CatalogSourceId,
} from '../../../shared/modelCatalog.ts'
import type {
  CatalogBatchEstimate,
  CatalogBatchSnapshot,
  CatalogBatchStartResult,
} from '../../../shared/modelCatalogBatch'
import type {
  ChannelAutoCheckinResult,
  ChannelCredits,
  ChannelModelsResult,
  ChannelModelUpdateResult,
  ChannelOperationResult,
  ChannelRefreshResult,
  ChannelRpcResult,
  ChannelView,
} from '../../../shared/channels'
import type {
  RouteListResult,
  RouteMutationResult,
  RouteRemovalResult,
  RoutePoolSizesResult,
  AvailabilityBlocksResult,
} from '../../../shared/modelRouteName'
import type {
  AnthropicDiscoveryResult,
  AnthropicRouteApplyResult,
} from '../../../shared/anthropicDiscovery'
export type {
  AnthropicDiscoveryPlan,
  AnthropicDiscoveryRoute,
  AnthropicDiscoverySkipReason,
} from '../../../shared/anthropicDiscovery'
import type { DayTokenBucket, DayTokenSummary } from '../../../shared/tokenAccounting'

export type { 
  Provider, 
  Account, 
  ProxyStatus,
  ProxyStatistics,
  ProviderCheckResult, 
  OAuthResult,
  AuthType,
  CredentialField,
  LogLevel,
  LogEntry,
  LoadBalanceStrategy,
  ModelMapping,
  AppConfig,
  AutoRoutingConfig,
  AutoPreference,
  ModelRoute,
  AccountStatus,
  ProviderType,
  ProviderVendor,
  ProviderStatus,
  ApiKey,
  CompressionConfig,
  CompressionAggressiveness,
  AnthropicInboundConfig,
  EffectiveModel,
  CatalogueModel,
  RequestLogEntry,
  ModelsFetchFailure,
  RouteListResult,
  RouteMutationResult,
  RouteRemovalResult,
}

export interface CustomProviderFormData {
  name: string
  authType: AuthType
  apiEndpoint: string
  headers: Record<string, string>
  description: string
  supportedModels: string[]
  credentialFields: CredentialField[]
}

export interface BuiltinProviderConfig extends Provider {
  credentialFields: CredentialField[]
  tokenCheckEndpoint?: string
  tokenCheckMethod?: 'GET' | 'POST'
}

interface ProxyAPI {
  start: (port?: number) => Promise<boolean>
  stop: () => Promise<boolean>
  getStatus: () => Promise<ProxyStatus>
  getStatistics: () => Promise<ProxyStatistics>
  onStatusChanged: (callback: (status: ProxyStatus) => void) => () => void
}

interface TlsAPI {
  getStatus: () => Promise<TlsStatus>
  installTrust: () => Promise<TlsTrustResult>
  uninstallTrust: () => Promise<TlsTrustResult>
}

interface StoreAPI {
  get: <T>(key: string) => Promise<T | undefined>
  clearAll: () => Promise<void>
  onInitError: (callback: (error: { message: string | null }) => void) => () => void
  retryInit: () => Promise<{ success: boolean; error?: string }>
}

interface BackupAPI {
  export: (options: BackupExportOptions) => Promise<BackupExportResult>
  pick: () => Promise<BackupPickResult>
  unlock: (token: string, password: string) => Promise<BackupUnlockResult>
  apply: (token: string, mode: BackupMode) => Promise<BackupApplyResult>
  cancel: (token: string) => Promise<void>
  restart: () => Promise<void>
}

interface ProvidersAPI {
  getAll: () => Promise<Provider[]>
  getBuiltin: () => Promise<BuiltinProviderConfig[]>
  add: (data: {
    id?: string
    name: string
    type?: 'builtin' | 'custom'
    authType: AuthType
    apiEndpoint: string
    headers?: Record<string, string>
    description?: string
    supportedModels?: string[]
    credentialFields?: CredentialField[]
  }) => Promise<Provider>
  update: (id: string, updates: Partial<Provider>) => Promise<Provider | null>
  delete: (id: string) => Promise<boolean>
  checkStatus: (providerId: string) => Promise<ProviderCheckResult>
  checkAllStatus: () => Promise<Record<string, ProviderCheckResult>>
  /** 供应商卡片上的额度行（只读、零轮询）：渠道读 usage.badge 的宿主 TTL 缓存，聚合只读上次手点快照。 */
  creditSummary: () => Promise<ProviderCreditSummary>
  duplicate: (id: string) => Promise<Provider>
  export: (id: string) => Promise<string>
  import: (jsonData: string) => Promise<Provider>
  updateModels: (providerId: string) => Promise<{
    success: boolean
    reason?: ModelsFetchFailure
    detail?: string
    errorKind?: AggregateNetworkErrorKind
    fetchedCount?: number
    addedCount?: number
    fetchedAt?: number
  }>
  syncModels: (providerIds?: string[]) => Promise<ProviderModelSyncResult[]>
  getEffectiveModels: (providerId: string) => Promise<EffectiveModel[]>
  getModelCatalogue: (providerId: string) => Promise<CatalogueModel[]>
  setModelsServed: (providerId: string, names: string[], served: boolean) => Promise<{
    success: boolean
    catalogue: CatalogueModel[]
    error?: string
  }>
  addCustomModel: (providerId: string, model: { displayName: string; actualModelId: string }) => Promise<{
    success: boolean
    models: EffectiveModel[]
    error?: string
  }>
  removeModel: (providerId: string, modelName: string) => Promise<{
    success: boolean
    models: EffectiveModel[]
    error?: string
  }>
  resetModels: (providerId: string) => Promise<{
    success: boolean
    models: EffectiveModel[]
    error?: string
  }>
  /** 全部手动标注，`providerId -> displayName -> hint`。 */
  getModelMarks: () => Promise<Record<string, Record<string, ModelCapabilityHint>>>
  /** 模型管理页的「重点」名单，与能力标注分开存。 */
  getKeyModels: () => Promise<KeyModels>
  setKeyModel: (providerId: string, displayName: string, enabled: boolean) => Promise<{
    success: boolean
    keyModels: KeyModels
    error?: string
  }>
  /** 标准库逐字段采用台账（只读），行内回显批量补全结果用。 */
  getCatalogAdoptions: () => Promise<CatalogAdoption[]>
  /** `mark: null` 清除该模型的手动标注（回到自动解析结果）。 */
  setModelMark: (providerId: string, displayName: string, mark: ModelCapabilityHint | null) => Promise<{
    success: boolean
    marks: Record<string, Record<string, ModelCapabilityHint>>
    error?: string
  }>
  /** 元数据解析报表：覆盖率 + 待标注队列（按调用量排序）。 */
  getModelMetadata: (providerId?: string) => Promise<ModelMetadataReport | { success: false; error: string }>
  /** 单个模型的解析结果（逐模型标注入口用）。模型不在目录里时 `success: false`。 */
  getModelMetadataOne: (
    providerId: string,
    displayName: string,
  ) => Promise<{ success: true; metadata: ModelMetadata } | { success: false; error: string }>
  /** 模型管理页「测试」：一次最小真实请求，只回答此刻能不能用。 */
  testModel: (
    providerId: string,
    displayName: string,
    alias?: string,
  ) => Promise<ProviderModelTestResult>
  /** 手动探测一个模型（一次点击一条阶梯；打开页面不会自动触发）。 */
  probeModel: (
    providerId: string,
    displayName: string,
    scope?: ProbeScope,
    force?: boolean,
  ) => Promise<{
    success: boolean
    jobId?: string
    result?: ModelProbeRunResult
    error?: string
  }>
  /** 取消进行中的探测；已完成档位的结论保留。 */
  cancelProbe: (jobId: string) => Promise<{ success: boolean; error?: string }>
  /** 关闭弹窗后回读后台任务（进行中 + 最近完成）。 */
  getProbeJobs: () => Promise<ProbeJobSnapshot[]>
  /** 探测进度事件（主进程推送）；返回取消订阅函数。 */
  onProbeProgress: (listener: (event: ProbeProgressEvent) => void) => () => void
  /** 标准模型库快照元数据（只读磁盘，不联网）。 */
  getCatalogStatuses: () => Promise<CatalogSnapshotStatus[]>
  /** 用户显式刷新一个来源；失败时旧快照保留。 */
  refreshCatalog: (source: CatalogSourceId) => Promise<CatalogRefreshResult>
  /** 三档候选（exact / alias / family）与当前已采用字段。 */
  getCatalogCandidates: (
    providerId: string,
    displayName: string,
  ) => Promise<CatalogCandidatesResult>
  adoptCatalogField: (
    providerId: string,
    displayName: string,
    catalogId: string,
    field: CatalogAdoptionField,
  ) => Promise<{ success: boolean; adoptions?: CatalogAdoption[]; error?: string }>
  revokeCatalogAdoption: (
    providerId: string,
    displayName: string,
    field?: CatalogAdoptionField,
  ) => Promise<{ success: boolean; adoptions?: CatalogAdoption[]; error?: string }>
  /** 预演合计：只读本地快照与当前标注，不联网。`providerId` 给定时只统计这一家。 */
  estimateCatalogBatch: (providerId?: string) => Promise<CatalogBatchEstimate>
  startCatalogBatch: (input: {
    probe: boolean
    retryFailedOf?: string
    /** 范围收口到该供应商（渠道 id / 聚合条目 id）；省略 = 全目录。 */
    providerId?: string
  }) => Promise<CatalogBatchStartResult>
  pauseCatalogBatch: (jobId: string) => Promise<boolean>
  resumeCatalogBatch: (jobId: string) => Promise<boolean>
  cancelCatalogBatch: (jobId: string) => Promise<boolean>
  getCatalogBatchJobs: () => Promise<CatalogBatchSnapshot[]>
  onCatalogBatchProgress: (
    listener: (snapshot: CatalogBatchSnapshot) => void,
  ) => () => void
}

interface AccountsAPI {
  getAll: () => Promise<Account[]>
  add: (data: {
    providerId: string
    name: string
    email?: string
    credentials: Record<string, string>
    dailyLimit?: number
  }) => Promise<Account>
  update: (id: string, updates: Partial<Account>) => Promise<Account | null>
  delete: (id: string) => Promise<boolean>
  validate: (accountId: string) => Promise<boolean>
  validateToken: (providerId: string, credentials: Record<string, string>) => Promise<{
    valid: boolean
    error?: string
    userInfo?: {
      name?: string
      email?: string
      quota?: number
      used?: number
    }
  }>
  getById: (id: string, includeCredentials?: boolean) => Promise<Account | null>
  getByProvider: (providerId: string) => Promise<Account[]>
}

interface AggregateAPI {
  list: () => Promise<AggregateListResult>
  save: (input: AggregateSaveInput) => Promise<{
    success: boolean
    provider?: Provider
    reason?: string
  }>
  setEnabled: (id: string, enabled: boolean) => Promise<{
    success: boolean
    provider?: Provider
    reason?: string
  }>
  remove: (id: string) => Promise<{ success: boolean }>
  test: (id: string) => Promise<AggregateOperationResult>
  syncModels: (id: string) => Promise<AggregateOperationResult>
  detail: (id: string) => Promise<AggregateDetail | null>
  clearQuotaExhaustions: (id: string) => Promise<AggregateMutationResult>
  addKey: (id: string, apiKey: string, vars?: Record<string, string>) => Promise<AggregateMutationResult>
  removeKey: (accountId: string) => Promise<AggregateMutationResult>
  setKeyEnabled: (accountId: string, enabled: boolean) => Promise<AggregateMutationResult>
  setKeyQuota: (accountId: string, declaredQuota: DeclaredQuotaLimit[]) => Promise<AggregateMutationResult>
  validateKey: (id: string, accountId: string) => Promise<AggregateMutationResult>
  revealKey: (accountId: string) => Promise<{ success: boolean; key?: string; reason?: string }>
  addModel: (id: string, modelId: string) => Promise<AggregateMutationResult>
  removeModel: (id: string, modelId: string) => Promise<AggregateMutationResult>
  setModelEnabled: (id: string, modelId: string, enabled: boolean) => Promise<AggregateMutationResult>
  setModelParams: (id: string, modelId: string, params: Record<string, unknown>) => Promise<AggregateMutationResult>
  testModel: (id: string, modelId: string) => Promise<AggregateModelTestResult>
  queryCredits: (id: string) => Promise<AggregateCreditQueryResult>
  queryAmdUsage: (id: string) => Promise<AmdUsageQueryResult>
  setAmdDailyActivation: (id: string, enabled: boolean) => Promise<AmdDailyActivationSetResult>
  triggerAmdDailyActivation: (id: string) => Promise<AmdDailyActivationRunResult>
}

interface OAuthAPI {
  startLogin: (providerId: string, providerType: ProviderVendor) => Promise<OAuthResult>
  cancelLogin: () => Promise<void>
  loginWithToken: (providerId: string, providerType: ProviderVendor, token: string) => Promise<OAuthResult>
  validateToken: (providerId: string, providerType: ProviderVendor, credentials: Record<string, string>) => Promise<{
    valid: boolean
    tokenType?: string
    expiresAt?: number
    accountInfo?: {
      userId?: string
      email?: string
      name?: string
    }
    error?: string
  }>
  refreshToken: (providerId: string, providerType: ProviderVendor, credentials: Record<string, string>) => Promise<{
    type: string
    value: string
    expiresAt?: number
    refreshToken?: string
  } | null>
  getStatus: () => Promise<string>
  onCallback: (callback: (result: OAuthResult) => void) => () => void
  onProgress: (callback: (event: {
    status: 'idle' | 'pending' | 'success' | 'error' | 'cancelled'
    message: string
    progress?: number
    data?: Record<string, unknown>
  }) => void) => () => void
}

interface LogFilter {
  level?: LogLevel | 'all'
  keyword?: string
  startTime?: number
  endTime?: number
  limit?: number
  offset?: number
}

interface LogStats {
  total: number
  info: number
  warn: number
  error: number
  debug: number
}

interface LogsAPI {
  get: (filter?: LogFilter) => Promise<LogEntry[]>
  getStats: () => Promise<LogStats>
  getTrend: (days?: number) => Promise<AppLogTrendPoint[]>
  getAccountTrend: (accountId: string, days?: number) => Promise<AppLogTrendPoint[]>
  clear: () => Promise<void>
  export: (format?: 'json' | 'txt') => Promise<string>
  getById: (id: string) => Promise<LogEntry | undefined>
}

interface UpdateProgressInfo {
  percent: number
  bytesPerSecond: number
  total: number
  transferred: number
}

interface UpdateDownloadedInfo {
  version: string
  releaseDate: string
  releaseNotes?: string
}

interface UpdateStatus {
  checking: boolean
  available: boolean
  downloading: boolean
  downloaded: boolean
  error: string | null
  progress: UpdateProgressInfo | null
  version: string | null
  releaseDate: string | null
  releaseNotes: string | null
}

interface AppAPI {
  getVersion: () => Promise<string>
  checkUpdate: () => Promise<UpdateStatus>
  downloadUpdate: () => Promise<void>
  installUpdate: () => Promise<void>
  getUpdateStatus: () => Promise<UpdateStatus>
  gatewayCheckUpdate: () => Promise<DockerUpdateCheck>
  gatewayApplyUpdate: (version?: string) => Promise<DockerUpdateStatus>
  gatewayUpdateStatus: () => Promise<DockerUpdateStatus>
  onUpdateChecking: (callback: () => void) => () => void
  onUpdateAvailable: (callback: (info: UpdateDownloadedInfo) => void) => () => void
  onUpdateNotAvailable: (callback: (info: UpdateDownloadedInfo) => void) => () => void
  onUpdateProgress: (callback: (progress: UpdateProgressInfo) => void) => () => void
  onUpdateDownloaded: (callback: (info: UpdateDownloadedInfo) => void) => () => void
  onUpdateError: (callback: (error: { message?: string } | string) => void) => () => void
  minimize: () => Promise<void>
  maximize: () => Promise<void>
  close: () => Promise<void>
  showWindow: () => Promise<void>
  hideWindow: () => Promise<void>
  setTitleBarTheme: (theme: 'dark' | 'light') => Promise<void>
  platform: string
  openExternal: (url: string) => Promise<void>
}

interface ConfigAPI {
  get: () => Promise<AppConfig>
  update: (updates: Partial<AppConfig>) => Promise<boolean>
  onConfigChanged: (callback: (config: AppConfig) => void) => () => void
}

/**
 * 多路由 CRUD（`AppConfig.routes`）。与主进程 `routes:list|create|update|delete`
 * 一一对应；返回形状与 `ChannelsAPI` 同风格 —— 错误以可读文本到达界面，
 * 永不 reject 成协议异常。
 *
 * 三个写方法成功时都带回**归一后的整表**（`routes`），所以写完不必再 `list()`；
 * 主进程随后广播 `CONFIG_CHANGED`（载荷是带 `routes` 的完整 `AppConfig`），
 * 订阅了 `config.onConfigChanged` 的页面会自动拿到同一份新表。
 *
 * 名字规则（`[a-z0-9_-]{1,64}`、大小写不敏感唯一、不与在服模型/别名冲突）与
 * 池策略 id 都在主进程校验；UI 只做提示，不要把校验逻辑复制一份。
 * `error.code` 是 i18n 取文案的键（`invalid_name` / `duplicate_name` /
 * `conflicts_model` / `conflicts_alias` / `unknown_pool_strategy` / `not_found` /
 * `invalid_input` / `storage_unavailable`），`message` 只是英文兜底。
 */
interface RoutesAPI {
  /** 全部路由（含停用的），按名字排序。 */
  list: () => Promise<RouteListResult>
  create: (input: Partial<ModelRoute> & { name: string }) => Promise<RouteMutationResult>
  /** `currentName` 是盘上的现名；`patch.name` 才是改名。 */
  update: (currentName: string, patch: Partial<ModelRoute>) => Promise<RouteMutationResult>
  /** 命名跟随 `providers.delete` / `accounts.delete`（通道是 `routes:delete`）。 */
  delete: (name: string) => Promise<RouteRemovalResult>
  /**
   * 只算不写：按当前配置预览这条路由的候选池，逐模型给出最终状态
   * （`kept` / `included` / `excluded` / `filtered` / `below-tier` / `unavailable`）与能力来源。
   * `sample` 是请求画像样本，缺省为纯文本、无工具、短请求。主进程按同一份配置给 15 秒
   * 短缓存；`options.fresh` 跳过读缓存，编辑器保存标注/手动增删后必须传它。
   */
  preview: (
    route: ModelRoute,
    sample?: RoutePreviewSample,
    options?: { fresh?: boolean },
  ) => Promise<RoutePreviewResult>
  /**
   * 每条路由当前的候选模型数（按供应商分组后数名字）。`sizes` 的键是路由名；
   * 缺席代表「没数」，界面要显示省略而不是 0 —— 取不到与池是空的不是同一件事。
   */
  poolSizes: () => Promise<RoutePoolSizesResult>
  /**
   * 快捷切换模型的菜单快照（架构 A）。托盘通过 shell 桥转给这个页面，因为管理
   * 密钥只在这里；主进程不持有它。只读：打开菜单不改变任何路由行为。
   *
   * `request` 只限定范围：托盘不带参数（每条路由的默认上限），控制台路由页带
   * `{ route, limit }` 要一条路由的全部可切换模型（它自带搜索）。
   */
  menu: (request?: RouteMenuRequest) => Promise<RouteMenuResult>
  /**
   * 点名/换下一个：缺省写一颗内存软钉（默认 30 分钟），不落盘；
   * `persist: true` 把这次选择写进路由的 `preferredModel`（重启后仍在）。
   */
  switchModel: (request: RouteSwitchRequest) => Promise<RouteSwitchResult>
  /** 恢复自动排序：清软钉并清掉持久 `preferredModel`。 */
  unpin: (route: string) => Promise<RouteSwitchResult>
  /**
   * 星级推荐（1–5，0 清除）：写路由配置的 `modelRatings`。纯标注，不改选路
   * 排序，也不要求模型此刻在可派池里（冷却/配额是瞬时状态）。
   */
  rate: (request: RouteRateRequest) => Promise<RouteRateResult>
  /**
   * 手动排除 / 加回一个模型：写路由的 。改了池成员，与「固定」
   * 互斥（被排除的模型不能被钉）。
   */
  excludeModel: (request: RouteExcludeRequest) => Promise<RouteExcludeResult>
  /**
   * 候选池**结构**变更订阅（供应商/账号/模型启停增删、能力标注、路由结构编辑）。
   * 主进程落盘时推 `routes:pool-changed`，路由页与托盘桥据此重取菜单。纯星级评分
   * 不触发（标注不改池成员）。返回取消订阅函数，重挂载不留两个监听器。
   */
  onPoolChanged: (callback: (payload: { at: number }) => void) => () => void
}

interface RequestLogEntry {
  id: string
  timestamp: number
  status: 'success' | 'error'
  statusCode: number
  method: string
  url: string
  model: string
  actualModel?: string
  providerId?: string
  providerName?: string
  accountId?: string
  accountName?: string
  requestBody?: string
  userInput?: string
  /** Web search enabled */
  webSearch?: boolean
  /** Reasoning effort level */
  reasoningEffort?: 'low' | 'medium' | 'high'
  /** Output cap the client asked for; absent when it sent neither max_tokens field */
  maxTokens?: number
  responseStatus: number
  responsePreview?: string
  /** Response body JSON string */
  responseBody?: string
  /** Finish reason the client actually received */
  finishReason?: string
  /** Streaming only: upstream ended without a finish reason */
  streamTruncated?: boolean
  latency: number
  isStream: boolean
  errorMessage?: string
  errorStack?: string
  requestId?: string
  errorType?: string
  errorCode?: string | number | null
  errorParam?: string | null
  upstreamStatus?: number
  upstreamRequestId?: string
  attempts?: RequestAttemptTrace[]
  /**
   * 「这一轮的请求体量 vs 这一家的窗口」读数（与 `shared/types.ts` 同名接口镜像）。
   * `inputTokensEstimate` 是估算值，绝不写进 `usage`，也不参与计费。
   */
  inputTokensEstimate?: number
  modelContextWindow?: number
  contextFit?: 'fits' | 'overflow' | 'unknown'
  contextFitSource?: 'measured'
  /** 上下文裁剪读数（与 `shared/types.ts::ContextManagementReport` 同名接口镜像）。缺省 = 该请求未被裁剪。 */
  contextManagement?: {
    applied: boolean
    strategyResults: {
      strategyName: string
      originalCount: number
      processedCount: number
      trimmed: boolean
      rewrote: boolean
    }[]
  }
  streamTrace?: RequestStreamTrace
  /** Caller identified from User-Agent by the proxy; `other` keeps the raw product name */
  client?: { id: string; label: string; version?: string }
}

interface RequestLogFilter {
  status?: 'success' | 'error'
  providerId?: string
  limit?: number
}

interface RequestLogStats {
  total: number
  success: number
  error: number
  todayTotal: number
  todaySuccess: number
  todayError: number
}

interface RequestLogsAPI {
  get: (filter?: RequestLogFilter) => Promise<RequestLogEntry[]>
  getById: (id: string) => Promise<RequestLogEntry | undefined>
  getStats: () => Promise<RequestLogStats>
  clear: () => Promise<void>
  bundle: (key: string) => Promise<RequestDiagnosticBundle>
  saveBundle: (key: string) => Promise<{ saved: boolean; path?: string }>
  /** Live push of one already-persisted row; subscribe for as long as the list is mounted. */
  onNewLog: (callback: (log: RequestLogEntry) => void) => () => void
}

interface PersistentStatistics {
  totalRequests: number
  successRequests: number
  failedRequests: number
  totalLatency: number
  lastUpdated: number
  modelUsage: Record<string, number>
  providerUsage: Record<string, number>
  accountUsage: Record<string, number>
  dailyStats: Record<string, DailyStatistics>
}

/**
 * One local day of token counters — **re-exported from the single source of
 * truth**, not copied here. The two pools stay separate fields: `upstream*` is
 * what providers actually reported (bill-reconcilable), `estimated*` is the
 * `chars/4` fallback. A hand-written copy of this shape drifted within one
 * release (it fell behind `upstreamCacheRead`), which is the whole reason the
 * renderer reads the shared interface instead.
 */
export type { DayTokenSummary }

interface DailyStatistics {
  date: string
  totalRequests: number
  successRequests: number
  failedRequests: number
  totalLatency: number
  modelUsage: Record<string, number>
  providerUsage: Record<string, number>
  /** Set when this day's total came from the per-day token ledger, not from row counting. */
  totalRequestsSource?: 'tokenLedger'
  /**
   * Per-provider successes and latency sums for the day. Absent when the bucket
   * was written by a build that recorded neither - not a zero, so a per-provider
   * rate must skip the day instead of charging its requests as failures.
   */
  providerSuccess?: Record<string, number>
  providerLatency?: Record<string, number>
}

interface StatisticsAPI {
  get: () => Promise<PersistentStatistics>
  getToday: () => Promise<DailyStatistics>
  /** Today's token counters, upstream-reported and estimated kept apart. */
  getTokenUsage: () => Promise<DayTokenSummary>
  /** The newest `days` local days of token counters, oldest first. */
  getTokenUsageHistory: (days?: number) => Promise<DayTokenSummary[]>
  /**
   * Every retained day of token counters keyed by local day, carrying the
   * per-provider split (`byProvider`) the statistics card sums over the period
   * the user picked.
   */
  getTokenUsageDays: () => Promise<Record<string, DayTokenBucket>>
}

interface TrayAPI {
  openDashboard: () => void
  setHeight: (height: number) => void
  quitApp: () => void
}

interface ManagementApiConfig {
  enableManagementApi: boolean
  managementApiSecret: string
}

interface ManagementApiAPI {
  getConfig: () => Promise<ManagementApiConfig>
  updateConfig: (updates: Partial<ManagementApiConfig>) => Promise<boolean>
  generateSecret: () => Promise<string>
}

interface StrategyConfig {
  slidingWindow: {
    enabled: boolean
    maxMessages: number
  }
  tokenLimit: {
    enabled: boolean
    maxTokens: number
    /** 按渠道上限；缺省＝沿用全局值。 */
    maxTokensByProvider?: Record<string, number>
    /** 按渠道的 system 块截断上限；缺省＝不动 system 消息。 */
    maxSystemTokensByProvider?: Record<string, number>
    /** 未标注模型的兜底档位；模型自己的标注优先。 */
    contextWindowTier?: '200k' | '400k' | '1m'
    /** 按渠道的成本目标（token），是开销上限而不是窗口；装不下最小可用量时退回窗口。 */
    costBudgetByProvider?: Record<string, number>
  }
}

interface ContextManagementConfig {
  enabled: boolean
  strategies: StrategyConfig
  executionOrder: ('slidingWindow' | 'tokenLimit')[]
  /** 仅这些渠道的流量会被裁剪；缺省/空 = 不裁剪任何渠道（头切会打碎上游前缀缓存）。 */
  channelIds?: string[]
}

interface ContextManagementAPI {
  getConfig: () => Promise<ContextManagementConfig>
  updateConfig: (updates: Partial<ContextManagementConfig>) => Promise<ContextManagementConfig>
}

interface VisionRelayAPI {
  /** 读图器候选链（vision=yes 且免费；官方免费证据优先，元路由最后）。只读。 */
  readers: () => Promise<{ readers: Array<{ displayName: string; providerName: string }> }>
}

interface ChannelsAPI {
  list: () => Promise<{ success: boolean; reason?: string; channels: ChannelView[] }>
  accountCounts: () => Promise<Record<string, { total: number; enabled: number }>>
  rpc: (method: string, payload?: unknown) => Promise<ChannelRpcResult>
  /** 豆包工作官方网页扫码登录：进度只含二维码图片，Cookie 只留在主进程。 */
  doubaoBrowserLoginStart: () => Promise<{ ok: boolean; jobId?: string; error?: { code: string; message: string } }>
  doubaoBrowserLoginReveal: (jobId: string) => Promise<ChannelRpcResult>
  doubaoBrowserLoginCancel: (jobId: string) => Promise<ChannelRpcResult>
  doubaoBrowserLoginFinish: (jobId: string, nickname?: string) => Promise<ChannelRpcResult>
  onDoubaoLoginProgress: (callback: (payload: DoubaoLoginProgress) => void) => () => void
  /** MiMo（小米）官方网页登录：进度只含二维码图片，三个凭据 Cookie 只留在主进程。 */
  mimoBrowserLoginStart: () => Promise<{ ok: boolean; jobId?: string; error?: { code: string; message: string } }>
  mimoBrowserLoginReveal: (jobId: string) => Promise<ChannelRpcResult>
  mimoBrowserLoginCancel: (jobId: string) => Promise<ChannelRpcResult>
  mimoBrowserLoginFinish: (jobId: string, nickname?: string) => Promise<ChannelRpcResult>
  /** 在原账号上补 studio 会话：只回写该账号凭据，不新建、不删除。 */
  mimoBrowserLoginReauthorize: (jobId: string, accountId: string) => Promise<ChannelRpcResult>
  onMimoLoginProgress: (callback: (payload: MimoLoginProgress) => void) => () => void
  /** PhanthyCode PKCE 登录：隔离窗口从官方成功页取 code#state，进度只含阶段。 */
  phanthyBrowserLoginStart: (loginUrl: string, accountId: string) => Promise<{ ok: boolean; jobId?: string; error?: { code: string; message: string } }>
  phanthyBrowserLoginReveal: (jobId: string) => Promise<ChannelRpcResult>
  phanthyBrowserLoginCancel: (jobId: string) => Promise<ChannelRpcResult>
  phanthyBrowserLoginFinish: (jobId: string, reauthorizeAccountId?: string) => Promise<ChannelRpcResult>
  /** 原账号重新授权：用新账号授权码覆盖本行凭据，不新建、不删除。 */
  phanthyBrowserLoginReauthorize: (jobId: string, accountId: string) => Promise<ChannelRpcResult>
  onPhanthyLoginProgress: (callback: (payload: PhanthyLoginProgress) => void) => () => void
  credits: (id: string) => Promise<ChannelCredits>
  /** 一次问完多家渠道的积分：远程 UI 上是 1 笔管理面请求，不是每家 1 笔。 */
  creditsAll: (ids: string[]) => Promise<Record<string, ChannelCredits>>
  setEnabled: (id: string, enabled: boolean) => Promise<ChannelOperationResult>
  remove: (id: string) => Promise<ChannelOperationResult>
  autoCheckin: (enabled?: boolean) => Promise<ChannelAutoCheckinResult>
  models: (id: string) => Promise<ChannelModelsResult>
  refreshModels: (id: string) => Promise<ChannelRefreshResult>
  setModelDisabled: (id: string, modelId: string, disabled: boolean) => Promise<ChannelModelUpdateResult>
  clearDeadModels: (id: string, modelId?: string) => Promise<ChannelModelUpdateResult>
  onChanged: (callback: () => void) => () => void
}

/**
 * Anthropic 客户端可发现名：`plan` 只读预览，`apply` 写进 `config.modelMappings`。
 * 返回形状与主进程共用 `shared/anthropicDiscovery.ts` 那一份，UI 不另写判据。
 */
interface AnthropicDiscoveryAPI {
  plan: () => Promise<AnthropicDiscoveryResult>
  apply: () => Promise<AnthropicRouteApplyResult>
}

/**
 * 供应商模型清单定时刷新：只读状态（`getStatus` 返回当前配置与各任务上次/下次运行时间）
 * 与手动触发（`triggerNow`）。配置变更走 `config.update` 的 `modelListRefresh` 字段，
 * 主进程 `CONFIG_UPDATE` handler 会重新装配调度任务。
 */
interface ModelRefreshAPI {
  getStatus: () => Promise<{
    config: ModelListRefreshConfig | null
    tasks: SchedulerTaskStatus[]
  }>
  triggerNow: () => Promise<{
    ok: boolean
    reason?: string
    tasks: SchedulerTaskStatus[]
  }>
}

/** 渠道账号定时健康探测：只有手动触发（配置走 config.update 的 channelAccountHealth）。 */
interface ChannelHealthAPI {
  triggerNow: () => Promise<{ ok: boolean; reason?: string }>
}

interface ElectronAPI {
  proxy: ProxyAPI
  tls: TlsAPI
  store: StoreAPI
  backup: BackupAPI
  providers: ProvidersAPI
  aggregate: AggregateAPI
  channels: ChannelsAPI
  accounts: AccountsAPI
  oauth: OAuthAPI
  logs: LogsAPI
  requestLogs: RequestLogsAPI
  statistics: StatisticsAPI
  app: AppAPI
  config: ConfigAPI
  anthropicDiscovery: AnthropicDiscoveryAPI
  routes: RoutesAPI
  /** 模型可用性快照（模型页徽章）：渠道限流镜像 + 聚合额度活标记，只读内存表。 */
  availability: {
    blocks: () => Promise<AvailabilityBlocksResult>
  }
  managementApi: ManagementApiAPI
  contextManagement: ContextManagementAPI
  visionRelay: VisionRelayAPI
  tray: TrayAPI
  modelRefresh: ModelRefreshAPI
  channelHealth: ChannelHealthAPI
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}

export {}
