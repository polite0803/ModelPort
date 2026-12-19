import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ChannelAccountHealthConfig } from '@shared/types'

/**
 * 周期档位（小时）。只暴露 1 / 6 / 24 三档，缺省 6。
 * 探测会真发最小请求消耗免费额度，所以**默认关**、串行、低频。
 */
const INTERVAL_OPTIONS: ChannelAccountHealthConfig['intervalHours'][] = [1, 6, 24]

export function ChannelAccountHealthSettings() {
  const { t } = useTranslation()
  const { config, updateConfig } = useSettingsStore()
  const health = config?.channelAccountHealth ?? null

  const [triggering, setTriggering] = useState(false)
  const [lastTriggerError, setLastTriggerError] = useState<string | null>(null)

  // 本地 fallback：config 还没读回来时用出厂默认（关、6h）展示，不影响实际逻辑。
  const enabled = health?.enabled ?? false
  const intervalHours = health?.intervalHours ?? 6

  function patch(partial: Partial<ChannelAccountHealthConfig>) {
    const next: ChannelAccountHealthConfig = { enabled, intervalHours, ...partial }
    void updateConfig({ channelAccountHealth: next })
  }

  async function handleTrigger() {
    setTriggering(true)
    setLastTriggerError(null)
    try {
      const result = await window.electronAPI.channelHealth.triggerNow()
      if (!result.ok) setLastTriggerError(result.reason ?? 'failed')
    } catch (error) {
      setLastTriggerError(error instanceof Error ? error.message : String(error))
    } finally {
      setTriggering(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>{t('settings.channelAccountHealth.title')}</CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <div className="setting-list">
          <div className="setting-row">
            <div className="space-y-0.5">
              <p className="setting-label">{t('settings.channelAccountHealth.enabled')}</p>
              <p className="setting-hint">{t('settings.channelAccountHealth.enabledHelp')}</p>
            </div>
            <Switch
              checked={enabled}
              onCheckedChange={(value) => patch({ enabled: value })}
            />
          </div>

          <div className="setting-row setting-row-wrap">
            <div className="space-y-0.5">
              <p className="setting-label">{t('settings.channelAccountHealth.interval')}</p>
              <p className="setting-hint">{t('settings.channelAccountHealth.intervalHelp')}</p>
            </div>
            <Select
              value={String(intervalHours)}
              onValueChange={(value) => patch({ intervalHours: Number(value) as ChannelAccountHealthConfig['intervalHours'] })}
            >
              <SelectTrigger className="h-9 w-[160px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {INTERVAL_OPTIONS.map(hours => (
                  <SelectItem key={hours} value={String(hours)}>
                    {t(`settings.channelAccountHealth.hours${hours}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="setting-row setting-row-wrap">
            <div className="space-y-0.5">
              <p className="setting-label">{t('settings.channelAccountHealth.triggerNow')}</p>
              <p className="setting-hint">
                {lastTriggerError
                  ? t('settings.channelAccountHealth.triggerError', { reason: lastTriggerError })
                  : t('settings.channelAccountHealth.triggerNowHelp')}
              </p>
            </div>
            <Button variant="outline" size="sm" disabled={triggering || !enabled} onClick={handleTrigger}>
              {triggering ? t('settings.channelAccountHealth.triggering') : t('settings.channelAccountHealth.triggerBtn')}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
