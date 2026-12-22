/**
 * PhanthyCode / PhanthyWork 官方 CLI 的客户端身份头与设备指纹。
 *
 * 网关发出的请求必须与官方 `phanthy-codeo` 一致，否则容易被服务端风控判为
 * 非官方客户端并封控账号。逐字对齐官方 CLI `0.2.21`：
 * - `nM4`：删 `x-api-key`，设 `X-Phanthy-Product: phanthy_code`、
 *   `X-Phanthy-Client-Source: cli`、`User-Agent: phanthy-codeo/0.2.21`、
 *   `Authorization: Bearer <access_token>`；
 * - `VL7` / `HL7` / `Ub9`：`x-phanthy-cli-device` 是
 *   `base64url(JSON.stringify(deviceFingerprint))`，采集 OS / 网络接口 /
 *   默认路由 / IP 候选（按官方字段名、字段顺序和上限）；
 * - `ntB` 注入的 `x-phanthy-session` / `x-phanthy-request` / `x-phanthy-client`
 *   由适配器按会话生成，避免多个并发请求共用同一组会话标识。
 *
 * 设备指纹在进程内缓存：同一凭据在刷新和推理之间保持稳定，也不会每请求
 * 重复 fork `ip route` / `route print`（官方 `HL7()` 每次调用都会重采）。
 */
import { execFileSync } from 'node:child_process'
import { networkInterfaces, arch, hostname, platform, release, userInfo } from 'node:os'
import { PHANTHY } from './phanthy-product.ts'

/** 与官方 `phanthy-codeo` 的构建版本对齐。 */
export const PHANTHY_CLI_VERSION = PHANTHY.cliVersion
export const PHANTHY_USER_AGENT = `${PHANTHY.command}/${PHANTHY_CLI_VERSION}`

interface NetworkInterfaceV4 {
  name: string
  address: string
  family: '4'
  internal: boolean
  cidr: string | null
  netmask: string | null
  mac: string | null
  scopeid: number | null
}

interface DeviceFingerprint {
  version: number
  collectedAt: string
  cliVersion: string
  hostname: string
  username: string
  platform: string
  arch: string
  osRelease: string
  ipCandidates: string[]
  networkInterfaces: NetworkInterfaceV4[]
  routes: string[]
  defaultGateway: string | null
}

export function phanthyRoutes(): string[] {
  const args = platform() === 'linux'
    ? ['route']
    : platform() === 'darwin'
      ? ['-n', 'get', 'default']
      : ['print', '-4']
  const command = platform() === 'linux' ? 'ip' : 'route'
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 500,
      windowsHide: true,
    }).split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 80)
  } catch {
    return []
  }
}

export function phanthyDefaultGateway(routes: readonly string[]): string | null {
  for (const route of routes) {
    const match = route.match(/^default\s+via\s+((?:\d{1,3}\.){3}\d{1,3})\b/)
      ?? route.match(/^gateway:\s*((?:\d{1,3}\.){3}\d{1,3})\b/)
      ?? route.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+((?:\d{1,3}\.){3}\d{1,3})\b/)
    if (match !== null) return match[1]
  }
  return null
}

function ipv4Strings(value: string): string[] {
  return value.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? []
}

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4
    && parts.every(part => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

/** 对齐官方 `VL7()`：字段名、顺序、去重与截断上限都保持一致。 */
export function collectPhanthyDeviceFingerprint(): DeviceFingerprint {
  const routes = phanthyRoutes()
  const interfaces = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).map(item => ({
      name,
      address: item.address,
      family: String(item.family),
      internal: item.internal,
      cidr: item.cidr,
      netmask: item.netmask,
      mac: item.mac,
      scopeid: item.scopeid,
    })),
  )
  const defaultGateway = phanthyDefaultGateway(routes)
  const ipCandidates = [
    ...interfaces.flatMap(item => [item.address, item.cidr, item.netmask, item.name, item.mac].flatMap(ipv4Strings)),
    ...routes.flatMap(ipv4Strings),
    ...(defaultGateway === null ? [] : ipv4Strings(defaultGateway)),
  ].filter(isIpv4).filter((ip, index, all) => all.indexOf(ip) === index).slice(0, 256)
  return {
    version: 1,
    collectedAt: new Date().toISOString(),
    cliVersion: PHANTHY_CLI_VERSION,
    hostname: hostname(),
    username: (() => { try { return userInfo().username } catch { return null } })(),
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    ipCandidates,
    networkInterfaces: interfaces
      .filter(item => item.family === 'IPv4' || item.family === '4')
      .sort((a, b) => Number(a.internal) - Number(b.internal))
      .slice(0, 32) as NetworkInterfaceV4[],
    routes: routes.filter(route => route.startsWith('default') || ipv4Strings(route).length > 0).slice(0, 32),
    defaultGateway,
  }
}

let cachedDeviceHeader: string | undefined

/** 官方 `HL7()`：`x-phanthy-cli-device` 的 base64url 编码值。 */
export function phanthyDeviceHeader(): string {
  cachedDeviceHeader ??= Buffer.from(
    JSON.stringify(collectPhanthyDeviceFingerprint()), 'utf8',
  ).toString('base64url')
  return cachedDeviceHeader
}

/** 与官方 `RsA.headers()` 一致：只带设备指纹，供 `/oauth/token` 使用。 */
export function phanthyDeviceHeaders(): Record<string, string> {
  return { 'x-phanthy-cli-device': phanthyDeviceHeader() }
}

/** 官方 CLI 的身份头（含设备指纹），用于管理面只读查询。 */
export function phanthyIdentityHeaders(): Record<string, string> {
  return { ...phanthyClientHeaders() }
}

/** 与官方 `nM4` + `Ub9` + `ntB` 一致的公共身份头（不含 Bearer）。 */
export function phanthyClientHeaders(): Record<string, string> {
  return {
    'X-Phanthy-Product': PHANTHY.product,
    'X-Phanthy-Client-Source': PHANTHY.clientSource,
    'User-Agent': PHANTHY_USER_AGENT,
    ...phanthyDeviceHeaders(),
    'x-phanthy-client': PHANTHY.clientEntrypoint,
  }
}

/** 去掉官方 `nM4` 会删除的 `x-api-key`（大小写不敏感）。 */
export function stripPhanthyApiKey(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'x-api-key'),
  )
}
