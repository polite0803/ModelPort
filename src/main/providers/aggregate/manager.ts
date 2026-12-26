/**
 * Aggregate provider manager.
 *
 * The catalogue ships as data (see `registry.ts`); a provider record is only
 * created once the user saves a key or a key-less endpoint, keeping the
 * provider list free of 70+ unusable rows. Aggregate records are `type:
 * 'aggregate'`, which startup leaves untouched (it only repairs builtins) and
 * which the parameter policy passes through unchanged.
 */

import axios from 'axios'
import {
  AGGREGATE_REGISTRY,
  getAggregateEntry,
  aggregateAuthHeader,
  aggregateChatPath,
  aggregateModelName,
} from './registry'
import { readModelList } from '../modelListReaders'
import { MODELS_DEV_URL, listModelsDevModels, planSyncModelIds } from '../../../shared/modelsDev'
import { fetchArkAgentPlanModels, volcengineAccessKeyFromEnv } from './volcenginePlanCatalog'
import { aggregateCostOf } from '../../../shared/aggregateCost.ts'
import { getAggregateQuota } from '../../../shared/aggregateQuota.ts'
import { ensureOpencodeUserAgent, opencodeAffinityHeaders } from '../../proxy/utils/opencodeAffinity'
import { getHost, isHostBound } from '../../runtime/host'
import AccountManager from '../../store/accounts'
import { storeManager } from '../../store/store'
import type { Account, Provider } from '../../store/types'
import type { FetchedModel, ModelsFetchReader } from '../../../shared/types'
import type {
  AggregateDetail,
  AggregateEntry,
  AggregateEntryState,
  AggregateKeyInfo,
  AggregateListResult,
  AggregateModelEstimateUsage,
  AggregateModelInfo,
  AggregateModelParams,
  AggregateModelTestResult,
  AggregateMutationResult,
  AggregateOperationResult,
  AggregateQuotaUsage,
  AggregateSaveInput,
} from '../../../shared/aggregate'
import {
  aggregatePathVarNames,
  mergeAggregateModelIds,
  normalizeAggregateKeys,
  normalizeAggregateModelParams,
} from '../../../shared/aggregate'
import { resolveAggregateEndpoint, aggregateEndpointMissingMessage } from './endpoint'
import { classifyNetworkError, withTransientNetworkRetry } from './networkErrors'
import type { AggregateQuotaProbe } from '../../../shared/aggregate'
import type {
  AggregateCreditKeyRow,
  AggregateCreditQueryFailure,
  AggregateCreditQueryResult,
  AggregateCreditReading,
} from '../../../shared/aggregateCredit'
import { CREDIT_QUERY_KEY_CAP } from '../../../shared/aggregateCredit'
import { exhaustionSummaries, liveExhaustions } from '../../../shared/aggregateQuotaExhaustion.ts'
import type { DeclaredQuotaLimit } from '../../../shared/declaredQuota.ts'
import { buildCreditSnapshot, creditUnitOfReader, parseQuotaProbe } from './quotaProbe'
import {
  AMD_TOKENFACTORY_ENTRY_ID,
  amdDailyModelId,
  normalizeAmdTokenFactoryDaily,
  parseAmdUsagePayload,
  planAmdDailyActivation,
  shanghaiDayKey,
  type AmdDailyActivationOutcome,
  type AmdDailyActivationRow,
  type AmdDailyActivationRunResult,
  type AmdDailyActivationSetResult,
  type AmdTokenFactoryDailyConfig,
  type AmdUsageKeyRow,
  type AmdUsageQueryFailure,
  type AmdUsageQueryResult,
  type AmdUsageReading,
} from '../../../shared/amdTokenFactory'

const PROBE_TIMEOUT_MS = 20000
/** 单模型测试是一次真实补全，给推理型模型留出余量。 */
const MODEL_TEST_TIMEOUT_MS = 30000

/** Key 的展示掩码：首 5 位 + 尾 4 位，短 Key 只留前 2 位。 */
function maskKey(key: string): string {
  if (!key) return ''
  if (key.length <= 10) return `${key.slice(0, 2)}••••`
  return `${key.slice(0, 5)}••••${key.slice(-4)}`
}

/** 用户可能粘贴带 `<entry>/` 前缀的显示名，统一还原成上游模型 id。 */
function normalizeModelId(entryId: string, modelId: string): string {
  const raw = (modelId ?? '').trim()
  const prefix = `${entryId}/`
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
}

/** 上游错误体的可读摘要；没有就返回空串，避免拼出 "HTTP 400undefined"。 */
function errorMessageOf(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const error = (data as { error?: unknown }).error
  if (typeof error === 'string') return ` - ${error}`
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message) return ` - ${message}`
  }
  const message = (data as { message?: unknown }).message
  return typeof message === 'string' && message ? ` - ${message}` : ''
}

/**
 * 把文本里出现过的密钥字面量换成掩码。
 * 失败详情（HTTP 正文摘要、axios 的报错句）都要进界面和日志，所以脱敏必须在
 * 它们被拼出来的这一刻做，而不是等调用方记得处理。
 */
function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  return secrets.reduce<string>(
    (acc, secret) => (secret && secret.length >= 4 ? acc.split(secret).join('••••') : acc),
    text
  )
}

/**
 * 目录里换过 host 的条目：记录里仍指向旧地址的，迁到当前目录地址。
 * 只在 baseUrl 精确等于旧目录地址时改写，用户自己改过地址的记录一律不动。
 */
const RETIRED_BASE_URLS: Record<string, string> = {
  'https://apihub.agnes-ai.com/v1': 'https://api.agnes-ai.cn/v1',
  // 天翼（2026-12-15 用户报「5 个模型测试全部失败」）：记录仍指旧文档示例地址
  // ai.ctaigw.cn，与在线推理服务组的 AppKey 不同套，chat 测试全 401
  // 「ApiKey不正确」。目录条目已钉 api-maas.teleai.com.cn，这里把旧地址迁移过去。
  'https://ai.ctaigw.cn/v1': 'https://api-maas.teleai.com.cn/v1',
}

function trimmed(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '')
}

function isUsableBaseUrl(baseUrl: string): boolean {
  if (!baseUrl) return false
  return /^https?:\/\//i.test(baseUrl)
}

class AggregateProviderManager {
  /** 每日首调检查的运行中守卫：调度与手动触发不并发，避免同一把 Key 同时读用量再各发一次。 */
  private amdDailyRunning = false

  list(): AggregateListResult {
    this.repairRetiredBaseUrls()
    const states: Record<string, AggregateEntryState> = {}
    const quotaUsage: Record<string, AggregateQuotaUsage> = {}
    for (const entry of AGGREGATE_REGISTRY) {
      states[entry.id] = this.getState(entry)
      const usage = this.usageOf(entry.id)
      if (usage) quotaUsage[entry.id] = usage
    }
    // 折叠一次整表（所有家共用同一个 `now`），只把条数与最近一条带过去：
    // 列表页不需要每条目录项都拖着整张记录表。
    const quotaExhaustions = exhaustionSummaries(storeManager.getAggregateQuotaExhaustions())
    return { entries: AGGREGATE_REGISTRY, states, quotaUsage, quotaExhaustions }
  }

  /**
   * 把仍指向已退役 host 的聚合记录迁到目录当前地址。幂等：迁过之后不再命中，
   * 所以页面每次打开都调用也不会反复写盘。
   */
  private repairRetiredBaseUrls(): void {
    for (const provider of storeManager.getProviders()) {
      if (provider.type !== 'aggregate') continue
      const next = RETIRED_BASE_URLS[trimmed(provider.apiEndpoint)]
      if (!next) continue
      storeManager.updateProvider(provider.id, { apiEndpoint: next, updatedAt: Date.now() })
    }
  }

  /**
   * 本应用账本里这一家的用量。聚合每家通常只有一把 Key，出现多把时取用量最高的那把，
   * 所以这个数字回答的是"至少有一把到了这个数"，不是所有 Key 的合计。
   */
  private usageOf(providerId: string): AggregateQuotaUsage | null {
    const accounts = AccountManager.getByProviderId(providerId, false)
    if (accounts.length === 0) return null

    try {
      const ledger = storeManager.getQuotaLedger()
      const snapshots = accounts.map(account => ledger.providerSnapshot(providerId, account.id))
      const highest = (key: keyof AggregateQuotaUsage): number =>
        snapshots.reduce((max, snapshot) => Math.max(max, snapshot[key]), 0)

      return {
        rpm: highest('rpm'),
        rpd: highest('rpd'),
        tpm: highest('tpm'),
        tpd: highest('tpd'),
        monthlyTokens: highest('monthlyTokens'),
      }
    } catch (error) {
      console.error('[Aggregate] quota usage unavailable:', error)
      return null
    }
  }

