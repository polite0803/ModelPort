/**
 * 官方客户端版本探测（时间敏感）。
 *
 * 目的：身份头里的版本号不再写死在代码里，也**不依赖本机是否安装客户端**。
 * 取值优先级：
 *
 * ```
 * env 覆盖 → 官方更新接口（6h TTL） → 本机安装（mtime 变化即重读） → 兜底常量
 * ```
 *
 * - **官方优先**：上游校验的是「官方现役客户端」；用户本机装的是旧版时，也应
 *   按官网最新版发 UA。官网取不到（断网/被墙）才退回本机版本。
 * - **同步读、异步刷**：请求头构造点调用 `*ClientVersion()` 是同步 O(1)，只读
 *   内存；网络刷新在模块加载时启动，之后每 6h 一次，失败保留旧值。
 * - **mtime 兜底**：本机 `product.json` / `.qoder-versions` 变化时立即重读，
 *   用于官网接口不可达但用户刚升级客户端的场景。
 * - **fallback 显式**：两条路都取不到时用代码常量，`source` 标 `fallback`。
 *
 * 官方接口（2026-11-05 实测）：
 * - WorkBuddy（国内版/国际版同一产品族）：`https://copilot.tencent.com/v2/update?platform=workbuddy-win32-<arch>-user&version=<当前>`
 *   → 200 `{ productVersion: "5.9.3.42398134" }`；204 = 已是最新。
 *   **CodeBuddy（腾讯）已于 2026-11-05 更名为 WorkBuddy（国内版）**，`buddy`
 *   渠道与国际版渠道共用这条取值链。
 * - Qoder CN：`https://static.qoder.com.cn/qoder-app/releases/latest.yml` → `version: 0.5.3`。
 * - Qoder 国际：`https://static.qoder.com/...`（网络不通时自动跳过）。
 *
 * ⚠️ 这里只覆盖「更新接口能给出**可以直接发**的版本号」的渠道。Trae 的
 * `api.trae.cn/icube/.../latest` 已确认可取 appVersion（2026-12-10 实测 3.4.30），
 * 但它**不返回构建日期**，而 trae 的准入闸门是 `X-Ide-Version-Code`（构建日期）——
 * 只刷前半截会发出一对不存在的版本组合，所以 Trae 仍走本机安装 + 兜底常量，
 * 发版后手动核对产品包内的 `product.json`。ZCode/Raccoon 的接口尚未确认。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type ClientVersionSource = 'env' | 'official' | 'local-install' | 'fallback'

export interface ClientVersionInfo {
  version: string
  source: ClientVersionSource
  /** 本次读到的时刻（epoch ms）。`fallback` 时为读取失败的时刻。 */
  checkedAt: number
}

/** 官方接口的刷新周期：6h。客户端发版频率远低于此。 */
const OFFICIAL_TTL_MS = 6 * 60 * 60 * 1000

/** 两次 stat 之间的最小间隔：60s 足够「客户端升级后下一分钟生效」。 */
const STAT_TTL_MS = 60_000

/**
 * 本机没有安装 WorkBuddy、官网也取不到时的兜底值。
 *
 * 2026-12-10 实测官方更新端点：
 * - `https://www.workbuddy.ai/v2/update` → `5.12.4.46031840`（国际版）
 * - `https://copilot.tencent.com/v2/update` → `5.12.3.45538627`（国内版）
 */
export const WORKBUDDY_FALLBACK_VERSION = '5.12.4'
/** 国内版（原 CodeBuddy）兜底版本：与官方 `copilot.tencent.com` 现役版本线一致。 */
export const CODEBUDDY_FALLBACK_VERSION = '5.12.3'

/**
 * 官方 CLI 内核（`@genie/agent-cli`）的兜底版本 —— 同时也是**单调下限**。
 *
 * 取自官方 WorkBuddy 国内版 5.12.3.45538627 安装包内
 * `resources/app.asar.unpacked/cli/package.json` 的 `version`（2026-12-10 实测 `2.181.0`）。
 *
 * ## 为什么它必须是下限，而不是「读不到时的备胎」
 *
 * UA 的三段（`WorkBuddy/<桌面版> WorkBuddy/<桌面版> CLI/<clivVer>`）必须来自
 * **同一代客户端**。桌面版本走官方更新端点，会随时间自动上涨；CLI 版本若停在
 * 上一次发版核对的值，就会发出「5.12.x 桌面端 + 2.176.0 CLI」这种任何真实客户端
 * 都不存在的组合 —— 上游按客户端形态判渠道授权，直接回
 * `400 / 11128 / Illegal API invocation from an unapproved channel`。
 *
 * 2026-12-10 实测即为此形态：直接查官方端点得 5.12.3 / 5.12.4，而本机
 * `Programs/WorkBuddy` 是空目录（未安装），`buddyCliVersion()` 落到 2.176.0，
 * 于是 UA 自相矛盾。故 CLI 版本与桌面版本都按本常量抬到下限（env 覆盖除外）。
 */
