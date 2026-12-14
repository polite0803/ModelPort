import type { AggregateNetworkErrorKind } from '../../../shared/aggregate'

function hostOfUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    return `${parsed.hostname}:${port}`
  } catch {
    return undefined
  }
}

/**
 * 把网络层错误归到机器可判的层（界面按层出人话文案），并在 `detail` 上补「实际目标」。
 * 裸 axios 报文形如 `connect ECONNREFUSED 198.18.0.215:443`：目标若是加速客户端的
 * fake-IP，光看 IP 不知道请求的是哪个域名，补上请求想去的域名:端口，一眼定位。
 */
export function classifyNetworkError(
  error: unknown,
  url: string,
): { kind: AggregateNetworkErrorKind; detail: string } {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown })?.code
  let kind: AggregateNetworkErrorKind = 'unknown'
  if (code === 'ECONNREFUSED') kind = 'connection_refused'
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') kind = 'dns_failed'
  else if (code === 'ETIMEDOUT' || (code === 'ECONNABORTED' && /timeout/i.test(message))) kind = 'timeout'
  else if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') kind = 'connection_reset'
  else if (typeof code === 'string' && (code === 'EPROTO' || code.startsWith('ERR_SSL') || code.startsWith('CERT'))) kind = 'tls_failed'
  const target = hostOfUrl(url)
  const detail = target !== undefined && !message.includes(target)
    ? `${message}（实际目标 ${target}）`
    : message
  return { kind, detail }
}

/** 瞬时网络失败（全是「立刻失败」类：还没发出报文，成因多半在本地——加速/TUN 客户端没起来等）。
 *  慢失败（超时/TLS）不重试：重一次只是双倍等待。 */
const RETRYABLE_NETWORK_KINDS: ReadonlySet<AggregateNetworkErrorKind> = new Set([
  'connection_refused',
  'dns_failed',
  'connection_reset',
])

/** 瞬时网络失败自动重试一次：隔 1.5 s 再发同一请求，给本地网络栈一个收尾窗口。 */
export async function withTransientNetworkRetry<T>(attempt: () => Promise<T>, url: string): Promise<T> {
  try {
    return await attempt()
  } catch (error) {
    if (!RETRYABLE_NETWORK_KINDS.has(classifyNetworkError(error, url).kind)) throw error
    await new Promise(resolve => setTimeout(resolve, 1500))
    return attempt()
  }
}