  /**
   * 逐模型「本应用账本实测」读数：只给有官方估算字段的模型，多把 Key 取最高值
   * （与 `usageOf` 同一口径：回答「至少一把 Key 到了这个数」）。账本异常时整块缺席，
   * 绝不影响面板其余部分。估算数字只留在生成产物里，这里只读真实计数。
   */
  private estimateUsageOf(providerId: string, state: AggregateEntryState): AggregateModelEstimateUsage[] | null {
    if (!state.hasApiKey) return null
    const models = getAggregateQuota(providerId)?.perModel?.filter(model => model.estimatedRequestsPer5h !== undefined)
    if (!models || models.length === 0) return null
    const accounts = AccountManager.getByProviderId(providerId, false)
    if (accounts.length === 0) return null

    try {
      const ledger = storeManager.getQuotaLedger()
      const now = Date.now()
      return models.map(model => {
        const readings = accounts.map(account => ({
          fiveHour: ledger.declaredWindow(providerId, account.id, 'fiveHour', now, model.modelId),
          month: ledger.declaredWindow(providerId, account.id, 'month', now, model.modelId),
        }))
        return {
          modelId: model.modelId,
          fiveHour: {
            requests: readings.reduce((max, reading) => Math.max(max, reading.fiveHour.requests), 0),
            tokens: readings.reduce((max, reading) => Math.max(max, reading.fiveHour.tokens), 0),
          },
          month: {
            requests: readings.reduce((max, reading) => Math.max(max, reading.month.requests), 0),
            tokens: readings.reduce((max, reading) => Math.max(max, reading.month.tokens), 0),
          },
        }
      })
    } catch (error) {
      console.error('[Aggregate] estimated usage unavailable:', error)
      return null
    }
  }

  getState(entry: AggregateEntry): AggregateEntryState {
    const provider = storeManager.getProviderById(entry.id)
    if (!provider || provider.type !== 'aggregate') {
      return {
        configured: false,
        enabled: false,
        hasApiKey: false,
        apiKeyCount: 0,
        baseUrl: entry.baseUrl,
        modelCount: entry.models.length,
      }
    }

    return {
      configured: true,
      enabled: provider.enabled,
      hasApiKey: entry.authKind === 'apiKey'
        ? AccountManager.getByProviderId(entry.id, true).some(a => Boolean(a.credentials.apiKey))
        : false,
      apiKeyCount: entry.authKind === 'apiKey'
        ? AccountManager.getByProviderId(entry.id, true).filter(a => Boolean(a.credentials.apiKey)).length
        : 0,
      baseUrl: provider.apiEndpoint,
      modelCount: provider.supportedModels?.length ?? 0,
      // 配置对话框的清单初值必须来自记录本身：用目录当初值的话，
      // 一次普通的"改 Key 保存"就会把在线同步来的模型再退回旧目录。
      modelIds: Object.values(provider.modelMappings ?? {}),
      ...(provider.modelParameters && Object.keys(provider.modelParameters).length > 0
        ? { modelParameters: { ...provider.modelParameters } }
        : {}),
    }
  }

  /**
   * Creates or updates the provider record for a catalogue entry and stores the
   * keys. Throws on invalid input; the IPC layer turns the message into a UI
   * failure rather than a half-written record.
   */
  save(input: AggregateSaveInput): Provider {
    const entry = getAggregateEntry(input.id)
    if (!entry) throw new Error('unknown_entry')
    if (entry.authKind === 'unsupported') throw new Error('unsupported_auth')

    const baseUrl = trimmed(input.baseUrl ?? entry.baseUrl)
    if (!baseUrl) throw new Error('missing_base_url')
    // 目录声明的 `{name}` 是**留给每个账号填**的（见 `endpoint.ts`）：模板原样落盘，
    // 请求时用该账号的凭据展开。除此之外的占位符一定是手改地址留下的残渣，直接拒，
    // 免得把带花括号的地址发出去换回一句 Invalid URL。
    const declaredVars = new Set((entry.pathVars ?? []).map(variable => variable.name))
    const unknownVars = aggregatePathVarNames(baseUrl).filter(name => !declaredVars.has(name))
    if (unknownVars.length > 0) throw new Error('placeholder_base_url')
    if (!isUsableBaseUrl(baseUrl)) throw new Error('invalid_base_url')

    const existing = storeManager.getProviderById(entry.id)
    // 没给 Key（或只给了空列表）= 沿用已存的那组；给了非空列表 = 整组替换。
    const keyList = normalizeAggregateKeys(input)
    if (entry.authKind === 'apiKey' && (keyList === undefined || keyList.length === 0) && !this.hasStoredKey(entry.id)) {
      throw new Error('missing_api_key')
    }
    // 这批新 Key 要跟着路径变量一起落库：模板条目（Cloudflare 的 `{account_id}`）
    // 少了值就写不出能发出去的地址，宁可现在拒绝，也不要在第一轮对话里才报错。
    const pathVarValues: Record<string, string> = {}
    for (const variable of entry.pathVars ?? []) {
      pathVarValues[variable.name] = (input.pathVars?.[variable.name] ?? '').trim()
    }
    const missingPathVars = resolveAggregateEndpoint({ apiEndpoint: baseUrl }, pathVarValues).missing
    if (missingPathVars.length > 0 && (keyList?.length ?? 0) > 0) {
      throw new Error('missing_endpoint_var')
    }

    const rawModels = (input.models && input.models.length > 0 ? input.models : entry.models.map(model => model.id))
      .map(id => id.trim())
      .filter(id => id.length > 0)
    // 显式给出的清单就是权威的：在线同步会带来目录之外的新模型，手改的 id 也应当
    // 原样生效（打错会在请求时以上游 4xx 暴露出来），而不是被静态目录静默吞掉。
    // 目录只在完全没给清单时作为默认值。
    const models = [...new Set(rawModels)]

    const supportedModels = models.map(id => aggregateModelName(entry.id, id))
    const modelMappings: Record<string, string> = {}
    models.forEach((id, index) => {
      modelMappings[supportedModels[index]] = id
    })

    // 每模型参数：本次给了就用本次的（显式清空 = {}），没给就沿用旧的；
    // 无论来源，都按最终模型清单裁剪，模型被移除后参数不会变成孤儿。
    const modelParameters = normalizeAggregateModelParams(
      (input.modelParams ?? existing?.modelParameters) as Record<string, AggregateModelParams> | undefined,
      new Set(models)
    )

    const auth = aggregateAuthHeader(entry)
    const now = Date.now()
    const record: Provider = {
      id: entry.id,
      name: entry.name,
      type: 'aggregate',
      authType: 'token',
      apiEndpoint: baseUrl,
      chatPath: aggregateChatPath(entry),
      headers: {
        'Content-Type': 'application/json',
        ...(entry.headers || {}),
      },
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      description: entry.notes,
      supportedModels,
      modelMappings,
      // 目录声明的路径变量随 Key 一起填（Cloudflare 的 Account ID 等），所以它们
      // 也是凭据字段：界面按这里渲染输入框，值落在 `account.credentials[<name>]`。
      credentialFields: [
        ...(entry.authKind === 'apiKey'
          ? [{
              name: 'apiKey',
              label: 'API Key',
              type: 'password' as const,
              required: true,
              placeholder: entry.envVar || 'Enter API Key',
              helpText: entry.authUrl,
            }]
          : []),
        ...(entry.pathVars ?? []).map(variable => ({
          name: variable.name,
          label: variable.label,
          type: 'text' as const,
          required: true,
          placeholder: variable.label,
          ...(variable.helpText ? { helpText: variable.helpText } : {}),
        })),
      ],
      // 聚合条目都能在线同步：目录给了 modelsUrl 就用它，没给就按通用约定请求
      // `<baseUrl>/models`（见 probe）。
      supportsModelFetch: true,
      aggregateId: entry.id,
      wire: entry.wire,
      authHeader: auth.header,
      authPrefix: auth.prefix,
      ...(Object.keys(modelParameters).length > 0 ? { modelParameters } : {}),
    }

    if (existing) {
      storeManager.updateProvider(entry.id, record)
    } else {
      storeManager.addProvider(record)
    }

    // IAM AK/SK 是条目级凭据（一对密钥服务整个订阅），不随聊天 Key 轮换消失：
    // writeKeys 会删掉不在本次列表里的账号，先把它读出来，保存后再贴回现存账号。
    const priorPlanKey = entry.planCatalog
      ? AccountManager.getByProviderId(entry.id, true)
        .find(account => account.credentials.accessKeyId && account.credentials.secretAccessKey)
      : undefined

    if (entry.authKind === 'none') {
      this.ensureLocalAccount(entry.id, entry.name)
    } else if (keyList && keyList.length > 0) {
      this.writeKeys(entry.id, entry.name, keyList, pathVarValues)
    }

    // IAM AK/SK 与聊天 Key 分离：本次显式提交优先，否则沿用已存的一对（密封），
    // 不随普通保存清空。在线目录（ListArkAgentPlanModel）同步时读取。
    if (entry.planCatalog) {
      const ak = (input.planAccessKeyId ?? '').trim() || priorPlanKey?.credentials.accessKeyId || ''
      const sk = (input.planSecretAccessKey ?? '').trim() || priorPlanKey?.credentials.secretAccessKey || ''
      if (ak && sk) {
        for (const account of AccountManager.getByProviderId(entry.id, true)) {
          AccountManager.update(account.id, {
            credentials: { ...account.credentials, accessKeyId: ak, secretAccessKey: sk },
          })
        }
      }
    }

    // 接线只落在供应商记录的 `modelMappings` 账本上：全局别名表是用户的东西，
    // 同步不再往里写（旧版本每轮整表重写，顺手抹掉用户同名的 pinned 别名）。
    return storeManager.getProviderById(entry.id) ?? record
  }

  setEnabled(id: string, enabled: boolean): Provider {
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') throw new Error('not_configured')
    const updated = storeManager.updateProvider(id, { enabled, updatedAt: Date.now() })
    if (!updated) throw new Error('not_configured')
    return updated
  }

