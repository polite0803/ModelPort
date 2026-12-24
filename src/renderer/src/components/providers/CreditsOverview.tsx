import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import type { CreditOverviewGroup, CreditOverviewRow } from '@shared/creditsOverview'

/**
 * 全局额度视图：只读、零轮询，直接嵌在「供应商」页里。
 *
 * 数据来自 `credits:overview` 一次调用：渠道侧复用批量 creditsAll，聚合侧只读
 * store 里的上次手点快照。本区块**不触发任何额度探测 GET**，也不定时刷新 ——
 * 「一次点击 = 每个 key 一次 GET」的不变量在聚合页保持不变。
 */
function Row({ row }: { row: CreditOverviewRow }) {
  const { t } = useTranslation()
  const amount = row.remaining === undefined
    ? row.status === undefined
      ? '—'
      : t(`credits.status_${row.status}`, { defaultValue: row.status })
    : `${row.remaining}${row.limit === undefined ? '' : ` / ${row.limit}`} ${t(`credits.unit_${row.unit ?? 'credit'}`)}`

  const showProvider = row.provider !== undefined && row.provider !== row.name
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 py-2 last:border-0">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <div className="truncate text-sm font-medium">{row.name}</div>
          {row.freeQuota === true && (
            <span className="shrink-0 rounded-full border border-emerald-300 bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
              {row.kind === 'channel'
                ? t('credits.freeModelAvailable')
                : t('credits.freeQuota')}
            </span>
          )}
        </div>
        <div className="text-xs text-muted-foreground">
          {showProvider ? <span>{row.provider} · </span> : ''}
          {t('credits.accounts', { count: row.accounts })}
          {row.enabled ? '' : ` · ${t('credits.disabled')}`}
          {row.asOf === undefined
            ? ` · ${t('credits.notQueried')}`
            : ` · ${t('credits.asOf', { at: new Date(row.asOf).toLocaleString() })}`}
        </div>
        {row.windows?.map(window => (
          <div key={`${window.window}-${window.unit}`} className="text-xs text-muted-foreground">
            {t(`credits.window_${window.window}`)} · {window.limit} {t(`credits.unit_${window.unit}`)}
          </div>
        ))}
        {row.error !== undefined && (
          <div className="flex items-center gap-1 text-xs text-destructive">
            <AlertTriangle className="h-3 w-3" /> {row.error}
          </div>
        )}
      </div>
      <div className="text-sm tabular-nums">{amount}</div>
    </div>
  )
}

export function CreditsOverview() {
  const { t } = useTranslation()
  const [groups, setGroups] = useState<CreditOverviewGroup[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const api = window.electronAPI?.creditsOverview
    if (api === undefined) {
      setError(t('credits.unavailable'))
      return
    }
    setBusy(true)
    try {
      const result = await api()
      setGroups(result.groups)
      setError(result.error ?? null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('credits.loadFailed'))
    } finally {
      setBusy(false)
    }
  }, [t])

  useEffect(() => { void load() }, [load])

  return (
    <section className="space-y-3" aria-label={t('credits.title')}>
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{t('credits.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('credits.description')}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
          <RefreshCw className={`h-4 w-4 mr-1 ${busy ? 'animate-spin' : ''}`} />
          {t('credits.refresh')}
        </Button>
      </div>
      {error !== null && (
        <div className="flex items-center gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" /> {error}
        </div>
      )}
      <div className="grid gap-4 xl:grid-cols-2">
        {groups.map(group => (
          <Card key={group.kind}>
            <CardHeader><CardTitle>{t(`credits.group_${group.kind}`)}</CardTitle></CardHeader>
            <CardContent>
              {group.rows.length === 0
                ? <p className="text-sm text-muted-foreground">{t('credits.empty')}</p>
                : group.rows.map(row => <Row key={row.id} row={row} />)}
            </CardContent>
          </Card>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{t('credits.footnote')}</p>
    </section>
  )
}