export const BUDDY_CLI_FALLBACK_VERSION = '2.181.0'

/** 本机没有安装 Qoder、官网也取不到时的兜底值。 */
export const QODER_FALLBACK_VERSION = '0.5.3'

/**
 * Trae 的兜底值，取自 **官方最新稳定版 3.4.30** 安装包的 `resources/app/product.json`
 * （2026-12-10 从 `https://api.trae.cn/icube/api/v1/native/version/trae/cn/latest`
 * 查得 3.4.30，构建号 `2.3.113839`；Linux deb 内 `product.json` 的
 * `appVersion`=3.4.30、`version`（VS Code 基线）=1.107.1）。
 */
export const TRAE_FALLBACK_APP_VERSION = '3.4.30'
export const TRAE_FALLBACK_IDE_VERSION = '1.107.1'
/**
 * 版本码兜底值 = 官方客户端的**构建日期**（同一份 `product.json.date` =
 * `2026-12-06T06:04:03.582Z`）。
 *
 * ⚠️ **不要用 `product.json.traeVersionCode`**（官方 3.4.30 里仍是 20250325）：
 * 它是早已过期的常量，不是构建日期。上游按 `X-Ide-Version-Code` 卡客户端下限 ——
 * 2026-11-09 实测 `20260810` 可用、`20260805` 被拒；低于下限时**所有模型**
 * （含 glm-5.3-flash、doubao-seed-code）一律回 `4001 param is invalid`，与具体模型无关。
 *
 * 官方 latest 端点只给版本号、不给构建日期，所以这个值**只能**在产品包里读，
 * 每次官方发版后手动核对（版本码是单调下限，落后一版不影响准入，但不能落后到
 * 上游抬高下限之后）。
 */
export const TRAE_FALLBACK_VERSION_CODE = '20261206'

const VERSION_PATTERN = /^\d+(?:\.\d+){1,3}$/
/** 日期式版本码（`20250325` / `20260811`），不是语义版本。 */
const VERSION_CODE_PATTERN = /^\d{4,}$/
/** 官方返回的 `5.9.3.42398134`：UA 只取前三段。 */
const BUILD_VERSION_PATTERN = /^\d+(?:\.\d+){1,2}/

interface CacheEntry {
  info: ClientVersionInfo
  file: string
  mtimeMs: number
  lastStatAt: number
}

interface OfficialEntry {
  version: string
  checkedAt: number
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
const official = new Map<string, OfficialEntry>()

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value.trim())
}

/** `5.9.3.42398134` → `5.9.3`；已经合规的值原样返回。 */
export function normalizeBuildVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = BUILD_VERSION_PATTERN.exec(value.trim())
  return match?.[0]
}

function envVersion(name: string): string | undefined {
  const raw = process.env[name]
  return isVersion(raw) ? raw.trim() : undefined
}

/**
 * 把读数抬到**下限**：低于下限说明它来自落后的客户端或过期的官方缓存。
 *
 * 上游校验的是「官方现役客户端形态」，而 UA 的三段（桌面版 ×2 + CLI 版）必须
 * 同代；任何一段落后都会拼出真实客户端不存在的组合（见
 * {@link BUDDY_CLI_FALLBACK_VERSION} 的事故说明）。
 *
 * ⚠️ **`env` 覆盖不经过这里**：那是用户显式指定的值，测试与排障都靠它钉住
 * 确定分支，不能被静默改写。
 *
 * `source` 在抬升时改为 `fallback` —— 抬升后的值不再代表本机安装/官方读数，
 * 标成 `official` 或 `local-install` 会说谎。
 */
function floorVersion(info: ClientVersionInfo, floor: string): ClientVersionInfo {
  if (compareVersions(info.version, floor) >= 0) return info
  return { version: floor, source: 'fallback', checkedAt: info.checkedAt }
}

function envVersionCode(name: string): string | undefined {
  const raw = process.env[name]
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  return VERSION_CODE_PATTERN.test(value) ? value : undefined
}

