import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Coins, ExternalLink, Loader2, RefreshCw } from 'lucide-react'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import type { AggregateEntry } from '../../../../shared/aggregate'
import {
  AMD_TOKENFACTORY_LINKS,
  type AmdDailyActivationAction,
  type AmdDailyActivationOutcome,
  type AmdDailyActivationRunResult,
  type AmdTokenFactoryDailyConfig,
  type AmdUsageFailureReason,
  type AmdUsageQueryResult,
} from '../../../../shared/amdTokenFactory'

/** 结果与失败原因都映射到固定 i18n 键，避免动态拼接漏译。 */
const ACTION_KEY: Record<AmdDailyActivationAction, string> = {
  activated: 'aggregate.manage.amd.actionActivated',
  'already-used': 'aggregate.manage.amd.actionAlreadyUsed',
  'already-attempted': 'aggregate.manage.amd.actionAlreadyAttempted',
  failed: 'aggregate.manage.amd.actionFailed',
  skipped: 'aggregate.manage.amd.actionSkipped',
}

const OUTCOME_KEY: Record<AmdDailyActivationOutcome, string> = {
  activated: 'aggregate.manage.amd.outcomeActivated',
  'already-used': 'aggregate.manage.amd.outcomeAlreadyUsed',
  failed: 'aggregate.manage.amd.outcomeFailed',
  partial: 'aggregate.manage.amd.outcomePartial',
  skipped: 'aggregate.manage.amd.outcomeSkipped',
}

const REASON_KEY: Record<AmdUsageFailureReason, string> = {
  'http-status': 'aggregate.manage.amd.reasonHttpStatus',
  'not-json': 'aggregate.manage.amd.reasonNotJson',
  'unexpected-shape': 'aggregate.manage.amd.reasonUnexpectedShape',
  network: 'aggregate.manage.amd.reasonNetwork',
}

const FAILURE_KEY: Record<string, string> = {
  unknown_entry: 'aggregate.manage.amd.failureUnknownEntry',
  no_probe: 'aggregate.manage.amd.failureNoProbe',
  not_configured: 'aggregate.manage.amd.failureNotConfigured',
  missing_api_key: 'aggregate.manage.amd.failureMissingApiKey',
}

function formatTime(at: string): string {
  const parsed = Date.parse(at)
  return Number.isNaN(parsed) ? at : new Date(parsed).toLocaleString()
}

/**
 * AMD Token Factory 专属卡：只读今日用量 + 可选的「每日首调激活」。
 *
 * 两件事都不自动发生：读用量只在点按钮时发一次 `GET /v1/usage`；每日首调默认关闭，
 * 打开后由主进程调度（或用户点「立即检查」）先读用量，只有今日 0 请求才发一条
 * `max_tokens: 1` 的最小请求。开发者积分领取 / 优惠码兑换需 AMD 官网会话与验证码，
 * 这里只给官方外链，不代登录、不自动兑换。
 */