  remove(id: string): void {
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return
    for (const account of AccountManager.getByProviderId(id, true)) {
      AccountManager.delete(account.id)
    }
    storeManager.deleteProvider(id)
    // 记录都没了，那次"问过余额"的读数也不该继续影响路由。
    storeManager.deleteAggregateCreditSnapshot(id)
    // 全局映射表里钉到这条目的行由 `normalizeModelMappingsWithDefaults` 按
    // 「owner 已不存在」摘掉，这里不再整表重写。
    // 用户显式删除的免验证条目记入黑名单：自动开通不再复活它。
    // 只对真正标了 autoProvision 的条目落盘，普通条目不因此多写一次配置。
    if (getAggregateEntry(id)?.autoProvision) {
      const dismissed = new Set(storeManager.getConfig().dismissedAutoProviders ?? [])
      if (!dismissed.has(id)) {
        dismissed.add(id)
        storeManager.updateConfig({ dismissedAutoProviders: [...dismissed] })
      }
    }
  }

  /**
   * 启动期自动开通免验证条目（autoProvision 且 authKind 'none'）：没有记录的
   * 直接建记录并启用 —— 免 key 本就无凭据可填，静态目录先行兜底 —— 随后并入
   * 上游模型清单。只在首次创建时同步一次清单，之后尊重用户裁剪（删除/停用某
   * 些模型不会被下次启动偷偷加回来，想要刷新走面板上的在线同步）。用户删过的
   * 条目在黑名单里，绝不复活。全程失败只告警，不阻塞启动。
   */
  async autoProvisionKeyless(): Promise<void> {
    let dismissed: Set<string>
    try {
      dismissed = new Set(storeManager.getConfig().dismissedAutoProviders ?? [])
    } catch {
      return // 存储不可用：什么都做不了，也不要往启动路径上抛错
    }
    for (const entry of AGGREGATE_REGISTRY) {
      if (entry.authKind !== 'none' || !entry.autoProvision || dismissed.has(entry.id)) continue
      try {
        const existing = storeManager.getProviderById(entry.id)
        if (existing && existing.type === 'aggregate') continue
        this.save({ id: entry.id, enabled: true })
        console.log(`[Aggregate] auto-provisioned keyless entry: ${entry.id}`)
        const synced = await this.syncModels(entry.id)
        if (!synced.success) {
          console.warn(`[Aggregate] auto sync skipped for ${entry.id}: ${synced.reason ?? 'unknown'}`)
        }
      } catch (error) {
        console.warn(
          `[Aggregate] auto-provision failed for ${entry.id}:`,
          error instanceof Error ? error.message : error
        )
      }
    }
  }

  /** Probes the catalogue's model list and reports what the endpoint answered. */
  async test(id: string): Promise<AggregateOperationResult> {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    this.repairRetiredBaseUrls()
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') {
      return { success: false, reason: 'not_configured' }
    }