/** 版本码：日期式（`20250325`）或 build 号（`2.3.100185`）都接受。 */
export function normalizeVersionCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (VERSION_CODE_PATTERN.test(trimmed)) return trimmed
  return normalizeBuildVersion(trimmed)
}

/**
 * `product.json` 的 `build_time` / `date`（`2026-12-06T06:04:03.582Z`）→ `20261206`。
 *
 * 官方工作台把 `build_time`（= `productService.date`）放进 common params 交给
 * native 层，`X-Ide-Version-Code` 就是这种「构建日期」形态（trae-mate 抓到的
 * `20260811` 同样是构建日期），而 `traeVersionCode` 不是。
 */
export function versionCodeFromBuildDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim())
  if (match === null) return undefined
  return `${match[1]}${match[2]}${match[3]}`
}

function readJsonRecord(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function readJsonField(file: string, fields: readonly string[]): string | undefined {
  const parsed = readJsonRecord(file)
  if (parsed === undefined) return undefined
  for (const field of fields) {
    const value = normalizeBuildVersion(parsed[field])
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * Windows `LOCALAPPDATA/Programs/...` 的候选路径。
 *
 * ## 为什么 Linux 宿主也要找 Windows 路径（2026-11-08 实测）
 *
 * 网关可以跑在 WSL 的 headless 守护进程里，而官方客户端装在**同一台机器的
 * Windows 侧**。进程内 `LOCALAPPDATA` 为空，旧实现直接跳过本机安装分支，
 * 于是 WorkBuddy / Qoder / Trae 在 WSL 上恒为 `fallback`（UI 显示「落后」），
 * 即使官方客户端就在 `/mnt/c/Users/<user>/AppData/Local/Programs` 下。
 * 本机安装只是**兜底来源**，读它不改变「官方优先」的取值链。
 */
function winPrograms(...rest: string[]): string[] {
  const roots = new Set<string>()
  const local = process.env.LOCALAPPDATA
  if (local !== undefined && local !== '') roots.add(join(local, 'Programs'))
  if (process.platform !== 'win32') {
    for (const drive of ['c']) {
      const users = `/mnt/${drive}/Users`
      try {
        for (const user of readdirSync(users)) {
          roots.add(join(users, user, 'AppData', 'Local', 'Programs'))
        }
      } catch {
        // 不是 WSL / 没挂载 C:：没有候选路径，走官方源或 fallback。
      }
    }
  }
  return [...roots].map(root => join(root, ...rest))
}

function workbuddyIntlProductFiles(): string[] {
  return [
    ...winPrograms('WorkBuddyAI', 'resources', 'app.asar.unpacked', 'cli', 'product.json'),
    '/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/product.json',
  ]
}

function workbuddyCnProductFiles(): string[] {
  return [
    ...winPrograms('WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'product.json'),
    '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/product.json',
  ]
}

/**
 * 官方 CLI 内核（`@genie/agent-cli`）的版本号 —— 官方 UA 的**末段版本槽**。
 *
 * 官方 UA 为三段式 `WorkBuddy/<desktopVer> WorkBuddy/<desktopVer> CLI/<cliVer>`
 * （见 `product.ts` 的 `buddyUserAgent`），其中 `cliVer` 取的是 CLI 包自己的版本
 * （`cli/package.json` 的 `name=@genie/agent-cli` / `version`），**不是**桌面端的
 * `genieVersion`。两者同代但不同号：桌面端 5.11.3 内置 CLI 2.176.0，
 * 5.12.3 内置 2.181.0。
 *
 * 这条链**先查本机安装**（CLI 子进程是官方实际发起模型请求的那个进程，它报的
 * 版本才是上游看到的版本），读不到再回退常量；两者都过
 * {@link floorVersion} 抬到下限，避免「新桌面版本 + 旧 CLI 版本」的矛盾组合。
 */
export function buddyCliVersion(now = Date.now()): ClientVersionInfo {
  const fromEnv = envVersion('MODELPORT_BUDDY_CLI_VERSION')
  if (fromEnv !== undefined) return { version: fromEnv, source: 'env', checkedAt: now }
  for (const file of workbuddyCliPackageFiles()) {
    const found = readFileVersion('buddy-cli', file, ['version'], now)
    if (found !== undefined) return floorVersion(found, BUDDY_CLI_FALLBACK_VERSION)
  }
  return { version: BUDDY_CLI_FALLBACK_VERSION, source: 'fallback', checkedAt: now }
}

/**
 * 官方 CLI 包 `package.json` 的候选路径。
 *
 * ⚠️ **两个区域发行版的目录名不同**（2026-12-10 实测本机）：
 * 国内版 `Programs/WorkBuddy`、国际版 `Programs/WorkBuddyAI`。只查国内版会让
 * 只装了国际版的宿主恒走兜底，UA 的 CLI 段因此停在旧值。
 */
function workbuddyCliPackageFiles(): string[] {
  return [
    ...winPrograms('WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'package.json'),
    ...winPrograms('WorkBuddyAI', 'resources', 'app.asar.unpacked', 'cli', 'package.json'),
    '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/package.json',
    '/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/package.json',
  ]
}

/**
 * WorkBuddy 桌面客户端版本。
 *
 * `product.json` 的 `genieVersion` 就是安装器写入的桌面版本，比
 * `cli/package.json` 的 `@genie/agent-cli` 版本更贴近 UA 里的客户端形态。
 *
 * ⚠️ 区域版本线**不共用**（2026-11-16 实测）：同一个 `platform` 参数，
 * `www.workbuddy.ai` 回 5.9.x（国际版），`copilot.tencent.com` 回 5.11.x
 * （国内版）。国际版安装目录是 `WorkBuddyAI`（applicationName `workbuddy-ai`），
 * 国内版是 `WorkBuddy`。把两边的值混用，会把国内版版本号当国际版身份发出去。
 */
export function workbuddyClientVersion(now = Date.now()): ClientVersionInfo {
  const fromEnv = envVersion('MODELPORT_WORKBUDDY_VERSION')
  if (fromEnv !== undefined) return { version: fromEnv, source: 'env', checkedAt: now }
  const fromOfficial = readOfficial('workbuddy', now)
  if (fromOfficial !== undefined) return floorVersion(fromOfficial, WORKBUDDY_FALLBACK_VERSION)
  for (const file of workbuddyIntlProductFiles()) {
    const found = readFileVersion('workbuddy', file, ['genieVersion'], now)
    if (found !== undefined) return floorVersion(found, WORKBUDDY_FALLBACK_VERSION)
  }
  return { version: WORKBUDDY_FALLBACK_VERSION, source: 'fallback', checkedAt: now }
}

/**
 * WorkBuddy 国内版（原 CodeBuddy）客户端版本。
 *
 * 2026-11-05 起腾讯把「CodeBuddy（腾讯）」更名为 **WorkBuddy（国内版）**——
 * 与 `workbuddy` 渠道（WorkBuddy 国际版）是同一产品的两个区域发行，共用同一套
 * 客户端形态，但**版本线彼此独立**：这里只认国内版的官方源
 * （`copilot.tencent.com`）与本机安装（`WorkBuddy`），不回落国际版的值。
 */
export function codebuddyClientVersion(now = Date.now()): ClientVersionInfo {
  const fromEnv = envVersion('MODELPORT_CODEBUDDY_VERSION')
  if (fromEnv !== undefined) return { version: fromEnv, source: 'env', checkedAt: now }
  const fromOfficial = readOfficial('buddy', now)
  if (fromOfficial !== undefined) return floorVersion(fromOfficial, CODEBUDDY_FALLBACK_VERSION)
  for (const file of workbuddyCnProductFiles()) {
    const found = readFileVersion('buddy', file, ['genieVersion'], now)
    if (found !== undefined) return floorVersion(found, CODEBUDDY_FALLBACK_VERSION)
  }
  return { version: CODEBUDDY_FALLBACK_VERSION, source: 'fallback', checkedAt: now }
}

/** Qoder（国际版 / 中国版）客户端版本：官方 latest.yml → `.qoder-versions` 最大目录。 */
export function qoderClientVersion(channel: 'qoder' | 'qodercn' = 'qoder', now = Date.now()): ClientVersionInfo {
  const fromEnv = envVersion(
    channel === 'qodercn' ? 'MODELPORT_QODERCN_VERSION' : 'MODELPORT_QODER_VERSION',
  )
  if (fromEnv !== undefined) return { version: fromEnv, source: 'env', checkedAt: now }
  const fromOfficial = readOfficial(channel, now)
  if (fromOfficial !== undefined) return fromOfficial

  const dirs = channel === 'qodercn'
    ? [
      ...winPrograms('Qoder CN', '.qoder-versions'),
      ...winPrograms('QoderWork CN', '.qoder-versions'),
    ]
    : [
      ...winPrograms('Qoder', '.qoder-versions'),
      join(homedir(), 'Library', 'Application Support', 'Qoder', '.qoder-versions'),
    ]
  for (const dir of dirs) {
    const found = readDirVersion(channel, dir, now)
    if (found !== undefined) return found
  }
  return { version: QODER_FALLBACK_VERSION, source: 'fallback', checkedAt: now }
}

export interface TraeClientIdentity {
  /** `X-Ide-Version` / `Trae/<version>` 用；product.json 的 `appVersion`。 */
  appVersion: string
  /** `X-Ide-Version-Code` / `X-App-Version-Code` 用；product.json 的构建日期（`YYYYMMDD`）。 */
  versionCode: string
  /** VS Code 基线版本；market 头的 `VSCode <ver>` 用。 */
  ideVersion: string
  source: ClientVersionSource
  checkedAt: number
}

/**
 * Trae 现役客户端的身份字段。
 *
 * 官方工作台在 `productService.appVersion` 里读 `product.json` 的 `appVersion`
 * （官方 3.4.30），`X-Ide-Version` 与 `X-Ide-Version-Code` 由 native 从
 * common params 填入；`X-Device-Type` / `X-OS-Version` / `X-Device-Brand`
 * 分别来自运行时的 `os_name` / `os_version` / `device_model`（见
 * `workbench.desktop.main.js` 的 `icube.event.getCommonParams` 映射）。
 *
 * ## 版本码必须取**构建日期**，不是 `traeVersionCode`（2026-11-09 实测）
 *
 * 用户报障（WorkBuddy 客户端经网关走 trae 渠道，模型 `deepseek-v4.1-flash`）：
 * 上游回 `4001 param is invalid`。逐项排除后定位到 `X-Ide-Version-Code`：
 *
 * - 同一账号、同一通道、同一最小请求体，**换任何模型**（glm-5.3-flash /
 *   doubao-seed-code / deepseek-v4.1-flash）都 4001 —— 不是「自定义模型不可调用」；
 * - 只改该头：`20250325`（本机 `traeVersionCode`）被拒，`20260810` / `20260811` /
 *   `20261103` 全部通过；`20260805` 被拒 ⇒ 上游按**日期式客户端下限**卡；
 * - 本机 `product.json` 的 `traeVersionCode` 是 20250325，而同一个文件的 `date`
 *   （构建时间）是 2026-11-03 —— 前者是过时常量，后者才与官方现役客户端同形。
 *
 * 因此 `versionCode` 取 `date` → `YYYYMMDD`；`traeVersionCode` 只在本机 product.json
 * 缺 `date` 时兜底。
 */
export function traeClientIdentity(now = Date.now()): TraeClientIdentity {
  const envApp = envVersion('MODELPORT_TRAE_VERSION')
  const envCode = envVersionCode('MODELPORT_TRAE_VERSION_CODE')
  const envIde = envVersion('MODELPORT_TRAE_IDE_VERSION')
  if (envApp !== undefined) {
    return {
      appVersion: envApp,
      versionCode: envCode ?? TRAE_FALLBACK_VERSION_CODE,
      ideVersion: envIde ?? TRAE_FALLBACK_IDE_VERSION,
      source: 'env',
      checkedAt: now,
    }
  }

  const files = [
    ...winPrograms('Trae CN', 'resources', 'app', 'product.json'),
    ...winPrograms('Trae', 'resources', 'app', 'product.json'),
    '/Applications/Trae.app/Contents/Resources/app/product.json',
    '/Applications/Trae CN.app/Contents/Resources/app/product.json',
  ]

  for (const file of files) {
    if (!existsSync(file)) continue
    const fields = readTraeProduct(file, now)
    if (fields === undefined) continue
    return { ...fields, source: 'local-install', checkedAt: now }
  }

  return {
    appVersion: TRAE_FALLBACK_APP_VERSION,
    versionCode: TRAE_FALLBACK_VERSION_CODE,
    ideVersion: TRAE_FALLBACK_IDE_VERSION,
    source: 'fallback',
    checkedAt: now,
  }
}

interface TraeProductFields {
  appVersion: string
  versionCode: string
  ideVersion: string
}

let traeProductFileCache: {
  file: string
  mtimeMs: number
  lastStatAt: number
  fields: TraeProductFields
} | undefined

/**
 * 读官方客户端 `product.json` 的三个身份字段；mtime 未变则复用缓存。
 *
 * 头构造点在**每笔** trae 请求上调用（聊天 / 签到 / Ug / OAuth），WSL 宿主读的是
 * `/mnt/c` 跨盘路径，所以走 60s stat 节流而不是每笔同步读文件。
 */
function readTraeProduct(file: string, now: number): TraeProductFields | undefined {
  const cached = traeProductFileCache
  if (cached !== undefined && cached.file === file && now - cached.lastStatAt < STAT_TTL_MS) {
    return cached.fields
  }
  try {
    const mtimeMs = statSync(file).mtimeMs
    if (cached !== undefined && cached.file === file && cached.mtimeMs === mtimeMs) {
      cached.lastStatAt = now
      return cached.fields
    }
    const parsed = readJsonRecord(file)
    if (parsed === undefined) return undefined
    const appVersion = normalizeBuildVersion(parsed.appVersion) ?? normalizeBuildVersion(parsed.version)
    if (appVersion === undefined) return undefined
    const fields: TraeProductFields = {
      appVersion,
      versionCode: versionCodeFromBuildDate(parsed.date)
        ?? normalizeVersionCode(parsed.traeVersionCode)
        ?? TRAE_FALLBACK_VERSION_CODE,
      ideVersion: normalizeBuildVersion(parsed.version) ?? TRAE_FALLBACK_IDE_VERSION,
    }
    traeProductFileCache = { file, mtimeMs, lastStatAt: now, fields }
    return fields
  } catch {
    return undefined
  }
}

/** 管理端快照条目：一条渠道「下一笔请求实际会发」的客户端身份（B4）。 */
export interface ClientIdentitySnapshotEntry {
  channel: string
  /** 当前生效的版本号（请求头里实际会发的值）。 */
  version: string
  source: ClientVersionSource
  checkedAt: number
  /** 人类可读补充（如 Trae 的版本码与 VS Code 基线）。 */
  detail?: string
}

/**
 * 汇总全部接入 `client-identity` 的渠道的当前身份。
 *
 * 供 `identity.snapshot` RPC / 管理 API / 渠道页徽标使用。同步、无副作用：
 * 每次调用都会走一遍各自的取值链（内部有 stat 节流，不会真的每笔都打文件系统）。
 */
export function clientIdentitySnapshot(now = Date.now()): ClientIdentitySnapshotEntry[] {
  const workbuddy = workbuddyClientVersion(now)
  const buddy = codebuddyClientVersion(now)
  const qoderIntl = qoderClientVersion('qoder', now)
  const qoderCn = qoderClientVersion('qodercn', now)
  const trae = traeClientIdentity(now)
  return [
    { channel: 'workbuddy', version: workbuddy.version, source: workbuddy.source, checkedAt: workbuddy.checkedAt },
    { channel: 'buddy', version: buddy.version, source: buddy.source, checkedAt: buddy.checkedAt },
    { channel: 'qoder', version: qoderIntl.version, source: qoderIntl.source, checkedAt: qoderIntl.checkedAt },
    { channel: 'qodercn', version: qoderCn.version, source: qoderCn.source, checkedAt: qoderCn.checkedAt },
    {
      channel: 'trae',
      version: trae.appVersion,
      source: trae.source,
      checkedAt: trae.checkedAt,
      detail: `X-Ide-Version-Code: ${trae.versionCode} · VSCode ${trae.ideVersion}`,
    },
  ]
}

function readOfficial(channel: string, now: number): ClientVersionInfo | undefined {
  const entry = official.get(channel)
  if (entry === undefined) return undefined
  // 过期后仍用旧值顶一阵（官网临时不可达），但超过 24h 就退回本机/常量，
  // 避免把一个早已过期的版本号当成「官方确认值」无限期发出去。
  if (now - entry.checkedAt > OFFICIAL_TTL_MS * 4) return undefined
  return { version: entry.version, source: 'official', checkedAt: entry.checkedAt }
}

/* ------------------------------------------------------------------ 官方刷新 */

function cacheFilePath(): string {
  const home = process.env.MODELPORT_HOME?.trim() || join(homedir(), '.modelport')
  return join(home, 'identity-cache.json')
}

function loadOfficialCache(): void {
  try {
    const parsed = JSON.parse(readFileSync(cacheFilePath(), 'utf8')) as Record<string, unknown>
    for (const [channel, value] of Object.entries(parsed)) {
      if (value === null || typeof value !== 'object') continue
      const record = value as Record<string, unknown>
      const version = normalizeBuildVersion(record.version)
      const checkedAt = typeof record.checkedAt === 'number' ? record.checkedAt : 0
      if (version === undefined || checkedAt <= 0) continue
      official.set(channel, { version, checkedAt, expiresAt: checkedAt + OFFICIAL_TTL_MS })
    }
  } catch {
    // 缓存不存在/损坏都不影响请求：下一次官方刷新会重建。
  }
}

function saveOfficialCache(): void {
  try {
    const payload: Record<string, { version: string; checkedAt: number }> = {}
    for (const [channel, entry] of official) {
      payload[channel] = { version: entry.version, checkedAt: entry.checkedAt }
    }
    const file = cacheFilePath()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  } catch {
    // 落盘失败只是下次启动少一个缓存，不影响本次进程内的值。
  }
}

function setOfficial(channel: string, version: string, now: number): boolean {
  const normalized = normalizeBuildVersion(version)
  if (normalized === undefined) return false
  const previous = official.get(channel)?.version
  official.set(channel, { version: normalized, checkedAt: now, expiresAt: now + OFFICIAL_TTL_MS })
  return previous !== normalized
}

/** Playwright/测试环境禁止启动定时器与网络。 */
function shouldAutoStart(): boolean {
  return process.env.NODE_TEST_CONTEXT === undefined
    && process.env.MODELPORT_DISABLE_IDENTITY_FETCH !== '1'
}

/**
 * 启动官方版本刷新：模块加载时跑一次，之后每 6h 一次。
 *
 * `unref()` 保证 worker 退出不被定时器拖住；刷新失败只保留旧值，不抛错。
 */
export function startClientIdentityRefresh(): void {
  loadOfficialCache()
  void refreshOfficialVersions()
  const timer = setInterval(() => {
    void refreshOfficialVersions()
  }, OFFICIAL_TTL_MS)
  timer.unref?.()
}

/** 手动刷新（测试/管理接口用）。 */
export async function refreshOfficialVersions(now = Date.now()): Promise<void> {
  await Promise.allSettled([
    refreshWorkbuddyOfficial(now),
    refreshBuddyOfficial(now),
    refreshQoderOfficial('qodercn', now),
    refreshQoderOfficial('qoder', now),
  ])
  saveOfficialCache()
}

/**
 * B5 配套：风控事件触发的**立即**刷新。
 *
 * 上游把账号判为「非官方客户端使用」（`channel_risk_control`）时，最常见的原因
 * 是身份头里的版本号过期。6h 定时刷新在这种场景下太慢——宿主会在命中风控时
 * 通过 `identity.refresh` RPC 调这里，强制重拉官方源；刷新结果下一笔请求生效。
 */
export async function forceIdentityRefresh(): Promise<ClientIdentitySnapshotEntry[]> {
  await refreshOfficialVersions()
  return clientIdentitySnapshot()
}

async function refreshWorkbuddyOfficial(now: number): Promise<void> {
  await refreshBuddyVersionLine('workbuddy', 'https://www.workbuddy.ai', now)
}

async function refreshBuddyOfficial(now: number): Promise<void> {
  await refreshBuddyVersionLine('buddy', 'https://copilot.tencent.com', now)
}

/**
 * 按区域刷新 WorkBuddy 版本线。
 *
 * ⚠️ `platform` 描述的是**要呈现的客户端**，不是跑网关的宿主（2026-11-08 实测）：
 * `workbuddy-linux-x64-user` 被端点判为非法（HTTP 400），而
 * `workbuddy-win32-x64-user` 从 WSL 里请求同样返回 204。网关跑在 WSL 时发的
 * 仍是 WorkBuddy 桌面身份，官方源必须按 win32 查，平台守卫只会让 WSL 恒 fallback。
 *
 * ⚠️ 两个区域**必须分开发**（2026-11-16 实测）：同一 `platform` 参数，
 * `www.workbuddy.ai` 回国际版版本线（5.9.x），`copilot.tencent.com` 回国内版
 * （5.11.x）。只查一边会把另一边的版本号当成自己的身份发出去。
 */
async function refreshBuddyVersionLine(
  channel: 'workbuddy' | 'buddy',
  host: string,
  now: number,
): Promise<void> {
  const asset = process.arch === 'arm64' ? 'arm64' : 'x64'
  // ⚠️ 查询版本固定用 `0.0.0`，**不能**回填当前值（2026-11-16 实测缺陷）：
  // 两区域的版本线互不可比，旧缓存里若有另一区域的更大版本号（如国际版缓存
  // 里残留国内版的 5.11.3），带上去会被服务端判成「已是最新」回 204，
  // 于是把错误值当成官方确认值锁死 24h。0.0.0 必然低于任何在线版本，
  // 服务端会直接回最新版本对象。
  const url = `${host}/v2/update`
    + `?platform=workbuddy-win32-${asset}-user`
    + '&version=0.0.0'
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) })
    // 204 在这里只可能是服务端异常行为：没有拿到版本对象就不写缓存，
    // 绝不把「问不到的当前值」记成官方确认值。
    if (!response.ok) return
    const data = await response.json() as Record<string, unknown>
    const version = data.productVersion ?? data.version
    if (typeof version === 'string') setOfficial(channel, version, now)
  } catch {
    // 断网/超时：保留已有值（官方缓存或本机安装或兜底）。
  }
}

const QODER_OFFICIAL_URLS: Readonly<Record<'qoder' | 'qodercn', readonly string[]>> = {
  qodercn: ['https://static.qoder.com.cn/qoder-app/releases/latest.yml'],
  // ⚠️ `static.qoder.com` 在 2026-11-08 的 WSL 网络里不可达（fetch failed），
  // 而同一份国际版清单在 `download.qoder.com`（实测 200，version 0.5.6）。
  // 把可达的那个排在前面，静态站留作回退；国际版与国内版是两条产品线，
  // 不互相借用版本号。
  qoder: [
    'https://download.qoder.com/qoder-app/releases/latest.yml',
    'https://static.qoder.com/qoder-app/releases/latest.yml',
  ],
}

async function refreshQoderOfficial(channel: 'qoder' | 'qodercn', now: number): Promise<void> {
  for (const url of QODER_OFFICIAL_URLS[channel]) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8_000) })
      if (!response.ok) continue
      const text = await response.text()
      const match = /^version:\s*(\S+)/m.exec(text)
      if (match?.[1] !== undefined && setOfficial(channel, match[1], now)) return
      if (match?.[1] !== undefined) return
    } catch {
      // 换下一个官方源。
    }
  }
}

