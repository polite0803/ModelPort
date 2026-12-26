import type { RendererSink } from './logBroadcast'
import { registerMainHandler } from './registry'
import { getHost, isHostBound, requireDesktop, requireSystem } from '../runtime/host'
import {
  cancelDoubaoBrowserLogin,
  finishDoubaoBrowserLogin,
  revealDoubaoBrowserLogin,
  startDoubaoBrowserLogin,
} from '../runtime/doubaoLogin'
import {
  cancelMimoBrowserLogin,
  finishMimoBrowserLogin,
  revealMimoBrowserLogin,
  startMimoBrowserLogin,
} from '../runtime/mimoLogin'
import {
  cancelPhanthyBrowserLogin,
  finishPhanthyBrowserLogin,
  revealPhanthyBrowserLogin,
  startPhanthyBrowserLogin,
} from '../runtime/phanthyLogin'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import axios from 'axios'
import { IpcChannels } from './channels'
import { registerBackupHandlers } from '../backup/ipc.ts'
import { storeManager } from '../store/store'
import { applyAnthropicRoutes, planAnthropicRoutes } from '../store/anthropicRoutes'
import type {
  AnthropicDiscoveryResult,
  AnthropicRouteApplyResult,
} from '../../shared/anthropicDiscovery'
import { ProviderManager } from '../store/providers'
import { AccountManager } from '../store/accounts'
import { ProviderChecker, checkAllProviderStatuses } from '../providers/checker'
import { CustomProviderManager } from '../providers/custom'
import { aggregateProviderManager } from '../providers/aggregate'
import { accountChannelManager } from '../providers/accountChannels/manager'
import { fetchProviderModels } from '../providers/modelCatalog'
import type { AggregateNetworkErrorKind, AggregateSaveInput } from '../../shared/aggregate'
import {
  AMD_TOKENFACTORY_ENTRY_ID,
  shanghaiDayKey,
  type AmdDailyActivationRunResult,
  type AmdDailyActivationSetResult,
  type AmdUsageQueryResult,
} from '../../shared/amdTokenFactory'
import { getBuiltinProviders, getBuiltinProvider } from '../providers/builtin'
import { oauthManager } from '../oauth/manager'
import { getModelMetadataReport, getResolvedModelMetadata } from '../providers/modelMetadataService'
import { runModelCapabilityProbe } from '../providers/modelProbeRunner'
import { testProviderModel } from '../providers/modelTest'
import {
  adoptCatalogField,
  getCatalogCandidates,
  getCatalogStatuses,
  refreshCatalog,
  revokeCatalogAdoption,
} from '../providers/modelCatalogService'
import type { CatalogAdoptionField, CatalogSourceId } from '../../shared/modelCatalog.ts'
import {
  cancelCatalogBatch,
  estimateCatalogBatch,
  getCatalogBatchJobs,
  onCatalogBatchProgress,
  pauseCatalogBatch,
  resumeCatalogBatch,
  startCatalogBatch,
} from '../providers/modelCatalogBatchRunner'
import type { CatalogBatchSnapshot } from '../../shared/modelCatalogBatch'
import type { ProbeJobSnapshot, ProbeProgressEvent, ProbeScope } from '../../shared/modelProbe.ts'
import { PROBE_TOTAL_TIMEOUT_MS } from '../../shared/modelProbe.ts'
import { schedulerStatus, triggerModelListRefreshNow, configureModelListRefresh } from '../scheduler/modelListRefresh'
import { assembleProviderCreditLines, channelFreeQuotaOf } from '../providers/creditsOverview'
import { summarizeChannelCredits, type CreditsBalanceRow } from '../../shared/channels'
import type { ChannelCredits } from '../../shared/channels'
import { triggerChannelAccountHealthNow, configureChannelAccountHealth } from '../scheduler/channelAccountHealth'
import { configureAmdDailyActivation } from '../scheduler/amdDailyActivation'
import { proxyServer } from '../proxy/server'
import { applyDockerUpdate, checkDockerUpdate, getDockerUpdateStatus } from '../gateway/dockerUpdate'
import {
  getTlsStatus,
  installCertificateTrust,
  loadTlsMaterial,
  tryReadTlsMaterial,
  uninstallCertificateTrust,
  type TlsMaterial,
} from '../proxy/tls'
import { autoRouter, ROUTE_MENU_MODELS_DEFAULT, ROUTE_MENU_MODELS_MAX } from '../proxy/autoRouter'
import { loadBalancer } from '../proxy/loadbalancer'
import { clearQuotaExhaustedProbeForProvider } from '../proxy/quota/exhaustionProbe'
import { relayReaderChainOf } from '../proxy/visionRelay'
import { syncCodexCatalogs } from '../proxy/catalogSync'
import type { ChannelAccountCounts, RoutePreviewResult, RoutePreviewSample } from '../proxy/autoRouter'
import { proxyStatusManager } from '../proxy/status'
import { coldResumeTrace } from '../proxy/coldResumeTrace'
import { ConfigManager } from '../store/config'
import { generateManagementSecret } from '../proxy/middleware/managementAuth'
import { buildRequestDiagnosticBundle } from '../logging/diagnosticBundle'
import type { Provider, Account, ProxyStatus, ProviderCheckResult, OAuthResult, AuthType, CredentialField, LogLevel, LogEntry, ProviderVendor, ModelRoute, ModelCapabilityHint, ProviderModelSyncResult } from '../../shared/types'
import type { RouteListResult, RouteMutationResult, RouteRemovalResult, RoutePoolSizesResult, AvailabilityBlocksResult } from '../../shared/modelRouteName'
import { exhaustionExpiresAt, liveExhaustions } from '../../shared/aggregateQuotaExhaustion.ts'
import type { ManagementApiConfig, AppConfig } from '../store/types'
import { DEFAULT_CONTEXT_MANAGEMENT_CONFIG } from '../store/types'
import type { TlsStatus, TlsTrustResult } from '../../shared/types'
import type { RouteExcludeRequest, RouteExcludeResult, RouteMenuRequest, RouteMenuResult, RouteRateRequest, RouteRateResult, RouteSwitchRequest, RouteSwitchResult } from '../../shared/types'
import { ROUTE_RATING_MAX_STARS } from '../../shared/types'
import type { ProviderType } from '../oauth/types'
import type { DeclaredQuotaLimit } from '../../shared/declaredQuota.ts'
import type { ModelsFetchFailure } from '../store/types'

/**
 * 聚合同步的失败原因 → 供应商卡片那套 ModelsFetchFailure。
 * 只有两处需要映射：没有 Key 等价于"没有可用账号"，目录/记录缺失等价于"不支持"。
 */
function aggregateSyncFailureReason(reason?: string): ModelsFetchFailure {
  switch (reason) {
    case 'invalid_api_key':
    case 'http_status':
    case 'empty':
    case 'unrecognized_shape':
    case 'network_error':
      return reason
    case 'missing_api_key':
      return 'no_active_account'
    default:
      return 'unsupported'
  }
}

/**
 * `CONFIG_CHANGED` 的广播：`config:update` 与 `routes:*` 的写入路径共用同一份载荷
 * —— 归一后的完整 `AppConfig`（一定带 `routes` 键；`store:set('config')` 发的是
 * 同形的那份，见那条分支）。
 * UI 收到就把整份配置（含路由表）换掉，不需要重读、也不需要重启代理。
 */
function broadcastConfigChanged(config: AppConfig): void {
  getHost().push(IpcChannels.CONFIG_CHANGED, config)
}

/** 「全部补齐」进度：主进程编排，任何窗口（含重开的）都收到同一份快照。 */
function broadcastCatalogBatchProgress(snapshot: CatalogBatchSnapshot): void {
  getHost().push(IpcChannels.PROVIDERS_CATALOG_BATCH_PROGRESS, snapshot)
}

onCatalogBatchProgress(broadcastCatalogBatchProgress)

/**
 * 存储层没起来时的可读错误（`routes:*` 用）：`storeManager` 的 CRUD 会直接抛，
 * IPC 边界不许把裸异常扔给 renderer —— 那条协议错误在界面上显示成一句英文栈提示，
 * 用户看不出是「存储初始化失败」。
 */
function routeStorageError(error: unknown): { code: 'storage_unavailable'; message: string } {
  return {
    code: 'storage_unavailable',
    message: error instanceof Error ? error.message : 'Storage is not available',
  }
}

/**
 * 探测后台任务：让「关闭弹窗」不等于「取消请求」。
 *
 * - 进行中的任务保存在这里，`getProbeJobs` 可在重新打开弹窗时回显；
 * - 每个任务独立的整体超时（5 分钟）与取消入口；
 * - 最多保留最近 20 条（含已完成），避免内存随点击增长。
 *
 * 注意：进度事件走 `webContents.send` 单向推送，UI 不依赖 invoke 的返回值刷新。
 */
interface ProbeJobRecord {
  snapshot: ProbeJobSnapshot
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
}

const probeJobs = new Map<string, ProbeJobRecord>()
const MAX_PROBE_JOBS = 20

function broadcastProbeProgress(snapshot: ProbeJobSnapshot): void {
  getHost().push(IpcChannels.PROVIDERS_PROBE_PROGRESS, snapshot)
}

function trimProbeJobs(): void {
  if (probeJobs.size <= MAX_PROBE_JOBS) return
  const entries = [...probeJobs.entries()].sort((left, right) =>
    left[1].snapshot.startedAt.localeCompare(right[1].snapshot.startedAt),
  )
  // 先删已结束的最旧任务；若上限仍然超出（所有记录都在跑），按上限强制收敛最旧记录。
  // 收敛只移除“进度可查询性”，不 abort 真实请求 —— 结果是任务仍在后台跑完。
  for (const [id, record] of entries) {
    if (probeJobs.size <= MAX_PROBE_JOBS) break
    if (record.snapshot.status === 'running') continue
    probeJobs.delete(id)
  }
  for (const [id] of entries) {
    if (probeJobs.size <= MAX_PROBE_JOBS) break
    probeJobs.delete(id)
  }
}

