import type { AggregateNetworkErrorKind } from '../../../shared/aggregate'

/** 有登记的 `errorKind` → 人话文案 key。技术细节留在 `detail` 与 app 日志里，不再进 UI。 */
const NETWORK_ERROR_KIND_KEYS: Record<AggregateNetworkErrorKind, string> = {
  connection_refused: 'models.networkErrorConnectionRefused',
  dns_failed: 'models.networkErrorDns',
  timeout: 'models.networkErrorTimeout',
  connection_reset: 'models.networkErrorReset',
  tls_failed: 'models.networkErrorTls',
  unknown: 'models.networkErrorUnknown',
}

/**
 * 网络层失败的人话一句话。`errorKind` 缺席（旧字段未透传、非聚合来源）时返回
 * undefined，调用方退回原有「原因 + detail」展示。
 */
export function networkErrorText(
  kind: AggregateNetworkErrorKind | undefined,
  t: (key: string) => string,
): string | undefined {
  if (kind === undefined) return undefined
  return t(NETWORK_ERROR_KIND_KEYS[kind] ?? 'models.networkErrorUnknown')
}