    const probe = await this.probe(entry, provider)
    if (!probe.ok) return probe.result
    return { success: true, modelCount: probe.models.length }
  }

  /**
   * 同步模型清单：带 Key 轮换探测上游清单，把当前暴露清单**对齐**成上游此刻
   * 真正提供的那一份 —— 上游新报的模型加进来，上游不再报的模型删掉。
   *
   * 三条边界：
   * - **只有上游自己答了清单才删**（`plan.source === 'upstream'`）。走 models.dev
   *   兜底时只增不减：第三方目录缺一行不能证明上游下架。
   * - **不删到空**：上游答空清单是 `empty` 失败，清空的聚合记录会被当成通配供应商，
   *   把所有模型名都吞掉（同 `removeModel` 的 `last_model` 理由）。
   * - **只动模型账本**：存活模型的每模型参数原样保留（`save` 按新清单裁剪，已删模型的
   *   参数随之消失，不留孤儿）；账号与 Key 一概不碰。被删模型的停用标记一并清掉，
   *   免得它将来重新上架时一进来就是停用态（同 `removeModel`）。
   *
   * 声明了 `platformWideModelList` 的条目是另一套语义：它的 /models 清单是平台全量
   * 目录而非本 Key 的调用权限，同步**不出网**，把账本对齐回目录基线 `models`
   * （移除此前同步进来的目录模型），`modelSource` 按 `catalog` 上报。
   */
  async syncModels(id: string): Promise<AggregateOperationResult> {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    this.repairRetiredBaseUrls()
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') {
      return { success: false, reason: 'not_configured' }
    }

    // 这一轮同步的对齐目标。声明了 `platformWideModelList` 的条目**不出网**：它的
    // /models 清单是上游整个平台的模型存货，不是这把 Key 的调用权限（京东云 plan
    // 端点回 392 条目录、套餐外逐个 403 No permission）。对齐目标换成目录基线
    // `models`：此前同步进来的目录模型全部移除，基线原样保留。
    let fetchedIds: string[]
    let removeMissing = true
    let modelSource: 'upstream' | 'models.dev' | 'catalog'
    if (entry.platformWideModelList) {
      fetchedIds = entry.models.map(model => model.id)
      modelSource = 'catalog'
    } else {
      const probe = await this.probe(entry, provider)

      // 订阅计费通路（如火山 Agent Plan）没有 GET /models。声明了 planCatalog 且环境
      // 提供 Access Key 时，改走厂商开放接口 ListArkAgentPlanModel 在线取清单——它是
      // 上游自己的答案，与 probe 成功同权（可 removeMissing）。读不到再退 models.dev。
      let upstreamModels: FetchedModel[] | null = probe.ok ? probe.models : null
      if (!probe.ok && entry.planCatalog) {
        const stored = AccountManager.getByProviderId(entry.id, true)
          .find(account => account.credentials.accessKeyId && account.credentials.secretAccessKey)
        const key = stored
          ? { accessKeyId: stored.credentials.accessKeyId, secretAccessKey: stored.credentials.secretAccessKey }
          : volcengineAccessKeyFromEnv()
        if (key) {
          upstreamModels = await fetchArkAgentPlanModels(entry.planCatalog.edition, key.accessKeyId, key.secretAccessKey)
        }
      }

      // 上游清单读不到时退到 models.dev：它按同一个条目 id 聚合厂商的模型元数据，
      // 于是"这家没有 /models 端点"或"探测被 401 挡下"不再等于"无法同步"。
      // 判定本身在 `planSyncModelIds` 里：探测成功但返回空**不是**可降级条件。
      const fallback = upstreamModels ? null : await this.fetchModelsDevModels(entry.id)
      const plan = planSyncModelIds({
        upstream: upstreamModels,
        modelsDev: fallback,
      })
      if (!probe.ok && plan.source === 'none') return probe.result

      fetchedIds = plan.ids
      // 删除只在"上游亲自答了"时发生：models.dev 是别人的滞后快照，缺一条不等于下架。
      removeMissing = plan.source === 'upstream'
      modelSource = plan.source === 'upstream' ? 'upstream' : 'models.dev'
    }
    if (fetchedIds.length === 0) return { success: false, reason: 'empty' }

    const currentIds = Object.values(provider.modelMappings ?? {})
    // 平台目录条目的对齐目标是基线：移除目录模型就是这次同步的目的本身；
    // 普通条目仍只在"上游亲自答了"时删（models.dev 缺一条不等于下架）。
    const next = mergeAggregateModelIds(currentIds, fetchedIds, { removeMissing })
    const currentSet = new Set(currentIds)
    const nextSet = new Set(next)
    const addedCount = next.filter(modelId => !currentSet.has(modelId)).length
    const removedIds = currentIds.filter(modelId => !nextSet.has(modelId))

    // 只给「真被停用过」的删除项清标记：没被停用的模型删掉时不该在停用账本里留下
    // 一条空记录（同步对账的默认行为仍是"不写排除账本"）。
    const removedNames = new Set(removedIds.map(modelId => aggregateModelName(id, modelId)))
    const stoppedRemoved = removedIds.length === 0
      ? []
      : storeManager
          .getModelCatalogue(id)
          .filter(model => removedNames.has(model.displayName) && !model.served)
          .map(model => model.displayName)

    if (addedCount > 0 || removedIds.length > 0) {
      try {
        this.save({ id, baseUrl: provider.apiEndpoint, models: next, enabled: provider.enabled })
      } catch (error) {
        return { success: false, reason: 'save_failed', detail: error instanceof Error ? error.message : String(error) }
      }
    }

    if (stoppedRemoved.length > 0) {
      // 与 removeModel 同一条理由：删掉的模型不该把停用标记留给未来重新上架的同名模型。
      storeManager.setModelsServed(id, stoppedRemoved, true)
    }

    return {
      success: true,
      fetchedCount: fetchedIds.length,
      addedCount,
      removedCount: removedIds.length,
      modelCount: next.length,
      // 面板要能说出"这份清单是上游答的、第三方目录补的，还是平台目录条目对齐到的基线"。
      modelSource,
    }
  }

  /**
   * 详情面板的一次读取：条目状态、已存 Key（掩码）、模型目录（含停用标记与
   * 每模型参数）以及本应用账本计量。目录里没配置的条目也返回一份空壳，
   * 让右侧面板能显示"尚未添加"的引导，而不是整页空白。
   */
  detail(id: string): AggregateDetail | null {
    const entry = getAggregateEntry(id)
    if (!entry) return null
    this.repairRetiredBaseUrls()

    const state = this.getState(entry)
    const quotaUsage = this.usageOf(id) ?? undefined
    const estimatedUsage = this.estimateUsageOf(id, state) ?? undefined
    const provider = storeManager.getProviderById(id)
    // 上一次手点出来的余额读数（可能已过期）。它只是"带过去显示"，不参与五态徽章的判定。
    const credit = storeManager.getAggregateCreditSnapshot(id)
    // 上游拒绝记录：只带还活着的行过去，过期的既不算条数也不展示。
    const quotaExhaustions = liveExhaustions(storeManager.getAggregateQuotaExhaustionsOf(id))
    if (!provider || provider.type !== 'aggregate') {
      return {
        entryId: id,
        state,
        keys: [],
        models: [],
        ...(quotaUsage ? { quotaUsage } : {}),
        ...(credit ? { credit } : {}),
        ...(quotaExhaustions.length === 0 ? {} : { quotaExhaustions }),
        ...(entry.planCatalog ? { planCatalogConfigured: false } : {}),
        ...(entry.id === AMD_TOKENFACTORY_ENTRY_ID ? { amdDailyActivation: this.amdDailyConfig() } : {}),
      }
    }

    const models: AggregateModelInfo[] = storeManager.getModelCatalogue(id).map(row => {
      const params = provider.modelParameters?.[row.actualModelId]
      return {
        id: row.actualModelId,
        displayName: row.displayName,
        served: row.served,
        source: row.source,
        // 消耗分类统一由 shared/aggregateCost 判定，界面只渲染，不自己从价格推。
        cost: aggregateCostOf({
          entryId: id,
          modelId: row.actualModelId,
          ...(entry.freeModelsHint ? { freeModelsHint: entry.freeModelsHint } : {}),
        }),
        ...(params ? { params: { ...params } } : {}),
      }
    })

    return {
      entryId: id,
      state,
      keys: this.listKeys(id),
      models,
      ...(quotaUsage ? { quotaUsage } : {}),
      ...(estimatedUsage ? { estimatedUsage } : {}),
      ...(credit ? { credit } : {}),
      ...(quotaExhaustions.length === 0 ? {} : { quotaExhaustions }),
      ...(entry.planCatalog
        ? {
            planCatalogConfigured: AccountManager.getByProviderId(id, true)
              .some(account => Boolean(account.credentials.accessKeyId && account.credentials.secretAccessKey)),
          }
        : {}),
      ...(entry.id === AMD_TOKENFACTORY_ENTRY_ID ? { amdDailyActivation: this.amdDailyConfig() } : {}),
    }
  }

  /**
   * 详情页的「清除标识」：整家清空上游拒绝记录，返回刷新后的面板数据。
   *
   * 清空是用户的明确裁定（"我充值了/刚复位"），所以不逐条确认；路由上的自动清除
   * 仍按 `(账号, 模型)` 粒度由成功的那一笔完成，两条通路互不替代。
   */
  clearQuotaExhaustions(id: string): AggregateMutationResult {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    storeManager.clearAggregateQuotaExhaustionsOf(id)
    return { success: true, detail: this.detail(id) ?? undefined }
  }

  /**
   * 新增一把 Key。先带着这把 Key 探测一次模型清单：端点拒绝就不落库，
   * 免得用户在列表里看到一把永远 401 的 Key。重复的 Key 直接视为成功。
   */
  async addKey(id: string, apiKey: string, vars: Record<string, string> = {}): Promise<AggregateMutationResult> {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    if (entry.authKind !== 'apiKey') return { success: false, reason: 'keyless_entry' }
    this.repairRetiredBaseUrls()
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }

    const key = apiKey.trim()
    if (!key) return { success: false, reason: 'missing_api_key' }

    // 目录要求的路径变量（Cloudflare 的 Account ID）必须随 Key 一起给：缺了就展开不了
    // 地址，落库只会多出一把永远发不出去的 Key，而错误要等到第一次对话才暴露。
    const values: Record<string, string> = {}
    for (const variable of entry.pathVars ?? []) {
      values[variable.name] = (vars[variable.name] ?? '').trim()
    }
    const endpoint = resolveAggregateEndpoint(provider, values)
    if (endpoint.missing.length > 0) {
      return {
        success: false,
        reason: 'missing_endpoint_var',
        message: aggregateEndpointMissingMessage(endpoint.missing),
      }
    }
    const credentials = { apiKey: key, ...values }

    // 一把 Key 只对应一行：同一个 Key 再用新变量保存一次 = 纠正它的地址变量
    // （Cloudflare 换了 Account ID 就是换了账号），而不是多插一行互相矛盾的。
    const stored = AccountManager.getByProviderId(id, true).find(
      account => account.credentials.apiKey === key
    )
    if (stored) {
      const staleVars = (entry.pathVars ?? []).some(
        variable => (stored.credentials[variable.name] ?? '') !== values[variable.name]
      )
      if (stored.status !== 'active' || staleVars) {
        AccountManager.update(stored.id, {
          status: 'active',
          errorMessage: undefined,
          ...(staleVars ? { credentials: { ...stored.credentials, ...values } } : {}),
        })
      }
      return { success: true, detail: this.detail(id) ?? undefined }
    }

    const probe = await this.probeKey(entry, provider, credentials)
    if (probe.kind === 'auth') {
      return { success: false, reason: 'invalid_api_key', message: probe.detail }
    }

    const keyCount = this.listKeys(id).length
    AccountManager.create({
      providerId: id,
      name: `${entry.name} key ${keyCount + 1}`,
      credentials,
    })
    return { success: true, detail: this.detail(id) ?? undefined }
  }

  /** 删除一把 Key；账号与它的用量计数一并移除，Key 之间互不影响。 */
  removeKey(accountId: string): AggregateMutationResult {
    const account = AccountManager.getById(accountId, false)
    if (!account) return { success: false, reason: 'unknown_account' }
    const provider = storeManager.getProviderById(account.providerId)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }
    AccountManager.delete(accountId)
    return { success: true, detail: this.detail(account.providerId) ?? undefined }
  }

  /** 启用 / 停用一把 Key（停用后不再被负载均衡选中）。 */
  setKeyEnabled(accountId: string, enabled: boolean): AggregateMutationResult {
    const account = AccountManager.getById(accountId, false)
    if (!account) return { success: false, reason: 'unknown_account' }
    const provider = storeManager.getProviderById(account.providerId)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }
    AccountManager.update(accountId, {
      status: enabled ? 'active' : 'inactive',
      ...(enabled ? { errorMessage: undefined } : {}),
    })
    return { success: true, detail: this.detail(account.providerId) ?? undefined }
  }

  /**
   * 写一把 Key 的声明额度（第五层证据）。
   *
   * 只调 `AccountManager.update` —— 与供应商页账号弹窗同一写入口，归一与「空数组成
   * `undefined`」都在那里做，这里不另立一份。**不复制任何凭据**：`declaredQuota`
   * 与凭据是账号上的两个独立字段，改额度不该碰 Key（`store.updateAccount` 的
   * 「留空 = 不修改」只对 `credentials` 生效，这里根本不传它）。
   *
   * 只接受聚合条的账号：这条通路由聚合详情页发起，调用方给错 id 时报「未知账号」
   * 而不是悄悄改掉一个别的供应商的账号。
   */
  setKeyQuota(accountId: string, declaredQuota: DeclaredQuotaLimit[]): AggregateMutationResult {
    const account = AccountManager.getById(accountId, false)
    if (!account) return { success: false, reason: 'unknown_account' }
    const provider = storeManager.getProviderById(account.providerId)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }
    AccountManager.update(accountId, { declaredQuota })
    return { success: true, detail: this.detail(account.providerId) ?? undefined }
  }

  /** 用真实请求复查一把已存 Key，并把结果写回账号状态。 */
  async validateKey(id: string, accountId: string): Promise<AggregateMutationResult> {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }
    const account = AccountManager.getById(accountId, true)
    if (!account || account.providerId !== id) return { success: false, reason: 'unknown_account' }
    const key = account.credentials.apiKey
    if (!key) return { success: false, reason: 'missing_api_key' }

    const probe = await this.probeKey(entry, provider, account.credentials)
    if (probe.kind === 'ok' || probe.kind === 'http') {
      AccountManager.update(accountId, { status: 'active', errorMessage: undefined, lastStatusCheck: Date.now() })
      return { success: true, detail: this.detail(id) ?? undefined }
    }

    AccountManager.update(accountId, {
      status: 'error',
      errorMessage: probe.detail,
      lastStatusCheck: Date.now(),
    })
    return {
      success: false,
      reason: probe.kind === 'auth' ? 'invalid_api_key' : 'network_error',
      message: probe.detail,
      detail: this.detail(id) ?? undefined,
    }
  }

  /** 手动新增一个上游模型；显示名与全局映射由 save 统一写入。 */
  addModel(id: string, modelId: string): AggregateMutationResult {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }

    const raw = normalizeModelId(id, modelId)
    if (!raw) return { success: false, reason: 'missing_model' }

    const current = this.currentUpstreamIds(provider)
    if (current.includes(raw)) return { success: true, detail: this.detail(id) ?? undefined }

    try {
      this.save({ id, models: [...current, raw], baseUrl: provider.apiEndpoint, enabled: provider.enabled })
      // 手动添回来的模型应当立即可用：清掉它可能残留的停用标记。
      storeManager.setModelsServed(id, [aggregateModelName(id, raw)], true)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
    return { success: true, detail: this.detail(id) ?? undefined }
  }

  /**
   * 删除一个模型。目录至少保留一个：清空的聚合记录会被 `providerSupportsModel`
   * 当作通配供应商，把所有模型名都吞掉，所以最后一个模型不允许删。
   */
  removeModel(id: string, modelId: string): AggregateMutationResult {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }

    const raw = normalizeModelId(id, modelId)
    const current = this.currentUpstreamIds(provider)
    if (!current.includes(raw)) return { success: false, reason: 'unknown_model' }
    if (current.length <= 1) return { success: false, reason: 'last_model' }

    try {
      this.save({
        id,
        models: current.filter(model => model !== raw),
        baseUrl: provider.apiEndpoint,
        enabled: provider.enabled,
      })
      // 删除的模型不应把停用标记留给未来重新添加的同名模型。
      storeManager.setModelsServed(id, [aggregateModelName(id, raw)], true)
    } catch (error) {
      return { success: false, reason: 'save_failed', message: error instanceof Error ? error.message : String(error) }
    }
    return { success: true, detail: this.detail(id) ?? undefined }
  }

  /**
   * 启用 / 停用一个模型。停用走 `setModelsServed`（excludedModels），
   * 模型仍留在目录里、参数也保留，只是不再出现在 /v1/models 与路由里。
   */
  setModelEnabled(id: string, modelId: string, enabled: boolean): AggregateMutationResult {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }

    const displayName = aggregateModelName(id, normalizeModelId(id, modelId))
    const known = storeManager.getModelCatalogue(id).some(row => row.displayName === displayName)
    if (!known) return { success: false, reason: 'unknown_model' }

    storeManager.setModelsServed(id, [displayName], enabled)
    return { success: true, detail: this.detail(id) ?? undefined }
  }

  /** 写入（或清除）一个模型的请求参数覆盖，返回刷新后的面板数据。 */
  setModelParams(id: string, modelId: string, params: Record<string, unknown>): AggregateMutationResult {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }

    const raw = normalizeModelId(id, modelId)
    if (!this.currentUpstreamIds(provider).includes(raw)) return { success: false, reason: 'unknown_model' }

    const normalized = normalizeAggregateModelParams({ [raw]: params }, new Set([raw]))[raw]
    const next: Record<string, AggregateModelParams> = { ...(provider.modelParameters ?? {}) }
    if (normalized) next[raw] = normalized
    else delete next[raw]

    storeManager.updateProvider(id, { modelParameters: next, updatedAt: Date.now() })
    return { success: true, detail: this.detail(id) ?? undefined }
  }

  /**
   * 用一次最小真实请求测试单个模型：返回可用与否和延迟。Keyed 条目在
   * 401/403/429 时换下一把 Key 再试，其余失败直接如实返回。
   */
  async testModel(id: string, modelId: string): Promise<AggregateModelTestResult> {
    const entry = getAggregateEntry(id)
    if (!entry) return { success: false, reason: 'unknown_entry' }
    this.repairRetiredBaseUrls()
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return { success: false, reason: 'not_configured' }

    const raw = normalizeModelId(id, modelId)
    if (!this.currentUpstreamIds(provider).includes(raw)) return { success: false, reason: 'unknown_model' }

    const accounts = entry.authKind === 'apiKey'
      ? AccountManager.getByProviderId(id, true).filter(account => Boolean(account.credentials.apiKey))
      : []
    if (entry.authKind === 'apiKey' && accounts.length === 0) {
      return { success: false, reason: 'missing_api_key' }
    }
    const candidates: (Account | undefined)[] = entry.authKind === 'apiKey' ? accounts : [undefined]

    let lastFailure: AggregateModelTestResult | null = null
    let lastFailureUrl: string | undefined

    for (const account of candidates) {
      const startedAt = Date.now()
      // 地址按这把 Key 的凭据展开：路径里带账号的上游，换 Key 就是换账号。
      const endpoint = resolveAggregateEndpoint(provider, account?.credentials)
      if (endpoint.missing.length > 0) {
        return {
          success: false,
          reason: 'missing_endpoint_var',
          detail: aggregateEndpointMissingMessage(endpoint.missing),
        }
      }
      const url = `${trimmed(endpoint.url)}${aggregateChatPath(entry)}`
      try {
        const headers = this.buildChatHeaders(entry, provider, account, url)
        // GATEWAY-TEXT: liveness-ping — 目录存活探测，不进任何用户对话（`ddc566a` 2026-10-30）。
        const body = entry.wire === 'anthropic-messages'
          ? { model: raw, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
          : { model: raw, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }

        const response = await withTransientNetworkRetry(
          () =>
            axios.post(url, body, {
              headers,
              timeout: MODEL_TEST_TIMEOUT_MS,
              validateStatus: () => true,
            }),
          url,
        )
        const latencyMs = Date.now() - startedAt

        if (response.status >= 200 && response.status < 300) {
          return { success: true, latencyMs }
        }

        lastFailure = {
          success: false,
          reason: response.status === 401 || response.status === 403 ? 'invalid_api_key' : 'http_status',
          detail: `HTTP ${response.status}${errorMessageOf(response.data)}`,
          latencyMs,
        }
        lastFailureUrl = url
        if (response.status === 401 || response.status === 403 || response.status === 429) continue
        return lastFailure
      } catch (error) {
        // 瞬时失败（连接被拒 / DNS / 被重置）已在上面自动重试过一次；到这里就是真实失败。
        // 归层 + 补实际目标给界面出人话，同时落一条 app 日志——网络错误此前只进 UI、不落盘，
        // 事后无从查「当时连的到底是什么地址」。
        const { kind, detail } = classifyNetworkError(error, url)
        storeManager.addLog(
          'warn',
          `聚合上游模型测试失败 ${entry.id} ${url}：${kind} ${error instanceof Error ? error.message : String(error)}`,
          { data: { entryId: entry.id, url, kind } },
        )
        return {
          success: false,
          reason: 'network_error',
          detail,
          errorKind: kind,
          latencyMs: Date.now() - startedAt,
        }
      }
    }

    if (lastFailure?.reason === 'invalid_api_key') {
      storeManager.addLog(
        'warn',
        `聚合上游模型测试被端点拒绝 ${entry.id} ${lastFailureUrl ?? ''}：${lastFailure.detail ?? ''}`,
        { data: { entryId: entry.id, url: lastFailureUrl, reason: lastFailure.reason } },
      )
    }
    return lastFailure ?? { success: false, reason: 'network_error' }
  }

  /**
   * 查询账号级实时额度（美元 / 人民币余额）。
   *
   * 触发方式只有一种：聚合详情页上那一个按钮。没有周期轮询、没有开页自动发，
   * 所以这里的每一次出网都是用户此刻明确要求的。
   *
   * 三条实现约束：
   * - **URL 跟着用户配的 base 走**：基址取记录里的 `apiEndpoint`，拼目录声明的相对
   *   `quotaProbe.path`。聊天流量去哪个 host，额度查询就去哪个 host；转录来的那个
   *   `.com` 是否成立，也只在这一处体现，不会和另写的主机名分家。
   * - **鉴权复用既有通路**：`buildProbeHeaders`（Keyed 条目从账号表取 `credentials.apiKey`），
   *   不新建任何凭据路径。Key 不进返回值、不进日志，报文摘要与错误详情都先脱敏。
   * - **解析层不在这个文件里**：形状判断全部在 `./quotaProbe.ts`（纯函数，不碰网络也不写盘），
   *   所以"猜错字段"这件事只会以 `unexpected-shape` 的形式出现在界面上。
   */
  async queryCredits(id: string): Promise<AggregateCreditQueryResult> {
    const asOf = new Date().toISOString()
    const stopped = (kind: AggregateCreditQueryFailure): AggregateCreditQueryResult => ({
      entryId: id,
      asOf,
      ok: false,
      failure: kind,
      rows: [],
      accounts: 0,
      skipped: 0,
    })

    const entry = getAggregateEntry(id)
    if (!entry) return stopped('unknown_entry')
    const probe = entry.quotaProbe
    if (!probe) return stopped('no_probe')

    this.repairRetiredBaseUrls()
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return stopped('not_configured')

    const accounts = entry.authKind === 'apiKey'
      ? AccountManager.getByProviderId(id, true).filter(account => Boolean(account.credentials.apiKey))
      : []
    if (accounts.length === 0) return stopped('missing_api_key')

    // 超过上限只查前 N 把，并把"其余没查"如实带回去：静默截断会让面板显示成"全部都查过了"。
    const attempts = accounts.slice(0, CREDIT_QUERY_KEY_CAP)
    const skipped = accounts.length - attempts.length
    const path = probe.path.startsWith('/') ? probe.path : `/${probe.path}`

    const rows: AggregateCreditKeyRow[] = []
    for (const account of attempts) {
      const key = account.credentials.apiKey
      // 额度查询跟着聊天走同一个 host 与同一段账号路径，否则问的就不是同一家。
      const endpoint = resolveAggregateEndpoint(provider, account.credentials)
      const reading: AggregateCreditReading = endpoint.missing.length > 0
        ? { ok: false, reason: 'network', detail: aggregateEndpointMissingMessage(endpoint.missing) }
        : await this.readCreditAt(`${trimmed(endpoint.url)}${path}`, entry, provider, probe, key)
      rows.push({
        keyId: account.id,
        keyName: account.name,
        maskedKey: maskKey(key),
        reading,
      })
    }

    const snapshot = buildCreditSnapshot({
      asOf,
      unit: creditUnitOfReader(probe.reader),
      rows,
      accounts: attempts.length,
      skipped,
    })

    // 只在"尝试过的每一把都问出了可比较的数"时落盘：问得不全时留着上一行，
    // 面板继续按它自己的 `asOf` 显示并标过期，绝不把旧数当现值、也不把旧数抹成 0。
    if (snapshot.ok) storeManager.setAggregateCreditSnapshot(id, snapshot)

    return {
      entryId: id,
      asOf,
      ok: snapshot.ok,
      ...(snapshot.ok ? {} : { reason: snapshot.reason }),
      rows,
      accounts: attempts.length,
      skipped,
      ...(snapshot.ok ? { snapshot } : {}),
      docUrl: probe.docUrl,
      probeAsOf: probe.asOf,
    }
  }

  /** 一把 Key 的一次额度查询：状态码分类与解析都在外面判，这里只管出网和脱敏。 */
  private async readCreditAt(
    url: string,
    entry: AggregateEntry,
    provider: Provider,
    probe: AggregateQuotaProbe,
    apiKey: string,
  ): Promise<AggregateCreditReading> {
    try {
      const response = await axios.get(url, {
        headers: this.buildProbeHeaders(entry, provider, apiKey),
        timeout: PROBE_TIMEOUT_MS,
        validateStatus: () => true,
      })
      if (response.status >= 400) {
        // 状态码不是"余额为 0"：它只是上游拒绝了这一次询问。
        // 上游原话（SiliconFlow 的 `Token is invalid.`、OpenRouter 的 error.message）要一起带回去，
        // 否则界面只能说"上游拒绝了这次查询"，用户分不清"这把 Key 无效"和"端点被墙"。
        // 与 testModel 同一套 errorMessageOf；先脱敏再拼，401 正文可能反射请求里的 Key。
        return {
          ok: false,
          reason: 'http-status',
          detail: redactSecrets(`HTTP ${response.status}${errorMessageOf(response.data)}`, [apiKey]),
        }
      }
      return parseQuotaProbe(probe.reader, response.data, [apiKey])
    } catch (error) {
      return {
        ok: false,
        reason: 'network',
        detail: redactSecrets(error instanceof Error ? error.message : String(error), [apiKey]),
      }
    }
  }

  /** AMD Token Factory 每日首调配置（归一后的新对象）。 */
  private amdDailyConfig(): AmdTokenFactoryDailyConfig {
    return normalizeAmdTokenFactoryDaily(storeManager.getConfig().amdTokenFactoryDaily)
  }

  /**
   * 手动读取 AMD Token Factory 的 `GET /v1/usage`（今日用量 / 上限 / 重置时间）。
   *
   * 与 `queryCredits` 同一纪律：只由详情页按钮触发，不轮询、不开页自动发；地址是记录里的
   * `apiEndpoint` + 目录声明的相对路径；结果只回界面，**不落盘、不参与选路或停用**。
   * 字段名带 `_usd` 但单位是 pts —— 解析层全部命名为 `*Pts`，绝不与余额换算。
   */
  async queryAmdUsage(id: string): Promise<AmdUsageQueryResult> {
    const asOf = new Date().toISOString()
    const stopped = (kind: AmdUsageQueryFailure): AmdUsageQueryResult => ({
      entryId: id,
      asOf,
      ok: false,
      failure: kind,
      rows: [],
      accounts: 0,
      skipped: 0,
    })

    const entry = getAggregateEntry(id)
    if (!entry) return stopped('unknown_entry')
    const probe = entry.usageProbe
    if (!probe) return stopped('no_probe')

    this.repairRetiredBaseUrls()
    const provider = storeManager.getProviderById(id)
    if (!provider || provider.type !== 'aggregate') return stopped('not_configured')

    const accounts = entry.authKind === 'apiKey'
      ? AccountManager.getByProviderId(id, true).filter(account => Boolean(account.credentials.apiKey))
      : []
    if (accounts.length === 0) return stopped('missing_api_key')

    const attempts = accounts.slice(0, CREDIT_QUERY_KEY_CAP)
    const skipped = accounts.length - attempts.length
    const path = probe.path.startsWith('/') ? probe.path : `/${probe.path}`
    const rows: AmdUsageKeyRow[] = []

    for (const account of attempts) {
      const key = account.credentials.apiKey
      const endpoint = resolveAggregateEndpoint(provider, account.credentials)
      const reading: AmdUsageReading = endpoint.missing.length > 0
        ? { ok: false, reason: 'network', detail: aggregateEndpointMissingMessage(endpoint.missing) }
        : await this.readAmdUsageAt(`${trimmed(endpoint.url)}${path}`, entry, provider, key)
      rows.push({
        keyId: account.id,
        keyName: account.name,
        maskedKey: maskKey(key),
        reading,
      })
    }

    const firstFailure = rows.find(row => !row.reading.ok)
    const ok = skipped === 0 && rows.length > 0 && firstFailure === undefined
    return {
      entryId: id,
      asOf,
      ok,
      ...(!ok && firstFailure && !firstFailure.reading.ok
        ? { reason: firstFailure.reading.reason }
        : {}),
      rows,
      accounts: attempts.length,
      skipped,
      docUrl: probe.docUrl,
      probeAsOf: probe.asOf,
    }
  }

  /** 一把 AMD Key 的一次 `GET /v1/usage`：只管出网与脱敏，形状交给共享解析器。 */
  private async readAmdUsageAt(
    url: string,
    entry: AggregateEntry,
    provider: Provider,
    apiKey: string,
  ): Promise<AmdUsageReading> {
    try {
      const response = await axios.get(url, {
        headers: this.buildProbeHeaders(entry, provider, apiKey),
        timeout: PROBE_TIMEOUT_MS,
        validateStatus: () => true,
      })
      if (response.status >= 400) {
        return {
          ok: false,
          reason: 'http-status',
          detail: redactSecrets(`HTTP ${response.status}${errorMessageOf(response.data)}`, [apiKey]),
        }
      }
      return parseAmdUsagePayload(response.data, [apiKey])
    } catch (error) {
      return {
        ok: false,
        reason: 'network',
        detail: redactSecrets(error instanceof Error ? error.message : String(error), [apiKey]),
      }
    }
  }

  /**
   * 打开 / 关闭「每日首调激活」。只写配置；调度任务的注册与注销由调用方
   * （IPC handler / 启动装配）按返回后的配置负责，manager 不 import scheduler。
   */
  setAmdDailyActivation(id: string, enabled: boolean): AmdDailyActivationSetResult {
    if (id !== AMD_TOKENFACTORY_ENTRY_ID || !getAggregateEntry(id)) {
      return { success: false, reason: 'unknown_entry' }
    }
    const current = this.amdDailyConfig()
    const updated = storeManager.updateConfig({
      amdTokenFactoryDaily: { ...current, enabled: enabled === true },
    })
    return {
      success: true,
      config: normalizeAmdTokenFactoryDaily(updated.amdTokenFactoryDaily),
    }
  }

  /**
   * 跑一轮 AMD Token Factory 每日首调激活。
   *
   * 每把启用中的 Key 串行处理：先 `GET /v1/usage`，只有今日 `requests == 0` 才发一条
   * `max_tokens: 1` 的最小请求（开启 credit redemption 后，当日首次调用会扣 1 pt 并
   * 当日翻倍）。本地台账在 POST **之前**落盘，按北京时间日期去重：响应丢了宁可不重试，
   * 也绝不重复扣积分。用量读不出来时不猜「没有请求」，直接跳过这把 Key。
   *
   * `manual: true` 允许在开关关闭时手动检查一次；调度路径只在 enabled 时运行。
   */
  async runAmdDailyActivation(
    options: { manual?: boolean; now?: number; entryId?: string } = {},
  ): Promise<AmdDailyActivationRunResult> {
    const nowMs = options.now ?? Date.now()
    const asOf = new Date(nowMs).toISOString()
    const day = shanghaiDayKey(nowMs)
    const entryId = options.entryId ?? AMD_TOKENFACTORY_ENTRY_ID
    const result = (
      ok: boolean,
      outcome: AmdDailyActivationOutcome,
      detail: string,
      rows: AmdDailyActivationRow[] = [],
    ): AmdDailyActivationRunResult => ({ entryId, asOf, day, ok, outcome, detail, rows })

    if (entryId !== AMD_TOKENFACTORY_ENTRY_ID) {
      return result(false, 'skipped', 'not_an_amd_entry')
    }
    const entry = getAggregateEntry(entryId)
    if (!entry) return result(false, 'skipped', 'unknown_entry')
    const current = this.amdDailyConfig()
    if (!options.manual && !current.enabled) {
      return result(false, 'skipped', '每日首调激活未开启')
    }
    if (this.amdDailyRunning) {
      return result(false, 'skipped', '已有一次检查正在进行')
    }

    this.amdDailyRunning = true
    try {
      this.repairRetiredBaseUrls()
      const provider = storeManager.getProviderById(entryId)
      if (!provider || provider.type !== 'aggregate') {
        return this.finishAmdRun(result(false, 'skipped', 'not_configured'))
      }

      const accounts = AccountManager.getByProviderId(entryId, true)
        .filter(account => account.status === 'active' && Boolean(account.credentials.apiKey))
      if (accounts.length === 0) {
        return this.finishAmdRun(result(false, 'skipped', 'missing_api_key'))
      }

      const path = entry.usageProbe?.path ?? '/usage'
      const usagePath = path.startsWith('/') ? path : `/${path}`
      const model = amdDailyModelId(entry.models)
      const rows: AmdDailyActivationRow[] = []

      for (const account of accounts) {
        const key = account.credentials.apiKey
        const ledger = this.amdDailyConfig().attemptedDayByAccount
        const row = (action: AmdDailyActivationRow['action'], detail: string): void => {
          rows.push({ keyId: account.id, keyName: account.name, action, detail })
        }
        if (ledger[account.id] === day) {
          row('already-attempted', `今日（${day}）已尝试过，不重发`)
          continue
        }

        const endpoint = resolveAggregateEndpoint(provider, account.credentials)
        if (endpoint.missing.length > 0) {
          row('skipped', aggregateEndpointMissingMessage(endpoint.missing))
          continue
        }

        const usageUrl = `${trimmed(endpoint.url)}${usagePath}`
        const reading = await this.readAmdUsageAt(usageUrl, entry, provider, key)
        const plan = planAmdDailyActivation({ reading, attemptedDay: ledger[account.id], day })
        if (plan === 'already-used') {
          row('already-used', '今日已有请求，不发送首调')
          continue
        }
        if (plan === 'usage-unavailable') {
          row('skipped', reading.ok ? '用量读数不可用' : reading.detail)
          continue
        }
        if (plan === 'already-attempted') {
          row('already-attempted', `今日（${day}）已尝试过，不重发`)
          continue
        }

        // 先落盘再发 POST：POST 的响应可能超时或丢失，但「今天已发过一次」必须确定，
        // 否则下一次 30 分钟检查会再扣 1 pt。
        this.recordAmdAttempt(account.id, day)
        const chatUrl = `${trimmed(endpoint.url)}${aggregateChatPath(entry)}`
        try {
          const headers = this.buildChatHeaders(entry, provider, account, chatUrl)
          // GATEWAY-TEXT: liveness-ping — 每日首调激活的最小请求，不进任何用户对话。
          const body = {
            model,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 1,
            stream: false,
          }
          const response = await axios.post(chatUrl, body, {
            headers,
            timeout: MODEL_TEST_TIMEOUT_MS,
            validateStatus: () => true,
          })
          if (response.status >= 200 && response.status < 300) {
            row('activated', `HTTP ${response.status} · ${model}`)
          } else {
            row('failed', redactSecrets(`HTTP ${response.status}${errorMessageOf(response.data)}`, [key]))
          }
        } catch (error) {
          row('failed', redactSecrets(error instanceof Error ? error.message : String(error), [key]))
        }
      }

      const count = (action: AmdDailyActivationRow['action']): number =>
        rows.filter(item => item.action === action).length
      const activated = count('activated')
      const failed = count('failed')
      const alreadyUsed = count('already-used')
      const alreadyAttempted = count('already-attempted')
      const skipped = count('skipped')

      const outcome: AmdDailyActivationOutcome =
        failed > 0 && activated > 0 ? 'partial'
          : failed > 0 ? 'failed'
            : activated > 0 ? 'activated'
              : alreadyUsed > 0 ? 'already-used'
                : 'skipped'
      const summary = `激活 ${activated} · 今日已用 ${alreadyUsed} · 今日已尝试 ${alreadyAttempted} · 失败 ${failed} · 跳过 ${skipped}`
      const firstProblem = rows.find(item => item.action === 'failed' || item.action === 'skipped')
      const detail = (outcome === 'failed' || outcome === 'partial' || activated === 0) && firstProblem
        ? `${summary} · ${firstProblem.detail.slice(0, 200)}`
        : summary
      const ok = outcome === 'activated' || outcome === 'already-used'
      return this.finishAmdRun(result(ok, outcome, detail, rows))
    } finally {
      this.amdDailyRunning = false
    }
  }

  /** 记下「今天已对这把 Key 发过首调」：重新读取当前配置再合并，绝不覆盖同时发生的开关变更。 */
  private recordAmdAttempt(accountId: string, day: string): void {
    const current = this.amdDailyConfig()
    storeManager.updateConfig({
      amdTokenFactoryDaily: {
        ...current,
        attemptedDayByAccount: { ...current.attemptedDayByAccount, [accountId]: day },
      },
    })
  }

  /** 落最近一轮结果并写一条应用日志（不含任何 Key），返回给调用方 / IPC。 */
  private finishAmdRun(run: AmdDailyActivationRunResult): AmdDailyActivationRunResult {
    const current = this.amdDailyConfig()
    storeManager.updateConfig({
      amdTokenFactoryDaily: {
        ...current,
        lastRun: {
          at: run.asOf,
          day: run.day,
          outcome: run.outcome,
          detail: run.detail,
        },
      },
    })
    storeManager.addLog(
      run.outcome === 'failed' || run.outcome === 'partial' ? 'warn' : 'info',
      `AMD Token Factory 每日首调激活（${run.day}）：${run.detail}`,
      { data: { entryId: run.entryId, outcome: run.outcome } },
    )
    return run
  }

  /** 从 models.dev 取某一家的聊天模型。任何失败都返回 null（不是空数组），
   * 调用方据此保留原来的 typed failure，不会把"读不到"说成"这家没有模型"。
   */
  private async fetchModelsDevModels(entryId: string): Promise<FetchedModel[] | null> {
    try {
      const response = await axios.get(MODELS_DEV_URL, {
        timeout: PROBE_TIMEOUT_MS,
        validateStatus: () => true,
      })
      if (response.status >= 400) return null

      const models = listModelsDevModels(response.data, entryId)
      return models.length > 0 ? models : null
    } catch (error) {
      console.warn('[Aggregate] models.dev unavailable:', error instanceof Error ? error.message : error)
      return null
    }
  }

  private hasStoredKey(id: string): boolean {
    return AccountManager.getByProviderId(id, true).some(account => Boolean(account.credentials.apiKey))
  }

  /**
   * Reconciles the stored keyed accounts with `keyList`, so one account holds
   * one key and the load balancer rotates across all of them. Keys that
   * survive keep their account (and its usage counters); removed keys lose
   * their account; new keys get fresh ones.
   */
  private writeKeys(
    providerId: string,
    providerName: string,
    keyList: string[],
    vars: Record<string, string> = {},
  ): void {
    const existing = AccountManager.getByProviderId(providerId, true)
    const matched = new Set<string>()

    keyList.forEach((apiKey, index) => {
      const hit = existing.find(account => account.credentials.apiKey === apiKey)
      if (hit) {
        matched.add(hit.id)
        // 同一把 Key 重新保存时路径变量也以本次为准：换了 Account ID 就是在换账号，
        // 旧值留着只会把请求发到上一家去。
        AccountManager.update(hit.id, {
          status: 'active',
          errorMessage: undefined,
          credentials: { ...hit.credentials, ...vars },
        })
        return
      }
      AccountManager.create({
        providerId,
        name: `${providerName} key ${index + 1}`,
        credentials: { apiKey, ...vars },
      })
    })

    for (const account of existing) {
      if (!matched.has(account.id)) {
        AccountManager.delete(account.id)
      }
    }
  }

  private ensureLocalAccount(providerId: string, providerName: string): void {
    const existing = AccountManager.getByProviderId(providerId, false)
    if (existing.length > 0) return
    AccountManager.create({
      providerId,
      name: `${providerName} (keyless)`,
      credentials: {},
    })
  }

  private buildProbeHeaders(entry: AggregateEntry, provider: Provider, apiKey?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...provider.headers,
    }
    if (apiKey) {
      const auth = aggregateAuthHeader(entry)
      headers[auth.header] = `${auth.prefix}${apiKey}`
    }
    if (entry.wire === 'anthropic-messages') {
      headers['anthropic-version'] = provider.headers?.['anthropic-version'] || '2023-06-01'
    }
    ensureOpencodeUserAgent(headers, provider.apiEndpoint, isHostBound() ? getHost().getVersion() : '')
    return headers
  }

  /** 聊天请求头：探测头 + JSON 内容类型，Keyed 条目带上指定账号的 Key。
   *
   * OpenCode 上游在鉴权之前先查会话亲和头（缺了直接 400 MissingSessionID，Key 都轮
   * 不到检查），所以测试路径必须与转发路径（forwarder.ts::buildHeaders）发同一组四同
   * 值头。测试没有客户端会话上下文，按账号派生稳定值 —— 与亲和性「同一会话钉同一后
   * 端」的语义一致：同一账号永远得到同一个值。非 OpenCode 上游一个头都不加。
   */
  private buildChatHeaders(
    entry: AggregateEntry,
    provider: Provider,
    account?: Account,
    requestUrl?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.buildProbeHeaders(entry, provider, account?.credentials.apiKey),
      ...opencodeAffinityHeaders({
        baseUrl: requestUrl ?? provider.apiEndpoint,
        accountId: account?.id,
      }),
    }
    // 模型测试没有入站客户端；非 OpenCode 上游不碰 UA。
    ensureOpencodeUserAgent(
      headers,
      requestUrl ?? provider.apiEndpoint,
      isHostBound() ? getHost().getVersion() : '',
    )
    return headers
  }

  /** 已存 Key 的展示列表：密钥只以掩码出现，状态与最近使用时间照实给出。 */
  private listKeys(providerId: string): AggregateKeyInfo[] {
    const declared = getAggregateEntry(providerId)?.pathVars ?? []
    return AccountManager.getByProviderId(providerId, true)
      .filter(account => Boolean(account.credentials.apiKey))
      .map(account => {
        const pathVars: Record<string, string> = {}
        for (const variable of declared) {
          const value = account.credentials[variable.name]
          if (value) pathVars[variable.name] = value
        }
        return {
          id: account.id,
          name: account.name,
          maskedKey: maskKey(account.credentials.apiKey),
          status: account.status,
          createdAt: account.createdAt,
          ...(account.lastUsed ? { lastUsed: account.lastUsed } : {}),
          ...(account.errorMessage ? { errorMessage: account.errorMessage } : {}),
          ...(Object.keys(pathVars).length > 0 ? { pathVars } : {}),
          // 声明额度已经过主进程归一并落在账号上，这里只透传，不再归一一次。
          ...(account.declaredQuota && account.declaredQuota.length > 0
            ? { declaredQuota: account.declaredQuota }
            : {}),
        }
      })
  }

  /**
   * 按用户显式点击取一把聚合 Key 的明文。明细接口只给掩码，避免把所有凭据
   * 常驻在渲染层；这里逐把取，且只认聚合供应商名下的账号，不记日志。
   */
  getKey(accountId: string): { success: boolean; key?: string; reason?: string } {
    const account = AccountManager.getById(accountId, true)
    if (!account || typeof account.credentials.apiKey !== 'string' || account.credentials.apiKey === '') {
      return { success: false, reason: 'api_key_not_found' }
    }
    const provider = storeManager.getProviderById(account.providerId)
    if (!provider || provider.type !== 'aggregate') {
      return { success: false, reason: 'api_key_not_found' }
    }
    return { success: true, key: account.credentials.apiKey }
  }

  /**
   * 用一把指定 Key 探测模型清单。只有 401/403 才说明 Key 被拒；404/网络失败
   * 只能说明这家没提供可用的清单端点，不能据此判 Key 无效，所以分开报告。
   * 公开模型目录（如 TokenRouter 的 `/api/pricing`）匿名可读，Key 校验必须走
   * 条目单独声明的 `keyProbeUrl`，否则任何字符串都会看起来是有效 Key。
   */
  private async probeKey(
    entry: AggregateEntry,
    provider: Provider,
    credentials: Record<string, string>,
  ): Promise<
    | { kind: 'ok' }
    | { kind: 'auth'; detail: string }
    | { kind: 'http'; detail: string }
    | { kind: 'unreachable'; detail: string }
  > {
    const modelsPath = entry.keyProbeUrl ?? entry.modelsUrl ?? '/models'
    const endpoint = resolveAggregateEndpoint(provider, credentials)
    if (endpoint.missing.length > 0) {
      return { kind: 'unreachable', detail: aggregateEndpointMissingMessage(endpoint.missing) }
    }
    const url = /^https?:\/\//i.test(modelsPath)
      ? modelsPath
      : `${trimmed(endpoint.url)}${modelsPath.startsWith('/') ? '' : '/'}${modelsPath}`
    try {
      const response = await axios.get(url, {
        headers: this.buildProbeHeaders(entry, provider, credentials.apiKey),
        timeout: PROBE_TIMEOUT_MS,
        validateStatus: () => true,
      })
      // 401/403 必须带上上游原文（先脱敏再拼）：天翼网关会回
      // `api_key_not_found`「ApiKey不正确，请使用正确的ApiKey」，只显示
      // 「HTTP 401」用户无法区分是 Key 填错、服务未开启还是用错了端点。
      const detail = redactSecrets(`HTTP ${response.status}${errorMessageOf(response.data)}`, [credentials.apiKey])
      if (response.status === 401 || response.status === 403) {
        return { kind: 'auth', detail }
      }
      if (response.status >= 400) {
        return { kind: 'http', detail }
      }
      return { kind: 'ok' }
    } catch (error) {
      return {
        kind: 'unreachable',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 记录当前暴露的上游模型 id（按 supportedModels 的顺序）。 */
  private currentUpstreamIds(provider: Provider): string[] {
    const mappings = provider.modelMappings ?? {}
    const ids = (provider.supportedModels ?? []).map(name => mappings[name] ?? name)
    return [...new Set(ids.filter(id => Boolean(id)))]
  }

  /**
   * Probes the endpoint's model list. Keyed entries try every stored key in
   * turn and answer with the first valid one, so a dead key never blocks model
   * discovery while a good one exists.
   *
   * The catalogue declares `modelsUrl` for only part of the entries; when it is
   * absent, the OpenAI-compatible convention `<baseUrl>/models` is requested
   * against the endpoint the user actually configured. A vendor that does not
   * serve it answers with an HTTP status, which the UI reports verbatim.
   * `modelsUrl` may be a public catalogue (TokenRouter `/api/pricing`); key
   * validity is still checked through `keyProbeUrl` in `probeKey`.
   */
  private async probe(
    entry: AggregateEntry,
    provider: Provider,
  ): Promise<{ ok: true; models: { displayName: string; actualModelId: string }[] } | { ok: false; result: AggregateOperationResult }> {
    const modelsPath = entry.modelsUrl ?? '/models'

    const keyedAccounts = entry.authKind === 'apiKey'
      ? AccountManager.getByProviderId(entry.id, true).filter(account => Boolean(account.credentials.apiKey))
      : []
    if (entry.authKind === 'apiKey' && keyedAccounts.length === 0) {
      return { ok: false, result: { success: false, reason: 'missing_api_key' } }
    }
    const candidates: (Account | undefined)[] = entry.authKind === 'apiKey' ? keyedAccounts : [undefined]

    const reader: ModelsFetchReader = entry.modelsReader ?? (entry.id === 'kilo' ? 'openai-free-list' : 'auto')
    let lastFailure: AggregateOperationResult | null = null
    let lastFailureUrl: string | undefined

    for (const account of candidates) {
      // 地址按这把 Key 的凭据展开：路径里带账号的上游，换 Key 就是换账号。
      const endpoint = resolveAggregateEndpoint(provider, account?.credentials)
      if (endpoint.missing.length > 0) {
        return {
          ok: false,
          result: {
            success: false,
            reason: 'missing_endpoint_var',
            detail: aggregateEndpointMissingMessage(endpoint.missing),
          },
        }
      }
      const url = /^https?:\/\//i.test(modelsPath)
        ? modelsPath
        : `${trimmed(endpoint.url)}${modelsPath.startsWith('/') ? '' : '/'}${modelsPath}`
      try {
        const response = await withTransientNetworkRetry(
          () =>
            axios.get(url, {
              headers: this.buildProbeHeaders(entry, provider, account?.credentials.apiKey),
              timeout: PROBE_TIMEOUT_MS,
              validateStatus: () => true,
            }),
          url,
        )

        if (response.status >= 400) {
          // 405/501：这条 URI 不接 GET —— 该上游根本没有模型清单（Cloudflare 的 OpenAI
          // 兼容面只开 chat/completions，`GET .../ai/v1/models` 回 405 code 7001），
          // 不是它拒绝了我们的请求。404 不并进来：路径写错与「没有清单」是两件事。
          if (response.status === 405 || response.status === 501) {
            return { ok: false, result: { success: false, reason: 'no_model_list' } }
          }
          // 401/403 是这把 Key 的问题，换下一把；其余状态码同样换，最后的失败拼上尝试次数。
          // 带上游正文（先脱敏再拼：401 正文可能反射请求里的 Key）——否则用户只看到
          // 「所有已存 Key 都被端点拒绝」而不知道端点到底说了什么（如天翼网关的
          // `api_key_not_found`「ApiKey不正确，请使用正确的ApiKey」）。与 testModel 同一套。
          lastFailure = {
            success: false,
            reason: response.status === 401 || response.status === 403 ? 'invalid_api_key' : 'http_status',
            detail: redactSecrets(`HTTP ${response.status}${errorMessageOf(response.data)}`, [
              account?.credentials.apiKey,
            ]),
          }
          lastFailureUrl = url
          continue
        }

        const parsed = readModelList(response.data, reader)
        if (!parsed.ok) {
          // 响应形状与 Key 无关：解析不出来就直接报，不必再换 Key。
          return { ok: false, result: { success: false, reason: parsed.reason } }
        }
        return { ok: true, models: parsed.models }
      } catch (error) {
        // 网络错误同样与 Key 无关，重试下一把只会重复等待（同一发请求的瞬时重试已在上面做过）。
        const { kind, detail } = classifyNetworkError(error, url)
        storeManager.addLog(
          'warn',
          `聚合上游模型清单探测失败 ${entry.id} ${url}：${kind} ${error instanceof Error ? error.message : String(error)}`,
          { data: { entryId: entry.id, url, kind } },
        )
        return {
          ok: false,
          result: {
            success: false,
            reason: 'network_error',
            detail,
            errorKind: kind,
          },
        }
      }
    }

    if (lastFailure && lastFailure.reason === 'invalid_api_key' && candidates.length > 1) {
      lastFailure = {
        ...lastFailure,
        detail: `${lastFailure.detail ?? ''} (${candidates.length} keys tried)`.trim(),
      }
    }
    // 端点拒绝（401/403/其它 4xx/5xx）此前只进 UI、不落盘：事后无从查「当时到底被端点
    // 拒绝了什么、拒绝理由是什么」。与网络错误同一条理由，这里补一条 app 日志（正文已脱敏）。
    if (lastFailure && (lastFailure.reason === 'invalid_api_key' || lastFailure.reason === 'http_status')) {
      storeManager.addLog(
        'warn',
        `聚合上游模型清单探测被端点拒绝 ${entry.id} ${lastFailureUrl ?? ''}：${lastFailure.detail ?? ''}`,
        { data: { entryId: entry.id, url: lastFailureUrl, reason: lastFailure.reason } },
      )
    }
    return { ok: false, result: lastFailure ?? { success: false, reason: 'network_error' } }
  }
}

export const aggregateProviderManager = new AggregateProviderManager()
