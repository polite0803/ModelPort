import { useState, useMemo, useCallback, memo, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useProvidersStore } from '@/stores/providersStore'
import { useProxyStore } from '@/stores/proxyStore'
import { useToast } from '@/hooks/use-toast'
import { Search, Copy, CheckCircle2, XCircle, Cpu, Check, Square, Database, ChevronLeft, ChevronRight, Loader2, Ban, Wifi, RefreshCw, Star } from 'lucide-react'
import { cn } from '@/lib/utils'
import { weightTone } from '@/lib/costTone'
import { networkErrorText } from '@/lib/networkErrorText'
import { Switch } from '@/components/ui/switch'
import type { Account, CatalogueModel } from '@/types/electron'
import type { ProviderModelTestResult, ProviderModelSyncResult, ModelCapabilityHint, KeyModels } from '@shared/types'
import type { ChannelCredits, CostBucket } from '@shared/channels'
import { costBucketOf } from '@shared/channels'
import {
  discountWindowLabel,
  effectiveCostOf,
  isDiscountWindowActive,
  type DiscountWindow,
} from '@shared/discountWindow'
import { useDiscountClock } from '@/hooks/useDiscountClock'
import type { AggregateCostClass } from '@shared/aggregateCost'
import type { AvailabilityBlock } from '@shared/modelRouteName'
import { aggregateCostOf, costBucketOfAggregateClass } from '@shared/aggregateCost'
import { aggregateDiscountWindowOf } from '@shared/aggregate'
import modelMappingIcon from '@/assets/providers/model-mapping.svg'

const providerIcons: Record<string, string> = {
  mapping: modelMappingIcon,
}

/**
 * 模型类型。只有上游目录**明确声明**图片输入时才是 `multimodal`，
 * 明确声明不支持时才是 `text`，其余一律 `unknown` —— 不按模型名猜。
 */
type Modality = 'multimodal' | 'text' | 'unknown'

/**
 * 一个模型的价格读数里**随时间变**的那部分：窗口 + 两侧的价。
 *
 * 与 `weight` 分开存是因为两者的时态不同：`weight` 是采集那一刻的价，
 * 这三格说明「另一个价什么时候生效」。行上印的必须是按本地时钟算出的此刻价
 * （`effectiveCostOf`），否则夜里折扣开着时行上还印白天的数。
 */
interface TimeVaryingTags {
  window?: DiscountWindow
  promoWeight?: number
  baseWeight?: number
}

function toModality(declared: boolean | undefined): Modality {
  if (declared === true) return 'multimodal'
  if (declared === false) return 'text'
  return 'unknown'
}

/** 颜色分档与路由编辑器共用（`lib/costTone.ts`），分档判据仍是 `costBucketOf`。 */

interface ModelInfo {
  id: string
  name: string
  providerId: string
  providerName: string
  accountId?: string
  accountName?: string
  status: 'available' | 'unavailable' | 'stopped'
  /** false = 已停用：不进任何路由的候选池，也不能被点名，但仍在列表里以便重新启用 */
  served: boolean
  /** 目录行的来源；undefined 且没有 `alias` 的行（不该存在）不渲染开关 */
  source?: 'builtin' | 'custom' | 'fetched'
  /** 来自渠道包目录的模态声明；没有声明时为 unknown */
  modality: Modality
  /** 上游消耗权重为 0 才是免费；undefined 表示没有费用信息，不能当成免费 */
  free?: boolean
  /** 上游生效倍率；缺失表示渠道没报，不能当成 0 */
  weight?: number
  /**
   * 折扣窗口（渠道报的或手工标注的）。有窗口时 `weight` 只是**采集那一刻**的价，
   * 行上要印的是 `effectiveCostOf` 算出来的此刻价 —— 否则夜里折扣开着，本页
   * 还写着白天的价，与真正决定派发的那一侧相反。
   */
  discountWindow?: DiscountWindow
  /** 窗口内价与窗口外价，供行上印 `x原→x折` 与「到点切换」的说明。 */
  promoWeight?: number
  baseWeight?: number
  /** 倍率来自手工标注（manual > 渠道）；界面要说清出处，否则「同步会覆盖标注」会被误解 */
  weightManual?: boolean
  /** 模型管理页单独翻开的「重点」开关：路由会把所有重点模型按等份纳入硬配额。 */
  keyModel?: boolean
  /** 折扣窗口的可读说明（`discountWindowLabel`）；没有时变价时缺省。 */
  priceWindow?: string
  /** 窗口此刻是否开着：徽标据此换色，开着才算「现在就是这个价」。 */
  priceWindowOpen?: boolean
  /** 这一行有没有「倍率」这个概念：账号渠道有，聚合走成本分类，别名/自定义没有 */
  weightApplicable: boolean
  /** 聚合条目的成本分类（只有聚合行有），行上按它显示免费/套餐内/按量/未标注 */
  costClass?: AggregateCostClass
  /**
   * 上游真实模型名（`<provider>/<内部 id>` 形状的键由调用方拼）。可用性快照
   * （限流镜像 / 额度标记）按它查行 —— 与 freeFlags 等目录事实同一把钥匙。
   */
  actualModelId?: string
  /** 与路由同口径的消耗档位：免费/低倍率/基准/高倍率/未知 */
  costBucket: CostBucket
  /**
   * 模型映射别名的键。有这一格才说明这行是别名：它的启用位落在映射表自身的
   * `disabled` 上（别名不归任何供应商目录管，`excludedModels` 记不到它）。
   */
  alias?: string
}

interface ModelRowProps {
  model: ModelInfo
  isSelected: boolean
  onSelect: (modelId: string) => void
  t: (key: string, params?: Record<string, any>) => string
  /** 供应商维度的当前余额/积分；缺省表示上游没有这份数据 */
  credits: Record<string, ChannelCredits | 'loading'>
  onToggleServed: (model: ModelInfo, served: boolean) => void
  /** 模型管理页的「重点」开关；与能力标注独立 */
  onToggleKeyModel: (model: ModelInfo, enabled: boolean) => void
  /** 这一行正在测试 */
  testing: boolean
  /** 任何一行在测试：同一时刻只放一条真实请求出去 */
  testBusy: boolean
  /** 最近一次测试结果；缺省 = 还没测过 */
  testResult?: ProviderModelTestResult
  /** 此刻被什么挡住（渠道限流镜像 / 聚合额度活标记）；缺省 = 没有读数，正常可派 */
  blocked?: AvailabilityBlock
  onTestModel: (model: ModelInfo) => void
}

