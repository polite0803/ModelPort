/**
 * 渠道账号低频定时健康探测装配
 *
 * 与 `modelListRefresh` 同款套路：把「按时逐个账号探活」挂进统一 {@link Scheduler}，
 * 配置开关决定任务是否注册；装配幂等（`register` 同名覆盖、`unregister` 清定时器）。
 *
 * ## 为什么单独成任务
 *
 * worker 内有 auto-checkin 与凭据 RefreshScheduler，它们跟账号池/凭据强耦合；
 * 本任务在**主进程**，只做一件事：对启用渠道的 enabled 账号**串行**发一次
 * `account.test`（单账号连通性探测，真发一次最小请求、不写任何存储）。
 * 绝不调用任何额度/积分查询，也绝不并发打上游 —— 探测本身会消耗真实额度，
 * 并发只会制造它想验证的限流。
 *
 * ## 结果落账
 *
 * 调度器不碰 `modelRateLimits` 等账本：`account.test` 本来就只读不写，
 * 探活结论（成功/失败）只聚合成**一条** info 应用日志，不逐账号刷屏。
 * 需要写回限流标记的是用户手动的 `account.retest`，语义不同，不在这里用。
 *
 * - 默认关：用户必须在设置里显式打开才会注册任务。
 * - 间隔 1h / 6h / 24h（缺省 6h）；`runOnStart: false`，启动后等一个完整周期。
 */

import { scheduler } from './Scheduler'
import { storeManager } from '../store/store'
import { accountChannelManager } from '../providers/accountChannels/manager'
import { ACCOUNT_CHANNELS } from '../providers/accountChannels/catalogue'
import type { ChannelRpcResult } from '../../shared/channels'
import type { ChannelAccountHealthConfig } from '../../shared/types'
import { DEFAULT_CHANNEL_ACCOUNT_HEALTH, HOUR_MS } from '../../shared/types'

const TASK_NAME = 'channel-account-health'

/** 当前是否已注册（关掉后置 false，避免对不存在的任务反复 unregister）。 */
let registered = false

/**
 * 探测所需的外部依赖，单测可注入替身；生产走默认实现。
 * 只暴露真正用到的三个能力，不把整个 manager / store 塞进来。
 */
export interface ChannelHealthDeps {
  /** 启用中的渠道 id（来自 provider 记录）。 */
  enabledChannels: () => string[]
  /** 某渠道启用中的账号 id（来自渠道包 worker 的 account.list）。 */
  enabledAccounts: (channelId: string) => Promise<string[]>
  /** 对单账号发一次连通性探测，返回是否成功。 */
  testAccount: (accountId: string) => Promise<ChannelRpcResult>
  /** 一轮结束后的摘要日志。 */
  log: (message: string) => void
}

/**
 * 生产依赖：启用渠道读 provider 记录（`enabled`），启用账号读 worker 的
 * `account.list`（`enabled !== false`），探测走 `account.test`（无条件真发一次、
 * 不写存储，正是「健康探测」要的语义）。
 */
const productionDeps: ChannelHealthDeps = {
  enabledChannels: () =>
    ACCOUNT_CHANNELS
      .filter(channel => storeManager.getProviderById(channel.id)?.enabled === true)
      .map(channel => channel.id),
  enabledAccounts: async (channelId) => {
    const result = await accountChannelManager.rpc('account.list', { provider: channelId })
    if (!result.ok) return []
    const accounts = (result.value as { accounts?: Array<{ id?: unknown; enabled?: boolean }> } | undefined)?.accounts
    if (!Array.isArray(accounts)) return []
    return accounts
      .filter(account => account.enabled !== false)
      .map(account => String(account.id ?? ''))
      .filter(id => id !== '')
  },
  testAccount: (accountId) => accountChannelManager.rpc('account.test', { accountId }),
  log: (message) => {
    try {
      storeManager.addLog('info', message)
    } catch {
      // 日志失败绝不能让一轮探测变成调度器的 lastError。
    }
  },
}

/**
 * 按当前 config 装配 / 重排调度任务。在 `app.on('ready')` 调一次，之后每次
 * `config:update` 的 `channelAccountHealth` 字段变更再调一次应用变更。
 *
 * 幂等：开着时重复调用只是同名覆盖（`Scheduler.register` 会清旧定时器再挂），
 * 不会叠加任务；关掉时只注销一次。
 */
export function configureChannelAccountHealth(
  config?: ChannelAccountHealthConfig | null,
  deps: ChannelHealthDeps = productionDeps,
): void {
  const health = config ?? DEFAULT_CHANNEL_ACCOUNT_HEALTH
  if (!health.enabled) {
    if (registered) {
      scheduler.unregister(TASK_NAME)
      registered = false
    }
    return
  }

  scheduler.register({
    name: TASK_NAME,
    intervalMs: health.intervalHours * HOUR_MS,
    run: () => runChannelAccountHealth(deps),
    runOnStart: false,
  })
  registered = true
}

/**
 * 跑一轮探测：渠道串行、账号串行，单账号/单渠道失败都 fail-soft 继续；
 * 全部结果聚合成一条 info 日志。
 */
export async function runChannelAccountHealth(deps: ChannelHealthDeps = productionDeps): Promise<void> {
  let channels = 0
  let attempted = 0
  let ok = 0
  let failed = 0

  let channelIds: string[]
  try {
    channelIds = deps.enabledChannels()
  } catch (error) {
    deps.log(`渠道账号健康探测跳过：读取启用渠道失败（${errorText(error)}）`)
    return
  }

  for (const channelId of channelIds) {
    let accountIds: string[]
    try {
      accountIds = await deps.enabledAccounts(channelId)
    } catch (error) {
      // 单渠道的 account.list 失败：记一笔、继续下一家，绝不并发重试。
      failed++
      deps.log(`渠道账号健康探测：${channelId} 账号列表读取失败（${errorText(error)}），跳过该渠道`)
      continue
    }
    channels++
    for (const accountId of accountIds) {
      attempted++
      try {
        const result = await deps.testAccount(accountId)
        if (result.ok) ok++
        else failed++
      } catch (error) {
        // 单账号失败不能中断整轮（fail-soft），更不能被抛给 Scheduler 变成 lastError。
        failed++
        deps.log(`渠道账号健康探测：账号 ${accountId} 探测异常（${errorText(error)}）`)
      }
    }
  }

  deps.log(
    `渠道账号健康探测完成：启用渠道 ${channels} 个，探测账号 ${attempted} 个，成功 ${ok}，失败 ${failed}`,
  )
}

/** 立即触发一轮（供 IPC `channelHealth:triggerNow`）。未注册时什么都不做。 */
export async function triggerChannelAccountHealthNow(): Promise<void> {
  await scheduler.triggerNow(TASK_NAME)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