export async function registerIpcHandlers(mainWindow: RendererSink | null): Promise<void> {
  let storageReady = true
  try {
    await storeManager.initialize()
    storageReady = !storeManager.hasInitializationError()
  } catch (error) {
    // 存储初始化失败也要继续注册全部 IPC：否则渲染层每个调用都会收到
    // "No handler registered" 协议错误，界面变成一片死错误，用户看不到真正的原因。
    storageReady = false
    console.error('[IPC] Failed to initialize storage:', error)

    getHost().push(IpcChannels.STORE_INIT_ERROR, {
      message: error instanceof Error ? error.message : 'Failed to initialize storage',
    })
  }

  storeManager.setMainWindow(mainWindow)


  // 备份的六条通道必须在**两个宿主**都注册：`apply` / `unlock` / `cancel` 是纯逻辑，
  // 无头宿主缺了它们，远程界面的导入就会走完上传再在「应用」这一步 404。
  // 真正需要窗口的是文件对话框与重启，它们由 `requireDesktop` 回答 `desktop-only`，
  // 而不是让整组通道在网络面上不存在。
  registerBackupHandlers()
  registerStoreRetryHandler(mainWindow)


  // Check if auto-start proxy is needed
  const config = storageReady ? storeManager.getConfig() : null
  if (config?.autoStartProxy) {
    console.log('[App] Auto-starting proxy service...')
    const proxyPort = config.proxyPort
    const proxyHost = config.proxyHost || '127.0.0.1'
    try {
      const success = await proxyServer.start(proxyPort, proxyHost)
      if (success) {
        console.log('[App] Proxy service auto-started successfully, port:', proxyPort)
        const status: ProxyStatus = {
          isRunning: true,
          port: proxyPort,
          host: proxyHost,
          uptime: 0,
          connections: 0,
        }
        getHost().push(IpcChannels.PROXY_STATUS_CHANGED, status)
      } else {
        console.log('[App] Proxy service auto-start failed')
      }
    } catch (error) {
      console.error('[App] Proxy service auto-start failed:', error)
    }
  }

  registerMainHandler(IpcChannels.PROXY_START, async (_, port?: number): Promise<boolean> => {
    try {
      if (proxyServer.isRunning()) {
        console.log('Proxy server is already running')
        return true
      }

      const config = storeManager.getConfig()
      const proxyPort = port || config.proxyPort
      const proxyHost = config.proxyHost || '127.0.0.1'

      const success = await proxyServer.start(proxyPort, proxyHost)
      
      if (success) {
        const status: ProxyStatus = {
          isRunning: true,
          port: proxyPort,
          host: proxyHost,
          uptime: 0,
          connections: 0,
        }
        getHost().push(IpcChannels.PROXY_STATUS_CHANGED, status)
        getHost().desktop?.notifyProxyStatus(true)
      }
      
      return success
    } catch (error) {
      console.error('Failed to start proxy:', error)
      return false
    }
  })

  registerMainHandler(IpcChannels.PROXY_STOP, async (): Promise<boolean> => {
    try {
      if (!proxyServer.isRunning()) {
        return true
      }

      const success = await proxyServer.stop()
      
      if (success) {
        const status: ProxyStatus = {
          isRunning: false,
          port: proxyStatusManager.getPort(),
          host: storeManager.getConfig().proxyHost || proxyStatusManager.getHost(),
          uptime: proxyStatusManager.getRunningStatus().uptime,
          connections: 0,
        }
        getHost().push(IpcChannels.PROXY_STATUS_CHANGED, status)
        getHost().desktop?.notifyProxyStatus(false)
      }
      
      return success
    } catch (error) {
      console.error('Failed to stop proxy:', error)
      return false
    }
  })

  registerMainHandler(IpcChannels.PROXY_GET_STATUS, async (): Promise<ProxyStatus> => {
    const isRunning = proxyServer.isRunning()
    const port = proxyStatusManager.getPort()
    const host = isRunning
      ? proxyStatusManager.getHost()
      : storeManager.getConfig().proxyHost || proxyStatusManager.getHost()
    return {
      isRunning,
      port,
      host,
      uptime: proxyStatusManager.getRunningStatus().uptime,
      connections: proxyStatusManager.getStatistics().activeConnections,
    }
  })

  registerMainHandler(IpcChannels.PROXY_GET_STATISTICS, async () => {
    const stats = proxyStatusManager.getStatistics()
    return {
      totalRequests: stats.totalRequests,
      successRequests: stats.successRequests,
      failedRequests: stats.failedRequests,
      avgLatency: stats.avgLatency,
      requestsPerMinute: stats.requestsPerMinute,
      activeConnections: stats.activeConnections,
      modelUsage: stats.modelUsage,
      providerUsage: stats.providerUsage,
      accountUsage: stats.accountUsage,
    }
  })

  registerMainHandler(IpcChannels.PROXY_RESET_STATISTICS, async (): Promise<void> => {
    proxyStatusManager.resetStatistics()
  })

  registerMainHandler(IpcChannels.TLS_STATUS, async (): Promise<TlsStatus> => {
    return getTlsStatus(storeManager.getConfig(), proxyServer.getHttpsRuntimeStatus())
  })

  // 信任的安装与卸载都针对**盘上当前这张**证书：改过证书名单后磁盘上的证书已经重签，
  // 运行时缓存那份是旧的，装/卸错对象会让界面显示「未信任」而用户不知道为什么。
  const withTlsMaterial = async (
    action: (material: TlsMaterial) => Promise<TlsTrustResult>,
  ): Promise<TlsTrustResult> => {
    try {
      const config = storeManager.getConfig()
      const material = tryReadTlsMaterial(config) ?? proxyServer.getHttpsMaterial() ?? loadTlsMaterial(config)
      return await action(material)
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Failed to prepare the HTTPS certificate',
        trusted: null,
      }
    }
  }

  registerMainHandler(IpcChannels.TLS_INSTALL_TRUST, () => withTlsMaterial(installCertificateTrust))

  registerMainHandler(IpcChannels.TLS_UNINSTALL_TRUST, () => withTlsMaterial(uninstallCertificateTrust))

  registerMainHandler(IpcChannels.CONFIG_GET, async () => {
    return storeManager.getConfig()
  })

  registerMainHandler(IpcChannels.CONFIG_UPDATE, async (_, updates: Partial<AppConfig>) => {
    const current = storeManager.getConfig()
    // Only the HTTPS/proxy pair is checked here: the renderer writes through
    // this channel and used to skip `ConfigManager.validate` entirely, so an
    // HTTPS port equal to the proxy port would only surface as a confusing
    // bind failure at the next start.
    const validation = ConfigManager.validate({
      proxyPort: updates.proxyPort ?? current.proxyPort,
      httpsEnabled: updates.httpsEnabled ?? current.httpsEnabled,
      httpsPort: updates.httpsPort ?? current.httpsPort,
      httpsCertPath: updates.httpsCertPath ?? current.httpsCertPath,
      httpsKeyPath: updates.httpsKeyPath ?? current.httpsKeyPath,
      httpsSanHosts: updates.httpsSanHosts ?? current.httpsSanHosts,
      // 这条校验是渲染层唯一的写门（通用 `store:set('config')` 不走它），
      // 所以必须把新字段一并纳入，否则坏值只能靠读取侧静默丢弃。
      channelSystemProxy: updates.channelSystemProxy ?? current.channelSystemProxy,
    })
    if (!validation.valid) {
      const message = validation.errors.join('; ')
      storeManager.addLog('warn', `Rejected configuration update: ${message}`)
      throw new Error(message)
    }

    const newConfig = storeManager.updateConfig(updates)

    broadcastConfigChanged(newConfig)
    // 配置一落地就重新核对监听安全：`checkStartupSecurity` 原本只在 `start()` 跑一次，
    // 「先带 Key 绑 0.0.0.0 启动、再把 Key 清空」会让服务继续以无鉴权状态对外监听。
    proxyServer.revalidateSecurity()

    // 模型清单刷新配置变更：运行时重排调度任务（增删类别 / 改周期 / 整体开关）。
    if (updates.modelListRefresh !== undefined) {
      configureModelListRefresh(newConfig.modelListRefresh)
    }

    // 渠道账号健康探测配置变更：运行时重排调度任务（开关 / 改周期）。
    if (updates.channelAccountHealth !== undefined) {
      configureChannelAccountHealth(newConfig.channelAccountHealth)
    }

    // AMD Token Factory 每日首调激活：开关变更时注册 / 注销调度任务。
    if (updates.amdTokenFactoryDaily !== undefined) {
      configureAmdDailyActivation(newConfig.amdTokenFactoryDaily)
    }

    return true
  })

  // ==================== 多路由 CRUD（R2）====================
  //
  // 返回形状与 `channels:*` 那批同风格：`{ok:true,…} | {ok:false,error:{code,message}}`。
  // 错误**以可读文本返回**而不是抛裸异常：UI 要把「名字撞了已服务的模型」「池策略
  // id 未知」原样显示出来，协议错误只会让用户以为按钮没反应。
  //
  // 三条写通道成功后广播 `CONFIG_CHANGED`（载荷是归一后的整份配置，一定带 `routes`），
  // renderer 立刻刷新路由表 —— 与「删除/停用路由不需要重启代理」是同一件事的两面：
  // 请求侧每请求现读 `getConfig()`，界面侧靠这条广播同步。
  //
  // 名字/池策略校验全在 store 层（`storeManager.createRoute` 等 → `checkRouteName`
  // /`checkPoolStrategyIds`），这里不许长第二份口径。

  registerMainHandler(IpcChannels.ROUTES_LIST, async (): Promise<RouteListResult> => {
    try {
      return { ok: true, routes: storeManager.listModelRoutes() }
    } catch (error) {
      return { ok: false, error: routeStorageError(error) }
    }
  })

  registerMainHandler(
    IpcChannels.ROUTES_CREATE,
    async (_, input: Partial<ModelRoute> & { name: string }): Promise<RouteMutationResult> => {
      try {
        const result = storeManager.createRoute(input)
        if (!result.ok) return result
        broadcastConfigChanged(storeManager.getConfig())
        return result
      } catch (error) {
        return { ok: false, error: routeStorageError(error) }
      }
    },
  )

  registerMainHandler(
    IpcChannels.ROUTES_UPDATE,
    async (_, currentName: string, patch: Partial<ModelRoute>): Promise<RouteMutationResult> => {
      try {
        const result = storeManager.updateRoute(currentName, patch)
        if (!result.ok) return result
        broadcastConfigChanged(storeManager.getConfig())
        // 池策略 / 排除 / 启停改了都会动这条路由的对外窗口 → 同步给客户端
        syncCodexCatalogs()
        return result
      } catch (error) {
        return { ok: false, error: routeStorageError(error) }
      }
    },
  )

  registerMainHandler(
    IpcChannels.ROUTES_DELETE,
    async (_, name: string): Promise<RouteRemovalResult> => {
      try {
        const result = storeManager.deleteRoute(name)
        if (!result.ok) return result
        broadcastConfigChanged(storeManager.getConfig())
        return result
      } catch (error) {
        return { ok: false, error: routeStorageError(error) }
      }
    },
  )

  /**
   * 路由池预览。入参是**草稿**路由（还没保存的那份），所以不能从 store 读配置 ——
   * 用户要看到的是「按下保存后会怎样」。只读：不扣冷却、不请求上游、不写状态。
   *
   * 折池前预热渠道限流镜像：预览的 `blocked`（`rate_limited · 恢复时刻`）读
   * `accountChannelManager` 的内存镜像，而那张表只在请求路径预检时才有数——
   * 不预热的话，第一笔撞墙之前路由页对「全部账号限流到明天」毫不知情
   * （2026-11-16 WorkBuddy 实测）。预热只发 worker 内存 RPC，无上游请求。
   */
  registerMainHandler(
    IpcChannels.ROUTES_PREVIEW,
    async (
      _,
      route: ModelRoute,
      sample?: RoutePreviewSample,
      options?: { fresh?: boolean },
    ): Promise<RoutePreviewResult> => {
      await accountChannelManager.prewarmRateLimits()
      return autoRouter.preview(route, sample ?? {}, options ?? {})
    },
  )

  /**
   * 逐路由的候选模型数。路由列表页在**没进编辑态**时也要回答「这条路由的池有多大」，
   * 而 `routes:preview` 一次只折一条、还把逐行明细全带回来；这里一次采集折全表，只回
   * 数字。停用的路由也算 —— 它的池照样是那份配置折出来的，界面要说的是配置而不是「能不能用」。
   */
  registerMainHandler(
    IpcChannels.ROUTES_POOL_SIZES,
    async (): Promise<RoutePoolSizesResult> => {
      try {
        return { ok: true, sizes: autoRouter.routePoolSizes(storeManager.listModelRoutes()) }
      } catch (error) {
        return { ok: false, error: routeStorageError(error) }
      }
    },
  )

  /**
   * 模型可用性快照（P4，2026-11-16）：两个判据域各出各的事实，折成一张键表给
   * 模型页徽章——「使用前」就知道哪个模型此刻派不出去、什么时候回来。
   *
   * - `rate_limited`：渠道 worker 的模型级限流镜像（与选路 `blocked` 同源同一张表，
   *   `untilSource: 'upstream'`——时刻是上游亲口说的）。
   * - `quota-exhausted`：聚合线的额度活标记（`exhaustionSummaries` 折叠 + 逐行
   *   `exhaustionExpiresAt`；没有事实时刻的行不写 until）。
   *
   * 只读内存表，无 IO、无上游请求。两域不折成一个口径：徽章按 reason 分色。
   */
  registerMainHandler(
    IpcChannels.AVAILABILITY_BLOCKS,
    async (): Promise<AvailabilityBlocksResult> => {
      const blocks: Record<string, { reason: 'rate_limited' | 'quota-exhausted'; until?: number; untilSource?: 'upstream' | 'estimated' }> = {}
      const channelMarks = accountChannelManager.rateLimitMarksSnapshot()
      for (const [channelId, models] of Object.entries(channelMarks)) {
        for (const [modelId, until] of Object.entries(models)) {
          blocks[`${channelId}/${modelId}`] = { reason: 'rate_limited', until, untilSource: 'upstream' }
        }
      }
      try {
        const exhaustions = storeManager.getAggregateQuotaExhaustions()
        for (const [entryId, records] of Object.entries(exhaustions)) {
          for (const record of liveExhaustions(records)) {
            const until = exhaustionExpiresAt(record)
            blocks[`${entryId}/${record.modelId}`] = {
              reason: 'quota-exhausted',
              ...(until > Date.now() ? { until, untilSource: 'estimated' as const } : {}),
            }
          }
        }
      } catch (error) {
        // 标记读不出来只影响聚合那一半；渠道镜像照常返回。
        console.error('[AvailabilityBlocks] failed to read exhaustion marks:', error)
      }
      return { ok: true, blocks, generatedAt: Date.now() }
    },
  )

  /**
   * 视觉读图两段式的读图器候选链（只读，设置页下拉用）。
   *
   * 判据与 hop 同一份：`relayCandidatePool`（与选路同源采集）＋ `relayReaderChainOf`
   * （vision=yes、免费优先）。自动链仍只用免费模型（拍板语义），但下拉额外列出
   * 付费视觉候选并打 `paid: true` —— 显式点名付费读图器是用户自己的选择（hop
   * 走 probe 记账），若下拉看不到它们，自动链为空时两段式就无法被打通。
   */
  registerMainHandler(
    IpcChannels.VISION_RELAY_READERS,
    async (): Promise<{ readers: Array<{ displayName: string; providerName: string; paid?: boolean }> }> => {
      try {
        // 设置页要的是「目录里此刻能用的读图器」，不能因为某个模型正在限流就让它
        // 从下拉消失；自动链的免费门槛仍在 `relayReaderChainOf` 里，这里不松动。
        const pool = autoRouter.relayCandidatePool({ ignoreTransientAvailability: true })
        const free = new Set(relayReaderChainOf(pool).map(reader => reader.displayName))
        const readers = relayReaderChainOf(pool, undefined, { includePaid: true })
        return {
          readers: readers.map(reader => ({
            displayName: reader.displayName,
            providerName: reader.providerName,
            ...(free.has(reader.displayName) ? {} : { paid: true }),
          })),
        }
      } catch (error) {
        console.error('[VisionRelay] failed to build reader chain:', error)
        return { readers: [] }
      }
    },
  )

  /**
   * 账号渠道的 Worker 池计数，给菜单渠道行的「账号：N」用。
   *
   * 宿主侧每家渠道只有一条空凭据占位账号（`manager.ensureLocalAccount`），照本机
   * 账号表数不出真实池大小；`accountCounts()` 走一次 `provider.status`（池内内存
   * 副本，无 IO）。Worker 未起或调用失败时返回 undefined，菜单退回占位计数 —— 与
   * 供应商卡片「读不到保留本地计数」同一原则，不能把已连上的渠道显示成 0 个账号。
   */
  async function channelAccountCounts(): Promise<ChannelAccountCounts | undefined> {
    try {
      const counts = await accountChannelManager.accountCounts()
      return Object.keys(counts).length === 0 ? undefined : counts
    } catch {
      return undefined
    }
  }

  /**
   * 快捷切换模型的菜单快照（托盘与控制台共用）。
   *
   * 只读、不置钉：打开菜单不该改变任何行为。逐路由调用 `autoRouter.routeMenu`，
   * 池来自与生产请求同一条预览管线，所以「菜单里看到的」与「真的会路由到的」是同一份。
   *
   * `request` 只是范围：托盘不带参数（全部路由、每条的默认上限），控制台的路由页带
   * `{ route, limit }` 要一条路由的全部可切换模型 —— 它有搜索框，能翻完那几百行。
   * 上限在这里夹死（见 `ROUTE_MENU_MODELS_MAX`）：IPC 载荷是逐请求现算的，一个
   * 手滑的四位数不该变成一次长 GC。
   */
  registerMainHandler(
    IpcChannels.ROUTES_MENU,
    async (_, request?: RouteMenuRequest): Promise<RouteMenuResult> => {
      const generatedAt = Date.now()
      const only = typeof request?.route === 'string' && request.route.trim().length > 0
        ? request.route.trim()
        : undefined
      const limit = typeof request?.limit === 'number' && Number.isFinite(request.limit)
        ? Math.min(ROUTE_MENU_MODELS_MAX, Math.max(1, Math.trunc(request.limit)))
        : undefined
      // 控制台路由页要列「策略产出的全部模型」（含被筛掉的）以便就地做排除/加回；
      // 托盘不传这一档，它只列能点来固定的。
      const includeDropped = request?.includeDropped === true
      // 控制台路由页要在行上显示能力标注（并从行上开标注入口）；托盘不画它，
      // 逐行一份来源表只会让快捷切换的载荷变重。
      const includeCapability = request?.includeCapability === true
      try {
        // 菜单行也带 `blocked`（与预览同一份镜像）：打开菜单前预热，理由同 routes:preview。
        await accountChannelManager.prewarmRateLimits()
        const channelAccounts = await channelAccountCounts()
        const routes = storeManager.listModelRoutes()
          .filter(route => only === undefined || route.name === only)
          .map(route => autoRouter.routeMenu(
            route,
            limit ?? ROUTE_MENU_MODELS_DEFAULT,
            generatedAt,
            channelAccounts,
            includeDropped,
            includeCapability,
          ))
        return { routes, generatedAt }
      } catch (error) {
        // 存储没起来时菜单必须是「读不到」而不是「没有路由」：后者会让用户以为自己的
        // 配置被清了。托盘把 error 原样画成一行灰字。
        return { routes: [], generatedAt, error: routeStorageError(error).message }
      }
    }
  )

  /**
   * 切换模型（点名或「换下一个」）= 钉住这颗模型（裁定 2026-11-15）。
   *
   * 控制台与托盘写的是**同一颗**持久硬钉：落盘成路由的 `preferredModel`，没有
   * 倒计时，任何算法不得切换它；钉住期间模型不可用时本轮拒绝（429/503），不回落。
   * 「恢复自动排序」是 `routes:unpin`，把这颗钉清掉。
   */
  registerMainHandler(
    IpcChannels.ROUTES_SWITCH,
    async (_, request: RouteSwitchRequest): Promise<RouteSwitchResult> => {
      if (request === null || typeof request !== 'object' || typeof request.route !== 'string') {
        return { ok: false, route: '', reason: '切换请求缺少路由名' }
      }
      try {
        const channelAccounts = await channelAccountCounts()
        const result = autoRouter.switchModel(
          request,
          storeManager.listModelRoutes(),
          Date.now(),
          channelAccounts,
        )
        if (!result.ok) return result
        if (result.model === undefined || result.providerId === undefined) {
          return { ...result, ok: false, reason: '这次选择没有命中任何供应商，无法固定' }
        }
        // 先落盘、后清内存残留：写失败时界面显示的就是用户刚点的结果；反过来
        // 先清再写，失败会表现成「点了没反应」。
        const written = storeManager.updateRoute(result.route, {
          preferredModel: { providerId: result.providerId, displayName: result.model },
        })
        if (!written.ok) {
          return { ...result, ok: false, reason: written.error.message }
        }
        autoRouter.clearPin(result.route)
        // 裁定 2026-11-16：换钉是最高响应 —— 新钉名下网关自己开的退避票（冷却/
        // 静默/熔断/粘性惯性）当场清掉，下一笔立刻派发，不停在「N 秒后重试」。
        autoRouter.releaseForManualPin(result.route, result.providerId, result.model)
        broadcastConfigChanged(storeManager.getConfig())
        // 换了钉 → 这条路由的池读数变了 → 客户端窗口跟着变（不用点同步）
        syncCodexCatalogs()
        return {
          ...result,
          menu: autoRouter.routeMenu(
            written.route,
            ROUTE_MENU_MODELS_DEFAULT,
            Date.now(),
            channelAccounts,
          ),
        }
      } catch (error) {
        return { ok: false, route: request.route, reason: routeStorageError(error).message }
      }
    },
  )

  /**
   * 撤销这条路由的钉：持久 `preferredModel` + 内存里的残留钉（请求头写入的）。
   *
   * 两份必须一起清 —— 只清一份的话，下一次重启钉子在「恢复自动排序」之后
   * 又回来了，用户会认为这个按钮时灵时不灵。
   */
  registerMainHandler(
    IpcChannels.ROUTES_UNPIN,
    async (_, routeName: string): Promise<RouteSwitchResult> => {
      try {
        const route = storeManager.listModelRoutes().find(candidate => candidate.name === routeName)
        if (route === undefined) {
          return { ok: false, route: routeName, reason: `路由 '${routeName}' 不存在` }
        }
        autoRouter.clearPin(routeName)
        // 裁定 2026-11-16：解钉即回算法排队 —— 粘性/缓存亲和惯性一并清，下一轮
        // 真按分数排序，不被上一段会话的锚点硬钉在刚解掉的模型上。
        autoRouter.clearRouteInertia(routeName)
        if (route.preferredModel !== undefined) {
          const result = storeManager.updateRoute(routeName, { preferredModel: undefined })
          if (!result.ok) {
            return { ok: false, route: routeName, reason: result.error.message }
          }
          broadcastConfigChanged(storeManager.getConfig())
        }
        // 解钉后这条路重新按池读数公布窗口 → 同步给客户端
        syncCodexCatalogs()
        const fresh = storeManager.listModelRoutes().find(candidate => candidate.name === routeName)
        const channelAccounts = await channelAccountCounts()
        return {
          ok: true,
          route: routeName,
          ...(fresh === undefined
            ? {}
            : { menu: autoRouter.routeMenu(fresh, ROUTE_MENU_MODELS_DEFAULT, Date.now(), channelAccounts) }),
        }
      } catch (error) {
        return { ok: false, route: routeName, reason: routeStorageError(error).message }
      }
    },
  )

  /**
   * 星级推荐（1–5，0 清除）：写这条路由的 `modelRatings`，纯标注不改选路。
   *
   * 与切换的三点不同：
   * 1. 不要求模型此刻在可派池里 —— 冷却/配额是瞬时状态，用户对模型质量的推荐
   *    不该因为一次限流就被拒写（池 membership 由 `routes:menu` 那一侧表达）；
   * 2. 不置钉、不撤钉 —— 评分与「下一轮用谁」是两件事；
   * 3. 覆盖按 `providerId + displayName` 大小写不敏感匹配（与归一去重同口径），
   *    同一家的同一个模型只留一条，重复点击是覆盖不是追加。
   */
  registerMainHandler(
    IpcChannels.ROUTES_RATE,
    async (_, request: RouteRateRequest): Promise<RouteRateResult> => {
      if (request === null || typeof request !== 'object'
        || typeof request.route !== 'string' || request.route.trim().length === 0
        || typeof request.providerId !== 'string' || request.providerId.trim().length === 0
        || typeof request.model !== 'string' || request.model.trim().length === 0) {
        return {
          ok: false,
          route: typeof request?.route === 'string' ? request.route : '',
          reason: '评分请求缺少路由名、供应商或模型名',
        }
      }
      const stars = request.stars
      if (typeof stars !== 'number' || !Number.isInteger(stars)
        || stars < 0 || stars > ROUTE_RATING_MAX_STARS) {
        return { ok: false, route: request.route, reason: `星级必须是 0–${ROUTE_RATING_MAX_STARS} 的整数（0 = 清除）` }
      }
      try {
        const routeName = request.route.trim()
        const route = storeManager.listModelRoutes().find(candidate => candidate.name === routeName)
        if (route === undefined) {
          return { ok: false, route: routeName, reason: `路由 '${routeName}' 不存在` }
        }
        const providerId = request.providerId.trim()
        const displayName = request.model.trim()
        const key = `${providerId.toLowerCase()}\u0000${displayName.toLowerCase()}`
        const kept = (route.modelRatings ?? []).filter(entry =>
          `${entry.providerId.toLowerCase()}\u0000${entry.displayName.toLowerCase()}` !== key
        )
        const next = stars === 0 ? kept : [...kept, { providerId, displayName, stars }]
        const written = storeManager.updateRoute(routeName, { modelRatings: next })
        if (!written.ok) {
          return { ok: false, route: routeName, model: displayName, reason: written.error.message }
        }
        broadcastConfigChanged(storeManager.getConfig())
        return { ok: true, route: routeName, model: displayName, stars }
      } catch (error) {
        return { ok: false, route: request.route, reason: routeStorageError(error).message }
      }
    },
  )

  /**
   * 手动排除 / 加回一个模型（写路由的 `excludeModels`）。
   *
   * 为什么不复用 `routes:update`：那条是**整条路由的配置写**，列表页一次只动一个
   * 模型，走它得先把整条路由读出来再原样写回 —— 并发编辑时会把别人刚改的池策略
   * 覆盖掉。这里只做「一个 ref 的增删」，与 `routes:rate` 同一形状。
   */
  registerMainHandler(
    IpcChannels.ROUTES_EXCLUDE,
    async (_, request: RouteExcludeRequest): Promise<RouteExcludeResult> => {
      if (request === null || typeof request !== 'object'
        || typeof request.route !== 'string' || request.route.trim().length === 0
        || typeof request.providerId !== 'string' || request.providerId.trim().length === 0
        || typeof request.model !== 'string' || request.model.trim().length === 0
        || (request.action !== 'exclude' && request.action !== 'include' && request.action !== 'restore')) {
        return {
          ok: false,
          route: typeof request?.route === 'string' ? request.route : '',
          reason: '排除请求缺少路由名、供应商、模型名或动作（exclude / include / restore）',
        }
      }
      try {
        const routeName = request.route.trim()
        const route = storeManager.listModelRoutes().find(candidate => candidate.name === routeName)
        if (route === undefined) {
          return { ok: false, route: routeName, reason: `路由 '${routeName}' 不存在` }
        }
        const providerId = request.providerId.trim()
        const displayName = request.model.trim()
        const key = `${providerId.toLowerCase()}\u0000${displayName.toLowerCase()}`
        const keyOf = (ref: { providerId: string; displayName: string }): string =>
          `${ref.providerId.toLowerCase()}\u0000${ref.displayName.toLowerCase()}`
        const ref = { providerId, displayName }
        const without = (list: readonly { providerId: string; displayName: string }[]) =>
          list.filter(entry => keyOf(entry) !== key)
        const excludes = route.excludeModels ?? []
        const includes = route.includeModels ?? []
        // 三种动作与路由编辑器同一套规则（`RoutePoolEditor` 的 include/exclude/resetManual）：
        // 两个手动名单互斥 —— 一个模型不能既是「手动加回」又是「手动排除」。
        const nextExclude = request.action === 'exclude'
          ? (excludes.some(entry => keyOf(entry) === key) ? excludes : [...excludes, ref])
          : without(excludes)
        const nextInclude = request.action === 'include'
          ? (includes.some(entry => keyOf(entry) === key) ? includes : [...includes, ref])
          : without(includes)
        const written = storeManager.updateRoute(routeName, {
          excludeModels: nextExclude,
          includeModels: nextInclude,
        })
        if (!written.ok) {
          return { ok: false, route: routeName, model: displayName, reason: written.error.message }
        }
        // 池成员变了：`updateRoute` 写 config 时 store 自己会推 `routes:pool-changed`，
        // 这里只补一遍配置广播（界面读的启用/停用态随之刷新）。
        broadcastConfigChanged(storeManager.getConfig())
        return { ok: true, route: routeName, model: displayName, action: request.action }
      } catch (error) {
        return { ok: false, route: request.route, reason: routeStorageError(error).message }
      }
    },
  )

  /** 只读预览：会新增哪几条 Anthropic 可发现别名、哪些名字被什么挡住了。 */
  registerMainHandler(
    IpcChannels.ANTHROPIC_DISCOVERY_PLAN,
    async (): Promise<AnthropicDiscoveryResult> => {
      try {
        return planAnthropicRoutes()
      } catch (error) {
        return { ok: false, error: routeStorageError(error) }
      }
    },
  )

  registerMainHandler(
    IpcChannels.ANTHROPIC_DISCOVERY_APPLY,
    async (): Promise<AnthropicRouteApplyResult> => {
      try {
        const result = applyAnthropicRoutes()
        if (!result.ok) return result
        // 别名写进的是 `config.modelMappings`，模型映射面板与代理都在读它。
        if (result.created.length > 0) broadcastConfigChanged(storeManager.getConfig())
        return result
      } catch (error) {
        return { ok: false, error: routeStorageError(error) }
      }
    },
  )

  registerMainHandler(IpcChannels.STORE_GET, async (_, key: string): Promise<unknown> => {
    if (key === 'logs') {
      return storeManager.getLogs()
    }
    const store = storeManager.getStore()
    return store?.get(key)
  })

  registerMainHandler(IpcChannels.STORE_SET, async (_, key: string, value: unknown): Promise<void> => {
    if (key === 'logs') {
      storeManager.replaceLogs(Array.isArray(value) ? value as LogEntry[] : [])
      return
    }
    // `config` 是唯一有归一契约的整对象键：通用 raw 写会绕过 `updateConfig`，把
    // `routes` 键从盘上抹掉，下一次读取就会重放 legacy 迁移、把用户已删的 `auto`
    // 复活。所以这条路走 `storeManager.setConfig`（先归一再落盘，见该方法注释）：
    // 其中 `routes` 键**永远取盘上现表**，renderer 那份镜像（可能陈旧）不再具备
    // 抹掉路由的能力——路由只由 `routes:*` 专用通道与 `updateConfig` 负责。
    // 广播的也是归一后的那份 —— UI 收到的与盘上的必须同形。
    //
    // 这条广播是 Header 的代理地址徽标等的唯一刷新来源（`tests/renderer/
    // header-proxy-address.test.mjs` 用源码文本钉住「store:set('config') 也发
    // CONFIG_CHANGED」），所以发送语句留在本分支里、不折进 helper：钉的那段文本
    // 就是这条链路真正在跑的那段代码。
    if (key === 'config') {
      const normalized = storeManager.setConfig(value)
      getHost().push(IpcChannels.CONFIG_CHANGED, normalized)
      proxyServer.revalidateSecurity()
      return
    }
    // 通用写通道到上面两个键为止。以前这里还有一条 `store.set(key, value)` 的裸写：
    // `accounts` / `providers` 走它会把渲染层传来的整串对象直接落盘，绕过
    // `encryptCredentials` 的逐字段加密；而读回来时 `decryptData` 对解不开的值回退返回
    // 原文，于是「功能照常、盘上是明文」，谁都看不出加密被绕过了。
    // 渲染层现在没有任何合法调用方（配置走 `config:update`，厂商/账号/路由走各自专用
    // 通道），所以未登记的键一律拒绝并留痕。
    console.error(`[IPC] Rejected raw store:set for unregistered key: ${key}`)
    throw new Error(`store:set does not accept the key "${key}"`)
  })

  registerMainHandler(IpcChannels.STORE_DELETE, async (_, key: string): Promise<void> => {
    if (key === 'logs') {
      storeManager.clearLogs()
      return
    }
    // 与 `store:set` 同一条白名单：删除 `accounts` / `providers` / `config` 属于专用通道
    // 的职责（它们要顺带清运行时状态与广播），通用键删会留下不一致的中间态。
    console.error(`[IPC] Rejected raw store:delete for unregistered key: ${key}`)
    throw new Error(`store:delete does not accept the key "${key}"`)
  })

  registerMainHandler(IpcChannels.STORE_CLEAR_ALL, async (): Promise<void> => {
    storeManager.clearAll()
  })

  registerMainHandler(IpcChannels.PROVIDERS_GET_ALL, async (): Promise<Provider[]> => {
    return ProviderManager.getAll()
  })

  registerMainHandler(IpcChannels.PROVIDERS_GET_BUILTIN, async () => {
    return getBuiltinProviders()
  })

  registerMainHandler(IpcChannels.PROVIDERS_ADD, async (_, data: {
    id?: string
    name: string
    type?: 'builtin' | 'custom'
    authType: AuthType
    apiEndpoint: string
    headers?: Record<string, string>
    description?: string
    supportedModels?: string[]
    credentialFields?: CredentialField[]
  }): Promise<Provider> => {
    return CustomProviderManager.create(data)
  })

  registerMainHandler(IpcChannels.PROVIDERS_UPDATE, async (_, id: string, updates: Partial<Provider>): Promise<Provider | null> => {
    return ProviderManager.update(id, updates)
  })

  registerMainHandler(IpcChannels.PROVIDERS_DELETE, async (_, id: string): Promise<boolean> => {
    return CustomProviderManager.delete(id)
  })

  registerMainHandler(IpcChannels.PROVIDERS_CHECK_STATUS, async (_, providerId: string): Promise<ProviderCheckResult> => {
    const provider = ProviderManager.getById(providerId)

    if (!provider) {
      return {
        providerId,
        status: 'unknown',
        error: 'Provider not found',
      }
    }

    // 单查入口是「用户点了刷新」：`force` 绕过巡检缓存的 TTL，重新探一次。
    // 同一 provider 的在途探测仍然复用（`ProviderChecker` 内部去重），不会并发发两次。
    const result = await ProviderChecker.checkProviderStatus(provider, { force: true })

    // 落盘只在状态翻转时发生：`provider.status` 是「最后一次已知快照」，实时显示读的是
    // 下面这个返回值（`dashboardStore` / `ProviderCard` 都优先用检查结果）。
    ProviderManager.persistStatusSnapshot(providerId, result.status)

    return result
  })

  registerMainHandler(IpcChannels.PROVIDERS_CHECK_ALL_STATUS, async (): Promise<Record<string, ProviderCheckResult>> => {
    // 一轮巡检：结果进 `ProviderChecker` 的 5 分钟缓存（Dashboard 每 60s 打一次这条通道，
    // 23 个 provider ⇒ 改前是每分钟 23 次整份 `data.json` 加密落盘 + 约 10 次上游 GET），
    // 落盘交给 `persistStatusSnapshot` 那道「只认翻转」的门。
    return checkAllProviderStatuses(
      ProviderManager.getAll(),
      (providerId, status, checkedAt) =>
        ProviderManager.persistStatusSnapshot(providerId, status, checkedAt),
    )
  })

  registerMainHandler(IpcChannels.PROVIDERS_DUPLICATE, async (_, id: string): Promise<Provider> => {
    return CustomProviderManager.duplicate(id)
  })

  registerMainHandler(IpcChannels.PROVIDERS_EXPORT, async (_, id: string): Promise<string> => {
    return CustomProviderManager.exportProvider(id)
  })

  registerMainHandler(IpcChannels.PROVIDERS_IMPORT, async (_, jsonData: string): Promise<Provider> => {
    return CustomProviderManager.importProvider(jsonData)
  })

  registerMainHandler(IpcChannels.PROVIDERS_UPDATE_MODELS, async (_, providerId: string): Promise<{
    success: boolean
    reason?: ModelsFetchFailure
    detail?: string
    errorKind?: AggregateNetworkErrorKind
    fetchedCount?: number
    addedCount?: number
    fetchedAt?: number
  }> => {
    // 聚合记录有自己的同步路径：带 Key 轮换探测上游清单，把新模型并入条目的
    // `<entryId>/<id>` 命名空间（并重写全局路由映射），而不是走内置的 fetched 合并。
    const stored = storeManager.getProviderById(providerId)
    if (stored?.type === 'aggregate') {
      const synced = await aggregateProviderManager.syncModels(providerId)
      if (!synced.success) {
        console.warn('[IPC] Aggregate model sync for ' + providerId + ' failed: ' + synced.reason)
        return {
          success: false,
          reason: aggregateSyncFailureReason(synced.reason),
          detail: synced.detail,
          ...(synced.errorKind === undefined ? {} : { errorKind: synced.errorKind }),
        }
      }
      return {
        success: true,
        fetchedCount: synced.fetchedCount ?? synced.modelCount ?? 0,
        addedCount: synced.addedCount ?? 0,
        fetchedAt: Date.now(),
      }
    }

    const result = await fetchProviderModels(providerId)

    if (!result.ok) {
      console.warn(
        '[IPC] Model update for ' + providerId + ' failed: ' + result.reason,
        result.detail || ''
      )
      return { success: false, reason: result.reason, detail: result.detail }
    }

    const applied = storeManager.applyFetchedModels(providerId, result.models)

    return {
      success: true,
      fetchedCount: applied.fetchedCount,
      addedCount: applied.addedCount,
      fetchedAt: applied.fetchedAt,
      detail: result.detail,
    }
  })

  /**
   * 「同步模型」：界面上的一个按钮，作用是把整份清单对齐上游——新报的加进来、
   * 不再报的删掉。
   *
   * 三种来源各有各的对账方式，这里只做编排与统一回报：
   * - 账号渠道：整包一次 `resync`（逐渠道调用会把同一轮目录扫描重跑 N 次），
   *   再按同步前后的 `supportedModels` 差值回报增删；
   * - 聚合：逐条目 `syncModels`（上游亲自答了清单才删，models.dev 兜底只增）；
   * - 内置 / 自定义：拉 `modelsFetch` 后 `applyFetchedModels`（fetched 账本整份
   *   替换，自然删旧增新）。自定义供应商声明不了清单来源，明确回 `unsupported`，
   *   而不是静默跳过。
   *
   * 显式给 `providerIds` 就只同步这些（界面里筛选到的那一家）；缺省同步所有
   * **已启用**的可同步供应商——停用的不进界面，也没有同步的意义。
   */
  registerMainHandler(
    IpcChannels.PROVIDERS_SYNC_MODELS,
    async (_, providerIds?: string[]): Promise<ProviderModelSyncResult[]> => {
      const all = storeManager.getProviders()
      const targets = Array.isArray(providerIds) && providerIds.length > 0
        ? [...new Set(providerIds)]
            .map(id => all.find(provider => provider.id === id))
            .filter((provider): provider is Provider => provider !== undefined)
        : all.filter(provider =>
            provider.enabled &&
            (provider.type === 'aggregate' || provider.type === 'account' || provider.type === 'builtin'))

      const results = new Map<string, ProviderModelSyncResult>()
      const nameOf = (id: string): string => all.find(provider => provider.id === id)?.name ?? id

      const channelIds = targets.filter(provider => provider.type === 'account').map(provider => provider.id)
      if (channelIds.length > 0) {
        try {
          for (const entry of await accountChannelManager.syncModels(channelIds)) {
            results.set(entry.id, {
              providerId: entry.id,
              providerName: nameOf(entry.id),
              type: 'account',
              success: entry.success,
              added: entry.added,
              removed: entry.removed,
              total: entry.count,
              ...(entry.reason === undefined ? {} : { reason: entry.reason }),
              ...(entry.source === undefined ? {} : { source: entry.source }),
            })
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          console.warn('[IPC] Account channel model sync failed:', detail)
          for (const id of channelIds) {
            results.set(id, {
              providerId: id,
              providerName: nameOf(id),
              type: 'account',
              success: false,
              reason: 'channel_runtime_stopped',
              detail,
              added: 0,
              removed: 0,
              total: storeManager.getModelCatalogue(id).length,
            })
          }
        }
      }

      for (const provider of targets.filter(item => item.type === 'aggregate')) {
        try {
          const synced = await aggregateProviderManager.syncModels(provider.id)
          results.set(provider.id, {
            providerId: provider.id,
            providerName: provider.name,
            type: 'aggregate',
            success: synced.success,
            added: synced.addedCount ?? 0,
            removed: synced.removedCount ?? 0,
            total: synced.modelCount ?? storeManager.getModelCatalogue(provider.id).length,
            ...(synced.reason === undefined ? {} : { reason: aggregateSyncFailureReason(synced.reason) }),
            ...(synced.detail === undefined ? {} : { detail: synced.detail }),
            ...(synced.errorKind === undefined ? {} : { errorKind: synced.errorKind }),
            ...(synced.modelSource === undefined ? {} : { source: synced.modelSource }),
          })
        } catch (error) {
          results.set(provider.id, {
            providerId: provider.id,
            providerName: provider.name,
            type: 'aggregate',
            success: false,
            reason: 'unsupported',
            detail: error instanceof Error ? error.message : String(error),
            added: 0,
            removed: 0,
            total: storeManager.getModelCatalogue(provider.id).length,
          })
        }
      }

      for (const provider of targets.filter(item => item.type === 'builtin' || item.type === 'custom')) {
        const before = new Set(storeManager.getModelCatalogue(provider.id).map(model => model.displayName))
        if (provider.type === 'custom') {
          // 自定义供应商的模型是用户手工维护的，没有上游清单可对齐。
          results.set(provider.id, {
            providerId: provider.id,
            providerName: provider.name,
            type: 'custom',
            success: false,
            reason: 'custom_no_source',
            added: 0,
            removed: 0,
            total: before.size,
          })
          continue
        }
        const fetched = await fetchProviderModels(provider.id)
        if (!fetched.ok) {
          results.set(provider.id, {
            providerId: provider.id,
            providerName: provider.name,
            type: provider.type,
            success: false,
            reason: fetched.reason,
            ...(fetched.detail === undefined ? {} : { detail: fetched.detail }),
            added: 0,
            removed: 0,
            total: before.size,
          })
          continue
        }
        storeManager.applyFetchedModels(provider.id, fetched.models)
        const after = storeManager.getModelCatalogue(provider.id)
        const afterNames = new Set(after.map(model => model.displayName))
        const removed = [...before].filter(name => !afterNames.has(name))
        if (removed.length > 0) storeManager.setModelsServed(provider.id, removed, true)
        results.set(provider.id, {
          providerId: provider.id,
          providerName: provider.name,
          type: provider.type,
          success: true,
          added: after.filter(model => !before.has(model.displayName)).length,
          removed: removed.length,
          total: after.length,
        })
      }

      return targets.map(provider => results.get(provider.id) ?? {
        providerId: provider.id,
        providerName: provider.name,
        type: provider.type,
        success: false,
        reason: 'unsupported',
        added: 0,
        removed: 0,
        total: storeManager.getModelCatalogue(provider.id).length,
      })
    },
  )

  registerMainHandler(IpcChannels.PROVIDERS_GET_EFFECTIVE_MODELS, async (_, providerId: string) => {
    try {
      return storeManager.getEffectiveModels(providerId)
    } catch (error) {
      console.error('[IPC] Failed to get effective models:', error)
      return []
    }
  })

  registerMainHandler(IpcChannels.PROVIDERS_GET_MODEL_CATALOGUE, async (_, providerId: string) => {
    try {
      return storeManager.getModelCatalogue(providerId)
    } catch (error) {
      console.error('[IPC] Failed to get model catalogue:', error)
      return []
    }
  })

  registerMainHandler(
    IpcChannels.PROVIDERS_SET_MODELS_SERVED,
    async (_, providerId: string, names: string[], served: boolean) => {
      if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) {
        return { success: false, error: 'names must be an array of model names', catalogue: [] }
      }
      if (typeof served !== 'boolean') {
        return { success: false, error: 'served must be a boolean', catalogue: [] }
      }
      try {
        return { success: true, catalogue: storeManager.setModelsServed(providerId, names, served) }
      } catch (error) {
        console.error('[IPC] Failed to change served models:', error)
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to change served models',
          catalogue: [],
        }
      }
    }
  )

  registerMainHandler(IpcChannels.PROVIDERS_ADD_CUSTOM_MODEL, async (_, providerId: string, model: { displayName: string; actualModelId: string }) => {
    try {
      return {
        success: true,
        models: storeManager.addCustomModel(providerId, model),
      }
    } catch (error) {
      console.error('[IPC] Failed to add custom model:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to add custom model',
        models: [],
      }
    }
  })

  registerMainHandler(IpcChannels.PROVIDERS_REMOVE_MODEL, async (_, providerId: string, modelName: string) => {
    try {
      return {
        success: true,
        models: storeManager.removeModel(providerId, modelName),
      }
    } catch (error) {
      console.error('[IPC] Failed to remove model:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to remove model',
        models: [],
      }
    }
  })

  registerMainHandler(IpcChannels.PROVIDERS_RESET_MODELS, async (_, providerId: string) => {
    try {
      return {
        success: true,
        models: storeManager.resetModels(providerId),
      }
    } catch (error) {
      console.error('[IPC] Failed to reset models:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to reset models',
        models: [],
      }
    }
  })

  registerMainHandler(IpcChannels.PROVIDERS_GET_MODEL_MARKS, async () => {
    return storeManager.getUserModelMarks()
  })

  // 只读台账，和 getModelMarks 同一形态：界面用它回显「这一行已被批量采用了几项」。
  registerMainHandler(IpcChannels.PROVIDERS_GET_CATALOG_ADOPTIONS, async () => {
    return storeManager.getCatalogAdoptions()
  })

  registerMainHandler(
    IpcChannels.PROVIDERS_SET_MODEL_MARK,
    async (_, providerId: string, displayName: string, mark: ModelCapabilityHint | null) => {
      try {
        const marks = storeManager.setUserModelMark(providerId, displayName, mark)
        // 标注会改这个模型的对外窗口：顺手写回客户端 catalog（失败不影响保存本身）
        syncCodexCatalogs()
        return { success: true, marks }
      } catch (error) {
        console.error('[IPC] Failed to set model mark:', error)
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to set model mark',
          marks: storeManager.getUserModelMarks(),
        }
      }
    }
  )

  registerMainHandler(IpcChannels.PROVIDERS_GET_KEY_MODELS, async () => {
    return storeManager.getKeyModels()
  })

  registerMainHandler(
    IpcChannels.PROVIDERS_SET_KEY_MODEL,
    async (_, providerId: string, displayName: string, enabled: boolean) => {
      try {
        const keyModels = storeManager.setKeyModel(providerId, displayName, enabled)
        return { success: true, keyModels }
      } catch (error) {
        console.error('[IPC] Failed to set key model:', error)
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Failed to set key model',
          keyModels: storeManager.getKeyModels(),
        }
      }
    }
  )

  registerMainHandler(IpcChannels.PROVIDERS_GET_MODEL_METADATA, async (_, providerId?: string) => {
    try {
      return await getModelMetadataReport(
        Date.now(),
        typeof providerId === 'string' && providerId.length > 0 ? providerId : undefined,
      )
    } catch (error) {
      console.error('[IPC] Failed to build model metadata report:', error)
      return { success: false, error: 'Failed to build model metadata report' }
    }
  })

  // 逐模型标注入口（聚合渠道 / 账号渠道的模型列表）只要这一行的解析结果。
  // 走 `getResolvedModelMetadata` 而不是报表：报表会遍历所有供应商并重建目录索引，
  // 为一次点击付那个代价不值得，且 store 每次读取都整份解密（见 ~/.modelport 热循环记录）。
  registerMainHandler(
    IpcChannels.PROVIDERS_GET_MODEL_METADATA_ONE,
    async (_, providerId: string, displayName: string) => {
      if (typeof providerId !== 'string' || typeof displayName !== 'string') {
        return { success: false, error: 'providerId and displayName are required' }
      }
      try {
        const metadata = await getResolvedModelMetadata({ providerId, displayName })
        if (!metadata) return { success: false, error: '模型不在该供应商目录中' }
        return { success: true, metadata }
      } catch (error) {
        console.error('[IPC] Failed to resolve model metadata:', error)
        return { success: false, error: error instanceof Error ? error.message : 'metadata failed' }
      }
    }
  )

  // 模型管理页的一行「测试」：发一次最小真实请求，只回答「此刻能不能用」。
  // 与元数据探测（`providers:probeModel`）是两件事：这里不落探测台账，也不改标注。
  registerMainHandler(
    IpcChannels.PROVIDERS_TEST_MODEL,
    async (_, providerId: string, displayName: string, alias?: string) => {
      if (typeof providerId !== 'string' || typeof displayName !== 'string') {
        return { success: false, reason: 'invalid_request' }
      }
      try {
        return await testProviderModel({
          providerId,
          displayName,
          ...(typeof alias === 'string' && alias !== '' ? { alias } : {}),
        })
      } catch (error) {
        console.error('[IPC] Model test failed:', error)
        return {
          success: false,
          reason: 'network_error',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
    },
  )

  registerMainHandler(
    IpcChannels.PROVIDERS_PROBE_MODEL,
    async (_, providerId: string, displayName: string, scope?: string, force?: boolean) => {
      if (typeof providerId !== 'string' || typeof displayName !== 'string') {
        return { success: false, error: 'providerId and displayName are required' }
      }
      const normalizedScope: ProbeScope =
        scope === 'context' || scope === 'output' || scope === 'capability'
          ? scope
          : 'capability'
      const jobId = randomUUID()
      const startedAt = Date.now()
      const controller = new AbortController()
      // 整体超时 5 分钟：到点后信号置为 'timeout'，runner 按 inconclusive 收敛。
      const timer = setTimeout(() => controller.abort('timeout'), PROBE_TOTAL_TIMEOUT_MS)
      const initial: ProbeJobSnapshot = {
        jobId,
        providerId,
        displayName,
        scope: normalizedScope,
        phase: 'prepare',
        elapsedMs: 0,
        requestsSent: 0,
        requestLimit: 0,
        startedAt: new Date(startedAt).toISOString(),
        status: 'running',
        updatedAt: new Date(startedAt).toISOString(),
      }
      const record: ProbeJobRecord = { controller, timer, snapshot: initial }
      probeJobs.set(jobId, record)
      trimProbeJobs()
      broadcastProbeProgress(initial)

      const emit = (event: ProbeProgressEvent): void => {
        const status: ProbeJobSnapshot['status'] =
          event.phase === 'cancelled'
            ? 'cancelled'
            : event.phase === 'done'
              ? 'done'
              : 'running'
        record.snapshot = {
          ...record.snapshot,
          ...event,
          jobId,
          status,
          updatedAt: new Date().toISOString(),
        }
        broadcastProbeProgress(record.snapshot)
      }

      try {
        // 一次点击 → 一条阶梯；不会在打开页面时自动触发。
        const result = await runModelCapabilityProbe({
          providerId,
          displayName,
          scope: normalizedScope,
          force: force === true,
          run: { jobId, signal: controller.signal, onProgress: emit },
        })
        const aborted = controller.signal.aborted
        // `inconclusive` 是一次「跑完但没结论」的结果，不是任务失败；
        // 结论（measured/skipped/inconclusive）由 result.status 表达。
        const finalStatus: ProbeJobSnapshot['status'] = aborted
          ? controller.signal.reason === 'timeout'
            ? 'failed'
            : 'cancelled'
          : 'done'
        const timedOut = aborted && controller.signal.reason === 'timeout'
        record.snapshot = {
          ...record.snapshot,
          status: finalStatus,
          // 整体超时：阶段收口到 done，并显式给出「上游超时」分类，
          // 避免把一次超时显示成「等待响应 / 网络不可达」。
          ...(timedOut ? { phase: 'done' as const, errorKind: 'timeout' as const } : {}),
          updatedAt: new Date().toISOString(),
          result,
        }
        broadcastProbeProgress(record.snapshot)
        return { success: true, jobId, result }
      } catch (error) {
        console.error('[IPC] Failed to probe model metadata:', error)
        const message = error instanceof Error ? error.message : 'Failed to probe model metadata'
        record.snapshot = {
          ...record.snapshot,
          status: 'failed',
          phase: 'done',
          message,
          updatedAt: new Date().toISOString(),
        }
        broadcastProbeProgress(record.snapshot)
        return { success: false, jobId, error: message }
      } finally {
        clearTimeout(timer)
      }
    },
  )

  registerMainHandler(IpcChannels.PROVIDERS_CANCEL_PROBE, (_, jobId: string) => {
    const record = probeJobs.get(jobId)
    if (!record) return { success: false, error: '未知的探测任务' }
    record.controller.abort('cancel')
    return { success: true }
  })

  registerMainHandler(IpcChannels.PROVIDERS_GET_PROBE_JOBS, () =>
    [...probeJobs.values()].map((record) => record.snapshot),
  )

  registerMainHandler(IpcChannels.PROVIDERS_GET_CATALOG_STATUSES, async () => {
    try {
      return await getCatalogStatuses()
    } catch (error) {
      console.error('[IPC] Failed to read catalog statuses:', error)
      return []
    }
  })

  registerMainHandler(IpcChannels.PROVIDERS_REFRESH_CATALOG, async (_, source: string) => {
    const normalized: CatalogSourceId | undefined =
      source === 'models.dev' || source === 'litellm' || source === 'openrouter'
        ? source
        : undefined
    if (normalized === undefined) {
      return { success: false, error: '未知的标准库来源', statuses: [] }
    }
    try {
      // 用户显式触发才联网；失败时 service 保留磁盘上的旧快照。
      return await refreshCatalog(normalized, {
        mirrorUrl: storeManager.getConfig().catalogMirrorUrl,
      })
    } catch (error) {
      console.error('[IPC] Failed to refresh model catalog:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to refresh model catalog',
        statuses: await getCatalogStatuses(),
      }
    }
  })

  registerMainHandler(
    IpcChannels.PROVIDERS_GET_CATALOG_CANDIDATES,
    async (_, providerId: string, displayName: string) => {
      if (typeof providerId !== 'string' || typeof displayName !== 'string') {
        return { statuses: [], matches: [], adoptions: [] }
      }
      try {
        const actualModelId =
          storeManager
            .getEffectiveModels(providerId)
            .find((model) => model.displayName === displayName)?.actualModelId ?? displayName
        return await getCatalogCandidates({ providerId, displayName, actualModelId })
      } catch (error) {
        console.error('[IPC] Failed to match model catalog:', error)
        return { statuses: [], matches: [], adoptions: [] }
      }
    }
  )

  registerMainHandler(
    IpcChannels.PROVIDERS_ADOPT_CATALOG_FIELD,
    async (
      _,
      providerId: string,
      displayName: string,
      catalogId: string,
      field: CatalogAdoptionField,
    ) => {
      try {
        const result = await adoptCatalogField({ providerId, displayName, catalogId, field })
        // 采用标准库字段会改这个模型的声明（含窗口）→ 对外读数跟着变。
        if (result.success) syncCodexCatalogs()
        return result
      } catch (error) {
        console.error('[IPC] Failed to adopt catalog field:', error)
        return { success: false, error: error instanceof Error ? error.message : 'adopt failed' }
      }
    }
  )

  registerMainHandler(
    IpcChannels.PROVIDERS_REVOKE_CATALOG_ADOPTION,
    async (_, providerId: string, displayName: string, field?: CatalogAdoptionField) => {
      try {
        const result = revokeCatalogAdoption({ providerId, displayName, ...(field ? { field } : {}) })
        // 撤销同样改声明（窗口会退回上一层读数）→ 同步一次。
        if (result.success) syncCodexCatalogs()
        return result
      } catch (error) {
        console.error('[IPC] Failed to revoke catalog adoption:', error)
        return { success: false, error: error instanceof Error ? error.message : 'revoke failed' }
      }
    }
  )

  registerMainHandler(IpcChannels.PROVIDERS_ESTIMATE_CATALOG_BATCH, async (_, providerId?: string) => {
    try {
      return await estimateCatalogBatch(
        typeof providerId === 'string' && providerId.length > 0 ? providerId : undefined,
      )
    } catch (error) {
      console.error('[IPC] Failed to estimate catalog batch:', error)
      return {
        models: 0,
        fields: 0,
        probeModels: 0,
        requests: 0,
        tokens: 0,
        exactModels: 0,
        aliasModels: 0,
        familyCandidates: 0,
        skippedDisabled: 0,
      }
    }
  })

  registerMainHandler(
    IpcChannels.PROVIDERS_START_CATALOG_BATCH,
    async (
      _,
      input?: { probe?: boolean; retryFailedOf?: string; providerId?: string },
    ) => {
      try {
        return await startCatalogBatch({
          probe: input?.probe === true,
          ...(input?.retryFailedOf ? { retryFailedOf: input.retryFailedOf } : {}),
          ...(typeof input?.providerId === 'string' && input.providerId.length > 0
            ? { providerId: input.providerId }
            : {}),
        })
      } catch (error) {
        console.error('[IPC] Failed to start catalog batch:', error)
        return {
          success: false,
          error: error instanceof Error ? error.message : 'batch start failed',
        }
      }
    }
  )

  registerMainHandler(IpcChannels.PROVIDERS_PAUSE_CATALOG_BATCH, (_, jobId: string) =>
    pauseCatalogBatch(jobId),
  )
  registerMainHandler(IpcChannels.PROVIDERS_RESUME_CATALOG_BATCH, (_, jobId: string) =>
    resumeCatalogBatch(jobId),
  )
  registerMainHandler(IpcChannels.PROVIDERS_CANCEL_CATALOG_BATCH, (_, jobId: string) =>
    cancelCatalogBatch(jobId),
  )
  registerMainHandler(IpcChannels.PROVIDERS_GET_CATALOG_BATCH_JOBS, () => getCatalogBatchJobs())

  registerMainHandler(IpcChannels.AGGREGATE_LIST, async () => {
    return aggregateProviderManager.list()
  })

  registerMainHandler(IpcChannels.AGGREGATE_SAVE, async (_, input: AggregateSaveInput) => {
    try {
      return { success: true, provider: aggregateProviderManager.save(input) }
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : 'save_failed' }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_SET_ENABLED, async (_, id: string, enabled: boolean) => {
    try {
      return { success: true, provider: aggregateProviderManager.setEnabled(id, enabled) }
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : 'not_configured' }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_REMOVE, async (_, id: string) => {
    aggregateProviderManager.remove(id)
    return { success: true }
  })

  registerMainHandler(IpcChannels.AGGREGATE_TEST, async (_, id: string) => {
    return aggregateProviderManager.test(id)
  })

  registerMainHandler(IpcChannels.AGGREGATE_SYNC_MODELS, async (_, id: string) => {
    return aggregateProviderManager.syncModels(id)
  })

  registerMainHandler(IpcChannels.AGGREGATE_DETAIL, async (_, id: string) => {
    try {
      return aggregateProviderManager.detail(id)
    } catch (error) {
      console.error('[IPC] Aggregate detail failed:', error)
      return null
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_ADD_KEY, async (_, id: string, apiKey: string, vars?: Record<string, string>) => {
    try {
      return await aggregateProviderManager.addKey(id, apiKey, vars)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_REMOVE_KEY, async (_, accountId: string) => {
    try {
      return aggregateProviderManager.removeKey(accountId)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_SET_KEY_ENABLED, async (_, accountId: string, enabled: boolean) => {
    try {
      return aggregateProviderManager.setKeyEnabled(accountId, enabled)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_VALIDATE_KEY, async (_, id: string, accountId: string) => {
    try {
      return await aggregateProviderManager.validateKey(id, accountId)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_REVEAL_KEY, (_, accountId: string) => {
    return aggregateProviderManager.getKey(accountId)
  })

  registerMainHandler(IpcChannels.AGGREGATE_SET_KEY_QUOTA, async (_, accountId: string, declaredQuota: unknown) => {
    try {
      // 归一在 `AccountManager.update` 里做（与账号弹窗同一写入口）；这里只挡非数组，
      // 让「传了个脏东西」报可读错误，而不是静默清空一把 Key 的声明。
      if (!Array.isArray(declaredQuota)) {
        return { success: false, reason: 'bad_request', message: 'declaredQuota must be an array' }
      }
      return aggregateProviderManager.setKeyQuota(accountId, declaredQuota)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_ADD_MODEL, async (_, id: string, modelId: string) => {
    try {
      return aggregateProviderManager.addModel(id, modelId)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_REMOVE_MODEL, async (_, id: string, modelId: string) => {
    try {
      return aggregateProviderManager.removeModel(id, modelId)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_SET_MODEL_ENABLED, async (_, id: string, modelId: string, enabled: boolean) => {
    try {
      return aggregateProviderManager.setModelEnabled(id, modelId, enabled)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_SET_MODEL_PARAMS, async (_, id: string, modelId: string, params: Record<string, unknown>) => {
    try {
      return aggregateProviderManager.setModelParams(id, modelId, params)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  registerMainHandler(IpcChannels.AGGREGATE_TEST_MODEL, async (_, id: string, modelId: string) => {
    try {
      return await aggregateProviderManager.testModel(id, modelId)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  // 账号级实时额度：只由详情页那一个按钮触发。返回值里只有掩码 Key 与报文摘要，
  // 密钥本身不过 IPC；异常兜底也走同一个形状，避免界面收到一个裸 throw。
  registerMainHandler(IpcChannels.AGGREGATE_QUERY_CREDITS, async (_, id: string) => {
    try {
      return await aggregateProviderManager.queryCredits(id)
    } catch (error) {
      console.error('[IPC] Aggregate credit query failed:', error)
      return {
        entryId: id,
        asOf: new Date().toISOString(),
        ok: false,
        reason: 'network',
        rows: [],
        accounts: 0,
        skipped: 0,
      }
    }
  })

  // 手动清除：只清这一家的标记。自动路径不受影响 —— 同一 `(账号, 模型)`
  // 下一次成功仍会自己清掉，这里只是给用户一个"我刚充值了，别等过期"的出口。
  registerMainHandler(IpcChannels.AGGREGATE_CLEAR_QUOTA_EXHAUSTIONS, async (_, id: string) => {
    try {
      const result = aggregateProviderManager.clearQuotaExhaustions(id)
      if (result.success) {
        // 用户点「清除标识」= 明确裁定刚充值/刚复位：连同内存里的额度窗/终止性
        // 冷却、失败计数与探针节流一起清掉，否则下一次请求仍会被旧冷却挡回。
        clearQuotaExhaustedProbeForProvider(id)
        for (const account of storeManager.getAccountsByProviderId(id, true)) {
          autoRouter.clearAccountCooldown(account.id)
          loadBalancer.clearAccountFailure(account.id)
        }
      }
      return result
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
  })

  // AMD Token Factory 今日用量：点一次问一次 GET /v1/usage；结果只回界面，不落盘、不参与选路。
  registerMainHandler(IpcChannels.AGGREGATE_QUERY_AMD_USAGE, async (_, id: string): Promise<AmdUsageQueryResult> => {
    try {
      return await aggregateProviderManager.queryAmdUsage(id)
    } catch (error) {
      console.error('[IPC] Aggregate AMD usage query failed:', error)
      return {
        entryId: id,
        asOf: new Date().toISOString(),
        ok: false,
        reason: 'network',
        rows: [],
        accounts: 0,
        skipped: 0,
      }
    }
  })

  // AMD Token Factory 每日首调激活开关：写 config → 重排调度（开启即跑一轮）→ 广播配置。
  registerMainHandler(
    IpcChannels.AGGREGATE_SET_AMD_DAILY_ACTIVATION,
    async (_, id: string, enabled: boolean): Promise<AmdDailyActivationSetResult> => {
      try {
        const result = aggregateProviderManager.setAmdDailyActivation(id, enabled === true)
        if (result.success) {
          const config = storeManager.getConfig()
          configureAmdDailyActivation(config.amdTokenFactoryDaily)
          broadcastConfigChanged(config)
        }
        return result
      } catch (error) {
        return { success: false, reason: error instanceof Error ? error.message : 'save_failed' }
      }
    },
  )

  // 手动检查一轮：开关关闭时也允许（用户主动点的）；结果含每把 Key 的动作与原因。
  registerMainHandler(
    IpcChannels.AGGREGATE_TRIGGER_AMD_DAILY_ACTIVATION,
    async (_, id: string): Promise<AmdDailyActivationRunResult> => {
      try {
        const result = await aggregateProviderManager.runAmdDailyActivation({
          manual: true,
          entryId: id || AMD_TOKENFACTORY_ENTRY_ID,
        })
        broadcastConfigChanged(storeManager.getConfig())
        return result
      } catch (error) {
        console.error('[IPC] Aggregate AMD daily activation failed:', error)
        return {
          entryId: id,
          asOf: new Date().toISOString(),
          day: shanghaiDayKey(),
          ok: false,
          outcome: 'failed',
          detail: error instanceof Error ? error.message : String(error),
          rows: [],
        }
      }
    },
  )

  registerMainHandler(IpcChannels.CHANNELS_LIST, async () => {
    try {
      return { success: true, channels: await accountChannelManager.list() }
    } catch (error) {
      // 渠道 Worker 未构建/启动失败是可预期的部署问题，必须让 UI 说出原因，
      // 而不是把整页显示成空白。
      return {
        success: false,
        reason: error instanceof Error ? error.message : 'channels_unavailable',
        channels: [],
      }
    }
  })

  registerMainHandler(IpcChannels.CHANNELS_ACCOUNT_COUNTS, async () => {
    try {
      return await accountChannelManager.accountCounts()
    } catch (error) {
      // 与 `channels:list` 不同，这里读不到就返回空表：供应商卡片会保留本地计数。
      // 「读不到池子」不是「这家渠道没有账号」，不能把它显示成 0。
      console.warn(
        '[ChannelPack] 读取渠道账号计数失败：',
        error instanceof Error ? error.message : String(error),
      )
      return {}
    }
  })

  registerMainHandler(IpcChannels.CHANNELS_RPC, async (_, method: string, payload: unknown) => {
    try {
      return await accountChannelManager.rpc(method, payload)
    } catch (error) {
      return {
        ok: false,
        error: { code: 'host_error', message: error instanceof Error ? error.message : '渠道调用失败' },
      }
    }
  })

  // 豆包工作「扫码登录」：桌面端才有 BrowserWindow。先在后台打开官方网页，
  // 由官方 JS 生成二维码；界面展示二维码或显示同一窗口让用户走短信分支。
  // Cookie 始终留在主进程，最后只把拼好的 Cookie 交给渠道包既有的
  // `doubao.addAccount` RPC —— 校验、uid 推导、落盘和去重都复用那一处。
  registerMainHandler(IpcChannels.DOUBAO_BROWSER_LOGIN_START, async () => {
    try {
      return { ok: true, jobId: startDoubaoBrowserLogin() }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.name === 'DesktopOnlyError' ? 'desktop-only' : 'login_failed',
          message: error instanceof Error ? error.message : '当前宿主不支持网页扫码登录',
        },
      }
    }
  })

  registerMainHandler(IpcChannels.DOUBAO_BROWSER_LOGIN_REVEAL, async (_, jobId: string) => {
    try {
      revealDoubaoBrowserLogin(jobId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'login_failed', message: error instanceof Error ? error.message : '无法打开登录窗口' },
      }
    }
  })

  registerMainHandler(IpcChannels.DOUBAO_BROWSER_LOGIN_CANCEL, async (_, jobId: string) => {
    try {
      cancelDoubaoBrowserLogin(jobId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'login_failed', message: error instanceof Error ? error.message : '取消登录失败' },
      }
    }
  })

  registerMainHandler(IpcChannels.DOUBAO_BROWSER_LOGIN_FINISH, async (_, jobId: string, nickname?: string) => {
    let login
    try {
      login = await finishDoubaoBrowserLogin(jobId)
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.message.includes('取消') ? 'cancelled' : 'login_failed',
          message: error instanceof Error ? error.message : '豆包登录失败',
        },
      }
    }
    const payload = {
      cookie: login.cookieHeader,
      ...(typeof nickname === 'string' && nickname.trim() !== '' ? { nickname: nickname.trim() } : {}),
    }
    const desktop = isHostBound() ? getHost().desktop : undefined
    // shell 模式下 HTTP 不把 Cookie 发回页面：由桌面宿主直接把凭据交给渠道包，
    // 页面只收到最终的 ok/error。旧桌面模式没有这项能力，继续走 IPC 内调用。
    if (desktop?.saveBrowserLoginCredential !== undefined) {
      return await desktop.saveBrowserLoginCredential('doubao', payload)
    }
    return accountChannelManager.rpc('doubao.addAccount', payload)
  })

  // MiMo（小米）「浏览器登录」：打开官方 Web Studio 的小米账号登录页，
  // 由官方 JS 生成二维码并处理短信/密码分支。Cookie 只留在主进程，
  // 最后交给渠道包新增的 `mimo.addAccount` 校验并落盘。
  registerMainHandler(IpcChannels.MIMO_BROWSER_LOGIN_START, async () => {
    try {
      return { ok: true, jobId: startMimoBrowserLogin() }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.name === 'DesktopOnlyError' ? 'desktop-only' : 'login_failed',
          message: error instanceof Error ? error.message : '当前宿主不支持 MiMo 网页登录',
        },
      }
    }
  })

  registerMainHandler(IpcChannels.MIMO_BROWSER_LOGIN_REVEAL, async (_, jobId: string) => {
    try {
      revealMimoBrowserLogin(jobId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'login_failed', message: error instanceof Error ? error.message : '无法打开登录窗口' },
      }
    }
  })

  registerMainHandler(IpcChannels.MIMO_BROWSER_LOGIN_CANCEL, async (_, jobId: string) => {
    try {
      cancelMimoBrowserLogin(jobId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'login_failed', message: error instanceof Error ? error.message : '取消登录失败' },
      }
    }
  })

  registerMainHandler(IpcChannels.MIMO_BROWSER_LOGIN_FINISH, async (_, jobId: string, nickname?: string) => {
    let login
    try {
      login = await finishMimoBrowserLogin(jobId)
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.message.includes('取消') ? 'cancelled' : 'login_failed',
          message: error instanceof Error ? error.message : 'MiMo 登录失败',
        },
      }
    }
    const payload = {
      credential: JSON.stringify(login.credential),
      ...(typeof nickname === 'string' && nickname.trim() !== '' ? { nickname: nickname.trim() } : {}),
    }
    const desktop = isHostBound() ? getHost().desktop : undefined
    if (desktop?.saveBrowserLoginCredential !== undefined) {
      return await desktop.saveBrowserLoginCredential('mimo', payload)
    }
    return accountChannelManager.rpc('mimo.addAccount', payload)
  })

  registerMainHandler(IpcChannels.MIMO_BROWSER_LOGIN_REAUTHORIZE, async (_, jobId: string, accountId: string) => {
    if (typeof accountId !== 'string' || accountId.length === 0) {
      return { ok: false, error: { code: 'bad-request', message: 'accountId 必填' } }
    }
    let login
    try {
      login = await finishMimoBrowserLogin(jobId)
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.message.includes('取消') ? 'cancelled' : 'login_failed',
          message: error instanceof Error ? error.message : 'MiMo 登录失败',
        },
      }
    }
    const payload = {
      credential: JSON.stringify(login.credential),
      reauthorizeAccountId: accountId,
    }
    const desktop = isHostBound() ? getHost().desktop : undefined
    if (desktop?.saveBrowserLoginCredential !== undefined) {
      return await desktop.saveBrowserLoginCredential('mimo', payload)
    }
    // 重新授权保留原账号：只改该账号引用的凭据，不新建、不删除。
    return accountChannelManager.rpc('mimo.reauthorize', payload)
  })

  // PhanthyCode「浏览器登录」：PKCE 授权码由隔离登录窗口从官方成功页取回，
  // start 只开窗口并等取码，finish 把 code#state 直接交给渠道包 `login.submitCode`。
  // 授权码与 token 只留在主进程，绝不进进度事件。
  registerMainHandler(IpcChannels.PHANTHY_BROWSER_LOGIN_START, async (_, loginUrl: string, accountId: string) => {
    if (typeof loginUrl !== 'string' || loginUrl.length === 0 || typeof accountId !== 'string' || accountId.length === 0) {
      return { ok: false, error: { code: 'bad-request', message: 'loginUrl 与 accountId 必填' } }
    }
    try {
      return { ok: true, jobId: startPhanthyBrowserLogin({ loginUrl, accountId }) }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.name === 'DesktopOnlyError' ? 'desktop-only' : 'login_failed',
          message: error instanceof Error ? error.message : '当前宿主不支持 PhanthyCode 网页登录',
        },
      }
    }
  })

  registerMainHandler(IpcChannels.PHANTHY_BROWSER_LOGIN_REVEAL, async (_, jobId: string) => {
    try {
      revealPhanthyBrowserLogin(jobId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'login_failed', message: error instanceof Error ? error.message : '无法打开登录窗口' },
      }
    }
  })

  registerMainHandler(IpcChannels.PHANTHY_BROWSER_LOGIN_CANCEL, async (_, jobId: string) => {
    try {
      cancelPhanthyBrowserLogin(jobId)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'login_failed', message: error instanceof Error ? error.message : '取消登录失败' },
      }
    }
  })

  registerMainHandler(IpcChannels.PHANTHY_BROWSER_LOGIN_FINISH, async (_, jobId: string, reauthorizeAccountId?: string) => {
    let login
    try {
      login = await finishPhanthyBrowserLogin(jobId)
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof Error && error.message.includes('取消') ? 'cancelled' : 'login_failed',
          message: error instanceof Error ? error.message : 'PhanthyCode 登录失败',
        },
      }
    }
    const payload = {
      accountId: login.accountId,
      code: login.oauthCode,
      ...(typeof reauthorizeAccountId === 'string' && reauthorizeAccountId.trim() !== ''
        ? { reauthorizeAccountId: reauthorizeAccountId.trim() }
        : {}),
    }
    const desktop = isHostBound() ? getHost().desktop : undefined
    if (desktop?.saveBrowserLoginCredential !== undefined) {
      return await desktop.saveBrowserLoginCredential('phanthy', payload)
    }
    // 无桌面能力（无头 daemon）：授权码本就不该出现在这里，由 start 的 desktop-only 挡住。
    return accountChannelManager.rpc('login.submitCode', payload)
  })

  registerMainHandler(IpcChannels.CHANNELS_CREDITS, async (_, id: string) => {
    try {
      return await accountChannelManager.credits(id)
    } catch (error) {
      return {
        reported: 0,
        accounts: [],
        error: error instanceof Error ? error.message : '积分查询失败',
      }
    }
  })

  // 一次刷新问完所有已连接渠道：远程 UI 上这是 1 笔管理面请求而不是 13 笔。
  registerMainHandler(IpcChannels.CHANNELS_CREDITS_ALL, async (_, ids: unknown) => {
    if (!Array.isArray(ids)) return {}
    try {
      return await accountChannelManager.creditsAll(
        ids.filter((id): id is string => typeof id === 'string'),
      )
    } catch (error) {
      console.warn(
        '[ChannelPack] 批量读取渠道积分失败：',
        error instanceof Error ? error.message : String(error),
      )
      return {}
    }
  })

  registerMainHandler(IpcChannels.CHANNELS_SET_ENABLED, async (_, id: string, enabled: boolean) => {
    return accountChannelManager.setEnabled(id, enabled)
  })

  registerMainHandler(IpcChannels.CHANNELS_REMOVE, async (_, id: string) => {
    try {
      return await accountChannelManager.remove(id)
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : 'remove_failed' }
    }
  })

  registerMainHandler(IpcChannels.CHANNELS_AUTO_CHECKIN, async (_, enabled?: unknown) => {
    try {
      // 不传参 = 读当前状态，传布尔 = 改写开关（与渠道包 `usage.autoCheckin` 同口径）。
      return typeof enabled === 'boolean'
        ? await accountChannelManager.setAutoCheckin(enabled)
        : await accountChannelManager.autoCheckin()
    } catch (error) {
      return {
        success: false,
        reason: error instanceof Error ? error.message : 'auto_checkin_failed',
      }
    }
  })

  registerMainHandler(IpcChannels.CHANNELS_MODELS, async (_, id: string) => {
    try {
      return await accountChannelManager.modelsFor(id)
    } catch (error) {
      return {
        success: false,
        models: [],
        reason: error instanceof Error ? error.message : 'models_unavailable',
      }
    }
  })

  registerMainHandler(IpcChannels.CHANNELS_REFRESH_MODELS, async (_, id: string) => {
    try {
      const result = await accountChannelManager.refreshModels(id)
      // 在线刷新目录会增删模型：池成员变了，路由的对外窗口也可能变。
      syncCodexCatalogs()
      return result
    } catch (error) {
      return {
        success: false,
        reason: error instanceof Error ? error.message : 'refresh_failed',
      }
    }
  })

  registerMainHandler(
    IpcChannels.CHANNELS_SET_MODEL_DISABLED,
    async (_, id: string, modelId: string, disabled: boolean) => {
      try {
        const result = await accountChannelManager.setModelDisabled(id, modelId, disabled)
        // 模型启停改的是池成员：这条路由的对外窗口可能跟着变，catalog 要跟上。
        syncCodexCatalogs()
        return result
      } catch (error) {
        return {
          success: false,
          models: [],
          reason: error instanceof Error ? error.message : 'model_update_failed',
        }
      }
    },
  )

  registerMainHandler(
    IpcChannels.CHANNELS_CLEAR_DEAD_MODELS,
    async (_, id: string, modelId?: string) => {
      try {
        return await accountChannelManager.clearDeadModels(id, modelId)
      } catch (error) {
        return {
          success: false,
          models: [],
          reason: error instanceof Error ? error.message : 'model_update_failed',
        }
      }
    },
  )

  // 账号/模型在 Worker 内变化后，把「已变化」广播给所有窗口，让卡片自行刷新。
  accountChannelManager.setChangeListener(() => {
    getHost().push(IpcChannels.CHANNELS_CHANGED)
  })

  // 后台起 Worker：启动失败不能挡住窗口加载，具体原因由卡片页显示。
  void accountChannelManager.initialize().catch(error => {
    console.error('[ChannelPack] 渠道运行时启动失败：', error)
  })

  registerMainHandler(IpcChannels.ACCOUNTS_GET_ALL, async (): Promise<Account[]> => {
    // 渲染层拿不到解密后的凭据：转发时用的密钥只在主进程内部解密取用
    // （`proxy/forwarder.ts` 的 `buildHeaders`），界面要显示只能显示掩码。
    // 这条通道原先带 `includeCredentials` 参数，任何能叫 IPC 的脚本一句
    // `accounts:get-all(true)` 就把全部上游 Key / refreshToken / cookie 端走。
    return AccountManager.getAll(false)
  })

  registerMainHandler(IpcChannels.ACCOUNTS_GET_BY_ID, async (_, id: string, includeCredentials?: boolean): Promise<Account | null> => {
    // 这一条仍然把明文凭据交给渲染进程，因为账号编辑框要预填已存的 Key
    // （`pages/Providers.tsx:681,707` 两处都传 true）。彻底闭掉它要先改编辑框语义
    // （显示掩码 + 「留空表示不修改」），那是界面改动 + 实机核对，不能在这批里盲改。
    // 已经收紧的是：`accounts:get-all` 不再返回凭据，且渲染层没有了通用 `invoke`，
    // 主进程每个通道都要过 `senderFrame` 来源校验。
    return storeManager.getAccountById(id, includeCredentials) || null
  })

  registerMainHandler(IpcChannels.ACCOUNTS_GET_BY_PROVIDER, async (_, providerId: string): Promise<Account[]> => {
    return storeManager.getAccountsByProviderId(providerId)
  })

  registerMainHandler(IpcChannels.ACCOUNTS_ADD, async (_, data: {
    providerId: string
    name: string
    email?: string
    credentials: Record<string, string>
    dailyLimit?: number
    /** 用户声明的额度窗口（第五层）；`AccountManager.create` 归一后落盘。 */
    declaredQuota?: DeclaredQuotaLimit[]
  }): Promise<Account> => {
    return AccountManager.create(data)
  })

  registerMainHandler(IpcChannels.ACCOUNTS_UPDATE, async (_, id: string, updates: Partial<Account>): Promise<Account | null> => {
    return AccountManager.update(id, updates)
  })

  registerMainHandler(IpcChannels.ACCOUNTS_DELETE, async (_, id: string): Promise<boolean> => {
    return AccountManager.delete(id)
  })

  registerMainHandler(IpcChannels.ACCOUNTS_VALIDATE, async (_, accountId: string): Promise<boolean> => {
    const result = await AccountManager.validate(accountId)
    return result.valid
  })

  registerMainHandler(IpcChannels.ACCOUNTS_VALIDATE_TOKEN, async (_, providerId: string, credentials: Record<string, string>) => {
    let provider = ProviderManager.getById(providerId)
    
    // If provider not in store, check builtin providers
    if (!provider) {
      const builtinConfig = getBuiltinProvider(providerId)
      if (builtinConfig) {
        provider = {
          id: builtinConfig.id,
          name: builtinConfig.name,
          type: 'builtin',
          authType: builtinConfig.authType,
          apiEndpoint: builtinConfig.apiEndpoint,
          headers: builtinConfig.headers,
          enabled: true,
          description: builtinConfig.description,
          supportedModels: builtinConfig.supportedModels || [],
          modelMappings: builtinConfig.modelMappings || {},
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
      }
    }
    
    if (!provider) {
      return { valid: false, error: 'Provider not found' }
    }
    
    const tempAccount: Account = {
      id: 'temp',
      providerId,
      name: 'temp',
      credentials,
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    
    return ProviderChecker.checkAccountToken(provider, tempAccount)
  })

  registerMainHandler(IpcChannels.OAUTH_START_LOGIN, async (_, providerId: string, providerType: ProviderVendor): Promise<OAuthResult> => {
    console.log('Starting OAuth login:', providerId, providerType)
    return await oauthManager.startLogin({
      providerId,
      providerType: providerType as ProviderType,
    })
  })

  registerMainHandler(IpcChannels.OAUTH_CANCEL_LOGIN, async (): Promise<void> => {
    console.log('Cancel OAuth login')
    await oauthManager.cancelLogin()
  })

  registerMainHandler(IpcChannels.OAUTH_LOGIN_WITH_TOKEN, async (_, data: { providerId: string, providerType: ProviderVendor, token: string }): Promise<OAuthResult> => {
    return await oauthManager.loginWithToken(data.providerId, data.providerType as ProviderType, data.token)
  })

  registerMainHandler(IpcChannels.OAUTH_VALIDATE_TOKEN, async (_, data: { providerId: string, providerType: ProviderVendor, credentials: Record<string, string> }) => {
    return await oauthManager.validateToken(data.providerId, data.providerType as ProviderType, data.credentials)
  })

  registerMainHandler(IpcChannels.OAUTH_REFRESH_TOKEN, async (_, data: { providerId: string, providerType: ProviderVendor, credentials: Record<string, string> }) => {
    return await oauthManager.refreshToken(data.providerId, data.providerType as ProviderType, data.credentials)
  })

  registerMainHandler(IpcChannels.OAUTH_GET_STATUS, async (): Promise<string> => {
    return oauthManager.getStatus()
  })

  registerMainHandler(IpcChannels.LOGS_GET, async (_, filter?: {
    level?: LogLevel | 'all'
    keyword?: string
    startTime?: number
    endTime?: number
    limit?: number
    offset?: number
  }): Promise<LogEntry[]> => {
    return storeManager.getLogs(filter)
  })

  registerMainHandler(IpcChannels.LOGS_GET_STATS, async () => {
    return storeManager.getLogStats()
  })

  registerMainHandler(IpcChannels.LOGS_GET_TREND, async (_, days?: number) => {
    return storeManager.getLogTrend(days)
  })

  registerMainHandler(IpcChannels.LOGS_GET_ACCOUNT_TREND, async (_, accountId: string, days?: number) => {
    return storeManager.getAccountLogTrend(accountId, days)
  })

  registerMainHandler(IpcChannels.LOGS_CLEAR, async (): Promise<void> => {
    storeManager.clearLogs()
  })

  registerMainHandler(IpcChannels.LOGS_EXPORT, async (_, format?: 'json' | 'txt'): Promise<string> => {
    return storeManager.exportLogs(format)
  })

  registerMainHandler(IpcChannels.LOGS_GET_BY_ID, async (_, id: string): Promise<LogEntry | undefined> => {
    return storeManager.getLogById(id)
  })

  // ==================== Request Logs Handlers ====================

  registerMainHandler(IpcChannels.REQUEST_LOGS_GET, async (_, filter?: {
    status?: 'success' | 'error'
    providerId?: string
    limit?: number
  }) => {
    return storeManager.getRequestLogs(filter?.limit, filter)
  })

  registerMainHandler(IpcChannels.REQUEST_LOGS_GET_BY_ID, async (_, id: string) => {
    return storeManager.getRequestLogById(id)
  })

  registerMainHandler(IpcChannels.REQUEST_LOGS_GET_STATS, async () => {
    return storeManager.getRequestLogStats()
  })

  registerMainHandler(IpcChannels.REQUEST_LOGS_CLEAR, async (): Promise<void> => {
    storeManager.clearRequestLogs()
  })

  registerMainHandler(IpcChannels.REQUEST_LOGS_BUNDLE, async (_, key: string) => {
    return buildRequestDiagnosticBundle(String(key))
  })

  registerMainHandler(IpcChannels.REQUEST_LOGS_BUNDLE_SAVE, async (_, key: string) => {
    const bundle = buildRequestDiagnosticBundle(String(key))
    const target = await requireSystem('save-diagnostic-bundle').pickSavePath(
      `modelport-diagnostic-${String(key).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`,
    )
    if (target === null) return { saved: false }
    writeFileSync(target, JSON.stringify(bundle, null, 2), 'utf-8')
    return { saved: true, path: target }
  })

  // ==================== Statistics Handlers ====================

  registerMainHandler(IpcChannels.STATISTICS_GET, async () => {
    return storeManager.getStatistics()
  })

  registerMainHandler(IpcChannels.STATISTICS_GET_TODAY, async () => {
    return storeManager.getTodayStatistics()
  })

  registerMainHandler(IpcChannels.STATISTICS_GET_TOKEN_USAGE, async () => {
    return storeManager.getTodayTokenUsage()
  })

  /**
   * Requests per client, per day.
   *
   * The request log keeps a bounded window, so a client-attribution ledger is
   * the only way to answer "which client sent what, on which day" once the
   * rows are gone. Read-only; it changes nothing.
   */
  registerMainHandler(IpcChannels.STATISTICS_GET_CLIENT_USAGE, async () => {
    return storeManager.getClientUsageByDay()
  })

  registerMainHandler(IpcChannels.STATISTICS_GET_TOKEN_USAGE_HISTORY, async (_event, days?: number) => {
    return storeManager.getTokenUsageHistory(days)
  })

  // The whole retained day map, so the renderer can re-bucket it for any period
  // the user picks without another round trip.
  registerMainHandler(IpcChannels.STATISTICS_GET_TOKEN_USAGE_DAYS, async () => {
    return storeManager.getTokenUsageDays()
  })

  // 只读诊断环：进程内最近 128 次续轮丢锚的现场。不参与任何判决，重启即清空。
  registerMainHandler(IpcChannels.DIAGNOSTICS_GET_COLD_RESUME_TRACE, async () => {
    return coldResumeTrace.snapshot()
  })

  // ==================== 桌面专属通道 ====================
  // 下面这些需要窗口、托盘、安装器或系统链接处理器。无桌面宿主上 `requireDesktop`
  // 抛 `desktop-only`，界面拿到的是「这台主机没有这个能力」，而不是一个什么都不做的按钮。
  registerMainHandler(IpcChannels.APP_GET_VERSION, async (): Promise<string> => {
    return getHost().getVersion()
  })

  registerMainHandler(IpcChannels.APP_CHECK_UPDATE, async () => {
    const desktop = requireDesktop('check-for-updates')
    try {
      await desktop.checkForUpdates()
      return desktop.getUpdateStatus()
    } catch (error) {
      console.error('[App] Check update error:', error)
      return {
        ...(desktop.getUpdateStatus() as Record<string, unknown>),
        checking: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })

  registerMainHandler(IpcChannels.APP_DOWNLOAD_UPDATE, async (): Promise<void> => {
    await requireDesktop('download-update').downloadUpdate()
  })

  registerMainHandler(IpcChannels.APP_INSTALL_UPDATE, async (): Promise<void> => {
    requireDesktop('install-update').quitAndInstall()
  })

  registerMainHandler(IpcChannels.APP_GET_UPDATE_STATUS, async () => {
    return requireDesktop('get-update-status').getUpdateStatus()
  })

  // Docker 网关在线更新：与上面那组桌面安装器相反，这组在 headless 宿主上才有意义
  // （容器里挂 docker.sock 的形态）。不加 requireDesktop；RPC 桥按注册表自动暴露，
  // 它们不在 NOT_EXPOSED 里——替换的是容器镜像，不是控制台自身的安装。
  registerMainHandler(IpcChannels.GATEWAY_CHECK_UPDATE, async () => {
    return checkDockerUpdate()
  })

  registerMainHandler(IpcChannels.GATEWAY_APPLY_UPDATE, async (_, version?: string) => {
    return applyDockerUpdate(typeof version === 'string' ? version : undefined)
  })

  registerMainHandler(IpcChannels.GATEWAY_UPDATE_STATUS, async () => {
    return getDockerUpdateStatus()
  })

  registerMainHandler(IpcChannels.APP_MINIMIZE, async (): Promise<void> => {
    requireDesktop('minimize').window('minimize')
  })

  registerMainHandler(IpcChannels.APP_MAXIMIZE, async (): Promise<void> => {
    requireDesktop('maximize').window('maximize')
  })

  registerMainHandler(IpcChannels.APP_CLOSE, async (): Promise<void> => {
    // 「最小化到托盘」还是「真的退出」仍由配置决定；宿主只负责执行那一步。
    const config = storeManager.getConfig()
    requireDesktop('close-window').window(config.minimizeToTray ? 'hide' : 'close')
  })

  registerMainHandler(IpcChannels.APP_SHOW_WINDOW, async (): Promise<void> => {
    requireDesktop('show-window').window('show')
  })

  registerMainHandler(IpcChannels.APP_HIDE_WINDOW, async (): Promise<void> => {
    requireDesktop('hide-window').window('hide')
  })

  registerMainHandler(IpcChannels.APP_SET_TITLE_BAR_THEME, async (_, theme: 'dark' | 'light'): Promise<void> => {
    if (theme !== 'dark' && theme !== 'light') return
    requireDesktop('title-bar-theme').window('title-bar-theme', theme)
  })

  registerMainHandler(IpcChannels.APP_OPEN_EXTERNAL, async (_, url: string): Promise<{ opened: boolean; url: string }> => {
    // `shell.openExternal` 把 URL 交给系统默认处理器：`file://` 会开本地文件、`smb://`
    // 会把 NetBIOS 凭据往外送、`ms-msdt:` / `search-ms:` 有已知的协议处理器滥用。
    // 界面里的外链只有 http(s)，所以其它协议一律拒绝并留痕。
    let protocol: string
    try {
      protocol = new URL(url).protocol
    } catch {
      console.warn(`[IPC] Rejected malformed openExternal URL: ${url}`)
      throw new Error('Invalid URL')
    }
    if (protocol !== 'http:' && protocol !== 'https:') {
      console.warn(`[IPC] Rejected openExternal for protocol ${protocol}`)
      throw new Error(`Refused to open a ${protocol} URL`)
    }
    // 系统链接处理器在窗口 Electron 宿主（本地网关）上存在 `system`，桌面宿主上
    // 还有 `desktop`（同时实现 SystemCapabilities）。无头 daemon 两者都没有。
    const system = getHost().system ?? getHost().desktop
    if (!system) {
      // 浏览器客户端自己开链接；无头宿主不能假装它已经打开了。
      return { opened: false, url }
    }
    try {
      await system.openWithSystemHandler(url)
      return { opened: true, url }
    } catch (error) {
      console.error('[APP_OPEN_EXTERNAL] Error:', error)
      throw error
    }
  })

  // ==================== Management API Handlers ====================

  registerMainHandler(IpcChannels.MANAGEMENT_API_GET_CONFIG, async (): Promise<ManagementApiConfig> => {
    const config = ConfigManager.get()
    return config.managementApi
  })

  registerMainHandler(IpcChannels.MANAGEMENT_API_UPDATE_CONFIG, async (_, updates: Partial<ManagementApiConfig>): Promise<ManagementApiConfig> => {
    const config = ConfigManager.get()
    const currentManagementConfig = config.managementApi
    const newManagementConfig = { ...currentManagementConfig, ...updates }
    
    ConfigManager.update({ managementApi: newManagementConfig })
    
    return newManagementConfig
  })

  registerMainHandler(IpcChannels.MANAGEMENT_API_GENERATE_SECRET, async (): Promise<string> => {
    const newSecret = generateManagementSecret()
    
    const config = ConfigManager.get()
    const newManagementConfig = { ...config.managementApi, managementApiSecret: newSecret }
    ConfigManager.update({ managementApi: newManagementConfig })
    
    return newSecret
  })

  // ==================== Context Management Handlers ====================

  registerMainHandler(IpcChannels.CONTEXT_MANAGEMENT_GET_CONFIG, async () => {
    const config = ConfigManager.get()
    // 缺省值只有一处权威（`store/types.ts`）。这里以前抄了一份，而且抄错了：
    // 那份写 `enabled: true`，出厂默认是 `false` —— 兜底一旦生效就等于面板报一个和运行态相反的开关。
    return config.contextManagement || DEFAULT_CONTEXT_MANAGEMENT_CONFIG
  })

  registerMainHandler(IpcChannels.CONTEXT_MANAGEMENT_UPDATE_CONFIG, async (_, updates: Partial<any>) => {
    const config = ConfigManager.get()
    const currentContextConfig = config.contextManagement || DEFAULT_CONTEXT_MANAGEMENT_CONFIG
    const newContextConfig = {
      ...currentContextConfig,
      ...updates,
      strategies: {
        ...currentContextConfig.strategies,
        ...(updates.strategies || {}),
      },
    }
    
    ConfigManager.update({ contextManagement: newContextConfig })
    
    return newContextConfig
  })

  // 模型清单定时刷新：状态只读 + 手动触发。配置变更走 `config:update` 的
  // `modelListRefresh` 字段（CONFIG_UPDATE handler 会重新 `configureModelListRefresh`）。
  registerMainHandler(IpcChannels.MODEL_REFRESH_GET_STATUS, async () => {
    return {
      config: storeManager.getConfig().modelListRefresh ?? null,
      tasks: schedulerStatus(),
    }
  })
  registerMainHandler(IpcChannels.MODEL_REFRESH_TRIGGER_NOW, async () => {
    const refresh = storeManager.getConfig().modelListRefresh
    if (!refresh || !refresh.enabled) return { ok: false, reason: 'disabled' }
    await triggerModelListRefreshNow()
    return { ok: true, tasks: schedulerStatus() }
  })

  // 渠道账号健康探测：手动探一轮（启用渠道的启用账号逐个串行 account.test，不查额度）。
  // 开关关着时调度任务没注册，triggerNow 是空操作，这里如实回报 disabled。
  registerMainHandler(IpcChannels.CHANNEL_HEALTH_TRIGGER_NOW, async () => {
    const health = storeManager.getConfig().channelAccountHealth
    if (!health || !health.enabled) return { ok: false, reason: 'disabled' }
    await triggerChannelAccountHealthNow()
    return { ok: true }
  })

  // 供应商卡片上的额度行（只读、零轮询）：进页一次调用画完整张表。
  // 渠道读 `usage.badge` 的宿主 TTL 缓存（缓存冷才逐账号顺序打上游，10 分钟 TTL），
  // 聚合只读 store 里的上次手点快照，绝不重发 GET —— 「一次点击 = 每个 key 一次 GET」。
  // 无额度概念的主体（内置 / 自定义 Key）不进返回表：卡片不显示这一行，而不是编 0。
  registerMainHandler(IpcChannels.PROVIDERS_CREDIT_SUMMARY, async () => {
    const channelCredits: Record<string, ChannelCredits> = {}
    const freeQuotaByChannel: Record<string, boolean> = {}
    try {
      const views = await accountChannelManager.list()
      await Promise.all(views.map(async view => {
        try {
          // `usage.badge` 在渠道包内有 10 分钟 TTL 缓存；行形状与 `credits.balances`
          // 一致，直接复用同一折叠函数（单位不折算、百分比取最小、积分/token 分桶）。
          const badge = await accountChannelManager.rpc('usage.badge', { provider: view.id })
          if (!badge.ok) throw new Error(badge.error?.message ?? 'usage.badge 调用失败')
          const value = badge.value as { accounts?: unknown; status?: unknown; note?: unknown }
          channelCredits[view.id] = summarizeChannelCredits(
            Array.isArray(value?.accounts) ? value.accounts as CreditsBalanceRow[] : [],
            value,
          )
        } catch (error) {
          // 单家失败收敛成该渠道的 error 行，不把一家的异常升级成整组失败。
          channelCredits[view.id] = {
            reported: 0,
            accounts: [],
            error: error instanceof Error ? error.message : '积分查询失败',
          }
        }
        // 免费徽章：渠道免费模型（只读模型目录缓存，零上游请求）× 启用账号的
        // 活跃限流表；缓存冷时 freeModelIds 为空，按「无已知免费模型」处理，不猜。
        const freeModels = accountChannelManager.freeModelIds(view.id)
        if (freeModels.length > 0) {
          const verdict = channelFreeQuotaOf(view.id, freeModels, view.accounts.list)
          if (verdict === true) freeQuotaByChannel[view.id] = true
        }
      }))
    } catch {
      // 整个 worker 读不到：渠道行缺席（各卡片显示「未查询」），聚合行照常返回。
    }
    try {
      return { lines: assembleProviderCreditLines({ channelCredits, freeQuotaByChannel }) }
    } catch (error) {
      console.error('[IPC] providers:creditSummary handler error:', error)
      return { lines: {} }
    }
  })

  oauthManager.on('progress', (event) => {
    getHost().push(IpcChannels.OAUTH_PROGRESS, event)
  })
}

export function getProxyStatus(): ProxyStatus {
  const isRunning = proxyServer.isRunning()
  const port = proxyStatusManager.getPort()
  const host = isRunning
    ? proxyStatusManager.getHost()
    : storeManager.getConfig().proxyHost || proxyStatusManager.getHost()
  return {
    isRunning,
    port,
    host,
    uptime: proxyStatusManager.getRunningStatus().uptime,
    connections: proxyStatusManager.getStatistics().activeConnections,
  }
}

/**
 * 存储初始化失败时唯一的补救入口：重新尝试解密并打开 store。
 * 它与正常路径的 `app:getVersion` / `app:close` 不重复注册 —— 那两个 handler
 * 现在无论存储是否可用都会由主流程注册，二次注册会让 ipcMain.handle 直接抛错。
 */
function registerStoreRetryHandler(mainWindow: RendererSink | null): void {
  registerMainHandler(IpcChannels.STORE_RETRY_INIT, async (): Promise<{ success: boolean; error?: string }> => {
    try {
      await storeManager.initialize()
      if (!storeManager.hasInitializationError()) {
        getHost().push(IpcChannels.STORE_INIT_ERROR, { message: null })
        return { success: true }
      }
      return { 
        success: false, 
        error: storeManager.getInitializationError()?.message || 'Unknown error' 
      }
    } catch (error) {
      return { 
        success: false, 
        error: error instanceof Error ? error.message : 'Failed to initialize storage' 
      }
    }
  })
}