/** 测试/同步失败的机读原因 → 文案 key。未登记的原因不硬猜，只显示 detail。 */
const MODEL_REASON_KEYS: Record<string, string> = {
  unknown_provider: 'models.testReasonUnknownProvider',
  unknown_entry: 'models.testReasonUnknownProvider',
  not_configured: 'models.testReasonNotConfigured',
  unknown_model: 'models.testReasonUnknownModel',
  no_active_account: 'models.testReasonNoAccount',
  missing_api_key: 'models.testReasonMissingKey',
  invalid_api_key: 'models.testReasonInvalidKey',
  http_status: 'models.testReasonUpstream',
  channel_runtime_stopped: 'models.testReasonChannelStopped',
  upstream_error: 'models.testReasonUpstream',
  network_error: 'models.testReasonNetwork',
  timeout: 'models.testReasonTimeout',
  invalid_request: 'models.testReasonInvalid',
  unsupported: 'models.testReasonUnsupported',
  empty: 'models.syncReasonEmpty',
  custom_no_source: 'models.syncReasonNoSource',
}

/** 同步失败的一行文案：reason 有登记就翻译，否则退回主进程给的 detail。 */
function syncReasonText(
  result: ProviderModelSyncResult,
  t: (key: string, params?: Record<string, any>) => string
): string {
  // 网络层有归层结果时出对应人话一句话（细节已落 app 日志），不走裸 detail。
  const networkText = networkErrorText(result.errorKind, t)
  if (networkText !== undefined) return networkText
  const key = result.reason === undefined ? undefined : MODEL_REASON_KEYS[result.reason]
  if (key !== undefined) return t(key)
  return result.detail ?? result.reason ?? t('models.testReasonUnsupported')
}

/** 聚合行的成本分类 → 文案 key（与聚合详情页同一套说法）。 */
const AGGREGATE_COST_LABELS: Record<AggregateCostClass, string> = {
  free: 'aggregate.manage.models.costFree',
  included: 'aggregate.manage.models.costIncluded',
  priced: 'aggregate.manage.models.costPriced',
  unknown: 'aggregate.manage.models.costUnknown',
}

/** 悬停解释；`free` 用旁边的「免费」徽标已足够，不再加提示。 */
const AGGREGATE_COST_HINTS: Partial<Record<AggregateCostClass, string>> = {
  included: 'aggregate.manage.models.costIncludedHint',
  priced: 'aggregate.manage.models.costPricedHint',
  unknown: 'aggregate.manage.models.costUnknownHint',
}

const PAGE_SIZE = 50

