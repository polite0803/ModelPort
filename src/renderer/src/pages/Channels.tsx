import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CalendarCheck,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  ListChecks,
  Loader2,
  Network,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Tag,
  Tags,
  Ticket,
  Trash2,
  Undo2,
  UserMinus,
} from 'lucide-react'
import type { DoubaoLoginProgress, MimoLoginProgress } from '../../../shared/api'
import type {
  ChannelAccountView,
  ChannelAutoCheckin,
  ChannelCredits,
  ChannelIdentityEntry,
  ChannelModelInfo,
  ChannelModelSource,
  ChannelView,
} from '../../../shared/channels'
import { channelAddFlowOf, channelModelDisplayName } from '../../../shared/channels'
import {
  discountWindowLabel,
  effectiveWeightOf,
  isDiscountWindowActive,
} from '../../../shared/discountWindow'
import { channelUsesSystemProxy } from '../../../shared/channelProxy'
import type { CatalogAdoption } from '../../../shared/modelCatalog'
import type { ModelMetadata } from '../../../shared/modelMetadata'
import { CatalogScopeBatchButton } from '@/components/models/CatalogScopeBatchButton'
import { ModelAnnotationDialog } from '@/components/models/ModelAnnotationDialog'
import { ModelParamsDialog } from '@/components/models/ModelParamsDialog'
import { ModelAnnotationSummary } from '@/components/models/ModelAnnotationSummary'
import { useDiscountClock } from '@/hooks/useDiscountClock'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/hooks/use-toast'
import { parseBatchKeys } from '../../../shared/channelBatchImport'

/**
 * 渠道包 `onboarding.status` 的一条任务（`RpcOnboardingTaskItem` 的渲染层镜像）。
 *
 * ⚠️ 这里**重新声明**而不是 import：渠道包在 `vendor/` 且经 `virtual:channel-pack`
 * 构建期注入，渲染层的 tsc 程序看不见那份源码（见
 * `docs/plan/PLAN-workbuddy-growth-tasks.md` §6.2）。字段名与可选性必须与渠道包一致，
 * 一致性由 `tests/renderer/channel-claim-action.test.mjs` 的源码断言把住。
 */
interface RpcTaskItem {
  key: string
  title: string
  description: string
  /** 服务端状态**原值**：not_accepted / accepted / in_progress / completed / claimed。 */
  status: string
  claimable: boolean
  /** 未接单时服务端下发 `null` ⇒ 这里没有这个键，不补 0/0。 */
  progress?: { current: number; target: number }
  rewardCredit: number
  /** 第二量纲（能量），**不与 rewardCredit 相加**。 */
  rewardEnergy: number
  rewardBuddy: boolean
  locked: boolean
}

/** 一行清单 = 一条任务 + 它属于哪个账号。 */
type TaskRow = RpcTaskItem & { account: string }

/**
 * 一次成长任务动作的结构化结果。
 *
 * ⚠️ 单独按钮与「一键完成」共用同一个形状：结果句与错误计数只生成一次，
 * 两个入口各拼一份文案就是会互相漂移的两套口径。
 */
interface TaskRunSummary {
  /** 只含非零段的结果句。 */
  segments: string[]
  /** 需要标红的项数（失败任务 + 问不出结果的账号）。 */
  problems: number
}

/**
 * 「自动领取已完成的成长任务」状态（渠道包 `RpcUsageAutoGrowthState` 的渲染层镜像）。
 *
 * ⚠️ 与自动签到**分开**：签到是每号每天一次的固定请求，成长任务的领取是服务端已认定
 * 完成后的写请求。共用一个开关会让用户以为打开的是同一件事。
 */
interface RpcAutoGrowthState {
  enabled: boolean
  lastDate: string
  ranToday: boolean
  running: boolean
  lastResult: string
  lastAt: number
  pending: number
  pendingProviders: string[]
  nextRetryAt: number
  dismissed: boolean
}

/**
 * 清单排序权重：可领 → 进行中 → 已接单 → 未接单 → 已领 → 其它。
 *
 * ⚠️ 未知状态一律排在最后而不是当成「未接单」：服务端加一档新状态时，
 * 把它错归到已有那一档会让界面说谎。
 */
const TASK_ORDER: Record<string, number> = {
  completed: 0,
  in_progress: 1,
  accepted: 2,
  not_accepted: 3,
  claimed: 4,
}

function taskOrder(row: TaskRow): number {
  if (row.claimable) return 0
  return TASK_ORDER[row.status] ?? 9
}

/**
 * 从要求原文里取出「要搜的那个词」：首个 `「…」` 或 `《…》`。
 *
 * 服务端的要求文案形如「在专家页搜索并召唤「抖音策略师」，完成一次对话」/「读完《…介绍》」，
 * 引号里的就是用户要输入/搜索的名字。拿不到引号就返回 null —— **不猜**
 *（猜错等于把用户引到一个不存在的专家页）。
 */
function taskSearchTerm(row: TaskRow): string | null {
  const match = row.description.match(/[「《]([^」》]{2,40})[」》]/)
  return match === null ? null : match[1].trim()
}

interface LoginState {
  channel: ChannelView
  accountId?: string
  /**
   * 渠道包返回的登录页地址。
   *
   * 为什么由界面打开而不是主进程：headless daemon 的 `openExternal` 只能把
   * URL 打到日志，没有浏览器可开；浏览器版 `/ui/` 必须用 `window.open`。
   */
  loginUrl?: string
  phase: 'starting' | 'waiting' | 'failed'
  error?: string
  /** 需要用户粘回浏览器授权回调地址的渠道（PhanthyCode 的 PKCE 授权码流）。 */
  submitCode?: boolean
  /** 在同一账号上重新登录/切换账号，成功后覆盖原凭据而非新增条目。 */
  relogin?: boolean
  /** 已由桌面端/控制台启动隔离登录窗口：不需要轮询，也不需要手工粘授权码。 */
  isolated?: boolean
  /** 没有隔离窗口、退回系统浏览器时的退登与无痕指引。 */
  fallback?: boolean
  codeInput?: string
  codeError?: string
  codeBusy?: boolean
}

/**
 * 表单型登录（`api-key`）的对话框状态。
 *
 * 与 {@link LoginState} 分开：那一套是「跳浏览器 + 轮询登录结果」的状态机，
 * 这里没有跳转也没有轮询，提交即落库。
 */
interface CredentialAddState {
  channel: ChannelView
  apiKey: string
  nickname: string
  busy: boolean
  /** 自动网页登录失败后，是否展示手工凭据入口。 */
  manual: boolean
  /** 官方网页登录任务；只在主进程持有 Cookie，这里只有 jobId/二维码图片。 */
  loginJobId?: string
  loginProvider?: 'doubao' | 'mimo'
  /** 非空表示在原 MiMo 账号上补 studio 会话，成功后走 mimo.reauthorize。 */
  reauthorizeAccountId?: string
  loginPhase?: DoubaoLoginProgress['phase'] | MimoLoginProgress['phase']
  qrDataUrl?: string
  error?: string
}

/**
 * 账号出口代理对话框。
 *
 * 只对目录声明了 `proxyEdit` 的渠道开放；方法名取自声明，界面不写死渠道名。
 * `current` 是掩码后的现有代理（`undefined` = 直连）——明文口令不会回传到这里。
 */
interface ProxyEditState {
  channel: ChannelView
  accountId: string
  accountName: string
  current: string | undefined
  proxy: string
  busy: boolean
  error?: string
  testResult?: string
}

/**
 * TRAE 账号的设备号编辑对话框。
 *
 * 上游只认官方客户端登记过的 16 位号，自己生成的号 claim 恒回 9074
 * （见渠道包 `trae-device.ts`）。这里列出客户端 `storage.json` 里能读到的
 * 候选号，也允许手工粘贴 —— 网关与客户端不同机时候选为空，手工是唯一路径。
 */
interface TraeDeviceState {
  accountId: string
  nickname: string
  /** 输入框当前值；初始为该账号凭据里的 device_id。 */
  deviceId: string
  devices: Array<{ deviceId: string; source: string }>
  searched: string[]
  loading: boolean
  saving: boolean
  error?: string
}

/**
 * 账号标签编辑对话框。
 *
 * 标签是**纯展示/过滤**字段（不参与选路），保存走通用的 `account.update`
 * RPC，归一化（trim / 去重 / 8 个 × 32 字符上限）由渠道包统一执行 ——
 * 这里只做拆分与最直观的空值处理，不复制一份校验规则。
 */
interface AccountTagsState {
  channel: ChannelView
  accountId: string
  accountName: string
  /** 输入框当前值：逗号/顿号分隔（打开时把现有标签拼回）。 */
  input: string
  busy: boolean
  error?: string
}

/**
 * 批量粘贴导入对话框（`batchKeyImport` 渠道专用）。
 *
 * 逐行循环调渠道包的加账号端点，每次调用**幂等**（重复 key 回 `existed`），
 * 结束后按 新增 / 已存在 / 失败 三档汇报 —— 半途失败不回滚已导入的行，
 * 与「逐条幂等」语义一致。
 */
interface BatchImportState {
  channel: ChannelView
  text: string
  busy: boolean
  result?: {
    /** 本次真正新建的账号数。 */
    added: number
    /** 上游幂等回「已存在」的行数。 */
    existed: number
    /** 逐条失败原因（带行号与 key 尾号，便于对着粘贴内容定位）。 */
    failed: string[]
  }
  error?: string
}

// 2.5s 轮询叠加上面那次「一次刷新十几个 RPC」，会把远程 UI 自己打到 429。
// 登录轮询 5s 仍远快于人工感知；自动签到的状态变化也不需要 2.5s 的精度。
const POLL_INTERVAL_MS = 5000
const POLL_TIMEOUT_MS = 5 * 60 * 1000
// `channels:changed` 在请求消耗时也会触发，逐个事件刷新等于按流量频率打 RPC。
const CHANGED_DEBOUNCE_MS = 1500
// 积分查询是每渠道一个 RPC，变化远慢于请求事件；10s 的尾随节流足够。
const CREDITS_MIN_INTERVAL_MS = 10_000
// 自动签到还有渠道待重试时，下一次重试在 30 分钟后；30s 的慢轮询足够看见结果。
const PENDING_POLL_INTERVAL_MS = 30_000

/** 身份核对时间的本地短格式（`MM-DD HH:mm`）：徽标 tooltip 空间有限，日期不带年份。 */
function formatIdentityTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 非上游目录的短徽标文案键；`upstream`/未接入都返回 null（不渲染）。 */
function modelSourceBadgeKey(source: ChannelModelSource | undefined): string | null {
  if (source === 'official-cache') return 'channels.models.source.badgeCache'
  if (source === 'static-fallback') return 'channels.models.source.badgeFallback'
  return null
}

/** 非上游目录的说明文案键（模型列表面板顶部、刷新提示共用）。 */
function modelSourceNoticeKey(source: ChannelModelSource | undefined): string | null {
  if (source === 'official-cache') return 'channels.models.source.noticeCache'
  if (source === 'static-fallback') return 'channels.models.source.noticeFallback'
  return null
}

/** 目录来源固定说明 + pack 给出的本次失败原因；原因只显示在面板，不进入模型对话。 */
function modelSourceNoticeText(
  source: ChannelModelSource | undefined,
  note: string | undefined,
  t: (key: string) => string,
): string | null {
  const fixed = modelSourceNoticeKey(source)
  if (fixed === null) return note ?? null
  return note === undefined ? t(fixed) : `${t(fixed)}（${note}）`
}