export function AmdTokenFactoryCard(props: {
  entry: AggregateEntry
  hasApiKey: boolean
  config?: AmdTokenFactoryDailyConfig
  onRefresh: () => Promise<void>
}) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { entry, hasApiKey, config, onRefresh } = props

  const [usage, setUsage] = useState<AmdUsageQueryResult | null>(null)
  const [querying, setQuerying] = useState(false)
  const [run, setRun] = useState<AmdDailyActivationRunResult | null>(null)
  const [running, setRunning] = useState(false)
  const [toggling, setToggling] = useState(false)

  const enabled = config?.enabled === true
  const lastRun = config?.lastRun

  const handleQuery = async () => {
    setQuerying(true)
    try {
      setUsage(await window.electronAPI.aggregate.queryAmdUsage(entry.id))
    } finally {
      setQuerying(false)
    }
  }

  const handleToggle = async (next: boolean) => {
    setToggling(true)
    try {
      const result = await window.electronAPI.aggregate.setAmdDailyActivation(entry.id, next)
      if (!result.success) {
        toast({ title: t('common.error'), description: result.reason, variant: 'destructive' })
        return
      }
      await onRefresh()
    } finally {
      setToggling(false)
    }
  }

  const handleRun = async () => {
    setRunning(true)
    try {
      setRun(await window.electronAPI.aggregate.triggerAmdDailyActivation(entry.id))
      await onRefresh()
    } finally {
      setRunning(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Coins className="h-4 w-4" />
          {t('aggregate.manage.amd.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-xs">
        <p className="text-muted-foreground">{t('aggregate.manage.amd.hint')}</p>

        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => window.electronAPI?.app?.openExternal?.(AMD_TOKENFACTORY_LINKS.activity)}
          >
            <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
            {t('aggregate.manage.amd.linkActivity')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => window.electronAPI?.app?.openExternal?.(AMD_TOKENFACTORY_LINKS.pointsRedeem)}
          >
            <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
            {t('aggregate.manage.amd.linkPoints')}
          </Button>
        </div>

        <div className="space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{t('aggregate.manage.amd.usageTitle')}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={!hasApiKey || querying}
              onClick={() => void handleQuery()}
            >
              {querying
                ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                : <RefreshCw className="mr-1.5 h-3 w-3" />}
              {querying ? t('aggregate.manage.amd.usageQuerying') : t('aggregate.manage.amd.usageQuery')}
            </Button>
          </div>
          <p className="text-muted-foreground">
            {hasApiKey ? t('aggregate.manage.amd.usageHint') : t('aggregate.manage.amd.usageNoKey')}
          </p>

          {usage && usage.failure && (
            <p className="text-destructive">{t(FAILURE_KEY[usage.failure] ?? 'aggregate.manage.amd.failureUnknownEntry')}</p>
          )}
          {usage && !usage.failure && usage.rows.length === 0 && (
            <p className="text-muted-foreground">{t('aggregate.manage.amd.usageNever')}</p>
          )}
          {usage && usage.rows.length > 0 && (
            <div className="space-y-2">
              <p className="text-muted-foreground">
                {t('aggregate.manage.amd.usageAt', { time: formatTime(usage.asOf) })}
              </p>
              {usage.rows.map(row => (
                <div key={row.keyId} className="space-y-1 rounded border px-2.5 py-2">
                  <div className="font-mono">{row.keyName} · {row.maskedKey}</div>
                  {row.reading.ok ? (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                      <span>{t('aggregate.manage.amd.usageRequests', { count: row.reading.todayRequests })}</span>
                      <span>{t('aggregate.manage.amd.usagePts', { used: row.reading.dailyUsedPts, limit: row.reading.dailyLimitPts })}</span>
                      <span>{t('aggregate.manage.amd.usageRemaining', { remaining: row.reading.dailyRemainingPts })}</span>
                      <span>{t('aggregate.manage.amd.usageReset', { time: formatTime(row.reading.resetAt), tz: row.reading.resetTimezone })}</span>
                      {row.reading.rpmLimit !== undefined && (
                        <span>{t('aggregate.manage.amd.usageRpm', { limit: row.reading.rpmLimit })}</span>
                      )}
                      {row.reading.todayTotalTokens !== undefined && (
                        <span>{t('aggregate.manage.amd.usageTokens', { count: row.reading.todayTotalTokens })}</span>
                      )}
                    </div>
                  ) : (
                    <p className="text-destructive">
                      {t(REASON_KEY[row.reading.reason])}：{row.reading.detail}
                    </p>
                  )}
                </div>
              ))}
              {usage.skipped > 0 && (
                <p className="text-muted-foreground">
                  {t('aggregate.manage.amd.usageSkipped', { n: usage.skipped })}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-medium">{t('aggregate.manage.amd.dailyTitle')}</div>
              <p className="text-muted-foreground">{t('aggregate.manage.amd.dailyHint')}</p>
            </div>
            <Switch
              checked={enabled}
              disabled={!hasApiKey || toggling}
              onCheckedChange={next => void handleToggle(next)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!hasApiKey || running}
              onClick={() => void handleRun()}
            >
              {running
                ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                : <RefreshCw className="mr-1.5 h-3 w-3" />}
              {running ? t('aggregate.manage.amd.dailyChecking') : t('aggregate.manage.amd.dailyCheck')}
            </Button>
            <span className="text-muted-foreground">
              {enabled ? t('aggregate.manage.amd.dailyOn') : t('aggregate.manage.amd.dailyOff')}
            </span>
          </div>
          {!hasApiKey && (
            <p className="text-muted-foreground">{t('aggregate.manage.amd.dailyNoKey')}</p>
          )}

          {run ? (
            <div className="space-y-1">
              <div className="font-medium">
                {t('aggregate.manage.amd.dailyLast', { time: formatTime(run.asOf) })} ·{' '}
                {t(OUTCOME_KEY[run.outcome])}
              </div>
              <div className="text-muted-foreground">{run.detail}</div>
              {run.rows.map(row => (
                <div key={row.keyId} className="flex flex-wrap gap-x-2 rounded border px-2.5 py-1.5">
                  <span className="font-mono">{row.keyName}</span>
                  <span>{t(ACTION_KEY[row.action])}</span>
                  <span className="text-muted-foreground">{row.detail}</span>
                </div>
              ))}
            </div>
          ) : lastRun ? (
            <div className="space-y-1">
              <div className="font-medium">
                {t('aggregate.manage.amd.dailyLast', { time: formatTime(lastRun.at) })} ·{' '}
                {t(OUTCOME_KEY[lastRun.outcome])}
              </div>
              <div className="text-muted-foreground">{lastRun.detail}</div>
            </div>
          ) : (
            <p className="text-muted-foreground">{t('aggregate.manage.amd.dailyNever')}</p>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
