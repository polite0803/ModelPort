/**
 * AMD Token Factory 可选「每日首调激活」的调度装配。
 *
 * 与 `channelAccountHealth` 同款：配置开关决定任务是否注册，装配幂等；
 * 任务本身只调用 `aggregateProviderManager.runAmdDailyActivation()`，真正的
 * 「先读用量、仅今日 0 请求才发一条最小请求、发前落防重台账」都在 manager 里。
 *
 * - 默认关：用户显式打开才注册；每 30 分钟检查一次，且注册即跑一轮（`runOnStart`），
 *   打开开关后立刻对今天还没调用的 Key 生效。
 * - 已经发过首调的 Key 当天不会再发：manager 的本地台账在 POST 前落盘。
 * - 任务失败只记日志、不抛出，由统一 Scheduler 的 fail-soft 语义兜底。
 */

import { scheduler } from './Scheduler'
import { aggregateProviderManager } from '../providers/aggregate'
import { storeManager } from '../store/store'
import type { AmdTokenFactoryDailyConfig } from '../../shared/amdTokenFactory'
import {
  AMD_DAILY_ACTIVATION_CHECK_INTERVAL_MS,
  defaultAmdTokenFactoryDaily,
} from '../../shared/amdTokenFactory'

const TASK_NAME = 'amd-tokenfactory-daily-activation'

let registered = false

export interface AmdDailyActivationDeps {
  run: () => Promise<void>
  log: (message: string) => void
}

const productionDeps: AmdDailyActivationDeps = {
  run: async () => {
    await aggregateProviderManager.runAmdDailyActivation()
  },
  log: (message) => {
    try {
      storeManager.addLog('info', message)
    } catch {
      // 日志失败绝不能让一轮检查变成调度器的 lastError。
    }
  },
}

/**
 * 按当前配置装配 / 注销调度任务。启动装配与 `config:update` 的
 * `amdTokenFactoryDaily` 字段变更都调它。幂等：开着时同名覆盖，关掉只注销一次。
 */
export function configureAmdDailyActivation(
  config?: AmdTokenFactoryDailyConfig | null,
  deps: AmdDailyActivationDeps = productionDeps,
): void {
  const daily = config ?? defaultAmdTokenFactoryDaily()
  if (!daily.enabled) {
    if (registered) {
      scheduler.unregister(TASK_NAME)
      registered = false
    }
    return
  }

  scheduler.register({
    name: TASK_NAME,
    intervalMs: AMD_DAILY_ACTIVATION_CHECK_INTERVAL_MS,
    run: () => runAmdDailyActivation(deps),
    runOnStart: true,
  })
  registered = true
}

/** 跑一轮检查；异常只记日志，不抛给 Scheduler。 */
export async function runAmdDailyActivation(deps: AmdDailyActivationDeps = productionDeps): Promise<void> {
  try {
    await deps.run()
  } catch (error) {
    deps.log(`AMD Token Factory 每日首调激活检查异常：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 立即触发一轮（供 IPC / 手动检查）。未注册时什么都不做。 */
export async function triggerAmdDailyActivationNow(): Promise<void> {
  await scheduler.triggerNow(TASK_NAME)
}