export function Channels() {
  const { t } = useTranslation()
  const { toast } = useToast()

  const [channels, setChannels] = useState<ChannelView[]>([])
  const [credits, setCredits] = useState<Record<string, ChannelCredits | 'loading'>>({})
  const [models, setModels] = useState<Record<string, ChannelModelInfo[] | 'loading'>>({})
  // 目录来源（上游现取 / 官方客户端缓存 / 静态兜底）。非上游时必须在界面上
  // 说清「这份清单不是现取的」，否则用户会把降级目录当成上游当前报价。
  const [modelSources, setModelSources] = useState<Record<string, ChannelModelSource>>({})
  // 目录最近一次没现取成功的原因（反重力等渠道会带上）；与来源分开存，失败原因
  // 变化不必改来源徽标，也不会把上游原文拼进任何模型请求。
  const [modelNotes, setModelNotes] = useState<Record<string, string>>({})
  // 各渠道「下一笔请求实际会发」的客户端身份（B4）：版本、来源、核对时间。
  // 读不到（worker 未起 / RPC 失败）就是空表，徽标退回纯声明文案，不报错打扰。
  const [identity, setIdentity] = useState<Record<string, ChannelIdentityEntry>>({})
  const [openModels, setOpenModels] = useState<Record<string, boolean>>({})
  /**
   * 成长任务清单（按渠道）。`'loading'` 与 `'error'` 是**独立状态**而不是空数组：
   * 「还在问」「问不出结果」「问出来了、确实没有任务」是三件事，
   * 都渲染成空列表就是本仓库反复出过的「缺席伪装成正常结果」。
   */
  const [tasks, setTasks] = useState<Record<string, TaskRow[] | 'loading' | 'error'>>({})
  const [openTasks, setOpenTasks] = useState<Record<string, boolean>>({})
  const [taskErrors, setTaskErrors] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [autoCheckin, setAutoCheckin] = useState<ChannelAutoCheckin | null>(null)
  const [autoCheckinBusy, setAutoCheckinBusy] = useState(false)
  const [autoGrowth, setAutoGrowth] = useState<RpcAutoGrowthState | null>(null)
  const [autoGrowthBusy, setAutoGrowthBusy] = useState(false)
  /**
   * 按渠道「走系统代理」开关。`null` = 配置还没读回来：此时开关禁用，
   * 不拿默认值冒充用户的真实设置（配置表单不得在配置加载前渲染可编辑控件）。
   */
  const [systemProxy, setSystemProxy] = useState<Record<string, boolean> | null>(null)
  const [login, setLogin] = useState<LoginState | null>(null)
  const [credentialAdd, setCredentialAdd] = useState<CredentialAddState | null>(null)
  const [proxyEdit, setProxyEdit] = useState<ProxyEditState | null>(null)
  const [traeDevice, setTraeDevice] = useState<TraeDeviceState | null>(null)
  /** 账号标签编辑对话框（纯展示/过滤字段，走通用 `account.update`）。 */
  const [accountTags, setAccountTags] = useState<AccountTagsState | null>(null)
  /** 每渠道的账号标签过滤词；空串 = 不过滤。按渠道分开存，互不影响。 */
  const [tagFilter, setTagFilter] = useState<Record<string, string>>({})
  /** 批量粘贴导入对话框（`batchKeyImport` 渠道专用）。 */
  const [batchImport, setBatchImport] = useState<BatchImportState | null>(null)
  /**
   * 标注对话框的目标行。存 `(channel, model)` 而不是算好的 displayName：
   * 展示名由 `channelModelDisplayName` 现算，和主进程写目录用的是同一个函数，
   * 抄一份字符串只会和目录漂移（漂移后每次标注都拿归属错误）。
   */
  const [annotateTarget, setAnnotateTarget] = useState<{
    channel: ChannelView
    model: ChannelModelInfo
  } | null>(null)
  /** 「参数」入口：与「标注」并列，窗口档位不该只藏在标注里。 */
  const [paramsTarget, setParamsTarget] = useState<{
    channel: ChannelView
    model: ChannelModelInfo
  } | null>(null)
  /**
   * 标准库采用台账：批量补全写的是 catalogAdoptions，不是供应商记录本身。
   * 模型行要能显示「已采用 N 项」，否则一次几十毫秒跑完的批量只剩一条一闪而过的提示。
   */
  const [adoptions, setAdoptions] = useState<CatalogAdoption[]>([])
  /**
   * 折扣窗口的边界时刻。渠道页印的是**此刻生效**的倍率（`effectiveWeightOf`
   * 与主进程选路读同一个函数），所以窗口一开一关必须重绘 —— 用固定 1s 轮询
   * 是拿整页重渲染换一个一天变两次的数字，这里改为在边界上醒一次。
   */
  const modelDiscountWindows = useMemo(
    () => Object.values(models)
      .flatMap(entry => entry === 'loading' ? [] : entry.map(model => model.discountWindow)),
    [models],
  )
  const priceClock = useDiscountClock(modelDiscountWindows)
  const refreshAdoptions = useCallback(async () => {
    const api = window.electronAPI?.providers
    if (!api?.getCatalogAdoptions) return
    try {
      setAdoptions(await api.getCatalogAdoptions())
    } catch {
      // 台账读不到只影响徽标，不阻断渠道页其它操作。
    }
  }, [])
  useEffect(() => {
    void refreshAdoptions()
  }, [refreshAdoptions])
  const adoptedCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of adoptions) {
      const key = `${item.providerId}\u0000${item.displayName}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [adoptions])
  const adoptedCountOf = useCallback(
    (channel: ChannelView, model: ChannelModelInfo): number =>
      adoptedCounts.get(
        `${channel.id}\u0000${channelModelDisplayName(channel.name, channel.id, model)}`,
      ) ?? 0,
    [adoptedCounts],
  )
  /**
   * 每家的解析结果（含批量补全刚采用的值）。按渠道收口一次读回全部行：
   * 行上要显示「补成了什么」，逐模型 `getModelMetadataOne` 会为每个模型各解密一次 store。
   */
  const [metadataByChannel, setMetadataByChannel] = useState<
    Record<string, Record<string, ModelMetadata>>
  >({})
  const loadMetadata = useCallback(async (providerId: string) => {
    const api = window.electronAPI?.providers
    if (!api?.getModelMetadata) return
    try {
      const result = await api.getModelMetadata(providerId)
      if (!('totals' in result)) return
      const byModel: Record<string, ModelMetadata> = {}
      for (const row of result.records ?? []) byModel[row.displayName] = row
      setMetadataByChannel(current => ({ ...current, [providerId]: byModel }))
    } catch {
      // 元数据只影响行上的摘要，不阻断渠道页其它操作。
    }
  }, [])
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoCheckinTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoGrowthTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const creditsTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const creditsPendingViews = useRef<ChannelView[] | null>(null)
  const creditsLastRunAt = useRef(0)
  const loginRef = useRef<LoginState | null>(null)
  loginRef.current = login
  /** headless `/ui/` 里点击时预占的标签页；桌面/外壳为 null。 */
  const loginPopup = useRef<Window | null>(null)

  const runCredits = useCallback(async (views: ChannelView[]) => {
    const connected = views.filter(view => view.accounts.total > 0)
    if (connected.length === 0) return
    // stale-while-revalidate：已有旧值时**不**置 loading —— worker 的 `changed`
    // 事件（请求消耗、启停账号等）都会触发全量刷新，若每次都闪 loading，
    // 用户看到的就是「所有渠道的积分都在刷」而不是目标渠道的加减（2026-10-30）。
    setCredits(current => {
      let next = current
      for (const view of connected) {
        if (next[view.id] === undefined) next = { ...next, [view.id]: 'loading' }
      }
      return next
    })
    try {
      // 一次问完所有已连接渠道：管理面只花 1 笔请求（原来是逐渠道 13 笔，
      // 每 1.5s 的去抖刷新就能把 240/分钟的程序预算打满）。
      const values = await window.electronAPI.channels.creditsAll(connected.map(view => view.id))
      setCredits(current => ({ ...current, ...values }))
    } catch (error) {
      // 保留旧读数：一次查询失败不该把已有的积分清空，也不该让整轮刷新 reject。
      console.warn('[Channels] 批量读取渠道积分失败：', error)
    }
  }, [])

  /**
   * 尾随节流：变化事件密集时只保留最后一次视图，10s 内最多查一轮积分。
   * 不用简单丢弃（leading-only），否则请求持续消耗时积分会停在旧值。
   */
  const loadCredits = useCallback((views: ChannelView[]) => {
    creditsPendingViews.current = views
    const elapsed = Date.now() - creditsLastRunAt.current
    if (elapsed >= CREDITS_MIN_INTERVAL_MS) {
      creditsLastRunAt.current = Date.now()
      creditsPendingViews.current = null
      void runCredits(views)
      return
    }
    if (creditsTimer.current !== null) return
    creditsTimer.current = setTimeout(() => {
      creditsTimer.current = null
      const pending = creditsPendingViews.current
      creditsPendingViews.current = null
      if (pending === null) return
      creditsLastRunAt.current = Date.now()
      void runCredits(pending)
    }, CREDITS_MIN_INTERVAL_MS - elapsed)
  }, [runCredits])

  // 这个开关不属于某个渠道：一个开关管所有渠道，每个自然日只跑一次。
  // 跑一轮是后台任务，只有 running 时才追着看，跑完就停。
  const loadIdentity = useCallback(async () => {
    const result = await window.electronAPI.channels.rpc('identity.snapshot', {})
    if (!result.ok) {
      setIdentity({})
      return
    }
    const value = result.value as { entries?: ChannelIdentityEntry[] } | undefined
    const entries = Array.isArray(value?.entries) ? value.entries : []
    setIdentity(Object.fromEntries(entries.map(entry => [entry.channel, entry])))
  }, [])

  const loadAutoCheckin = useCallback(async () => {
    if (autoCheckinTimer.current !== null) {
      clearTimeout(autoCheckinTimer.current)
      autoCheckinTimer.current = null
    }
    const result = await window.electronAPI.channels.autoCheckin()
    if (!result.success || result.state === undefined) {
      setAutoCheckin(null)
      return
    }
    setAutoCheckin(result.state)
    // 运行中跟得紧一点（5s）；只是有待重试渠道时用更慢的节奏，避免空转。
    if (result.state.running) {
      autoCheckinTimer.current = setTimeout(() => { void loadAutoCheckin() }, POLL_INTERVAL_MS)
    } else if (result.state.enabled && result.state.pending > 0) {
      autoCheckinTimer.current = setTimeout(() => { void loadAutoCheckin() }, PENDING_POLL_INTERVAL_MS)
    }
  }, [])

  /**
   * 自动领取（成长任务）状态。
   *
   * ⚠️ 走通用 `channels.rpc` 透传而不是新开 IPC 通道：宿主早就有一条直通渠道包的
   * 方法通道，给同一件事再开一个入口只会多一处漂移点（PLAN-workbuddy-growth-tasks §6.1）。
   */
  const loadAutoGrowth = useCallback(async () => {
    if (autoGrowthTimer.current !== null) {
      clearTimeout(autoGrowthTimer.current)
      autoGrowthTimer.current = null
    }
    const result = await window.electronAPI.channels.rpc('usage.autoGrowth', {})
    if (!result.ok) {
      setAutoGrowth(null)
      return
    }
    const state = (result.value as { autoGrowth?: RpcAutoGrowthState } | undefined)?.autoGrowth
    if (state === undefined) {
      setAutoGrowth(null)
      return
    }
    setAutoGrowth(state)
    if (state.running) {
      autoGrowthTimer.current = setTimeout(() => { void loadAutoGrowth() }, POLL_INTERVAL_MS)
    } else if (state.enabled && state.pending > 0) {
      autoGrowthTimer.current = setTimeout(() => { void loadAutoGrowth() }, PENDING_POLL_INTERVAL_MS)
    }
  }, [])

  const refresh = useCallback(async () => {
    const result = await window.electronAPI.channels.list()
    setChannels(result.channels)
    setUnavailable(result.success ? null : (result.reason ?? 'channels_unavailable'))
    setLoading(false)
    void loadCredits(result.channels)
    void loadAutoCheckin()
    void loadAutoGrowth()
    void loadIdentity()
  }, [loadAutoCheckin, loadAutoGrowth, loadCredits, loadIdentity])

  /**
   * `changed` 是逐请求触发的（积分/用量变化），直接 refresh 等于把流量频率
   * 复制到管理面上。1.5s 去抖把一次突发折叠成一轮，用户看到的仍是最终状态。
   */
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) clearTimeout(refreshTimer.current)
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null
      void refresh()
    }, CHANGED_DEBOUNCE_MS)
  }, [refresh])

  useEffect(() => {
    void refresh()
    const unsubscribe = window.electronAPI.channels.onChanged(scheduleRefresh)
    return unsubscribe
  }, [refresh, scheduleRefresh])

  // 豆包官方网页登录进度：二维码 image data URL 只走这条事件进来，Cookie
  // 永远不发给渲染层。只认当前对话框的 jobId，迟到的旧任务不能覆盖新二维码。
  useEffect(() => window.electronAPI.channels.onDoubaoLoginProgress(payload => {
    setCredentialAdd(current => {
      if (current === null || current.channel.id !== 'doubao' || current.loginJobId !== payload.jobId) return current
      if (payload.phase === 'success') {
        // finish 在主进程拿 Cookie 并调用 addAccount；这里绝不接触 Cookie。
        void window.electronAPI.channels.doubaoBrowserLoginFinish(current.loginJobId!, current.nickname)
          .then(result => {
            if (!result.ok) {
              setCredentialAdd(prev => prev === null || prev.loginJobId !== current.loginJobId ? prev : {
                ...prev, busy: false, manual: true, error: result.error?.message ?? t('channels.credential.qrFailed'),
              })
              return
            }
            setCredentialAdd(null)
            toast({ title: t('channels.credential.autoLoginSuccess') })
            void refresh()
          })
          .catch(() => {
            setCredentialAdd(prev => prev === null || prev.loginJobId !== current.loginJobId ? prev : {
              ...prev, busy: false, manual: true, error: t('channels.credential.qrFailed'),
            })
          })
      }
      return {
        ...current,
        loginPhase: payload.phase,
        ...(payload.qrDataUrl !== undefined ? { qrDataUrl: payload.qrDataUrl } : {}),
        // 已切到短信分支：二维码先一步到达时也要撤掉，界面不再引导扫码。
        ...(payload.phase === 'sms' ? { qrDataUrl: undefined } : {}),
        ...(payload.phase === 'failed' || payload.phase === 'timeout' || payload.phase === 'cancelled'
          ? {
            busy: false,
            manual: true,
            error: t(`channels.credential.qr${payload.phase[0].toUpperCase()}${payload.phase.slice(1)}`),
          }
          : {}),
      }
    })
  }), [t, toast, refresh])

  // MiMo 官方网页登录进度：与豆包同一套二维码传输边界——渲染层只拿二维码图片，
  // passToken/cUserId/userId 只在主进程里交给 `mimo.addAccount`。
  useEffect(() => window.electronAPI.channels.onMimoLoginProgress(payload => {
    setCredentialAdd(current => {
      if (current === null || current.channel.id !== 'mimo' || current.loginJobId !== payload.jobId) return current
      if (payload.phase === 'success') {
        const finish = current.reauthorizeAccountId !== undefined
          && window.electronAPI.channels.mimoBrowserLoginReauthorize !== undefined
          ? window.electronAPI.channels.mimoBrowserLoginReauthorize(
            current.loginJobId!, current.reauthorizeAccountId,
          )
          : window.electronAPI.channels.mimoBrowserLoginFinish(
            current.loginJobId!, current.nickname,
          )
        void finish
          .then(result => {
            if (!result.ok) {
              setCredentialAdd(prev => prev === null || prev.loginJobId !== current.loginJobId ? prev : {
                ...prev, busy: false, manual: true, error: result.error?.message ?? t('channels.credential.mimoQrFailed'),
              })
              return
            }
            setCredentialAdd(null)
            toast({
              title: t(current.reauthorizeAccountId !== undefined
                ? 'channels.credential.mimoReauthorized' : 'channels.credential.mimoAdded'),
            })
            void refresh()
          })
          .catch(() => {
            setCredentialAdd(prev => prev === null || prev.loginJobId !== current.loginJobId ? prev : {
              ...prev, busy: false, manual: true, error: t('channels.credential.mimoQrFailed'),
            })
          })
      }
      return {
        ...current,
        loginPhase: payload.phase,
        ...(payload.qrDataUrl !== undefined ? { qrDataUrl: payload.qrDataUrl } : {}),
        // 已切到短信分支：二维码先一步到达时也要撤掉，界面不再引导扫码。
        ...(payload.phase === 'sms' ? { qrDataUrl: undefined } : {}),
        ...(payload.phase === 'failed' || payload.phase === 'timeout' || payload.phase === 'cancelled'
          ? {
            busy: false,
            manual: true,
            error: t(`channels.credential.${payload.phase === 'failed' ? 'mimoQrFailed' : payload.phase === 'timeout' ? 'mimoQrTimeout' : 'mimoQrCancelled'}`),
          }
          : {}),
      }
    })
  }), [t, toast, refresh])

  // 豆包 / MiMo 点「添加账号」后直接进入官方网页登录，不再先展示一张手工 Cookie
  // 表单；只有自动登录失败或用户主动点「手工填写」时才回落到表单。
  useEffect(() => {
    const current = credentialAdd
    if (current === null || current.busy || current.manual || current.loginJobId !== undefined) return
    if (current.channel.id === 'doubao') void startDoubaoQrLogin(current)
    if (current.channel.id === 'mimo') void startMimoWebLogin(current)
  }, [credentialAdd])

  // 「走系统代理」是整份配置里的一格；写入走 `config.update`，其它窗口/管理 API
  // 改了同一格时靠 `CONFIG_CHANGED` 同步，不在这里维护第二份状态。
  useEffect(() => {
    let cancelled = false
    void window.electronAPI.config.get()
      .then(config => {
        if (!cancelled) setSystemProxy(config.channelSystemProxy ?? {})
      })
      .catch(() => {
        // 读不到时保持 `null`（开关禁用）：如实显示「还不知道」，而不是画成全开。
      })
    const unsubscribe = window.electronAPI.config.onConfigChanged(config => {
      setSystemProxy(config.channelSystemProxy ?? {})
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  useEffect(() => () => {
    if (pollTimer.current !== null) clearTimeout(pollTimer.current)
    if (autoCheckinTimer.current !== null) clearTimeout(autoCheckinTimer.current)
    if (autoGrowthTimer.current !== null) clearTimeout(autoGrowthTimer.current)
    if (refreshTimer.current !== null) clearTimeout(refreshTimer.current)
    if (creditsTimer.current !== null) clearTimeout(creditsTimer.current)
  }, [])

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== null) {
      clearTimeout(pollTimer.current)
      pollTimer.current = null
    }
  }, [])

  /** 发起新登录前先关掉上一轮遗留的标签页，避免两个账号的授权页并存。 */
  const closeLoginPopup = useCallback(() => {
    try { loginPopup.current?.close() } catch { /* 已关闭的窗口 */ }
    loginPopup.current = null
  }, [])

  const phanthyProgressOff = useRef<(() => void) | null>(null)
  const phanthyJobId = useRef<string | null>(null)
  const stopPhanthyProgress = useCallback(() => {
    // 必须先退订再取消窗口：否则 cancel 触发的 `cancelled` 进度事件会把
    // 已经关闭的对话框重新弹出成失败状态。
    phanthyProgressOff.current?.()
    phanthyProgressOff.current = null
    if (phanthyJobId.current !== null) {
      const jobId = phanthyJobId.current
      phanthyJobId.current = null
      const cancel = window.electronAPI.channels.phanthyBrowserLoginCancel
      if (typeof cancel === 'function') void cancel(jobId).catch(() => undefined)
    }
  }, [])

  /**
   * 启动 PhanthyCode 隔离登录窗口。
   *
   * 只有在桌面端/控制台提供隔离窗口能力时才返回 true；headless daemon 与普通浏览器
   * 会返回 desktop-only / shell-unavailable，由调用方退回系统浏览器 + 手工粘码，
   * 并明确给出先退出旧账号的指引。
   */
  const tryIsolatedPhanthyLogin = async (
    channel: ChannelView,
    accountId: string,
    loginUrl: string,
    relogin: boolean,
  ): Promise<boolean> => {
    const api = window.electronAPI.channels
    if (typeof api.phanthyBrowserLoginStart !== 'function') return false
    stopPhanthyProgress()
    setLogin({ channel, accountId, loginUrl, phase: 'starting', isolated: true, relogin })
    let started: { ok: boolean; jobId?: string; error?: { code: string; message: string } }
    try {
      started = await api.phanthyBrowserLoginStart(loginUrl, accountId)
    } catch {
      phanthyJobId.current = null
      setLogin({ channel, accountId, loginUrl, phase: 'failed', error: t('channels.login.failed') })
      return true
    }
    if (!started.ok || typeof started.jobId !== 'string') {
      const code = started.error?.code
      // 没有隔离窗口能力：退回系统浏览器 + 手工粘码，并给出退登指引。
      if (code === 'desktop-only' || code === 'shell-unavailable') return false
      phanthyJobId.current = null
      setLogin({ channel, accountId, loginUrl, phase: 'failed', error: started.error?.message ?? t('channels.login.failed') })
      return true
    }
    const jobId = started.jobId
    phanthyJobId.current = jobId
    phanthyProgressOff.current = api.onPhanthyLoginProgress(event => {
      if (event.jobId !== jobId) return
      if (event.phase === 'success') {
        stopPhanthyProgress()
        const finish = relogin && typeof api.phanthyBrowserLoginReauthorize === 'function'
          ? api.phanthyBrowserLoginReauthorize(jobId, accountId)
          : api.phanthyBrowserLoginFinish(jobId, relogin ? accountId : undefined)
        void finish.then(result => {
          setLogin(null)
          if (!result.ok) {
            toast({ title: t('channels.login.failed'), description: result.error?.message })
            return
          }
          const value = result.value as { duplicate?: boolean; existingAccountId?: string } | undefined
          toast({ title: t(value?.duplicate === true ? 'channels.login.duplicate' : 'channels.login.success') })
          void refresh()
        }).catch(() => {
          setLogin(null)
          toast({ title: t('channels.login.failed') })
        })
        return
      }
      if (event.phase === 'cancelled' || event.phase === 'timeout' || event.phase === 'failed') {
        stopPhanthyProgress()
        setLogin({ channel, accountId, loginUrl, phase: 'failed', relogin, fallback: true,
          error: event.phase === 'cancelled' ? t('channels.login.cancelled') : (event.message ?? t('channels.login.failed')) })
      }
    })
    setLogin({ channel, accountId, loginUrl, phase: 'waiting', isolated: true, relogin })
    return true
  }

  const pollLogin = useCallback((accountId: string, startedAt: number) => {
    stopPolling()
    pollTimer.current = setTimeout(async () => {
      const result = await window.electronAPI.channels.rpc('login.poll', { accountId })
      const value = result.ok
        ? result.value as {
          done?: boolean
          success?: boolean
          error?: string
          duplicate?: boolean
          existingAccountId?: string
        } | undefined
        : undefined
      if (!result.ok) {
        setLogin(current => current === null ? null : { ...current, phase: 'failed', error: result.error?.message })
        return
      }
      if (value?.done === true) {
        if (value.success === true) {
          closeLoginPopup()
          setLogin(null)
          // 判为重复：新条目已被移除、原有账号仍在，如实提示而不是笼统「已添加」。
          toast({ title: t(value.duplicate === true ? 'channels.login.duplicate' : 'channels.login.success') })
          void refresh()
          return
        }
        setLogin(current => current === null ? null : {
          ...current,
          phase: 'failed',
          error: value.error ?? t('channels.login.failed'),
        })
        return
      }
      if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
        setLogin(current => current === null ? null : { ...current, phase: 'failed', error: t('channels.login.timeout') })
        return
      }
      pollLogin(accountId, startedAt)
    }, POLL_INTERVAL_MS)
  }, [closeLoginPopup, refresh, stopPolling, t])

  const startLogin = async (channel: ChannelView) => {
    stopPolling()
    stopPhanthyProgress()
    closeLoginPopup()
    setLogin({ channel, phase: 'starting' })
    // 浏览器版 `/ui/`：在用户点击的手势内先占一个标签页，等 `account.create`
    // 返回后再导航。RPC 往返（甚至 429 等待）会让手势窗口过期，直接
    // `window.open(loginUrl)` 很容易被弹窗拦截。
    // PhanthyCode 有隔离窗口能力时不预占标签页，避免多开一个旧账号授权页。
    const browserUi = window.electronAPI?.app?.platform === 'browser'
    const mayIsolate = channel.id === 'phanthy' && typeof window.electronAPI.channels.phanthyBrowserLoginStart === 'function'
    loginPopup.current = browserUi && !mayIsolate ? window.open('', '_blank') : null
    const result = await window.electronAPI.channels.rpc('account.create', { provider: channel.id })
    if (!result.ok) {
      closeLoginPopup()
      setLogin({ channel, phase: 'failed', error: result.error?.message ?? t('channels.login.failed') })
      return
    }
    const value = result.value as { accountId?: string; loginUrl?: string } | undefined
    if (typeof value?.accountId !== 'string') {
      closeLoginPopup()
      setLogin({ channel, phase: 'failed', error: t('channels.login.failed') })
      return
    }
    const loginUrl = typeof value.loginUrl === 'string' && /^https?:\/\//i.test(value.loginUrl)
      ? value.loginUrl
      : undefined
    // PhanthyCode 优先走隔离登录窗口：每次新建内存 partition，拿到的是当前账号自己的
    // 授权码，而不是系统浏览器里第一个账号的会话。
    if (channel.id === 'phanthy' && loginUrl !== undefined
      && await tryIsolatedPhanthyLogin(channel, value.accountId, loginUrl, false)) {
      return
    }
    if (loginUrl === undefined) {
      closeLoginPopup()
    } else if (browserUi) {
      // 预占的标签页可能被拦截（null）；退回到直接开新标签，仍失败则靠
      // 对话框里的手动链接。
      if (loginPopup.current !== null) {
        try { loginPopup.current.opener = null } catch { /* 跨源后不可写 */ }
        loginPopup.current.location.href = loginUrl
      } else {
        window.open(loginUrl, '_blank', 'noopener,noreferrer')
      }
    } else {
      // 桌面/Windows 外壳：交给主进程用系统浏览器打开。
      void window.electronAPI?.app?.openExternal?.(loginUrl)
    }
    setLogin({
      channel,
      accountId: value.accountId,
      loginUrl,
      phase: 'waiting',
      ...(channel.id === 'phanthy' ? { submitCode: true, codeInput: '', fallback: true } : {}),
    })
    pollLogin(value.accountId, Date.now())
  }

  const submitLoginCode = async () => {
    const current = loginRef.current
    const code = current?.codeInput?.trim() ?? ''
    if (current?.accountId === undefined || code === '') return
    setLogin({ ...current, codeBusy: true, codeError: undefined })
    const result = await window.electronAPI.channels.rpc('login.submitCode', {
      accountId: current.accountId,
      code,
    })
    if (!result.ok) {
      setLogin({ ...current, codeBusy: false, codeError: result.error?.message ?? t('channels.login.failed') })
      return
    }
    const value = result.value as { done?: boolean; success?: boolean; duplicate?: boolean } | undefined
    if (value?.done === true) {
      stopPolling()
      closeLoginPopup()
      setLogin(null)
      toast({ title: t(value.duplicate === true ? 'channels.login.duplicate' : 'channels.login.success') })
      void refresh()
      return
    }
    setLogin({ ...current, codeBusy: false, codeInput: '', submitCode: false })
    pollLogin(current.accountId, Date.now())
  }

  const cancelLogin = async () => {
    stopPolling()
    stopPhanthyProgress()
    closeLoginPopup()
    const current = loginRef.current
    setLogin(null)
    // relogin 是在已有账号上切换：取消绝不能删掉原账号与原凭据；
    // 只有新增账号留下的空占位条目才需要清掉。
    if (current?.accountId !== undefined && current.relogin !== true) {
      await window.electronAPI.channels.rpc('account.delete', { accountId: current.accountId })
      void refresh()
    }
  }

  const openCredentialAdd = (channel: ChannelView, reauthorizeAccountId?: string) => {
    setCredentialAdd({
      channel, apiKey: '', nickname: '', busy: false, manual: false,
      ...(reauthorizeAccountId !== undefined ? { reauthorizeAccountId } : {}),
    })
  }

  /** 在原账号上补 MiMo studio 会话：不删号、不换账号 id，只走官方网页登录回写凭据。 */
  const startMimoReauthorize = (channel: ChannelView, accountId: string) => {
    openCredentialAdd(channel, accountId)
  }

  /**
   * 切换/重新登录 PhanthyCode 账号：在同一个账号 id 与 credentialRef 上发起新 PKCE
   * 挑战，成功后只覆盖该行凭据；不新增重复条目，也不影响池里的其它账号。
   * 浏览器若已登录旧账号，需先在 https://code.phanthy.com/logout 退出。
   */
  const startPhanthyRelogin = async (channel: ChannelView, accountId: string) => {
    stopPolling()
    stopPhanthyProgress()
    closeLoginPopup()
    setLogin({ channel, accountId, phase: 'starting', relogin: true })
    const browserUi = window.electronAPI?.app?.platform === 'browser'
    const mayIsolate = typeof window.electronAPI.channels.phanthyBrowserLoginStart === 'function'
    loginPopup.current = browserUi && !mayIsolate ? window.open('', '_blank') : null
    const result = await window.electronAPI.channels.rpc('login.relogin', {
      provider: channel.id,
      accountId,
    })
    if (!result.ok) {
      closeLoginPopup()
      setLogin({ channel, accountId, phase: 'failed', relogin: true, error: result.error?.message ?? t('channels.login.failed') })
      return
    }
    const value = result.value as { loginUrl?: string } | undefined
    const loginUrl = typeof value?.loginUrl === 'string' && /^https?:\/\//i.test(value.loginUrl)
      ? value.loginUrl
      : undefined
    // 优先隔离窗口：重新登录时也要拿新账号自己的授权码，而不是旧账号的会话。
    if (loginUrl !== undefined && await tryIsolatedPhanthyLogin(channel, accountId, loginUrl, true)) {
      return
    }
    if (loginUrl === undefined) {
      closeLoginPopup()
    } else if (browserUi) {
      if (loginPopup.current !== null) {
        try { loginPopup.current.opener = null } catch { /* 跨源后不可写 */ }
        loginPopup.current.location.href = loginUrl
      } else {
        window.open(loginUrl, '_blank', 'noopener,noreferrer')
      }
    } else {
      void window.electronAPI?.app?.openExternal?.(loginUrl)
    }
    setLogin({
      channel,
      accountId,
      loginUrl,
      phase: 'waiting',
      submitCode: true,
      codeInput: '',
      relogin: true,
      fallback: true,
    })
    pollLogin(accountId, Date.now())
  }

  const closeCredentialAdd = () => {
    const current = credentialAdd
    if (current?.loginJobId !== undefined) {
      const cancel = current.loginProvider === 'mimo'
        ? window.electronAPI.channels.mimoBrowserLoginCancel
        : window.electronAPI.channels.doubaoBrowserLoginCancel
      void cancel(current.loginJobId)
    }
    setCredentialAdd(null)
  }

  /**
   * 提交表单型登录。两种形态共用一个入口，靠 mode 选渠道包方法：
   * 匿名槽不需要 key，贴 key 那条必须给出形状正确的值（形状由渠道包再校验一次）。
   */
  const submitCredentialAdd = async (mode: 'key' | 'anonymous') => {
    const current = credentialAdd
    if (current === null || current.busy) return
    const method = mode === 'key'
      ? current.channel.credentialAdd?.withKey
      : current.channel.credentialAdd?.anonymous
    if (method === undefined) {
      setCredentialAdd({ ...current, error: t('channels.credential.misconfigured') })
      return
    }
    const apiKey = current.apiKey.trim()
    if (mode === 'key' && apiKey.length === 0) {
      setCredentialAdd({ ...current, error: current.channel.id === 'doubao'
        ? t('channels.credential.keyRequiredDoubao')
        : t('channels.credential.keyRequired') })
      return
    }
    setCredentialAdd({ ...current, busy: true, error: undefined })
    const nickname = current.nickname.trim()
    const payload = mode === 'key'
      ? { apiKey, ...(nickname.length > 0 ? { nickname } : {}) }
      : (nickname.length > 0 ? { nickname } : {})
    const result = await window.electronAPI.channels.rpc(method, payload)
    if (!result.ok) {
      setCredentialAdd(prev => prev === null ? null : {
        ...prev,
        busy: false,
        error: result.error?.message ?? t('channels.credential.failed'),
      })
      return
    }
    setCredentialAdd(null)
    toast({
      title: t(mode === 'key' ? 'channels.credential.addedKey' : 'channels.credential.addedAnonymous'),
    })
    void refresh()
  }

  /** 手动把官方登录窗口带到前台：自动抓不到二维码时的兜底入口。 */
  const revealLoginWindow = (channel: string, jobId: string) => {
    if (channel === 'doubao') void window.electronAPI.channels.doubaoBrowserLoginReveal(jobId)
    else if (channel === 'mimo') void window.electronAPI.channels.mimoBrowserLoginReveal(jobId)
  }

  /** 豆包官方网页扫码登录：只拉起任务，二维码通过进度事件回到本页。 */
  const startDoubaoQrLogin = async (current: CredentialAddState | null = credentialAdd) => {
    if (current === null || current.channel.id !== 'doubao') return
    setCredentialAdd({
      ...current, busy: true, error: undefined, loginProvider: 'doubao',
      loginPhase: 'starting', qrDataUrl: undefined,
    })
    try {
      const result = await window.electronAPI.channels.doubaoBrowserLoginStart()
      if (!result.ok || result.jobId === undefined) {
        setCredentialAdd(prev => prev === null ? null : {
          ...prev,
          busy: false,
          manual: true,
          error: result.error?.message ?? t('channels.credential.qrFailed'),
        })
        return
      }
      setCredentialAdd(prev => prev === null ? null : { ...prev, loginJobId: result.jobId })
      // 用户扫码确认由官方页面轮询完成；界面收到 success 事件后调用 finish 落库。
    } catch (error) {
      setCredentialAdd(prev => prev === null ? null : {
        ...prev,
        busy: false,
        manual: true,
        error: error instanceof Error ? error.message : t('channels.credential.qrFailed'),
      })
    }
  }

  /** MiMo 官方网页登录：只拉起任务，二维码通过进度事件回到本页。 */
  const startMimoWebLogin = async (current: CredentialAddState | null = credentialAdd) => {
    if (current === null || current.channel.id !== 'mimo') return
    setCredentialAdd({
      ...current, busy: true, error: undefined, loginProvider: 'mimo',
      loginPhase: 'starting', qrDataUrl: undefined,
    })
    try {
      const result = await window.electronAPI.channels.mimoBrowserLoginStart()
      if (!result.ok || result.jobId === undefined) {
        setCredentialAdd(prev => prev === null ? null : {
          ...prev, busy: false, manual: true, error: result.error?.message ?? t('channels.credential.mimoQrFailed'),
        })
        return
      }
      setCredentialAdd(prev => prev === null ? null : { ...prev, loginJobId: result.jobId })
    } catch (error) {
      setCredentialAdd(prev => prev === null ? null : {
        ...prev,
        busy: false,
        manual: true,
        error: error instanceof Error ? error.message : t('channels.credential.mimoQrFailed'),
      })
    }
  }

  const openProxyEdit = (channel: ChannelView, account: ChannelAccountView) => {
    setProxyEdit({
      channel,
      accountId: account.id,
      accountName: account.nickname,
      current: account.proxyLabel,
      proxy: '',
      busy: false,
    })
  }

  /**
   * 保存或清除某账号的出口代理。
   *
   * 空串在渠道包语义里是「清除代理」，因此「保存」必须拒绝空输入 —— 用空输入
   * 冒充清除会让用户点错按钮就悄悄回到直连。清除是独立按钮。
   */
  const submitProxyEdit = async (mode: 'save' | 'clear') => {
    const current = proxyEdit
    if (current === null || current.busy) return
    const method = current.channel.proxyEdit?.set
    if (method === undefined) return
    const proxy = mode === 'clear' ? '' : current.proxy.trim()
    if (mode === 'save' && proxy.length === 0) {
      setProxyEdit({ ...current, error: t('channels.proxy.inputRequired') })
      return
    }
    setProxyEdit({ ...current, busy: true, error: undefined, testResult: undefined })
    const result = await window.electronAPI.channels.rpc(method, { accountId: current.accountId, proxy })
    if (!result.ok) {
      setProxyEdit(prev => prev === null ? null : {
        ...prev,
        busy: false,
        error: result.error?.message ?? t('channels.proxy.failed'),
      })
      return
    }
    setProxyEdit(null)
    toast({ title: mode === 'clear' ? t('channels.proxy.cleared') : t('channels.proxy.saved') })
    // setProxy 不广播 changed：视图里的掩码标签要靠这次主动刷新拿回来。
    void refresh()
  }

  /** 代理实测：经代理打出口 IP 查询，失败照实报错，不把「没验证」显示成「可用」。 */
  const testProxyEdit = async () => {
    const current = proxyEdit
    if (current === null || current.busy) return
    const method = current.channel.proxyEdit?.test
    if (method === undefined) return
    const proxy = current.proxy.trim()
    if (proxy.length === 0) {
      setProxyEdit({ ...current, error: t('channels.proxy.inputRequired') })
      return
    }
    setProxyEdit({ ...current, busy: true, error: undefined, testResult: undefined })
    const result = await window.electronAPI.channels.rpc(method, { proxy })
    if (!result.ok) {
      setProxyEdit(prev => prev === null ? null : {
        ...prev,
        busy: false,
        error: result.error?.message ?? t('channels.proxy.testFailed'),
      })
      return
    }
    const value = result.value as { exitIp?: string; latencyMs?: number } | undefined
    const exitIp = typeof value?.exitIp === 'string' ? value.exitIp : '—'
    const latency = typeof value?.latencyMs === 'number' ? String(value.latencyMs) : '—'
    setProxyEdit(prev => prev === null ? null : {
      ...prev,
      busy: false,
      testResult: t('channels.proxy.testOk', { ip: exitIp, latency }),
    })
  }

  const toggleAutoCheckin = async (enabled: boolean) => {
    setAutoCheckinBusy(true)
    const result = await window.electronAPI.channels.autoCheckin(enabled)
    setAutoCheckinBusy(false)
    if (!result.success || result.state === undefined) {
      toast({ title: t('common.error'), description: result.reason, variant: 'destructive' })
      return
    }
    setAutoCheckin(result.state)
    if (result.state.running) {
      // 打开开关会立刻跑一轮：接上轮询，界面上就能看到进度。
      autoCheckinTimer.current = setTimeout(() => { void loadAutoCheckin() }, POLL_INTERVAL_MS)
    }
  }

  /**
   * 自动领取（成长任务）开关。
   *
   * ⚠️ 与自动签到同理：打开后宿主会立刻尝试一轮；失败要如实弹错，
   * 不能把「设置没生效」显示成「保存成功」。
   */
  const toggleAutoGrowth = async (enabled: boolean) => {
    setAutoGrowthBusy(true)
    const result = await window.electronAPI.channels.rpc('usage.autoGrowth', { enabled })
    setAutoGrowthBusy(false)
    const state = result.ok
      ? (result.value as { autoGrowth?: RpcAutoGrowthState } | undefined)?.autoGrowth
      : undefined
    if (!result.ok || state === undefined) {
      toast({
        title: t('common.error'),
        description: result.ok ? t('channels.autoGrowth.unavailable') : (result.error?.message ?? ''),
        variant: 'destructive',
      })
      return
    }
    setAutoGrowth(state)
    if (state.running) {
      autoGrowthTimer.current = setTimeout(() => { void loadAutoGrowth() }, POLL_INTERVAL_MS)
    }
  }

  const toggleChannel = async (channel: ChannelView, enabled: boolean) => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.setEnabled(channel.id, enabled)
    setBusyId(null)
    if (!result.success) {
      toast({ title: t('common.error'), description: result.reason, variant: 'destructive' })
      return
    }
    await refresh()
  }

  /**
   * 切换某渠道的「走系统代理」。缺省条目读作「开」，所以打开时删掉键、
   * 关闭时写 `false` —— 配置里只留用户显式关掉的例外，升级带来的老配置不用迁移。
   * 写入失败（校验拒绝）整体回滚并报错，绝不留下「界面关了、实际还在走代理」。
   */
  const toggleSystemProxy = async (channel: ChannelView, enabled: boolean) => {
    const previous = systemProxy
    if (previous === null) return
    const next = { ...previous }
    if (enabled) delete next[channel.id]
    else next[channel.id] = false
    setSystemProxy(next)
    try {
      await window.electronAPI.config.update({ channelSystemProxy: next })
    } catch (error) {
      setSystemProxy(previous)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : t('channels.systemProxy.saveFailed'),
        variant: 'destructive',
      })
    }
  }

  const toggleAccount = async (channel: ChannelView, accountId: string, enabled: boolean) => {
    setBusyId(channel.id)
    await window.electronAPI.channels.rpc('account.update', { accountId, patch: { enabled } })
    setBusyId(null)
    await refresh()
  }

  const deleteAccount = async (channel: ChannelView, accountId: string) => {
    setBusyId(channel.id)
    await window.electronAPI.channels.rpc('account.delete', { accountId })
    setBusyId(null)
    await refresh()
  }

  /**
   * 打开账号标签编辑框：现有标签拼回输入框（逗号分隔），留空保存 = 清除全部。
   * 校验（8 个 × 32 字符、去重）由渠道包统一执行，这里不复制一份规则。
   */
  const openAccountTags = (channel: ChannelView, account: ChannelAccountView) => {
    setAccountTags({
      channel,
      accountId: account.id,
      accountName: account.nickname,
      input: (account.tags ?? []).join(', '),
      busy: false,
    })
  }

  /** 把输入框按逗号/顿号/分号/换行拆成标签（trim、去空、不去重 —— 去重归渠道包）。 */
  const parseTagInput = (input: string): string[] =>
    input.split(/[,，、;；\n]/)
      .map(tag => tag.trim())
      .filter(tag => tag.length > 0)

  const submitAccountTags = async () => {
    const current = accountTags
    if (current === null || current.busy) return
    setAccountTags({ ...current, busy: true, error: undefined })
    const result = await window.electronAPI.channels.rpc('account.update', {
      accountId: current.accountId,
      patch: { tags: parseTagInput(current.input) },
    })
    if (!result.ok) {
      setAccountTags(prev => prev === null ? null : {
        ...prev,
        busy: false,
        error: result.error?.message ?? t('channels.tags.failed'),
      })
      return
    }
    setAccountTags(null)
    toast({ title: t('channels.tags.saved') })
    void refresh()
  }

  /** 打开批量导入对话框（只在 `batchKeyImport` 渠道的入口处被调）。 */
  const openBatchImport = (channel: ChannelView) => {
    setBatchImport({ channel, text: '', busy: false })
  }

  /**
   * 批量导入：逐行循环调目录声明的加账号端点（形状与单账号提交一致），
   * 每次调用幂等 —— 重复 key 上游回 `existed`，计入「已存在」而不是失败。
   * 半途失败不回滚已导入的行，最后按三档汇总。
   */
  const submitBatchImport = async () => {
    const current = batchImport
    if (current === null || current.busy) return
    const method = current.channel.credentialAdd?.withKey
    if (method === undefined) {
      setBatchImport({ ...current, error: t('channels.credential.misconfigured') })
      return
    }
    const parsed = parseBatchKeys(current.text)
    if (parsed.keys.length === 0) {
      setBatchImport({ ...current, error: t('channels.batchImport.nothingToImport') })
      return
    }
    setBatchImport({ ...current, busy: true, error: undefined, result: undefined })
    const failed: string[] = []
    let added = 0
    let existed = 0
    for (const entry of parsed.keys) {
      const payload = {
        apiKey: entry.key,
        ...(entry.nickname !== undefined ? { nickname: entry.nickname } : {}),
      }
      try {
        const result = await window.electronAPI.channels.rpc(method, payload)
        if (result.ok) {
          const value = result.value as { existed?: boolean } | undefined
          if (value?.existed === true) existed += 1
          else added += 1
        } else {
          const tail = entry.key.slice(-6)
          failed.push(t('channels.batchImport.rowFailed', {
            tail,
            reason: result.error?.message ?? t('channels.batchImport.failed'),
          }))
        }
      } catch (error) {
        failed.push(t('channels.batchImport.rowFailed', {
          tail: entry.key.slice(-6),
          reason: error instanceof Error ? error.message : String(error),
        }))
      }
    }
    setBatchImport(prev => prev === null ? prev : {
      ...prev,
      busy: false,
      result: { added, existed, failed },
    })
    void refresh()
  }

  /**
   * 打开 TRAE 设备号对话框：先读候选（只读 RPC），再让用户挑选或粘贴。
   *
   * 候选可能为空（网关与官方客户端不同机）：此时保留手工输入，不把「读不到」
   * 渲染成「没有设备号」。
   */
  const openTraeDevice = async (account: ChannelAccountView) => {
    setTraeDevice({
      accountId: account.id,
      nickname: account.nickname,
      deviceId: '',
      devices: [],
      searched: [],
      loading: true,
      saving: false,
    })
    const result = await window.electronAPI.channels.rpc('credits.traeDevices', { accountId: account.id })
    const value = result.ok
      ? result.value as {
        devices?: Array<{ deviceId: string; source: string }>
        searched?: string[]
        current?: string | null
      } | undefined
      : undefined
    setTraeDevice(current => current === null || current.accountId !== account.id
      ? current
      : {
          ...current,
          loading: false,
          deviceId: value?.current ?? current.deviceId,
          devices: value?.devices ?? [],
          searched: value?.searched ?? [],
          error: result.ok ? undefined : (result.error?.message ?? t('channels.device.readFailed')),
        })
  }

  const saveTraeDevice = async () => {
    const current = traeDevice
    if (current === null) return
    const deviceId = current.deviceId.trim()
    if (!/^\d{16}$/.test(deviceId)) {
      setTraeDevice({ ...current, error: t('channels.device.invalid') })
      return
    }
    setTraeDevice({ ...current, saving: true, error: undefined })
    const result = await window.electronAPI.channels.rpc('credits.setTraeDevice', {
      accountId: current.accountId,
      deviceId,
    })
    if (!result.ok) {
      setTraeDevice(state => state === null || state.accountId !== current.accountId
        ? state
        : { ...state, saving: false, error: result.error?.message ?? t('channels.device.saveFailed') })
      return
    }
    setTraeDevice(null)
    toast({ title: t('channels.device.saved'), description: t('channels.device.savedHint', { name: current.nickname }) })
  }

  const claimCredits = async (channel: ChannelView) => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.rpc('credits.claimAll', { provider: channel.id })
    setBusyId(null)
    if (!result.ok) {
      toast({
        title: t('common.error'),
        description: result.error?.message ?? t('channels.claimFailed'),
        variant: 'destructive',
      })
      return
    }
    const summary = (result.value as {
      summary?: { claimed?: number; alreadyClaimed?: number; failed?: number; totalCredit?: number }
    } | undefined)?.summary
    toast({
      title: t('channels.claimDone'),
      description: t('channels.claimSummary', {
        claimed: summary?.claimed ?? 0,
        already: summary?.alreadyClaimed ?? 0,
        failed: summary?.failed ?? 0,
        total: summary?.totalCredit ?? 0,
      }),
    })
    await refresh()
  }

  /**
   * 一键领取「完成任务领积分」（成长中心，与上面的签到是两套请求）。
   *
   * ⚠️ 结果句子按**段**拼，且**只拼非零段**：把 `0` 也写进句子会让「什么都没发生」
   * 和「有 5 项还没做完」读起来一样。两个量纲（积分 / 能量）**各说一句、不相加**
   * —— 渠道包与上游都是分开计量的，合成一个数就无从核对。
   */
  const claimTasks = async (
    channel: ChannelView,
    notify = true,
    refreshAfter = true,
  ): Promise<TaskRunSummary> => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.rpc('onboarding.claimAll', { provider: channel.id })
    setBusyId(null)
    if (!result.ok) {
      const message = result.error?.message ?? t('channels.claimTasksError')
      if (notify) toast({ title: t('common.error'), description: message, variant: 'destructive' })
      return { segments: [message], problems: 1 }
    }
    const value = result.value as {
      summary?: {
        claimedTasks?: number
        alreadyClaimedTasks?: number
        notClaimableTasks?: number
        failedTasks?: number
        errors?: number
        gained?: { credit?: number; energy?: number }
      }
      accounts?: Array<{ error?: string }>
    } | undefined
    const summary = value?.summary ?? {}
    const gained = summary.gained ?? {}
    const credit = Number(gained.credit) || 0
    const energy = Number(gained.energy) || 0
    const claimed = Number(summary.claimedTasks) || 0
    const gains = [
      credit > 0 ? t('channels.claimTasksGainsCredit', { credit }) : '',
      energy > 0 ? t('channels.claimTasksGainsEnergy', { energy }) : '',
    ].filter((part) => part.length > 0).join(t('channels.listSeparator'))
    const segments: string[] = []
    if (claimed > 0) {
      segments.push(gains.length > 0
        ? t('channels.claimTasksClaimedWithGains', { count: claimed, gains })
        : t('channels.claimTasksClaimed', { count: claimed }))
    }
    const already = Number(summary.alreadyClaimedTasks) || 0
    if (already > 0) segments.push(t('channels.claimTasksAlready', { count: already }))
    const pending = Number(summary.notClaimableTasks) || 0
    if (pending > 0) segments.push(t('channels.claimTasksNotClaimable', { count: pending }))
    const failed = Number(summary.failedTasks) || 0
    if (failed > 0) segments.push(t('channels.claimTasksFailed', { count: failed }))
    const errors = Number(summary.errors) || 0
    if (errors > 0) segments.push(t('channels.claimTasksErrors', { count: errors }))
    // 「这个账号问不出结果」的原文单独补一句：计数行只说「N 个账号失败」，
    // 用户看不出该去重新登录（同 `actionRequired` 的那条教训）。
    const firstError = (value?.accounts ?? []).find((account) => typeof account?.error === 'string')?.error
    if (firstError !== undefined && firstError.length > 0) segments.push(firstError)
    const problems = failed + errors
    if (notify) {
      toast({
        title: t('channels.claimTasksDone'),
        description: segments.length > 0 ? segments.join(t('channels.listSeparator')) : t('channels.claimTasksNothing'),
        variant: problems > 0 ? 'destructive' : 'default',
      })
    }
    if (refreshAfter) await refresh()
    return { segments, problems }
  }

  /**
   * 一键接单（成长任务）。**不产生积分** —— 它只让服务端开始为该任务计进度。
   *
   * ⚠️ 结果句子必须把这件事说明白：用户点完如果只看到「接了 20 项」而没有分数，
   * 第一反应是「没生效」。所以这里固定带一句「接下来正常使用就会陆续完成」。
   */
  const acceptTasks = async (
    channel: ChannelView,
    notify = true,
    refreshList = true,
  ): Promise<TaskRunSummary> => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.rpc('onboarding.acceptAll', { provider: channel.id })
    setBusyId(null)
    if (!result.ok) {
      const message = result.error?.message ?? t('channels.tasks.acceptError')
      if (notify) toast({ title: t('common.error'), description: message, variant: 'destructive' })
      return { segments: [message], problems: 1 }
    }
    const summary = (result.value as {
      summary?: { acceptedTasks?: number; untouchedTasks?: number; errors?: number }
      accounts?: Array<{ error?: string }>
    } | undefined)?.summary ?? {}
    const accepted = Number(summary.acceptedTasks) || 0
    const errors = Number(summary.errors) || 0
    const untouched = Number(summary.untouchedTasks) || 0
    const segments: string[] = []
    if (accepted > 0) segments.push(t('channels.tasks.accepted', { count: accepted }))
    if (untouched > 0) segments.push(t('channels.tasks.untouched', { count: untouched }))
    if (errors > 0) segments.push(t('channels.tasks.acceptErrors', { count: errors }))
    const firstError = (result.value as { accounts?: Array<{ error?: string }> } | undefined)?.accounts
      ?.find(account => typeof account?.error === 'string')?.error
    if (firstError) segments.push(firstError)
    // 接单不产生积分：这一句必须出现在结果里，否则用户点完只看到「接了 20 项」，
    // 第一反应是「没生效」。
    if (accepted > 0) segments.push(t('channels.tasks.acceptNote'))
    if (notify) {
      toast({
        title: t('channels.tasks.acceptDone'),
        description: segments.length > 0
          ? segments.join(t('channels.listSeparator'))
          : t('channels.tasks.acceptNothing'),
        variant: errors > 0 ? 'destructive' : 'default',
      })
    }
    // 清单展开着就刷新，让用户立刻看到状态从「未接单」变成「进行中」。
    if (refreshList && openTasks[channel.id] === true) await loadTasks(channel)
    return { segments, problems: errors }
  }

  const loadTasks = async (channel: ChannelView) => {
    setTasks(current => ({ ...current, [channel.id]: 'loading' }))
    const listed = await window.electronAPI.channels.rpc('account.list', { provider: channel.id })
    if (!listed.ok) {
      setTasks(current => ({ ...current, [channel.id]: 'error' }))
      setTaskErrors(current => ({ ...current, [channel.id]: listed.error?.message ?? t('channels.tasks.readFailed') }))
      return
    }
    const accounts = ((listed.value as { accounts?: Array<{ id: string; nickname?: string }> } | undefined)
      ?.accounts ?? [])
    if (accounts.length === 0) {
      setTasks(current => ({ ...current, [channel.id]: [] }))
      return
    }
    const rows: TaskRow[] = []
    const failures: string[] = []
    // ⚠️ 串行：这与渠道包 `collectGrowthClaims` 同一条口径 —— 并发敲同一账号的
    // 认证接口正是上游判「非官方客户端」时看的那个形状。
    for (const account of accounts) {
      const status = await window.electronAPI.channels.rpc('onboarding.status', {
        provider: channel.id,
        accountId: account.id,
      })
      if (!status.ok) {
        failures.push(status.error?.message ?? t('channels.tasks.readFailed'))
        continue
      }
      const value = status.value as { items?: RpcTaskItem[] } | undefined
      if (value?.items === undefined) {
        failures.push(t('channels.tasks.readFailed'))
        continue
      }
      for (const item of value.items) {
        rows.push({ ...item, account: account.nickname || account.id })
      }
    }
    if (rows.length === 0 && failures.length > 0) {
      setTasks(current => ({ ...current, [channel.id]: 'error' }))
      setTaskErrors(current => ({ ...current, [channel.id]: failures[0] }))
      return
    }
    setTaskErrors(current => ({ ...current, [channel.id]: failures[0] ?? '' }))
    setTasks(current => ({ ...current, [channel.id]: rows }))
  }

  /**
   * 一键完成：接单 → 领取 → 展开清单。
   *
   * ⚠️ 「完成」只指**跑完官方流程里不需要你本人动手的三步**：接单让服务端开始计进度、
   * 领取把服务端已认定完成的任务收下、清单告诉你还差什么。任务变成 `completed`
   * 仍由服务端按真实使用判定（进度来自客户端行为），这里既不推、也不伪造 ——
   * 剩下的项必须在产品里真的用一次才会涨。
   *
   * ⚠️ 两步各跑各的、不短路：接单失败不该让已完成的奖励领不回来，反之亦然。
   */
  const finishTasks = async (channel: ChannelView) => {
    const accept = await acceptTasks(channel, false, false)
    const claim = await claimTasks(channel, false, false)
    const segments = [...accept.segments, ...claim.segments]
    const problems = accept.problems + claim.problems
    toast({
      title: t('channels.tasks.finishDone'),
      description: segments.length > 0
        ? segments.join(t('channels.listSeparator'))
        : t('channels.tasks.finishNothing'),
      variant: problems > 0 ? 'destructive' : 'default',
    })
    // 结果里最要紧的是「还差什么」：直接展开并重读清单，而不是让用户再点一次。
    setOpenTasks(current => ({ ...current, [channel.id]: true }))
    await loadTasks(channel)
    await refresh()
  }

  const toggleTasks = async (channel: ChannelView) => {
    const next = openTasks[channel.id] !== true
    setOpenTasks(current => ({ ...current, [channel.id]: next }))
    // 按需拉取：折叠时不该为每个渠道都去敲一次上游清单。
    if (next && !Array.isArray(tasks[channel.id])) await loadTasks(channel)
  }

  /**
   * 复制「清单里那一项要搜的名字」到剪贴板。
   *
   * ⚠️ 用 `navigator.clipboard` 而不是新开一个 IPC 通道：桌面壳与远程 `/ui/` 都是
   * 安全上下文，剪贴板写入只需用户手势。失败时如实报错（而不是静默成功），
   * 因为这类失败通常意味着浏览器策略拒绝了写入。
   */
  const copyTaskTerm = async (term: string) => {
    try {
      await navigator.clipboard.writeText(term)
      toast({ title: t('channels.tasks.copied'), description: term })
    } catch {
      toast({
        title: t('common.error'),
        description: t('channels.tasks.copyFailed'),
        variant: 'destructive',
      })
    }
  }

  const loadModels = async (channel: ChannelView) => {
    setModels(current => ({ ...current, [channel.id]: 'loading' }))
    // 元数据与目录并行读：行上的标注摘要跟着这次目录刷新一起换新。
    void loadMetadata(channel.id)
    const result = await window.electronAPI.channels.models(channel.id)
    setModels(current => ({ ...current, [channel.id]: result.success ? result.models : [] }))
    setModelSources(current => {
      if (result.source === undefined) {
        if (!(channel.id in current)) return current
        const next = { ...current }
        delete next[channel.id]
        return next
      }
      return { ...current, [channel.id]: result.source }
    })
    setModelNotes(current => {
      if (result.note === undefined) {
        if (!(channel.id in current)) return current
        const next = { ...current }
        delete next[channel.id]
        return next
      }
      return { ...current, [channel.id]: result.note }
    })
    if (!result.success) {
      toast({ title: t('common.error'), description: result.reason, variant: 'destructive' })
    }
  }

  const toggleModels = async (channel: ChannelView) => {
    const next = openModels[channel.id] !== true
    setOpenModels(current => ({ ...current, [channel.id]: next }))
    // 目录按需拉取：卡片折叠时不该为十个渠道各发一次请求。
    if (next && !Array.isArray(models[channel.id])) await loadModels(channel)
  }

  const refreshChannelModels = async (channel: ChannelView) => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.refreshModels(channel.id)
    setBusyId(null)
    if (!result.success) {
      toast({
        title: t('channels.models.refreshFailed'),
        description: result.reason,
        variant: 'destructive',
      })
      await loadModels(channel)
      return
    }
    const notice = modelSourceNoticeText(result.source, result.note, t)
    toast({
      title: t('channels.models.refreshed'),
      description: notice === null
        ? t('channels.models.refreshedCount', { count: result.count ?? 0 })
        : `${t('channels.models.refreshedCount', { count: result.count ?? 0 })} · ${notice}`,
    })
    await loadModels(channel)
    await refresh()
  }

  /** 单个模型的开关：结果直接带回最新目录，顺带刷新卡片上的模型计数。 */
  const setModelDisabled = async (channel: ChannelView, model: ChannelModelInfo, disabled: boolean) => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.setModelDisabled(channel.id, model.id, disabled)
    setBusyId(null)
    if (!result.success) {
      toast({ title: t('channels.models.updateFailed'), description: result.reason, variant: 'destructive' })
      return
    }
    setModels(current => ({ ...current, [channel.id]: result.models }))
    await refresh()
  }

  const restoreDeadModel = async (channel: ChannelView, model: ChannelModelInfo) => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.clearDeadModels(channel.id, model.id)
    setBusyId(null)
    if (!result.success) {
      toast({ title: t('channels.models.updateFailed'), description: result.reason, variant: 'destructive' })
      await loadModels(channel)
      return
    }
    setModels(current => ({ ...current, [channel.id]: result.models }))
    toast({
      title: t('channels.models.restored'),
      description: t('channels.models.restoredCount', { count: result.removed ?? 0 }),
    })
    await refresh()
  }

  /** 凭据续期：refreshable 的渠道换新 token，其余渠道相当于一次有效性探测。 */
  const refreshAccount = async (channel: ChannelView, accountId: string) => {
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.rpc('account.refresh', { accountId })
    setBusyId(null)
    if (!result.ok) {
      toast({
        title: t('channels.refreshAccountFailed'),
        description: result.error?.message,
        variant: 'destructive',
      })
      return
    }
    toast({ title: t('channels.refreshedAccount') })
    await refresh()
  }

  /** 账号池按顺序分担请求，上移/下移就是提交整张有序 id 表。 */
  const moveAccount = async (channel: ChannelView, index: number, delta: number) => {
    const orderedIds = channel.accounts.list.map(account => account.id)
    const target = index + delta
    if (target < 0 || target >= orderedIds.length) return
    const [moved] = orderedIds.splice(index, 1)
    orderedIds.splice(target, 0, moved)
    setBusyId(channel.id)
    const result = await window.electronAPI.channels.rpc('account.reorder', {
      provider: channel.id,
      orderedIds,
    })
    setBusyId(null)
    if (!result.ok) {
      toast({
        title: t('channels.reorderFailed'),
        description: result.error?.message,
        variant: 'destructive',
      })
      return
    }
    await refresh()
  }

  const removeChannel = async (channel: ChannelView) => {
    if (!window.confirm(t('channels.removeConfirm', { name: channel.name }))) return
    setBusyId(channel.id)
    await window.electronAPI.channels.remove(channel.id)
    setBusyId(null)
    toast({ title: t('channels.removed', { name: channel.name }) })
    await refresh()
  }

  const connectedCount = useMemo(
    () => channels.filter(channel => channel.accounts.total > 0).length,
    [channels],
  )

  const autoCheckinStatus = useMemo(() => {
    if (autoCheckin === null) return t('channels.autoCheckin.unavailable')
    if (autoCheckin.running) return t('channels.autoCheckin.running')
    if (autoCheckin.enabled && autoCheckin.pending > 0) {
      return t('channels.autoCheckin.pending', { count: autoCheckin.pending })
    }
    if (autoCheckin.ranToday) {
      return t('channels.autoCheckin.ranToday', { date: autoCheckin.lastDate })
    }
    if (autoCheckin.lastResult !== '') {
      return t('channels.autoCheckin.last', {
        result: autoCheckin.lastResult,
        time: new Date(autoCheckin.lastAt).toLocaleString(),
      })
    }
    return t('channels.autoCheckin.never')
  }, [autoCheckin, t])

  const autoGrowthStatus = useMemo(() => {
    if (autoGrowth === null) return t('channels.autoGrowth.unavailable')
    if (autoGrowth.running) return t('channels.autoGrowth.running')
    if (autoGrowth.enabled && autoGrowth.pending > 0) {
      return t('channels.autoGrowth.pending', { count: autoGrowth.pending })
    }
    if (autoGrowth.ranToday) return t('channels.autoGrowth.ranToday', { date: autoGrowth.lastDate })
    if (autoGrowth.lastResult !== '') {
      return t('channels.autoGrowth.last', {
        result: autoGrowth.lastResult,
        time: new Date(autoGrowth.lastAt).toLocaleString(),
      })
    }
    return t('channels.autoGrowth.never')
  }, [autoGrowth, t])

  /** 有渠道声明了成长任务能力才渲染这张卡：没有它时开这个开关什么也不会发生。 */
  const hasGrowthChannel = useMemo(() => channels.some(channel => channel.growthTasks), [channels])

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">{t('channels.title')}</h2>
          <p className="text-muted-foreground">
            {t('channels.description', { connected: connectedCount, total: channels.length })}
          </p>
        </div>
        <Button variant="outline" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw className="mr-2 h-4 w-4" />
          {t('common.refresh')}
        </Button>
      </div>

      {unavailable !== null && (
        <Card className="border-destructive/50">
          <CardContent className="pt-6 text-sm text-destructive">
            {unavailable}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <CalendarCheck className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 font-medium">
                {t('channels.autoCheckin.title')}
                {autoCheckin !== null && (
                  <Badge variant={autoCheckin.enabled ? 'secondary' : 'outline'}>
                    {autoCheckin.enabled
                      ? t('channels.autoCheckin.on')
                      : t('channels.autoCheckin.off')}
                  </Badge>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{t('channels.autoCheckin.description')}</p>
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {autoCheckin?.running === true && <Loader2 className="h-3 w-3 animate-spin" />}
                {autoCheckinStatus}
              </p>
              {autoCheckin !== null && autoCheckin.channels.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  {autoCheckin.channels
                    .map(entry => t('channels.autoCheckin.channelLine', {
                      name: channels.find(channel => channel.id === entry.provider)?.name ?? entry.provider,
                      status: entry.text,
                    }))
                    .join(' · ')}
                </p>
              )}
            </div>
          </div>
          <Switch
            checked={autoCheckin?.enabled === true}
            disabled={autoCheckinBusy || autoCheckin === null}
            onCheckedChange={checked => void toggleAutoCheckin(checked)}
          />
        </CardContent>
      </Card>

      {hasGrowthChannel && (
        <Card>
          <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <ListChecks className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  {t('channels.autoGrowth.title')}
                  {autoGrowth !== null && (
                    <Badge variant={autoGrowth.enabled ? 'secondary' : 'outline'}>
                      {autoGrowth.enabled ? t('channels.autoGrowth.on') : t('channels.autoGrowth.off')}
                    </Badge>
                  )}
                </div>
                <p className="text-sm text-muted-foreground">{t('channels.autoGrowth.description')}</p>
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {autoGrowth?.running === true && <Loader2 className="h-3 w-3 animate-spin" />}
                  {autoGrowthStatus}
                </p>
              </div>
            </div>
            <Switch
              checked={autoGrowth?.enabled === true}
              disabled={autoGrowthBusy || autoGrowth === null}
              onCheckedChange={checked => void toggleAutoGrowth(checked)}
            />
          </CardContent>
        </Card>
      )}

      {loading && (
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Loader2 className="mr-2 h-5 w-5 animate-spin" />
          {t('common.loading')}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {!loading && channels.map(channel => {
          const busy = busyId === channel.id
          const connected = channel.accounts.total > 0
          const creditState = credits[channel.id]
          const remaining = creditState !== undefined && creditState !== 'loading'
            ? creditState.remaining
            : undefined
          // 整个渠道只有 token 计量的账号时，表头与数字都得改口径 —— 顶着
          // 「剩余积分」显示一个 token 数，等于把两个不可比的计数域并成一句话。
          const tokenHeader = creditState !== undefined && creditState !== 'loading'
            && creditState.remainingUnit === 'token'
          const percentHeader = creditState !== undefined && creditState !== 'loading'
            && creditState.remainingUnit === 'percent'
          const cnyHeader = creditState !== undefined && creditState !== 'loading'
            && creditState.remainingUnit === 'cny'
          const modelState = models[channel.id]
          const modelList = Array.isArray(modelState) ? modelState : []
          const modelsOpen = openModels[channel.id] === true
          // 本地已拉到的来源优先；否则用 `channels:list` 从同步缓存里带的来源。
          const modelSource = modelSources[channel.id] ?? channel.models.source
          const modelNote = modelNotes[channel.id]
          const sourceBadge = modelSourceBadgeKey(modelSource)
          const sourceNotice = modelSourceNoticeText(modelSource, modelNote, t)
          return (
            <Card key={channel.id} className="flex flex-col">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-muted text-sm font-semibold uppercase">
                      {channel.name.slice(0, 1)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-semibold">{channel.name}</span>
                        <Badge variant={connected ? 'secondary' : 'outline'}>
                          {connected ? t('channels.connected') : t('channels.notConnected')}
                        </Badge>
                        {channel.upstreamIdentity !== undefined && (() => {
                          // B4：徽标 tooltip 追加「当前生效身份」。快照读不到时
                          // 保持纯声明文案 —— 展示是诊断增强，不是强依赖。
                          const live = identity[channel.id]
                          const liveText = live === undefined ? '' : ` ${t('channels.identityLive.title')}：v${live.version}（${t(`channels.identityLive.source.${live.source}`)}，${t('channels.identityLive.checkedAt', { time: formatIdentityTime(live.checkedAt) })}）${live.detail !== undefined ? ` · ${live.detail}` : ''}`
                          return (
                            <>
                              <Badge
                                variant="outline"
                                className={
                                  channel.upstreamIdentity.risk === 'high'
                                    ? 'border-destructive text-destructive'
                                    : channel.upstreamIdentity.risk === 'medium'
                                      ? 'border-amber-500 text-amber-600'
                                      : 'text-muted-foreground'
                                }
                                title={t('channels.identityRiskTooltip', {
                                  declared: channel.upstreamIdentity.declared,
                                }) + liveText}
                              >
                                {t(`channels.identityRisk.${channel.upstreamIdentity.risk}`)}
                              </Badge>
                              {/* 双色版本状态徽标：与「风险档」（本质冒用身份，不随修复变化）
                                  区分开 —— 这里显示的是「发出去的版本号是否跟得上官方」。
                                  绿 = official / local-install / env（受控来源，自动跟随升级）；
                                  黄 = fallback（内置常量，可能落后于官方现役版）。快照读不到
                                  （worker 崩 / 渠道不在快照）时不渲染，避免误导。 */}
                              {live !== undefined && (() => {
                                const stale = live.source === 'fallback'
                                return (
                                  <Badge
                                    variant="outline"
                                    className={stale ? 'border-amber-500 text-amber-600' : 'border-emerald-600 text-emerald-600'}
                                    title={t('channels.identityLive.badgeTooltip', {
                                      version: live.version,
                                      source: t(`channels.identityLive.source.${live.source}`),
                                      time: formatIdentityTime(live.checkedAt),
                                      state: t(stale ? 'channels.identityLive.badgeState.stale' : 'channels.identityLive.badgeState.fresh'),
                                    })}
                                  >
                                    <span
                                      aria-hidden
                                      className={`mr-1 inline-block size-2 rounded-full ${stale ? 'bg-amber-500' : 'bg-emerald-600'}`}
                                    />
                                    v{live.version} · {t(stale ? 'channels.identityLive.badge.stale' : 'channels.identityLive.badge.fresh')}
                                  </Badge>
                                )
                              })()}
                            </>
                          )
                        })()}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {channel.vendor} · {t(`channels.loginKind.${channel.loginKind}`)}
                      </div>
                    </div>
                  </div>
                  <Switch
                    checked={channel.enabled}
                    disabled={busy || !channel.configured}
                    onCheckedChange={checked => void toggleChannel(channel, checked)}
                  />
                </div>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col gap-4">
                <p className="text-sm text-muted-foreground">{channel.description}</p>

                {/* 出口开关与渠道启停无关：停用的渠道也允许先设好出网方式。 */}
                <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                  <div className="min-w-0">
                    <div className="text-sm">{t('channels.systemProxy.label')}</div>
                    <div className="text-xs text-muted-foreground">{t('channels.systemProxy.hint')}</div>
                  </div>
                  <Switch
                    checked={channelUsesSystemProxy(systemProxy ?? undefined, channel.id)}
                    disabled={systemProxy === null}
                    onCheckedChange={checked => void toggleSystemProxy(channel, checked)}
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 rounded-md border p-3 text-center">
                  <div>
                    <div className="text-xs text-muted-foreground">{t('channels.statAccounts')}</div>
                    <div className="font-medium">{channel.accounts.enabled}/{channel.accounts.total}</div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">{t('channels.statModels')}</div>
                    <div className="font-medium">
                      {channel.models.total - channel.models.disabled}/{channel.models.total}
                    </div>
                    {connected && sourceBadge !== null && sourceNotice !== null && (
                      <Badge
                        variant="outline"
                        className="mt-1 max-w-full border-amber-500 text-[10px] text-amber-600"
                        title={sourceNotice}
                      >
                        {t(sourceBadge)}
                      </Badge>
                    )}
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground">
                      {percentHeader
                        ? t('channels.statCreditsPercent')
                        : tokenHeader
                          ? t('channels.statCreditsToken')
                          : t('channels.statCredits')}
                    </div>
                    <div
                      className="font-medium"
                      title={creditState !== undefined && creditState !== 'loading' ? creditState.note : undefined}
                    >
                      {creditState === 'loading'
                        ? <Loader2 className="mx-auto h-4 w-4 animate-spin" />
                        : remaining !== undefined
                          ? percentHeader
                            ? <>{remaining}<span className="text-muted-foreground">%</span></>
                            : tokenHeader
                              ? <>{remaining} <span className="text-muted-foreground">token</span></>
                              : cnyHeader
                                ? <>{remaining}<span className="text-muted-foreground"> 元</span></>
                                : remaining
                          : creditState !== undefined && creditState.status === 'available'
                            ? t('channels.creditsAvailable')
                            : creditState !== undefined && creditState.status === 'limited'
                              ? t('channels.creditsLimited')
                              : creditState !== undefined && creditState.status === 'no-endpoint'
                                ? t('channels.creditsNoEndpoint')
                                : creditState !== undefined && creditState.status === 'no-record'
                                  ? t('channels.creditsUnknown')
                                  : creditState !== undefined && creditState.unsupported === true
                                    ? t('channels.creditsUnsupported')
                                    : '—'}
                    </div>
                  </div>
                </div>

                {creditState !== undefined && creditState !== 'loading'
                  && creditState.accounts.length > 0
                  && (
                    creditState.reported < creditState.accounts.length
                    || creditState.accounts.length > 1
                    || creditState.accounts.some(account => account.status !== undefined || account.note !== undefined)
                  ) && (
                  <div className="rounded-md border p-2">
                    <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        {creditState.reported === 0
                          ? t('channels.creditsStatus')
                          : creditState.mixedUnits === true
                            ? t('channels.creditsQuota')
                            : percentHeader
                              ? t('channels.statCreditsPercent')
                              : cnyHeader
                                ? t('channels.statCreditsCny')
                                : creditState.remainingUnit === 'token'
                                  ? t('channels.statCreditsToken')
                                  : t('channels.statCredits')}
                      </span>
                      {creditState.reported > 0 && (
                        <span>
                          {t('channels.creditsReported', {
                            reported: creditState.reported,
                            total: creditState.accounts.length,
                          })}
                        </span>
                      )}
                    </div>
                    {creditState.mixedUnits === true && (
                      <p className="mb-1 text-xs text-muted-foreground">{t('channels.creditsMixedNote')}</p>
                    )}
                    {percentHeader && (
                      <p className="mb-1 text-xs text-muted-foreground">
                        {creditState.note ?? t('channels.creditsPercentNote')}
                      </p>
                    )}
                    <p className="mb-1 text-xs text-muted-foreground">{t('channels.creditsReadAtNote')}</p>
                    {creditState.error !== undefined && (
                      <p className="mb-1 text-xs text-destructive">{creditState.error}</p>
                    )}
                    <ul className="space-y-1">
                      {creditState.accounts.map(account => {
                        const statusLabel = account.status === 'available'
                          ? t('channels.creditsAvailable')
                          : account.status === 'limited'
                            ? t('channels.creditsLimited')
                            : account.status === 'no-endpoint'
                              ? t('channels.creditsNoEndpoint')
                              : account.status === 'no-record'
                                ? t('channels.creditsUnknown')
                                : undefined
                        const at = account.lastAt !== undefined
                          ? new Date(account.lastAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                          : '—'
                        const statusNote = account.status === 'available'
                          ? t('channels.creditsLastSuccess', { time: at })
                          : account.status === 'limited'
                            ? t('channels.creditsLastLimited', { time: at })
                            : account.status === 'no-record'
                              ? t('channels.creditsNoRecord')
                              : undefined
                        const note = [statusNote, account.note].filter(Boolean).join('；')
                        return (
                          <li key={account.accountId} className="space-y-0.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="min-w-0 truncate">
                                {account.nickname}
                                {account.enabled === false && (
                                  <span className="ml-1 text-muted-foreground">{t('channels.creditsDisabled')}</span>
                                )}
                              </span>
                              {account.error !== undefined
                                ? (
                                  <span className="min-w-0 truncate text-destructive" title={account.error}>
                                    {account.error}
                                  </span>
                                )
                                // 数字读数优先于「可用/已用尽」：有 CNY 额度就显示额度，
                                // 状态只保留在下方说明行，不让状态词把数字顶掉。
                                : account.remaining !== undefined
                                  ? (
                                    <span className="font-medium">
                                      {account.remaining}
                                      {account.unit === 'token' && (
                                        <span className="text-muted-foreground"> token</span>
                                      )}
                                      {account.unit === 'percent' && (
                                        <span className="text-muted-foreground">%</span>
                                      )}
                                      {account.unit === 'cny' && (
                                        <span className="text-muted-foreground"> 元</span>
                                      )}
                                    </span>
                                  )
                                  : statusLabel !== undefined
                                    ? <span className="font-medium">{statusLabel}</span>
                                    : <span className="font-medium">—</span>}
                            </div>
                            {note.length > 0 && (
                              <p className="truncate text-muted-foreground" title={note}>{note}</p>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="px-2"
                      onClick={() => void toggleModels(channel)}
                    >
                      {modelsOpen
                        ? <ChevronUp className="mr-1 h-3.5 w-3.5" />
                        : <ChevronDown className="mr-1 h-3.5 w-3.5" />}
                      {t('channels.models.title')}
                      <span className="ml-1 text-xs text-muted-foreground">
                        {modelList.length > 0 ? modelList.length : channel.models.total}
                      </span>
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !connected}
                      onClick={() => void refreshChannelModels(channel)}
                    >
                      <RefreshCw className={`mr-1 h-3.5 w-3.5${busy ? ' animate-spin' : ''}`} />
                      {t('channels.models.refresh')}
                    </Button>
                    {/* 按本渠道批量补全：先估算再确认，范围只这一家 */}
                    <CatalogScopeBatchButton
                      providerId={channel.id}
                      scopeLabel={channel.name}
                      disabled={!connected}
                      onFinished={() => {
                        void loadModels(channel)
                        void refreshAdoptions()
                      }}
                    />
                  </div>

                  {openTasks[channel.id] === true && (
                    <div className="space-y-2">
                      {taskErrors[channel.id] !== undefined && taskErrors[channel.id].length > 0 && (
                        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-2 text-xs text-amber-700">
                          {taskErrors[channel.id]}
                        </p>
                      )}
                      {tasks[channel.id] === 'loading' && (
                        <div className="flex items-center justify-center rounded-md border py-4 text-xs text-muted-foreground">
                          <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                          {t('common.loading')}
                        </div>
                      )}
                      {tasks[channel.id] === 'error' && (
                        <div className="rounded-md border py-4 text-center text-xs text-muted-foreground">
                          {t('channels.tasks.readFailed')}
                        </div>
                      )}
                      {Array.isArray(tasks[channel.id]) && (
                        <div className="divide-y rounded-md border">
                          {(tasks[channel.id] as TaskRow[])
                            .slice()
                            // 可领的排最前，其次进行中、未接单、已领 —— 用户先看能动手的。
                            .sort((a, b) => taskOrder(a) - taskOrder(b))
                            .map(row => {
                              const term = taskSearchTerm(row)
                              return (
                              <div key={`${row.account}-${row.key}`} className="px-2 py-2 text-xs">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium">{row.title || row.key}</span>
                                  <span className={row.claimable
                                    ? 'rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700'
                                    : 'rounded bg-muted px-1.5 py-0.5 text-muted-foreground'}>
                                    {t(`channels.tasks.status.${row.status}`)}
                                  </span>
                                  {row.progress !== undefined && (
                                    <span className="text-muted-foreground">
                                      {`${row.progress.current}/${row.progress.target}`}
                                    </span>
                                  )}
                                  <span className="ml-auto text-muted-foreground">
                                    {/* 两个量纲各说一句、不相加；零的那一档不渲染。 */}
                                    {[
                                      row.rewardCredit > 0
                                        ? t('channels.claimTasksGainsCredit', { credit: row.rewardCredit }) : '',
                                      row.rewardEnergy > 0
                                        ? t('channels.claimTasksGainsEnergy', { energy: row.rewardEnergy }) : '',
                                      row.rewardBuddy ? t('channels.tasks.gainsBuddy') : '',
                                    ].filter(part => part.length > 0).join(t('channels.listSeparator'))}
                                  </span>
                                </div>
                                {row.description.length > 0 && (
                                  <p className="mt-1 text-muted-foreground">{row.description}</p>
                                )}
                                {term !== null && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="mt-1 h-6 px-1.5 text-[11px]"
                                    onClick={() => void copyTaskTerm(term)}
                                  >
                                    <Copy className="mr-1 h-3 w-3" />
                                    {t('channels.tasks.copyTerm', { term })}
                                  </Button>
                                )}
                                {channel.accounts.total > 1 && (
                                  <p className="mt-0.5 text-[10px] text-muted-foreground/70">{row.account}</p>
                                )}
                              </div>
                              )
                            })}
                        </div>
                      )}
                    </div>
                  )}
                  {modelsOpen && (
                    <div className="space-y-2">
                      {connected && sourceNotice !== null && (
                        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-2 text-xs text-amber-700">
                          {sourceNotice}
                        </p>
                      )}
                      {modelState === 'loading'
                        ? (
                        <div className="flex items-center justify-center rounded-md border py-4 text-xs text-muted-foreground">
                          <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                          {t('common.loading')}
                        </div>
                      )
                      : modelList.length === 0
                        ? (
                          <p className="rounded-md border px-2 py-2 text-xs text-muted-foreground">
                            {t('channels.models.empty')}
                          </p>
                        )
                        : (
                          <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border p-2">
                            {modelList.map(model => {
                              const displayName = channelModelDisplayName(channel.name, channel.id, model)
                              // 与主进程 `costSignalFor` 同一条推算：有窗口按本地时钟取窗口内/外的价，
                              // 没窗口就是采集价。免费只在**没有窗口**时才是一句常量（夜里 0、
                              // 白天 0.29 的模型两边都是 `free: true`）。
                              const weight = effectiveWeightOf(model, priceClock)
                              const open = model.discountWindow !== undefined
                                && isDiscountWindowActive(model.discountWindow, priceClock)
                              const effectivePrice = {
                                weight,
                                base: model.baseWeight,
                                free: weight === 0,
                                window: model.discountWindow === undefined
                                  ? undefined
                                  : discountWindowLabel(model.discountWindow, priceClock),
                                open,
                              }
                              return (
                              <div key={model.id} className="flex items-center gap-2 text-sm">
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <span className={`truncate${model.disabled || model.dead ? ' text-muted-foreground line-through' : ''}`}>
                                    {model.name}
                                  </span>
                                  <ModelAnnotationSummary metadata={metadataByChannel[channel.id]?.[displayName]} />
                                </div>
                                {/*
                                  价格必须按**此刻**印，不能印采集那一刻的快照：
                                  夜间折扣模型在目录里同时带着两个价与时段，印快照就是
                                  白天显示折后价、夜里显示原价 —— 与真正计费的那一侧
                                  恰好相反（选路读的是 `effectiveWeightOf`）。
                                */}
                                {effectivePrice.free && (
                                  <Badge variant="outline" className="shrink-0 border-emerald-500/40 text-emerald-600">
                                    {t('channels.models.free')}
                                  </Badge>
                                )}
                                {effectivePrice.weight !== undefined && !effectivePrice.free && (
                                  <Badge variant="secondary" className="shrink-0">
                                    {effectivePrice.base === undefined || effectivePrice.base === effectivePrice.weight
                                      ? `x${effectivePrice.weight}`
                                      : `x${effectivePrice.base}→x${effectivePrice.weight}`}
                                  </Badge>
                                )}
                                {effectivePrice.window !== undefined && (
                                  <Badge
                                    variant="outline"
                                    className={`shrink-0 text-[10px] ${open ? 'text-info' : 'text-muted-foreground'}`}
                                    title={t('channels.models.offPeakHint')}
                                  >
                                    {t('channels.models.offPeak', {
                                      window: effectivePrice.window,
                                    })}
                                  </Badge>
                                )}
                                {model.dead && (
                                  <Badge variant="outline" className="shrink-0">
                                    {t('channels.models.dead')}
                                  </Badge>
                                )}
                                {model.disabled && !model.dead && (
                                  <Badge variant="outline" className="shrink-0">
                                    {t('channels.models.disabled')}
                                  </Badge>
                                )}
                                {adoptedCountOf(channel, model) > 0 && (
                                  <Badge variant="outline" className="shrink-0 text-[10px] text-info">
                                    {t('channels.models.adoptedBadge', {
                                      count: adoptedCountOf(channel, model),
                                    })}
                                  </Badge>
                                )}
                                {/*
                                  标注入口。停用/失效的模型不在供应商目录里（`syncProviders`
                                  把它们排除在 supportedModels 之外），而手工标注与标准库采用
                                  写入前都校验「这个名字在该供应商目录里」，所以这两类只能关掉
                                  入口并说明原因 —— 放开就是一点击就吃一个归属错误。
                                */}
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="shrink-0 px-1"
                                  disabled={model.disabled || model.dead}
                                  title={model.disabled || model.dead
                                    ? t('channels.models.annotateBlocked')
                                    : `${t('channels.models.annotate')} · ${t('channels.models.annotateHint')}`}
                                  onClick={() => setAnnotateTarget({ channel, model })}
                                >
                                  <Tags className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="shrink-0 px-1"
                                  title={`${t('routes.params')} · ${t('routes.paramsHint')}`}
                                  onClick={() => setParamsTarget({ channel, model })}
                                >
                                  <SlidersHorizontal className="h-3.5 w-3.5" />
                                </Button>
                                {model.dead
                                  ? (
                                    // 失效模型只能恢复、不能开关：它已经不在目录里了。
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="shrink-0 px-1"
                                      disabled={busy}
                                      title={t('channels.models.restoreModel')}
                                      onClick={() => void restoreDeadModel(channel, model)}
                                    >
                                      <Undo2 className="h-3.5 w-3.5" />
                                    </Button>
                                  )
                                  : (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="shrink-0 px-1"
                                      disabled={busy}
                                      title={model.disabled
                                        ? t('channels.models.enableModel')
                                        : t('channels.models.disableModel')}
                                      onClick={() => void setModelDisabled(channel, model, !model.disabled)}
                                    >
                                      {model.disabled
                                        ? <Eye className="h-3.5 w-3.5" />
                                        : <EyeOff className="h-3.5 w-3.5" />}
                                    </Button>
                                  )}
                              </div>
                              )
                            })}
                          </div>
                        )}
                    </div>
                  )}
                </div>

                {/*
                  标签过滤：只要该渠道有任何账号带标签就给一个过滤输入。
                  过滤是**纯展示层**行为（子串匹配、大小写不敏感），不碰选路；
                  匹配不到时显示一行说明而不是空列表 —— 空列表会被读成「账号全没了」。
                */}
                {channel.accounts.list.some(account => (account.tags?.length ?? 0) > 0) && (
                  <div className="flex items-center gap-2">
                    <Input
                      value={tagFilter[channel.id] ?? ''}
                      onChange={event => setTagFilter(current => ({
                        ...current,
                        [channel.id]: event.target.value,
                      }))}
                      placeholder={t('channels.tags.filterPlaceholder')}
                      className="h-7 text-xs"
                    />
                    {(tagFilter[channel.id] ?? '') !== '' && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t('channels.tags.filterCount', {
                          count: channel.accounts.list.filter(account =>
                            (account.tags ?? []).some(tag =>
                              tag.toLowerCase().includes(tagFilter[channel.id]!.trim().toLowerCase()),
                            )).length,
                        })}
                      </span>
                    )}
                  </div>
                )}

                {(() => {
                  // 过滤后的可见账号：标签子串匹配（大小写不敏感）；无过滤词时整表。
                  const filter = (tagFilter[channel.id] ?? '').trim().toLowerCase()
                  const visibleAccounts = filter === ''
                    ? channel.accounts.list
                    : channel.accounts.list.filter(account =>
                        (account.tags ?? []).some(tag => tag.toLowerCase().includes(filter)))
                  if (visibleAccounts.length === 0) {
                    return channel.accounts.list.length > 0 && filter !== ''
                      ? <p className="text-xs text-muted-foreground">{t('channels.tags.filterNoMatch')}</p>
                      : null
                  }
                  return (
                  <ul className="space-y-1">
                    {visibleAccounts.map((account) => {
                      const index = channel.accounts.list.indexOf(account)
                      // 该账号的余额读数（`channels:credits` 的逐账号明细）。
                      // 只有「确认为 0」才标：查询失败 / 未报 / 未知一律不标 ——
                      // 把「查不到」画成「耗尽」比不显示更糟。
                      const accountCredit = creditState !== undefined && creditState !== 'loading'
                        ? creditState.accounts.find(row => row.accountId === account.id)
                        : undefined
                      const creditsExhausted = accountCredit !== undefined
                        && accountCredit.error === undefined
                        && accountCredit.status === undefined
                        && accountCredit.remaining !== undefined
                        && accountCredit.remaining <= 0
                      return (
                      <li key={account.id} className="flex items-center gap-2 rounded border px-2 py-1 text-sm">
                        <span className="min-w-0 flex-1 truncate">{account.nickname}</span>
                        {/* 标签 chips：纯展示（点击进编辑）。tooltip 说明字段不参与选路。 */}
                        {account.tags?.map(tag => (
                          <button
                            key={tag}
                            type="button"
                            className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent"
                            title={t('channels.tags.chipHint')}
                            onClick={() => openAccountTags(channel, account)}
                          >
                            {tag}
                          </button>
                        ))}
                        {creditsExhausted && (
                          <span
                            className="shrink-0 text-xs text-destructive"
                            title={t('channels.creditsExhaustedHint')}
                          >
                            {t('routes.accountCreditsExhausted')}
                          </span>
                        )}
                        {account.proxyLabel !== undefined && (
                          <span
                            className="max-w-[10rem] shrink-0 truncate text-xs text-muted-foreground"
                            title={t('channels.proxy.current', { proxy: account.proxyLabel })}
                          >
                            {account.proxyLabel}
                          </span>
                        )}
                        {account.serviceStopped !== undefined && (
                          <span
                            className="shrink-0 text-xs text-destructive"
                            title={account.serviceStopped.text}
                          >
                            {t('channels.serviceStopped')}
                          </span>
                        )}
                        {(() => {
                          // 模型级限流徽章（上游声明的解禁时刻）：最早恢复的那个印在行上，
                          // 完整清单进 tooltip。多模型共用一行不折算 —— 每个模型的窗口
                          // 是独立事实（AGENTS.md：两套计数域不得并排显示成可比）。
                          const limits = account.rateLimits
                          if (limits === undefined) return null
                          const entries = Object.entries(limits).sort((a, b) => a[1] - b[1])
                          if (entries.length === 0) return null
                          const [firstModel, firstAt] = entries[0]!
                          const title = entries
                            .map(([model, at]) => `${model}: ${new Date(at).toLocaleString()}`)
                            .join('\n')
                          return (
                            <span
                              className="shrink-0 max-w-[14rem] truncate text-xs text-amber-600 dark:text-amber-400"
                              title={title}
                            >
                              {t('channels.accountRateLimited', {
                                model: firstModel,
                                count: entries.length,
                                time: new Date(firstAt).toLocaleString([], {
                                  month: '2-digit',
                                  day: '2-digit',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                }),
                              })}
                            </span>
                          )
                        })()}
                        {account.expiresAt !== undefined && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {new Date(account.expiresAt).toLocaleDateString()}
                          </span>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="px-1"
                          disabled={busy || index === 0}
                          title={t('channels.moveUp')}
                          onClick={() => void moveAccount(channel, index, -1)}
                        >
                          <ChevronUp className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="px-1"
                          disabled={busy || index === channel.accounts.list.length - 1}
                          title={t('channels.moveDown')}
                          onClick={() => void moveAccount(channel, index, 1)}
                        >
                          <ChevronDown className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="px-1"
                          disabled={busy}
                          title={t('channels.refreshAccount')}
                          onClick={() => void refreshAccount(channel, account.id)}
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="px-1"
                          disabled={busy}
                          title={t('channels.tags.button')}
                          onClick={() => openAccountTags(channel, account)}
                        >
                          <Tag className="h-3.5 w-3.5" />
                        </Button>
                        {channel.id === 'mimo' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="px-1"
                            disabled={busy}
                            title={t('channels.credential.mimoReauthorize')}
                            onClick={() => startMimoReauthorize(channel, account.id)}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {channel.id === 'phanthy' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="px-1"
                            disabled={busy}
                            title={t('channels.credential.phanthyRelogin')}
                            onClick={() => void startPhanthyRelogin(channel, account.id)}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {channel.proxyEdit !== undefined && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="px-1"
                            disabled={busy}
                            title={t('channels.proxy.button')}
                            onClick={() => openProxyEdit(channel, account)}
                          >
                            <Network className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {channel.id === 'trae' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="px-1"
                            disabled={busy}
                            title={t('channels.device.button')}
                            onClick={() => void openTraeDevice(account)}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        <Switch
                          checked={account.enabled}
                          disabled={busy}
                          onCheckedChange={checked => void toggleAccount(channel, account.id, checked)}
                          className="scale-75"
                        />
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void deleteAccount(channel, account.id)}
                        >
                          <UserMinus className="h-3.5 w-3.5" />
                        </Button>
                      </li>
                      )
                    })}
                  </ul>
                  )
                })()}

                <div className="mt-auto flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      // 表单型渠道不跳浏览器：直接开本地对话框收 key / 加匿名槽。
                      if (channelAddFlowOf(channel.loginKind) === 'credential') openCredentialAdd(channel)
                      else void startLogin(channel)
                    }}
                  >
                    <Plus className="mr-1 h-3.5 w-3.5" />
                    {t('channels.addAccount')}
                  </Button>
                  {/*
                    批量导入入口：只对目录声明 `batchKeyImport` 的渠道渲染 ——
                    即 key 是普通 API 密钥、一行一个可拆的表单渠道（opencode 这类）。
                    mimo / doubao 的凭据是整段 cookie / 设备码语义，按行拆没有意义，
                    目录不声明该位，界面自然不出现。
                  */}
                  {channel.batchKeyImport === true && channel.credentialAdd?.withKey !== undefined && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => openBatchImport(channel)}
                    >
                      <Tags className="mr-1 h-3.5 w-3.5" />
                      {t('channels.batchImport.button')}
                    </Button>
                  )}
                  {channel.dailyCheckin && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !connected}
                      onClick={() => void claimCredits(channel)}
                    >
                      <Ticket className="mr-1 h-3.5 w-3.5" />
                      {t('channels.claim')}
                    </Button>
                  )}
                  {channel.growthTasks && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !connected}
                      onClick={() => void claimTasks(channel)}
                    >
                      <Ticket className="mr-1 h-3.5 w-3.5" />
                      {t('channels.claimTasks')}
                    </Button>
                  )}
                  {channel.growthTasks && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !connected}
                      title={t('channels.tasks.finishHint')}
                      onClick={() => void finishTasks(channel)}
                    >
                      <CheckCheck className="mr-1 h-3.5 w-3.5" />
                      {t('channels.tasks.finish')}
                    </Button>
                  )}
                  {channel.growthTasks && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || !connected}
                      onClick={() => void acceptTasks(channel)}
                    >
                      <ListChecks className="mr-1 h-3.5 w-3.5" />
                      {t('channels.tasks.accept')}
                    </Button>
                  )}
                  {channel.growthTasks && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={!connected}
                      onClick={() => void toggleTasks(channel)}
                    >
                      {t('channels.tasks.list')}
                    </Button>
                  )}
                  {connected && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void removeChannel(channel)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          )
        })}
      </div>

      <Dialog open={login !== null} onOpenChange={open => { if (!open) void cancelLogin() }}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t('channels.login.title', { name: login?.channel.name })}</DialogTitle>
            <DialogDescription>
              {login?.phase === 'failed'
                ? login.error
                : login?.isolated === true
                  ? t('channels.login.isolatedHint')
                  : t(`channels.login.hint.${login?.channel.loginKind ?? 'browser'}`)}
            </DialogDescription>
          </DialogHeader>

          <div className="flex items-center gap-3 rounded-md border p-3 text-sm">
            {login?.phase === 'failed'
              ? <span className="text-destructive">{login.error}</span>
              : (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{login?.phase === 'starting'
                    ? t('channels.login.starting')
                    : login?.isolated === true
                      ? t('channels.login.isolatedWaiting')
                      : t('channels.login.waiting')}</span>
                </>
              )}
          </div>

          {login?.fallback === true && login.phase !== 'failed' && (
            <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
              <p className="text-muted-foreground">{t('channels.login.fallbackHint')}</p>
              <a
                className="inline-block underline"
                href="https://code.phanthy.com/logout"
                target="_blank"
                rel="noreferrer"
              >
                {t('channels.login.logoutBefore')}
              </a>
              <p className="text-muted-foreground">{t('channels.login.incognitoHint')}</p>
            </div>
          )}

          {login?.loginUrl !== undefined && login.phase !== 'failed' && login.isolated !== true && (
            <p className="text-xs text-muted-foreground">
              {t('channels.login.manualHint')}{' '}
              <a
                className="break-all underline"
                href={login.loginUrl}
                target="_blank"
                rel="noreferrer"
              >
                {login.loginUrl}
              </a>
            </p>
          )}

          {login?.submitCode === true && login.phase !== 'failed' && (
            <div className="space-y-2">
              {login.relogin === true && !login.fallback && (
                <p className="text-xs text-muted-foreground">
                  {t('channels.login.reloginHint')}
                </p>
              )}
              <label className="text-xs text-muted-foreground" htmlFor="phanthy-oauth-code">
                {t('channels.login.pasteCallback')}
              </label>
              <textarea
                id="phanthy-oauth-code"
                className="w-full rounded-md border bg-background p-2 text-xs font-mono"
                rows={3}
                placeholder="abc123#deadbeef"
                value={login.codeInput ?? ''}
                onChange={event => setLogin(current => current === null ? null : {
                  ...current,
                  codeInput: event.target.value,
                  codeError: undefined,
                })}
              />
              {login.codeError !== undefined && (
                <p className="text-xs text-destructive">{login.codeError}</p>
              )}
              <Button
                size="sm"
                disabled={login.codeBusy === true || (login.codeInput ?? '').trim() === ''}
                onClick={() => void submitLoginCode()}
              >
                {login.codeBusy === true ? t('common.loading') : t('channels.login.submitCode')}
              </Button>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => void cancelLogin()}>
              {login?.phase === 'failed' ? t('common.close') : t('common.cancel')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={credentialAdd !== null}
        onOpenChange={open => { if (!open && credentialAdd?.busy !== true) closeCredentialAdd() }}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>
              {credentialAdd?.reauthorizeAccountId !== undefined
                ? t('channels.credential.mimoReauthorizeTitle')
                : t('channels.credential.title', { name: credentialAdd?.channel.name })}
            </DialogTitle>
            <DialogDescription>
              {credentialAdd?.manual === true
                ? (credentialAdd?.channel.id === 'mimo'
                  ? t('channels.credential.mimoManualHint')
                  : t('channels.credential.manualHint'))
                : credentialAdd?.reauthorizeAccountId !== undefined
                  ? t('channels.credential.mimoReauthorizeHint')
                  : credentialAdd?.channel.id === 'mimo'
                    ? t('channels.credential.mimoHint')
                    : credentialAdd?.channel.id === 'doubao'
                      ? t('channels.credential.hint')
                      : undefined}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">

            {(credentialAdd?.manual === true
              || (credentialAdd?.channel.id !== 'doubao' && credentialAdd?.channel.id !== 'mimo')) && (
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="channel-credential-key">
                {credentialAdd?.channel.id === 'doubao'
                  ? t('channels.credential.keyLabelDoubao')
                  : credentialAdd?.channel.id === 'mimo'
                    ? t('channels.credential.mimoKeyLabel')
                    : t('channels.credential.keyLabel')}
              </label>
              <Input
                id="channel-credential-key"
                type="password"
                autoComplete="off"
                spellCheck={false}
                disabled={credentialAdd?.busy === true}
                value={credentialAdd?.apiKey ?? ''}
                placeholder={credentialAdd?.channel.id === 'doubao'
                  ? t('channels.credential.keyPlaceholderDoubao')
                  : credentialAdd?.channel.id === 'mimo'
                    ? t('channels.credential.mimoKeyPlaceholder')
                    : t('channels.credential.keyPlaceholder')}
                onChange={event => setCredentialAdd(current => current === null
                  ? null
                  : { ...current, apiKey: event.target.value, error: undefined })}
              />
            </div>
            )}

            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="channel-credential-nickname">
                {t('channels.credential.nicknameLabel')}
              </label>
              <Input
                id="channel-credential-nickname"
                autoComplete="off"
                disabled={credentialAdd?.busy === true}
                value={credentialAdd?.nickname ?? ''}
                placeholder={t('channels.credential.nicknamePlaceholder')}
                onChange={event => setCredentialAdd(current => current === null
                  ? null
                  : { ...current, nickname: event.target.value })}
              />
            </div>

            {credentialAdd?.error !== undefined && (
              <p className="text-destructive">{credentialAdd.error}</p>
            )}
            {(credentialAdd?.channel.id === 'doubao' || credentialAdd?.channel.id === 'mimo')
              && credentialAdd.manual !== true && (
              <div className="space-y-2 rounded-md border bg-muted/30 p-3">
                {credentialAdd.loginPhase === 'qr' && credentialAdd.qrDataUrl !== undefined && (
                  <p className="text-xs">{t('channels.credential.qrReady')}</p>
                )}
                {credentialAdd.qrDataUrl !== undefined && (
                  <img
                    src={credentialAdd.qrDataUrl}
                    alt={t('channels.credential.qrReady')}
                    className="mx-auto h-48 w-48 rounded-md bg-white p-2"
                    onError={() => setCredentialAdd(current => {
                      // 官方图床拒绝应用页面热链时二维码会裂图：清掉裂图、
                      // 直接把官方登录窗口带到前台，登录链路不在这里断。
                      if (current === null || current.qrDataUrl === undefined) return current
                      if (current.busy === true && current.loginJobId !== undefined) {
                        void revealLoginWindow(current.channel.id, current.loginJobId)
                      }
                      return { ...current, qrDataUrl: undefined, loginPhase: 'browser' }
                    })}
                  />
                )}
                {credentialAdd.loginPhase !== undefined && credentialAdd.qrDataUrl === undefined && (
                  <p className="text-xs text-muted-foreground">
                    {t(credentialAdd.channel.id === 'mimo'
                      ? `channels.credential.mimoQr${credentialAdd.loginPhase[0].toUpperCase()}${credentialAdd.loginPhase.slice(1)}`
                      : credentialAdd.loginPhase === 'starting' ? 'channels.credential.qrStarting'
                        : credentialAdd.loginPhase === 'browser' ? 'channels.credential.qrBrowser'
                          : credentialAdd.loginPhase === 'sms' ? 'channels.credential.qrSms'
                            : credentialAdd.loginPhase === 'success' ? 'channels.credential.qrSuccess'
                              : credentialAdd.loginPhase === 'failed' ? 'channels.credential.qrFailed'
                              : credentialAdd.loginPhase === 'timeout' ? 'channels.credential.qrTimeout'
                                : 'channels.credential.qrStartingTitle')}
                  </p>
                )}
                {credentialAdd.busy === true && credentialAdd.loginJobId !== undefined && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => void revealLoginWindow(credentialAdd.channel.id, credentialAdd.loginJobId!)}
                  >
                    {t('channels.credential.qrOpenBrowser')}
                  </Button>
                )}
              </div>
            )}
          </div>

          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              disabled={credentialAdd?.busy === true && credentialAdd?.channel.id !== 'doubao' && credentialAdd?.channel.id !== 'mimo'}
              onClick={() => closeCredentialAdd()}
            >
              {(credentialAdd?.channel.id === 'doubao' || credentialAdd?.channel.id === 'mimo') && credentialAdd.busy === true
                ? t('channels.credential.qrCancel')
                : t('common.cancel')}
            </Button>
            {(credentialAdd?.channel.id !== 'doubao' && credentialAdd?.channel.id !== 'mimo')
              || credentialAdd?.manual === true ? (
              <>
                {credentialAdd?.channel.credentialAdd?.anonymous !== undefined && (
                  <Button
                    variant="secondary"
                    disabled={credentialAdd?.busy === true}
                    onClick={() => void submitCredentialAdd('anonymous')}
                  >
                    {t('channels.credential.addAnonymous')}
                  </Button>
                )}
                <Button
                  disabled={credentialAdd?.busy === true || credentialAdd?.channel.credentialAdd?.withKey === undefined}
                  onClick={() => void submitCredentialAdd('key')}
                >
                  {credentialAdd?.busy === true && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {credentialAdd?.channel.id === 'doubao'
                    ? t('channels.credential.addKeyDoubao')
                    : credentialAdd?.channel.id === 'mimo'
                      ? t('channels.credential.mimoAddKey')
                      : t('channels.credential.addKey')}
                </Button>
              </>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={proxyEdit !== null}
        onOpenChange={open => { if (!open && proxyEdit?.busy !== true) setProxyEdit(null) }}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t('channels.proxy.title', { name: proxyEdit?.accountName })}</DialogTitle>
            <DialogDescription>{t('channels.proxy.hint')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <p className="break-all text-xs text-muted-foreground">
              {proxyEdit?.current === undefined
                ? t('channels.proxy.direct')
                : t('channels.proxy.current', { proxy: proxyEdit.current })}
            </p>
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="channel-proxy-input">
                {t('channels.proxy.inputLabel')}
              </label>
              <Input
                id="channel-proxy-input"
                autoComplete="off"
                spellCheck={false}
                disabled={proxyEdit?.busy === true}
                value={proxyEdit?.proxy ?? ''}
                placeholder={t('channels.proxy.placeholder')}
                onChange={event => setProxyEdit(current => current === null
                  ? null
                  : { ...current, proxy: event.target.value, error: undefined })}
              />
            </div>
            {proxyEdit?.error !== undefined && (
              <p className="text-destructive">{proxyEdit.error}</p>
            )}
            {proxyEdit?.testResult !== undefined && (
              <p className="text-muted-foreground">{proxyEdit.testResult}</p>
            )}
            <p className="text-xs text-muted-foreground">{t('channels.proxy.quotaNote')}</p>
          </div>

          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              disabled={proxyEdit?.busy === true}
              onClick={() => setProxyEdit(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="secondary"
              disabled={proxyEdit?.busy === true}
              onClick={() => void testProxyEdit()}
            >
              {t('channels.proxy.test')}
            </Button>
            <Button
              variant="outline"
              disabled={proxyEdit?.busy === true}
              onClick={() => void submitProxyEdit('clear')}
            >
              {t('channels.proxy.clear')}
            </Button>
            <Button
              disabled={proxyEdit?.busy === true}
              onClick={() => void submitProxyEdit('save')}
            >
              {proxyEdit?.busy === true && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('channels.proxy.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={traeDevice !== null}
        onOpenChange={open => { if (!open && traeDevice?.saving !== true) setTraeDevice(null) }}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t('channels.device.title', { name: traeDevice?.nickname })}</DialogTitle>
            <DialogDescription>{t('channels.device.hint')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="trae-device-id">
                {t('channels.device.label')}
              </label>
              <Input
                id="trae-device-id"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                disabled={traeDevice?.loading === true || traeDevice?.saving === true}
                value={traeDevice?.deviceId ?? ''}
                placeholder={t('channels.device.placeholder')}
                onChange={event => setTraeDevice(current => current === null
                  ? null
                  : { ...current, deviceId: event.target.value, error: undefined })}
              />
            </div>

            {traeDevice?.loading === true && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('channels.device.reading')}
              </p>
            )}

            {traeDevice !== null && traeDevice.loading !== true && traeDevice.devices.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">{t('channels.device.detected')}</p>
                <ul className="space-y-1">
                  {traeDevice.devices.map(device => (
                    <li key={device.deviceId}>
                      <Button
                        variant="outline"
                        size="sm"
                        className="w-full justify-start font-mono text-xs"
                        disabled={traeDevice.saving}
                        onClick={() => setTraeDevice(current => current === null
                          ? null
                          : { ...current, deviceId: device.deviceId, error: undefined })}
                      >
                        {device.deviceId}
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {traeDevice !== null && traeDevice.loading !== true && traeDevice.devices.length === 0 && (
              <p className="text-xs text-muted-foreground">{t('channels.device.none')}</p>
            )}

            {traeDevice?.error !== undefined && <p className="text-destructive">{traeDevice.error}</p>}
            <p className="text-xs text-muted-foreground">{t('channels.device.where')}</p>
          </div>

          <DialogFooter className="gap-2">
            <Button variant="outline" disabled={traeDevice?.saving === true} onClick={() => setTraeDevice(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              disabled={traeDevice?.saving === true || traeDevice?.loading === true}
              onClick={() => void saveTraeDevice()}
            >
              {traeDevice?.saving === true && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('channels.device.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={accountTags !== null}
        onOpenChange={open => { if (!open && accountTags?.busy !== true) setAccountTags(null) }}
      >
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t('channels.tags.title', { name: accountTags?.accountName })}</DialogTitle>
            <DialogDescription>{t('channels.tags.hint')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="channel-account-tags">
                {t('channels.tags.inputLabel')}
              </label>
              <Input
                id="channel-account-tags"
                autoComplete="off"
                disabled={accountTags?.busy === true}
                value={accountTags?.input ?? ''}
                placeholder={t('channels.tags.placeholder')}
                onChange={event => setAccountTags(current => current === null
                  ? null
                  : { ...current, input: event.target.value, error: undefined })}
              />
            </div>
            {accountTags?.error !== undefined && <p className="text-destructive">{accountTags.error}</p>}
          </div>

          <DialogFooter className="gap-2">
            <Button variant="outline" disabled={accountTags?.busy === true} onClick={() => setAccountTags(null)}>
              {t('common.cancel')}
            </Button>
            <Button disabled={accountTags?.busy === true} onClick={() => void submitAccountTags()}>
              {accountTags?.busy === true && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('channels.tags.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={batchImport !== null}
        onOpenChange={open => { if (!open && batchImport?.busy !== true) setBatchImport(null) }}
      >
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>{t('channels.batchImport.title', { name: batchImport?.channel.name })}</DialogTitle>
            <DialogDescription>{t('channels.batchImport.hint')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-sm">
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="channel-batch-import">
                {t('channels.batchImport.inputLabel')}
              </label>
              <Textarea
                id="channel-batch-import"
                spellCheck={false}
                disabled={batchImport?.busy === true}
                className="min-h-[160px] font-mono text-xs"
                value={batchImport?.text ?? ''}
                placeholder={t('channels.batchImport.textPlaceholder')}
                onChange={event => setBatchImport(current => current === null
                  ? null
                  : { ...current, text: event.target.value, error: undefined, result: undefined })}
              />
            </div>

            {(() => {
              // 解析预览：N 个可提交 key + M 个将被跳过的行。解析是纯函数，
              // 每次输入现算，不缓存 —— 结果与文本永远一致。
              if (batchImport === null || batchImport.busy === true) return null
              const parsed = parseBatchKeys(batchImport.text)
              if (parsed.keys.length === 0 && parsed.errors.length === 0) return null
              return (
                <div className="space-y-1 rounded-md border bg-muted/30 p-2 text-xs">
                  <p>{t('channels.batchImport.preview', { count: parsed.keys.length })}</p>
                  {parsed.errors.length > 0 && (
                    <ul className="list-inside list-disc text-destructive">
                      {parsed.errors.map(error => <li key={error}>{error}</li>)}
                    </ul>
                  )}
                </div>
              )
            })()}

            {batchImport?.result !== undefined && (
              <div className="space-y-1 rounded-md border p-2 text-xs">
                <p>
                  {t('channels.batchImport.done', {
                    added: batchImport.result.added,
                    existed: batchImport.result.existed,
                    failed: batchImport.result.failed.length,
                  })}
                </p>
                {batchImport.result.failed.length > 0 && (
                  <ul className="list-inside list-disc text-destructive">
                    {batchImport.result.failed.map(reason => <li key={reason}>{reason}</li>)}
                  </ul>
                )}
              </div>
            )}

            {batchImport?.error !== undefined && <p className="text-destructive">{batchImport.error}</p>}
          </div>

          <DialogFooter className="gap-2">
            <Button variant="outline" disabled={batchImport?.busy === true} onClick={() => setBatchImport(null)}>
              {t('common.close')}
            </Button>
            <Button
              disabled={batchImport?.busy === true
                || batchImport === undefined
                || parseBatchKeys(batchImport?.text ?? '').keys.length === 0}
              onClick={() => void submitBatchImport()}
            >
              {batchImport?.busy === true && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {batchImport?.busy === true
                ? t('channels.batchImport.importing')
                : t('channels.batchImport.submit', { count: parseBatchKeys(batchImport?.text ?? '').keys.length })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {annotateTarget && (
        <ModelAnnotationDialog
          providerId={annotateTarget.channel.id}
          displayName={channelModelDisplayName(
            annotateTarget.channel.name,
            annotateTarget.channel.id,
            annotateTarget.model,
          )}
          modelLabel={annotateTarget.model.name}
          onClose={() => setAnnotateTarget(null)}
          onChanged={() => {
            void loadModels(annotateTarget.channel)
            void refreshAdoptions()
          }}
        />
      )}

      {paramsTarget && (
        <ModelParamsDialog
          providerId={paramsTarget.channel.id}
          displayName={channelModelDisplayName(
            paramsTarget.channel.name,
            paramsTarget.channel.id,
            paramsTarget.model,
          )}
          modelLabel={paramsTarget.model.name}
          onClose={() => setParamsTarget(null)}
          onSaved={() => { void loadModels(paramsTarget.channel) }}
        />
      )}
    </div>
  )
}

export default Channels