const ModelRow = memo(({
  model,
  isSelected,
  onSelect,
  t,
  credits,
  onToggleServed,
  onToggleKeyModel,
  testing,
  testBusy,
  testResult,
  blocked,
  onTestModel,
}: ModelRowProps) => {
  const providerIcon = providerIcons[model.providerId]
  const credit = credits[model.providerId]
  // 别名行没有固定供应商时（映射表未指定 preferredProviderId）没有可测的落点。
  const testable = model.source !== undefined || model.providerId !== 'mapping'
  const testReasonKey = testResult?.reason === undefined ? undefined : MODEL_REASON_KEYS[testResult.reason]
  const testNetworkText = testResult === undefined ? undefined : networkErrorText(testResult.errorKind, t)
  const testTitle = testResult === undefined
    ? t('models.testHint')
    : testNetworkText ??
      [
        testReasonKey === undefined ? undefined : t(testReasonKey),
        testResult.detail,
      ].filter((part): part is string => typeof part === 'string' && part !== '').join(' · ')

  return (
    <TableRow 
      className={cn(
        'cursor-pointer hover:bg-muted/50',
        isSelected && 'bg-muted',
        !model.served && 'opacity-60'
      )}
      onClick={() => onSelect(model.id)}
    >
      <TableCell>
        {isSelected ? (
          <Check className="h-4 w-4 text-primary" />
        ) : (
          <Square className="h-4 w-4 text-muted-foreground" />
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2 flex-wrap">
          <code className="text-sm bg-muted px-2 py-1 rounded">
            {model.name}
          </code>
          {/* 费用一栏：账号渠道按倍率（手工标注优先），聚合按成本分类；
              别名/自定义供应商没有倍率这个概念 —— 显示「不适用」而不是「未标注」，
              否则「按构造补不上」的行会把缺口统计撑成一个假的待办。 */}
          {model.weight !== undefined ? (
            // 印「此刻生效」的价：窗口开着是本该印折后价的那一刻，窗口外是原价。
            // `x原→x折` 的形状只在两侧都报过、且确实不同时出现。
            <Badge
              variant="outline"
              className={model.free === true ? 'text-success' : weightTone(model.weight)}
              title={model.weightManual === true ? t('models.weightManualHint') : undefined}
            >
              {model.baseWeight !== undefined
                && model.baseWeight !== model.weight
                && model.priceWindowOpen === true
                ? `x${model.baseWeight}→x${model.weight}`
                : `x${model.weight}`}
            </Badge>
          ) : model.costClass !== undefined ? (
            <Badge
              variant="outline"
              className={
                model.costClass === 'free'
                  ? 'text-success'
                  : model.costClass === 'unknown'
                    ? 'text-muted-foreground'
                    : undefined
              }
              title={
                AGGREGATE_COST_HINTS[model.costClass] === undefined
                  ? undefined
                  : t(AGGREGATE_COST_HINTS[model.costClass]!)
              }
            >
              {t(AGGREGATE_COST_LABELS[model.costClass])}
            </Badge>
          ) : model.weightApplicable ? (
            <Badge
              variant="outline"
              className="text-muted-foreground"
              title={t('models.weightUnknownHint')}
            >
              {t('models.costUnknown')}
            </Badge>
          ) : (
            <Badge
              variant="outline"
              className="text-muted-foreground"
              title={t('models.weightNotApplicable')}
            >
              —
            </Badge>
          )}
          {model.free === true && model.costClass === undefined && (
            <Badge variant="outline" className="text-success">
              {t('models.free')}
            </Badge>
          )}
          {model.priceWindow !== undefined && (
            <Badge
              variant="outline"
              className={`text-[10px] ${model.priceWindowOpen === true ? 'text-info' : 'text-muted-foreground'}`}
              title={t('channels.models.offPeakHint')}
            >
              {t('channels.models.offPeak', { window: model.priceWindow })}
            </Badge>
          )}
          {model.modality === 'multimodal' && (
            <Badge variant="secondary">{t('models.multimodal')}</Badge>
          )}
          {/* 此刻被挡（渠道限流 / 聚合额度标记）：与选路同一份读数。事实带时刻、
              推算带「约」，没有时刻的原因只写原因 —— 与路由页 `blockLabel` 同一口径。 */}
          {blocked !== undefined && (
            <Badge
              variant="outline"
              className="text-amber-600 dark:text-amber-400"
              title={t('models.blockedHint', {
                reason: t(blocked.reason === 'rate_limited' ? 'models.blockedRateLimited' : 'models.blockedQuota'),
              })}
            >
              {blocked.reason === 'rate_limited'
                ? t('models.blockedRateLimitedShort')
                : t('models.blockedQuotaShort')}
              {blocked.until !== undefined
                ? ` · ${new Date(blocked.until).toLocaleString([], {
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}${blocked.untilSource === 'estimated' ? t('models.blockedApproxSuffix') : ''}`
                : ''}
            </Badge>
          )}
        </div>
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          {providerIcon ? (
            <img 
              src={providerIcon} 
              alt={model.providerName} 
              className="h-4 w-4 object-contain"
            />
          ) : (
            <Database className="h-4 w-4 text-muted-foreground" />
          )}
          <Badge variant="outline">{model.providerName}</Badge>
          {/* 上标：供应商当前可用的余额/积分，来自渠道包的 credits.balances */}
          {credit === 'loading' ? (
            <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
          ) : typeof credit?.remaining === 'number' ? (
            <sup
              className="text-[10px] font-medium tabular-nums text-muted-foreground"
              title={`${t('models.providerCredits')}: ${credit.remaining}`}
            >
              {credit.remaining}
            </sup>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        {model.accountName ? (
          <span className="text-sm">{model.accountName}</span>
        ) : (
          <span className="text-sm text-muted-foreground">-</span>
        )}
      </TableCell>
      {/* 重点是独立的派发意图开关，不进「标注」对话框：标注回答「能做什么」，
          这里回答「要不要给它硬配额」。只有供应商目录里的模型能标，别名没有落点。 */}
      <TableCell>
        <Button
          variant="ghost"
          size="sm"
          className={cn('h-7 px-2', model.keyModel === true && 'text-warning')}
          disabled={model.source === undefined}
          title={model.source === undefined
            ? t('models.keyModelUnavailableHint')
            : t('models.keyModelHint')}
          onClick={(event) => {
            event.stopPropagation()
            onToggleKeyModel(model, model.keyModel !== true)
          }}
        >
          <Star
            className="mr-1.5 h-3.5 w-3.5"
            {...(model.keyModel === true ? { fill: 'currentColor' } : {})}
          />
          {model.keyModel === true ? t('models.keyModelOn') : t('models.keyModelOff')}
        </Button>
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          {(model.source !== undefined || model.alias !== undefined) && (
            <Switch
              checked={model.served}
              onCheckedChange={(checked) => onToggleServed(model, checked)}
              onClick={(event) => event.stopPropagation()}
              aria-label={t('models.serveToggle')}
            />
          )}
          {model.status === 'stopped' ? (
            <>
              <Ban className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm text-muted-foreground">{t('models.stopped')}</span>
            </>
          ) : model.status === 'available' ? (
            <>
              <CheckCircle2 className="h-4 w-4 text-success" />
              <span className="text-sm text-success">{t('models.available')}</span>
            </>
          ) : (
            <>
              <XCircle className="h-4 w-4 text-error" />
              <span className="text-sm text-error">{t('models.unavailable')}</span>
            </>
          )}
        </div>
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2"
            disabled={testBusy || !testable}
            title={testable ? t('models.testHint') : t('models.testUnavailableHint')}
            onClick={(event) => {
              event.stopPropagation()
              onTestModel(model)
            }}
          >
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Wifi className="h-3.5 w-3.5" />
            )}
            {testing ? t('models.testing') : t('models.testModel')}
          </Button>
          {testResult !== undefined && (
            <span
              className={cn(
                'text-xs',
                testResult.success
                  ? 'text-success'
                  : 'max-w-[9rem] truncate text-error',
              )}
              title={testTitle}
            >
              {testResult.success
                ? `${testResult.latencyMs ?? 0} ms`
                : t('models.testFailed')}
            </span>
          )}
        </div>
      </TableCell>
    </TableRow>
  )
})

ModelRow.displayName = 'ModelRow'

export function ModelList() {
  const { t } = useTranslation()
  const { providers, accounts, modelsLastUpdated, setProviders, setAccounts, setModelsLastUpdated } = useProvidersStore()
  const { modelMappings, setModelMappings } = useProxyStore()
  const { toast } = useToast()
  
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedProvider, setSelectedProvider] = useState<string>('all')
  const [selectedModels, setSelectedModels] = useState<Set<string>>(new Set())
  const [selectAll, setSelectAll] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [catalogueMap, setCatalogueMap] = useState<Record<string, CatalogueModel[]>>({})
  const [serving, setServing] = useState(false)
  /** 「同步模型」进行中：一次只跑一轮，按钮同时被禁用 */
  const [syncingModels, setSyncingModels] = useState(false)
  /** 正在测的那一行；同一时刻只发一条真实测试请求 */
  const [testingModelId, setTestingModelId] = useState<string | null>(null)
  /** 行 id -> 最近一次测试结果（不落盘：这是现场读数，不是配置） */
  const [testResults, setTestResults] = useState<Record<string, ProviderModelTestResult>>({})
  const [modalityFilter, setModalityFilter] = useState<'all' | Modality>('all')
  const [costFilter, setCostFilter] = useState<'all' | CostBucket>('all')
  /** 启用状态筛选：served = 对外广告且参与路由，stopped = 已停用 */
  const [servedFilter, setServedFilter] = useState<'all' | 'served' | 'stopped'>('all')
  /** `<provider>/<model>` -> 上游是否消耗权重为 0；缺失表示没有费用信息 */
  const [freeFlags, setFreeFlags] = useState<Record<string, boolean>>({})
  /** `<provider>/<model>` -> 上游生效倍率；缺失表示渠道没报，不是 0 */
  const [weightFlags, setWeightFlags] = useState<Record<string, number>>({})
  /**
   * `<provider>/<model>` -> 时变价（窗口 + 窗口内价 + 窗口外价）。
   *
   * 倍率与窗口必须一起存：只存采集那一刻的 `weight` 是旧实现的缺陷 —— 夜里
   * 折扣开着，行上还印着白天的价，与真正决定派发的那一侧恰好相反。
   */
  const [priceFlags, setPriceFlags] = useState<Record<string, TimeVaryingTags>>({})
  /** `<entryId>/<modelId>` -> 聚合成本分类；行上与路由同口径，不拿「未标注倍率」糊过去 */
  const [costClasses, setCostClasses] = useState<Record<string, AggregateCostClass>>({})
  /** providerId -> 展示名 -> 手工标注：倍率/免费按 manual > 渠道目录 合并 */
  const [modelMarks, setModelMarks] = useState<Record<string, Record<string, ModelCapabilityHint>>>({})
  /** 模型管理页的「重点」名单：派发意图，与能力标注分开存、分开展示 */
  const [keyModels, setKeyModels] = useState<KeyModels>({})

  /** `<provider>/<model>` -> 目录是否声明接受图片；缺失表示没有这份信息 */
  const [modalityFlags, setModalityFlags] = useState<Record<string, boolean>>({})
  /** provider id -> 该供应商当前余额/积分（渠道包 credits.balances） */
  const [credits, setCredits] = useState<Record<string, ChannelCredits | 'loading'>>({})
  /**
   * `<provider>/<model>` -> 此刻被什么挡住（渠道限流镜像 / 聚合额度活标记）。
   *
   * 与选路同一份读数（`availability:blocks`），「使用前」就知道哪个模型派不出去、
   * 什么时候回来。每 60s 重取一次：镜像与标记都是分钟级粒度，无需更快。
   */
  const [availabilityBlocks, setAvailabilityBlocks] = useState<Record<string, AvailabilityBlock>>({})

  /**
   * 折扣窗口的边界时刻：本页印的是**此刻生效**的倍率，所以窗口一开一关必须重绘。
   * 固定轮询等于拿整页重渲染换一个一天变两次的数字；`useDiscountClock` 只在
   * 边界上醒一次（与渠道页同一个 hook，两页不可能在边界上错开）。
   */
  const priceWindows = useMemo<DiscountWindow[]>(() => [
    ...Object.values(priceFlags).map(tags => tags.window).filter((window): window is DiscountWindow => window !== undefined),
    ...Object.values(modelMarks)
      .flatMap(byName => Object.values(byName).map(mark => mark.discountWindow))
      .filter((window): window is DiscountWindow => window !== undefined),
  ], [priceFlags, modelMarks])
  const priceClock = useDiscountClock(priceWindows)
  
  /** 该页可能直接由导航进入，供应商与账号得自己取一次 */
  useEffect(() => {
    if (!window.electronAPI?.providers?.getAll || !window.electronAPI.accounts?.getAll) return
    let cancelled = false
    Promise.all([
      window.electronAPI.providers.getAll(),
      window.electronAPI.accounts.getAll(),
    ])
      .then(([providersData, accountsData]) => {
        if (cancelled) return
        setProviders(providersData)
        setAccounts(accountsData)
      })
      .catch((error) => console.error('Failed to load providers for the model list:', error))
    return () => {
      cancelled = true
    }
  }, [setProviders, setAccounts])

  const loadCatalogue = useCallback(async () => {
    try {
      const enabledProviders = providers.filter(p => p.enabled)
      const newMap: Record<string, CatalogueModel[]> = {}
      
      for (const provider of enabledProviders) {
        try {
          const models = await window.electronAPI.providers.getModelCatalogue(provider.id)
          newMap[provider.id] = models
        } catch (error) {
          console.error(`Failed to load models for provider ${provider.id}:`, error)
          newMap[provider.id] = []
        }
      }
      
      setCatalogueMap(newMap)
    } catch (error) {
      console.error('Failed to load model catalogue:', error)
    }
  }, [providers])
  
  useEffect(() => {
    loadCatalogue()
  }, [loadCatalogue, modelsLastUpdated])

  /**
   * Catalogue facts come only from upstream declarations: the channel pack
   * reports `free` and `supportsImage` per model, and the aggregate registry
   * ships `freeModelsHint` per endpoint. Every other catalogue carries neither,
   * so a missing key stays "unknown" instead of being guessed.
   */
  const loadCatalogueFacts = useCallback(async () => {
    const free: Record<string, boolean> = {}
    const weights: Record<string, number> = {}
    const prices: Record<string, TimeVaryingTags> = {}
    const images: Record<string, boolean> = {}
    const classes: Record<string, AggregateCostClass> = {}
    const channelProviders = providers.filter(p => p.enabled && p.type === 'account')
    await Promise.all(channelProviders.map(async (provider) => {
      try {
        const result = await window.electronAPI.channels.models(provider.id)
        for (const model of result.models ?? []) {
          const key = `${provider.id}/${model.id}`
          free[key] = model.free
          if (model.weight !== undefined) weights[key] = model.weight
          // 只有渠道真的报了时变价才登记：没有窗口时 `weight` 就是唯一答案。
          if (model.discountWindow !== undefined || model.promoWeight !== undefined || model.baseWeight !== undefined) {
            prices[key] = {
              ...(model.discountWindow === undefined ? {} : { window: model.discountWindow }),
              ...(model.promoWeight === undefined ? {} : { promoWeight: model.promoWeight }),
              ...(model.baseWeight === undefined ? {} : { baseWeight: model.baseWeight }),
            }
          }
          if (model.supportsImage !== undefined) images[key] = model.supportsImage
        }
      } catch (error) {
        console.error(`Failed to load channel models for ${provider.id}:`, error)
      }
    }))
    try {
      // 聚合条目走同一个分类器：只认 `freeModelsHint` 会丢掉官方免费清单，
      // 于是本页与聚合页对同一个模型给出不一致的说法。
      // 注意只认 `free`，不认 `included`：本页只有「免费 / 未标注倍率」两种说法，
      // 没有「套餐内」这一档，把套餐内标成免费正是聚合页刻意避免的那个坑。
      const result = await window.electronAPI.aggregate.list()
      for (const entry of result.entries ?? []) {
        for (const model of entry.models ?? []) {
          const signal = aggregateCostOf({
            entryId: entry.id,
            modelId: model.id,
            ...(entry.freeModelsHint ? { freeModelsHint: entry.freeModelsHint } : {}),
          })
          const key = `${entry.id}/${model.id}`
          classes[key] = signal.class
          if (signal.class === 'free') free[key] = true
          // 聚合条目的时段折扣（注册表行 `discount`）：与账号渠道同一个投影 ——
          // 行查找按 `actualModelId`（即 `<entryId>/<model.id>`），与 costClasses
          // 同一把钥匙，所以同一行的倍率/免费/时变价三处同源。没有折扣的行
          // 什么都不登记：没有窗口时 `weight` 就是唯一答案。
          const discount = model.discount
          if (discount !== undefined) {
            const window = aggregateDiscountWindowOf(discount)
            if (window !== undefined) {
              if (discount.weight !== undefined || discount.baseWeight !== undefined) {
                prices[key] = {
                  window,
                  ...(discount.weight === undefined ? {} : { promoWeight: discount.weight }),
                  ...(discount.baseWeight === undefined ? {} : { baseWeight: discount.baseWeight }),
                }
              }
              if (discount.weight !== undefined) weights[key] = discount.weight
            }
          }
        }
      }
    } catch (error) {
      console.error('Failed to load aggregate cost classification:', error)
    }
    setFreeFlags(free)
    setWeightFlags(weights)
    setPriceFlags(prices)
    setModalityFlags(images)
    setCostClasses(classes)
  }, [providers])

  useEffect(() => {
    loadCatalogueFacts()
  }, [loadCatalogueFacts, modelsLastUpdated])

  // 可用性快照：只读内存表，60s 一拍。预热由 `routes:preview`/`routes:menu`
  // 处理器做，这里只读现成的镜像 —— 模型页不发任何上游请求。
  useEffect(() => {
    const api = window.electronAPI?.availability
    if (!api?.blocks) return
    let cancelled = false
    const load = () => {
      api.blocks()
        .then(result => {
          if (!cancelled && result.ok) setAvailabilityBlocks(result.blocks)
        })
        .catch(() => {
          // 快照是辅助读数，失败保持上一份（fail-open），不打扰页面。
        })
    }
    load()
    const timer = window.setInterval(load, 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  /**
   * 手工标注读一次：行上的倍率/免费必须显示路由实际使用的那一层
   * （`manual > 供应商记录`，见 `autoRouting::mergedHintOf`）。不读它，
   * 用户标注了倍率、路由也按它打了分，界面上却还写着「未标注倍率」。
   */
  useEffect(() => {
    const api = window.electronAPI?.providers
    if (!api?.getModelMarks) return
    let cancelled = false
    api.getModelMarks()
      .then(marks => {
        if (!cancelled) setModelMarks(marks)
      })
      .catch(error => console.error('Failed to load model marks:', error))
    return () => {
      cancelled = true
    }
  }, [modelsLastUpdated])

  /** 重点名单单独读：它不是能力标注，不能靠 getModelMarks 带回来。 */
  useEffect(() => {
    const api = window.electronAPI?.providers
    if (!api?.getKeyModels) return
    let cancelled = false
    api.getKeyModels()
      .then(table => {
        if (!cancelled) setKeyModels(table)
      })
      .catch(error => console.error('Failed to load key models:', error))
    return () => {
      cancelled = true
    }
  }, [modelsLastUpdated])

  /**
   * 余额/积分是**渠道级**数据，不是模型级：走渠道包的 `credits.balances`。
   * 没有账号的渠道不查；查不到（不支持/未登录/超时）就不显示上标，也不写 0。
   */
  const loadCredits = useCallback(async () => {
    const connected = providers.filter(p =>
      p.enabled && p.type === 'account' && accounts.some(account => account.providerId === p.id))
    if (connected.length === 0) {
      setCredits({})
      return
    }
    // stale-while-revalidate：已有旧值时不置 loading（同 Channels.tsx ——
    // 账号启停等触发的重刷不该让所有渠道的上标一起闪）。
    setCredits(current => {
      let next = current
      for (const provider of connected) {
        if (next[provider.id] === undefined) next = { ...next, [provider.id]: 'loading' }
      }
      return next
    })
    try {
      // 批量入口：一次管理面请求问完所有已连接渠道，而不是每渠道一笔。
      const values = await window.electronAPI.channels.creditsAll(connected.map(provider => provider.id))
      setCredits(current => ({ ...current, ...values }))
    } catch (error) {
      console.error('Failed to load channel credits:', error)
    }
  }, [providers, accounts])

  useEffect(() => {
    void loadCredits()
  }, [loadCredits, modelsLastUpdated])
  
  const modelList = useMemo(() => {
    const models: ModelInfo[] = []
    const enabledProviders = providers.filter(p => p.enabled)
    const addedModelNames = new Set<string>()
    const catalogueNames = new Set<string>()
    for (const provider of providers) {
      for (const name of provider.supportedModels || []) {
        catalogueNames.add(name)
      }
    }
    
    const accountMap = new Map<string, Account[]>()
    for (const account of accounts) {
      if (!accountMap.has(account.providerId)) {
        accountMap.set(account.providerId, [])
      }
      accountMap.get(account.providerId)!.push(account)
    }
    
    const activeProviderMap = new Map<string, boolean>()
    for (const provider of enabledProviders) {
      const providerAccounts = accountMap.get(provider.id) || []
      const hasActiveAccounts = providerAccounts.some(a => a.status === 'active')
      activeProviderMap.set(provider.id, hasActiveAccounts)
    }
    
    for (const provider of enabledProviders) {
      const catalogue = catalogueMap[provider.id] || []
      if (catalogue.length === 0) {
        continue
      }
      
      const providerAccounts = accountMap.get(provider.id) || []
      const hasActiveAccounts = activeProviderMap.get(provider.id) || false
      
      for (const model of catalogue) {
        const modelId = `${provider.id}-${model.displayName}`
        const status = !model.served ? 'stopped' : hasActiveAccounts ? 'available' : 'unavailable'
        addedModelNames.add(model.displayName)

        // 目录已用上游展示名，渠道事实仍按 `<channel>/<内部 id>`（即
        // actualModelId）记录，所以先按它查，再回落到展示名（内置供应商两者相同）。
        const channelFree = freeFlags[model.actualModelId] ?? freeFlags[model.displayName]
        const channelWeight = weightFlags[model.actualModelId] ?? weightFlags[model.displayName]
        const channelPrice = priceFlags[model.actualModelId] ?? priceFlags[model.displayName]
        const supportsImage = modalityFlags[model.actualModelId] ?? modalityFlags[model.displayName]
        // 手工标注只在写了的字段上覆盖渠道（与路由的 manual > record 同序）。
        const manual = modelMarks[provider.id]?.[model.displayName]
        const free = manual?.free ?? channelFree
        const weight = manual?.weight ?? channelWeight
        // 时变价同序合并：标注写了窗口就整组用标注的，否则用渠道报的。
        const price: TimeVaryingTags = manual?.discountWindow !== undefined
          ? {
              window: manual.discountWindow,
              ...(manual.promoWeight === undefined ? {} : { promoWeight: manual.promoWeight }),
              ...(manual.baseWeight === undefined ? {} : { baseWeight: manual.baseWeight }),
            }
          : channelPrice ?? {}
        // 与 `autoRouter::costSignalFor` 同一条推算，读的是**同一个函数**
        // （`shared/discountWindow.ts::effectiveCostOf`）：有窗口按本地时钟取窗口内/外的
        // 价，没窗口就是采集价。免费只在没有窗口时才是一句常量 —— 夜里 0 白天 0.29 的
        // 模型两边都带着 `free: true`，按常量读会把 24 小时都印成免费。
        const effective = effectiveCostOf({
          ...(weight === undefined ? {} : { weight }),
          ...(free === undefined ? {} : { free }),
          ...(price.window === undefined ? {} : { discountWindow: price.window }),
          ...(price.promoWeight === undefined ? {} : { promoWeight: price.promoWeight }),
          ...(price.baseWeight === undefined ? {} : { baseWeight: price.baseWeight }),
        }, priceClock)
        const costClass =
          provider.type === 'aggregate'
            ? costClasses[model.actualModelId] ?? costClasses[model.displayName]
            : undefined
        // 判定顺序同路由：免费 → 倍率 → 聚合分类 → 未知。
        const costBucket: CostBucket =
          effective.free
            ? 'free'
            : effective.weight !== undefined
              ? costBucketOf(effective.weight, false)
              : costClass !== undefined
                ? costBucketOfAggregateClass(costClass)
                : 'unknown'

        models.push({
          id: modelId,
          name: model.displayName,
          providerId: provider.id,
          providerName: provider.name,
          accountId: providerAccounts[0]?.id,
          accountName: providerAccounts[0]?.name,
          status,
          served: model.served,
          source: model.source,
          modality: toModality(supportsImage),
          free: effective.free || undefined,
          weight: effective.weight,
          // 可用性快照的键（`<providerId>/<内部模型 id>`）：与 freeFlags 等同一把钥匙，
          // 徽章据此找到自己的行。聚合条目是 `<entryId>/<model.id>`，同一形状。
          actualModelId: model.actualModelId,
          ...price,
          ...price.window === undefined
            ? {}
            : {
                priceWindow: discountWindowLabel(price.window, priceClock),
                priceWindowOpen: isDiscountWindowActive(price.window, priceClock),
              },
          weightManual: manual?.weight !== undefined,
          // 重点来自独立名单，不再从能力标注里读；两者互不覆盖。
          keyModel: keyModels[provider.id]?.includes(model.displayName) === true,
          weightApplicable: provider.type === 'account',
          costClass,
          costBucket,
        })
      }
    }
    
    // A name owned by a provider catalogue is that provider's model; the alias table
    // only carries names no provider lists (the syncs write catalogues, not mappings).
    for (const mapping of modelMappings) {
      if (!addedModelNames.has(mapping.requestModel) && !catalogueNames.has(mapping.requestModel)) {
        const owner = providers.find(p => p.id === mapping.preferredProviderId)
        models.push({
          id: `mapping-${mapping.requestModel}`,
          name: mapping.requestModel,
          providerId: owner ? owner.id : 'mapping',
          providerName: owner ? owner.name : (t('models.modelMapping') || 'Model Mapping'),
          accountId: mapping.preferredAccountId,
          accountName: mapping.preferredAccountId 
            ? (accounts.find(a => a.id === mapping.preferredAccountId)?.name)
            : undefined,
          status: mapping.disabled === true
            ? 'stopped'
            : (owner ? (activeProviderMap.get(owner.id) ? 'available' : 'unavailable') : 'available'),
          served: mapping.disabled !== true,
          alias: mapping.requestModel,
          modality: 'unknown',
          weightApplicable: false,
          costBucket: 'unknown',
        })
      }
    }
    
    return models
  }, [providers, accounts, modelMappings, catalogueMap, freeFlags, weightFlags, priceFlags, modalityFlags, modelMarks, keyModels, costClasses, priceClock, t])
  
  const filteredModels = useMemo(() => {
    let filtered = modelList
    
    if (selectedProvider !== 'all') {
      filtered = filtered.filter(m => m.providerId === selectedProvider)
    }
    
    if (modalityFilter !== 'all') {
      filtered = filtered.filter(m => m.modality === modalityFilter)
    }
    
    // 消耗档位与路由同口径：手工标注 > 渠道倍率 > 聚合成本分类；未知自成一档，
    // 既不是便宜也不是付费确定，折进任何一档都会误导选择
    if (costFilter !== 'all') {
      filtered = filtered.filter(m => m.costBucket === costFilter)
    }
    
    if (servedFilter !== 'all') {
      filtered = filtered.filter(m => (servedFilter === 'served' ? m.served : !m.served))
    }
    
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase()
      filtered = filtered.filter(m =>
        m.name.toLowerCase().includes(query) ||
        m.providerName.toLowerCase().includes(query)
      )
    }
    
    return filtered
  }, [modelList, selectedProvider, modalityFilter, costFilter, servedFilter, searchQuery])
  
  useEffect(() => {
    setCurrentPage(1)
    setSelectedModels(new Set())
    setSelectAll(false)
  }, [selectedProvider, modalityFilter, costFilter, servedFilter, searchQuery])
  
  const totalPages = useMemo(() => {
    return Math.ceil(filteredModels.length / PAGE_SIZE)
  }, [filteredModels.length])
  
  const paginatedModels = useMemo(() => {
    const startIndex = (currentPage - 1) * PAGE_SIZE
    return filteredModels.slice(startIndex, startIndex + PAGE_SIZE)
  }, [filteredModels, currentPage])
  
  const providerOptions = useMemo(() => {
    const enabledProviders = providers.filter(p => p.enabled)
    const options = [
      { value: 'all', label: t('models.allProviders') },
      ...enabledProviders.map(p => ({ value: p.id, label: p.name })),
    ]
    // 只有对不上任何真实供应商的映射才需要「模型映射」这个类目
    if (modelList.some(m => m.providerId === 'mapping')) {
      options.push({ value: 'mapping', label: t('models.modelMapping') || 'Model Mapping' })
    }
    return options
  }, [providers, modelList, t])

  useEffect(() => {
    if (!providerOptions.some(option => option.value === selectedProvider)) {
      setSelectedProvider('all')
    }
  }, [providerOptions, selectedProvider])
  
  const handleSelectAll = useCallback(() => {
    const newSelectAll = !selectAll
    setSelectAll(newSelectAll)
    // 圈的是筛选后的全部行，不只是当前这一页
    setSelectedModels(newSelectAll ? new Set(filteredModels.map(m => m.id)) : new Set())
  }, [selectAll, filteredModels])
  
  const handleSelectModel = useCallback((modelId: string) => {
    const newSelected = new Set(selectedModels)
    if (newSelected.has(modelId)) {
      newSelected.delete(modelId)
    } else {
      newSelected.add(modelId)
    }
    setSelectedModels(newSelected)
    setSelectAll(newSelected.size === filteredModels.length)
  }, [selectedModels, filteredModels.length])

  /**
   * 停用 = 不进任何路由的候选池，也不能被点名。两本账各写各的：目录行落
   * `excludedModels`（供应商维度），别名行落映射表自身的 `disabled`（全局键）。
   */
  const changeServed = useCallback(async (rows: ModelInfo[], served: boolean): Promise<boolean> => {
    const namesByProvider = new Map<string, string[]>()
    const aliasNames: string[] = []
    for (const row of rows) {
      if (row.alias !== undefined) {
        aliasNames.push(row.alias)
        continue
      }
      if (row.source === undefined) continue
      const names = namesByProvider.get(row.providerId) || []
      names.push(row.name)
      namesByProvider.set(row.providerId, names)
    }
    if (namesByProvider.size === 0 && aliasNames.length === 0) return true

    setServing(true)
    try {
      const nextCatalogue = { ...catalogueMap }
      for (const [providerId, names] of namesByProvider) {
        const result = await window.electronAPI.providers.setModelsServed(providerId, names, served)
        if (!result.success) {
          toast({
            title: t('common.error'),
            description: result.error || t('models.serveChangeFailed'),
            variant: 'destructive',
          })
          return false
        }
        nextCatalogue[providerId] = result.catalogue
      }
      setCatalogueMap(nextCatalogue)

      if (aliasNames.length > 0) {
        // 现读整表只改这几行：映射表同时被渠道/聚合同步与管理 API 写，拿这一页的
        // 旧副本整表回写会把别人刚加的名字抹掉。
        const current = await window.electronAPI.config.get()
        const record = { ...current.modelMappings }
        for (const name of aliasNames) {
          const existing = record[name]
          if (existing === undefined) continue
          // 启用 = 省略这个键（缺席即在用，与从未停用同形）；停用 = 写 true。
          record[name] = { ...existing, disabled: served ? undefined : true }
        }
        const updated = await window.electronAPI.config.update({ modelMappings: record })
        if (!updated) {
          toast({
            title: t('common.error'),
            description: t('models.serveChangeFailed'),
            variant: 'destructive',
          })
          return false
        }
        setModelMappings(Object.values(record))
      }

      setModelsLastUpdated(Date.now())
      return true
    } finally {
      setServing(false)
    }
  }, [catalogueMap, setModelMappings, setModelsLastUpdated, t, toast])

  const handleToggleServed = useCallback((model: ModelInfo, served: boolean) => {
    changeServed([model], served)
  }, [changeServed])

  /** 重点开关：只改独立的 `keyModels` 表，不经过任何能力标注对话框。 */
  const handleToggleKeyModel = useCallback(async (model: ModelInfo, enabled: boolean) => {
    const api = window.electronAPI?.providers
    if (!api?.setKeyModel) {
      toast({ title: t('common.error'), description: t('models.keyModelChangeFailed'), variant: 'destructive' })
      return
    }
    try {
      const result = await api.setKeyModel(model.providerId, model.name, enabled)
      if (!result.success) {
        toast({
          title: t('common.error'),
          description: result.error || t('models.keyModelChangeFailed'),
          variant: 'destructive',
        })
        return
      }
      setKeyModels(result.keyModels)
    } catch (error) {
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : t('models.keyModelChangeFailed'),
        variant: 'destructive',
      })
    }
  }, [t, toast])

  /**
   * 一次「测试」= 一条最小真实请求。别名行把名字交给主进程按映射表解析落点，
   * 目录行则按 `<providerId>/<displayName>` 定位目录行。
   */
  const handleTestModel = useCallback(async (model: ModelInfo) => {
    if (testingModelId !== null) return
    if (!window.electronAPI?.providers?.testModel) {
      setTestResults(current => ({
        ...current,
        [model.id]: { success: false, reason: 'unsupported' },
      }))
      return
    }
    setTestingModelId(model.id)
    try {
      const result = await window.electronAPI.providers.testModel(
        model.providerId,
        model.name,
        model.alias,
      )
      setTestResults(current => ({ ...current, [model.id]: result }))
    } catch (error) {
      setTestResults(current => ({
        ...current,
        [model.id]: {
          success: false,
          reason: 'network_error',
          ...(error instanceof Error ? { detail: error.message } : {}),
        },
      }))
    } finally {
      setTestingModelId(null)
    }
  }, [testingModelId])

  /** 「仅启用选中」：选中的启用、其余目录行停用，跨全部供应商 */
  const handleServeOnlySelected = useCallback(async () => {
    const selected = new Set(selectedModels)
    const started = await changeServed(modelList.filter(m => selected.has(m.id)), true)
    if (!started) return
    const stopped = await changeServed(
      modelList.filter(m => (m.source !== undefined || m.alias !== undefined) && !selected.has(m.id)),
      false
    )
    if (!stopped) return
    toast({
      title: t('models.serveOnlyDone'),
      description: t('models.serveOnlyDoneDesc', { count: selected.size }),
    })
    setSelectedModels(new Set())
    setSelectAll(false)
  }, [changeServed, modelList, selectedModels, t, toast])
  
  /**
   * 「同步模型」：作用域跟供应商筛选走——选中一家就同步那一家，`all` 同步全部
   * 已启用的可同步供应商。同步会重写供应商记录（`supportedModels` 变了），所以
   * 结束后要重取一次供应商、再触发目录重读；增删数字取主进程的对账结果，不从
   * 界面上现算——两边各算一份必然漂移。
   */
  const handleSyncModels = useCallback(async () => {
    if (syncingModels || selectedProvider === 'mapping') return
    setSyncingModels(true)
    try {
      const scope = selectedProvider === 'all' ? undefined : [selectedProvider]
      const results = await window.electronAPI.providers.syncModels(scope)
      // 目录重读先触发：供应商重取失败也不该让整页停在旧目录上。
      setModelsLastUpdated(Date.now())
      try {
        // 账号也重取：聚合的无 Key 条目在保存时会补一条本地账号，账号表不能停在旧副本上。
        const [providerRows, accountRows] = await Promise.all([
          window.electronAPI.providers.getAll(),
          window.electronAPI.accounts.getAll(),
        ])
        setProviders(providerRows)
        setAccounts(accountRows)
      } catch (error) {
        console.error('Failed to reload providers after model sync:', error)
      }

      const failed = results.filter(result => !result.success)
      const succeeded = results.length - failed.length
      const added = results.reduce((sum, result) => sum + result.added, 0)
      const removed = results.reduce((sum, result) => sum + result.removed, 0)

      if (results.length === 0) {
        toast({ title: t('models.syncNothing') })
      } else if (failed.length === 0) {
        toast({
          title: added === 0 && removed === 0
            ? t('models.syncUnchanged', { providers: succeeded })
            : t('models.syncDone', { providers: succeeded, added, removed }),
        })
      } else {
        toast({
          title: t('models.syncPartial', { providers: succeeded, failed: failed.length }),
          description: failed
            .slice(0, 3)
            .map(result => `${result.providerName}: ${syncReasonText(result, t)}`)
            .join(' · '),
          variant: succeeded === 0 ? 'destructive' : 'default',
        })
      }
    } catch (error) {
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      })
    } finally {
      setSyncingModels(false)
    }
  }, [selectedProvider, setAccounts, setModelsLastUpdated, setProviders, syncingModels, t, toast])

  const handleCopySelected = useCallback(async () => {
    const selectedModelNames = filteredModels
      .filter(m => selectedModels.has(m.id))
      .map(m => m.name)
    
    if (selectedModelNames.length === 0) {
      toast({
        title: t('models.noModelsFound'),
        description: t('models.noModelsDesc'),
        variant: 'destructive',
      })
      return
    }
    
    const text = selectedModelNames.join(',')
    
    try {
      await navigator.clipboard.writeText(text)
      toast({
        title: t('models.copySuccess'),
        description: t('models.copySuccessDesc', { count: selectedModelNames.length }),
      })
    } catch (error) {
      console.error('Failed to copy to clipboard:', error)
      toast({
        title: t('common.error'),
        description: t('common.error'),
        variant: 'destructive',
      })
    }
  }, [filteredModels, selectedModels, t])
  
  const handleCopyAll = useCallback(async () => {
    if (filteredModels.length === 0) {
      toast({
        title: t('models.noModelsFound'),
        description: t('models.noModelsDesc'),
        variant: 'destructive',
      })
      return
    }
    
    const text = filteredModels.map(m => m.name).join(',')
    
    try {
      await navigator.clipboard.writeText(text)
      toast({
        title: t('models.copySuccess'),
        description: t('models.copySuccessDesc', { count: filteredModels.length }),
      })
    } catch (error) {
      console.error('Failed to copy to clipboard:', error)
      toast({
        title: t('common.error'),
        description: t('common.error'),
        variant: 'destructive',
      })
    }
  }, [filteredModels, t])
  
  const handlePageChange = useCallback((newPage: number) => {
    setCurrentPage(newPage)
    setSelectedModels(new Set())
    setSelectAll(false)
  }, [])
  
  if (modelList.length === 0) {
    return (
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Cpu className="h-[15px] w-[15px] text-[var(--text-muted)]" />
              <CardTitle>{t('models.modelList')}</CardTitle>
            </div>
            <Badge variant="outline">
              {t('models.totalModels', { count: 0 })}
            </Badge>
          </div>
          <CardDescription>
            {t('models.description')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="empty-state">
            <div className="empty-state-icon">
              <Cpu className="h-5 w-5" />
            </div>
            <p className="empty-state-title">{t('models.noModelsFound')}</p>
            <p className="empty-state-hint">{t('models.noModelsDesc')}</p>
          </div>
        </CardContent>
      </Card>
    )
  }
  
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Cpu className="h-[15px] w-[15px] text-[var(--text-muted)]" />
            <CardTitle>{t('models.modelList')}</CardTitle>
          </div>
          <Badge variant="outline">
            {t('models.servedOfTotal', {
              served: modelList.filter(m => m.served).length,
              total: modelList.length,
            })}
          </Badge>
        </div>
        <CardDescription>
          {t('models.description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-4">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder={t('models.searchModels')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-9"
            />
          </div>
          <Select value={selectedProvider} onValueChange={setSelectedProvider}>
            <SelectTrigger className="w-[200px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {providerOptions.map(option => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={modalityFilter}
            onValueChange={(value) => setModalityFilter(value as 'all' | Modality)}
          >
            <SelectTrigger className="w-[180px]" title={t('models.modalityHint')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('models.allTypes')}</SelectItem>
              <SelectItem value="multimodal">{t('models.typeMultimodal')}</SelectItem>
              <SelectItem value="text">{t('models.typeText')}</SelectItem>
              <SelectItem value="unknown">{t('models.typeUnknown')}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={costFilter}
            onValueChange={(value) => setCostFilter(value as 'all' | CostBucket)}
          >
            <SelectTrigger className="w-[180px]" title={t('models.costHint')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('models.allCosts')}</SelectItem>
              <SelectItem value="free">{t('models.costFreeOnly')}</SelectItem>
              <SelectItem value="below-base">{t('models.costBelowBase')}</SelectItem>
              <SelectItem value="base">{t('models.costBase')}</SelectItem>
              <SelectItem value="above-base">{t('models.costAboveBase')}</SelectItem>
              <SelectItem value="unknown">{t('models.costUnknown')}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={servedFilter}
            onValueChange={(value) => setServedFilter(value as 'all' | 'served' | 'stopped')}
          >
            <SelectTrigger className="w-[160px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('models.allServeStates')}</SelectItem>
              <SelectItem value="served">{t('models.servedOnly')}</SelectItem>
              <SelectItem value="stopped">{t('models.stoppedOnly')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleSelectAll}
              className="h-8 px-2"
            >
              {selectAll ? (
                <Check className="h-4 w-4 mr-2" />
              ) : (
                <Square className="h-4 w-4 mr-2" />
              )}
              {t('models.selectAll')}
            </Button>
            {selectedModels.size > 0 && (
              <Badge variant="secondary" className="text-xs">
                {t('models.selectedModels', { count: selectedModels.size })}
              </Badge>
            )}
          </div>
          
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleSyncModels()}
              disabled={
                syncingModels ||
                selectedProvider === 'mapping' ||
                providers.filter(p => p.enabled).length === 0
              }
              title={t('models.syncModelsHint')}
            >
              {syncingModels ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4 mr-2" />
              )}
              {syncingModels
                ? t('models.syncRunning')
                : selectedProvider === 'all' ? t('models.syncAllModels') : t('models.syncModels')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleServeOnlySelected}
              disabled={selectedModels.size === 0 || serving}
            >
              {serving ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <CheckCircle2 className="h-4 w-4 mr-2" />
              )}
              {t('models.serveOnlySelected')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopySelected}
              disabled={selectedModels.size === 0}
            >
              <Copy className="h-4 w-4 mr-2" />
              {t('models.copySelected')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopyAll}
              disabled={filteredModels.length === 0}
            >
              <Copy className="h-4 w-4 mr-2" />
              {t('models.copyAll')}
            </Button>
          </div>
        </div>
        
        {paginatedModels.length > 0 ? (
          <>
            <div className="border rounded-lg">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[50px]"></TableHead>
                    <TableHead>{t('models.modelName')}</TableHead>
                    <TableHead>{t('models.provider')}</TableHead>
                    <TableHead>{t('models.account')}</TableHead>
                    <TableHead title={t('models.keyModelHint')}>{t('models.keyModel')}</TableHead>
                    <TableHead>{t('models.status')}</TableHead>
                    <TableHead>{t('models.testModel')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedModels.map((model) => (
                    <ModelRow
                      key={model.id}
                      model={model}
                      isSelected={selectedModels.has(model.id)}
                      onSelect={handleSelectModel}
                      t={t}
                      credits={credits}
                      onToggleServed={handleToggleServed}
                      onToggleKeyModel={handleToggleKeyModel}
                      testing={testingModelId === model.id}
                      testBusy={testingModelId !== null}
                      {...(testResults[model.id] === undefined ? {} : { testResult: testResults[model.id] })}
                      {...(model.actualModelId === undefined
                        ? {}
                        : { blocked: availabilityBlocks[model.actualModelId] ?? availabilityBlocks[model.name] })}
                      onTestModel={handleTestModel}
                    />
                  ))}
                </TableBody>
              </Table>
            </div>
            
            {totalPages > 1 && (
              <div className="flex items-center justify-center gap-4 py-4">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handlePageChange(currentPage - 1)}
                  disabled={currentPage === 1}
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <span className="text-sm">
                  {t('models.pageInfo', { 
                    current: currentPage, 
                    total: totalPages 
                  })}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handlePageChange(currentPage + 1)}
                  disabled={currentPage === totalPages}
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </>
        ) : (
          <div className="empty-state">
            <div className="empty-state-icon">
              <Database className="h-5 w-5" />
            </div>
            <p className="empty-state-title">{t('models.noModelsFound')}</p>
            <p className="empty-state-hint">
              {modelList.length > 0 ? t('models.noMatchDesc') : t('models.noModelsDesc')}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export default ModelList
