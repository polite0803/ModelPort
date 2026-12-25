/**
 * 跨进程 refresh_token 刷新锁。
 *
 * ## 为什么进程内单飞还不够
 *
 * `BuddyAuth.runRefreshSingleFlight` 只能串行化**同一 Node 进程**里的刷新。
 * 如果桌面端、daemon 或两个 profile 共享同一份凭据存储，它们各自持有独立的
 * 内存 Map，仍可能同时读到同一把轮换制 refresh_token 并各发一次 POST ——
 * 第二次就是已轮换旧 token 的重放，平台按重放吊销**整个会话**。
 *
 * 这里用 `O_EXCL` 锁文件把同一凭据的「重读存储 → 判断是否仍需刷新 → POST →
 * 写回」串行化。锁放在 channel-pack home 下（ModelPort 通过
 * `DSH_CHANNEL_PACK_STATE_DIR` 注入数据目录），因此共享同一数据目录的进程
 * 会落到同一个锁文件。
 *
 * ## 失败语义
 *
 * - 锁持有者进程已退出（`kill(pid, 0)` 报 ESRCH），或锁文件超过 `staleMs`
 *   未更新：视为遗留锁并回收，避免崩溃后永久锁死账号。
 * - 等待超过 `waitMs`：抛 {@link RefreshLockBusyError}。它是**可重试错误**，
 *   调用方不得据此把账号标死或写进 10 分钟负缓存。
 * - 释放时校验锁内 token，只删除自己创建的锁文件，避免误删超时后别人新建的锁。
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveChannelPackHome } from './channel-pack-store.js'
import { createHash, randomUUID } from 'node:crypto'

/** 锁文件超过这么久未更新就视为遗留锁（大于刷新请求 60s 超时）。 */
export const REFRESH_LOCK_STALE_MS = 120_000
/** 请求路径等待同一凭据刷新锁的上限；避免把用户请求拖到刷新请求超时。 */
export const REFRESH_LOCK_WAIT_MS = 15_000
/** 登录 / 保存 / 登出写凭据时等待的在途刷新上限（覆盖 60s 请求超时）。 */
export const REFRESH_LOCK_WRITE_WAIT_MS = 70_000
const POLL_INTERVAL_MS = 50

/**
 * 解析当前宿主的刷新锁目录。
 *
 * ModelPort 通过 `DSH_CHANNEL_PACK_STATE_DIR` 把 channel-pack home 钉在数据目录，
 * 因而共享同一数据目录的桌面端 / daemon / 多 profile 会落到同一锁目录。
 */
export function refreshLockDirFor(ctx: Context): string {
  const home = resolveChannelPackHome(ctx) ?? join(homedir(), '.dsh')
  return join(home, 'channel-pack', 'refresh-locks')
}

/** 另一个进程正在刷新同一凭据；可重试，不是终态错误。 */
export class RefreshLockBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RefreshLockBusyError'
  }
}

export interface RefreshLockMeta {
  /** 是否因为锁被占用而等待过（意味着另一个持有者刚刚刷新过）。 */
  waited: boolean
}

interface RefreshLockRecord {
  pid?: number
  at?: number
  token?: string
  key?: string
}

function lockPathOf(dir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 32)
  return join(dir, `${digest}.lock`)
}

function readLockRecord(path: string): RefreshLockRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as RefreshLockRecord
  } catch {
    return undefined
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 说明进程存在但当前用户无权发信号，仍视为活着。
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 清理遗留锁；真正清理掉或锁已消失时返回 true（调用方应立即重试创建）。 */
function removeStaleLock(path: string, staleMs: number): boolean {
  const record = readLockRecord(path)
  if (record?.pid !== undefined && !processAlive(record.pid)) {
    try {
      unlinkSync(path)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }
  try {
    const stat = statSync(path)
    if (Date.now() - stat.mtimeMs > staleMs) {
      try {
        unlinkSync(path)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT'
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
  }
  return false
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export interface RefreshLockOptions {
  waitMs?: number
  staleMs?: number
  pollMs?: number
}

/**
 * 在跨进程锁保护下执行 `run`。
 *
 * @param dir 锁目录（同机共享同一凭据存储的进程必须用同一目录）
 * @param key 凭据引用名（如 `WORKBUDDY_ACCOUNT_XXX`）
 */
export async function withRefreshFileLock<T>(
  dir: string,
  key: string,
  run: (meta: RefreshLockMeta) => Promise<T>,
  options: RefreshLockOptions = {},
): Promise<T> {
  const waitMs = options.waitMs ?? REFRESH_LOCK_WAIT_MS
  const staleMs = options.staleMs ?? REFRESH_LOCK_STALE_MS
  const pollMs = options.pollMs ?? POLL_INTERVAL_MS
  mkdirSync(dir, { recursive: true })
  const lockPath = lockPathOf(dir, key)
  const token = randomUUID()
  const startedAt = Date.now()
  let waited = false

  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token, key }), 'utf-8')
      } finally {
        closeSync(fd)
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (removeStaleLock(lockPath, staleMs)) continue
      const elapsed = Date.now() - startedAt
      if (elapsed >= waitMs) {
        throw new RefreshLockBusyError(`另一个进程正在刷新同一凭据（等待 ${waitMs}ms 超时）`)
      }
      waited = true
      await sleep(Math.max(1, Math.min(pollMs, waitMs - elapsed)))
    }
  }

  try {
    return await run({ waited })
  } finally {
    try {
      const record = readLockRecord(lockPath)
      if (record?.token === token) unlinkSync(lockPath)
    } catch {
      // 释放失败不覆盖业务结果；遗留锁由 stale 机制回收。
    }
  }
}