/* ------------------------------------------------------------------ 本机读取 */

/** 读单个 JSON 文件里的版本字段；mtime 未变则直接复用缓存。 */
function readFileVersion(
  cacheKey: string,
  file: string,
  fields: readonly string[],
  now: number,
): ClientVersionInfo | undefined {
  if (!existsSync(file)) return undefined
  const cached = cache.get(cacheKey)
  if (cached !== undefined && cached.file === file && now - cached.lastStatAt < STAT_TTL_MS) {
    return cached.info
  }
  try {
    const mtimeMs = statSync(file).mtimeMs
    if (cached !== undefined && cached.file === file && cached.mtimeMs === mtimeMs) {
      cached.lastStatAt = now
      return cached.info
    }
    const version = readJsonField(file, fields)
    if (version === undefined) return undefined
    const info: ClientVersionInfo = { version, source: 'local-install', checkedAt: now }
    cache.set(cacheKey, { info, file, mtimeMs, lastStatAt: now })
    return info
  } catch {
    return undefined
  }
}

/** 读目录下最大的语义版本子目录；目录 mtime 未变则复用缓存。 */
function readDirVersion(cacheKey: string, dir: string, now: number): ClientVersionInfo | undefined {
  if (!existsSync(dir)) return undefined
  const cached = cache.get(cacheKey)
  if (cached !== undefined && cached.file === dir && now - cached.lastStatAt < STAT_TTL_MS) {
    return cached.info
  }
  try {
    const mtimeMs = statSync(dir).mtimeMs
    if (cached !== undefined && cached.file === dir && cached.mtimeMs === mtimeMs) {
      cached.lastStatAt = now
      return cached.info
    }
    const versions = readdirSync(dir)
      .filter(name => VERSION_PATTERN.test(name))
      .sort(compareVersions)
    const latest = versions.at(-1)
    if (latest === undefined) return undefined
    const info: ClientVersionInfo = { version: latest, source: 'local-install', checkedAt: now }
    cache.set(cacheKey, { info, file: dir, mtimeMs, lastStatAt: now })
    return info
  } catch {
    return undefined
  }
}

/** 语义版本比较（只处理数字段，够用于 0.5.3 / 5.9.3 这类客户端版本）。 */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** 测试用：清空缓存，让下一次调用重新读文件/等官方刷新。 */
export function resetClientVersionCache(): void {
  cache.clear()
  official.clear()
  traeProductFileCache = undefined
}

// worker 加载即开始刷新；测试环境（NODE_TEST_CONTEXT）不启动，避免网络依赖。
if (shouldAutoStart()) startClientIdentityRefresh()
