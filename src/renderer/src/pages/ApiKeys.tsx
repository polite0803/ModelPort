import { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

import { 
  Key, 
  Plus, 
  Copy, 
  Trash2, 
  Eye, 
  EyeOff,
  Shield,
  Clock,
  BarChart3,
} from 'lucide-react'
import { toast } from '@/hooks/use-toast'
import { useSettingsStore } from '@/stores/settingsStore'
import type { ApiKey } from '@/types/electron'

function generateApiKey(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return 'sk-' + Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

function generateId(): string {
  return crypto.randomUUID()
}

/** Same length as `generateApiKey()` produces, so the caption shows a real shape. */
const MASK_EXAMPLE_KEY = 'sk-1234567890abcdef1234567890abcdef1234567890abcdef'

export default function ApiKeysPage({ embedded = false }: { embedded?: boolean }) {
  const { t, i18n } = useTranslation()
  const { config, updateConfig, fetchConfig } = useSettingsStore()
  const [showAddDialog, setShowAddDialog] = useState(false)
  const [newKeyName, setNewKeyName] = useState('')
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(new Set())
  const [deleteKeyId, setDeleteKeyId] = useState<string | null>(null)

  useEffect(() => {
    fetchConfig()
  }, [fetchConfig])

  const apiKeys = config?.apiKeys || []
  // Mirrors `requiresApiKey()`: authentication is on exactly when at least one
  // enabled, non-empty key exists. There is no separate switch to misrepresent.
  const authActive = apiKeys.some(k => k.enabled && typeof k.key === 'string' && k.key.length > 0)
  const allKeysVisible = apiKeys.length > 0 && apiKeys.every(k => visibleKeys.has(k.id))

  const handleToggleEnabled = async (keyId: string, enabled: boolean) => {
    const updatedKeys = apiKeys.map(k => 
      k.id === keyId ? { ...k, enabled } : k
    )
    await updateConfig({ apiKeys: updatedKeys })
    toast({
      title: enabled ? t('apiKeys.keyEnabled') : t('apiKeys.keyDisabled'),
      description: enabled ? t('apiKeys.keyEnabled') : t('apiKeys.keyDisabled'),
    })
  }

  const handleAddKey = async () => {
    if (!newKeyName.trim()) {
      toast({
        title: t('apiKeys.pleaseEnterName'),
        description: t('apiKeys.keyNameRequired'),
        variant: 'destructive',
      })
      return
    }

    const newKey: ApiKey = {
      id: generateId(),
      name: newKeyName.trim(),
      key: generateApiKey(),
      enabled: true,
      createdAt: Date.now(),
      usageCount: 0,
    }

    await updateConfig({ apiKeys: [...apiKeys, newKey] })
    setShowAddDialog(false)
    setNewKeyName('')
  }

  const handleDeleteKey = async () => {
    if (!deleteKeyId) return
    
    const updatedKeys = apiKeys.filter(k => k.id !== deleteKeyId)
    await updateConfig({ apiKeys: updatedKeys })
    setDeleteKeyId(null)
    toast({
      title: t('apiKeys.deleted'),
      description: t('apiKeys.keyDeleted'),
    })
  }

  const handleCopyKey = (key: string) => {
    navigator.clipboard.writeText(key)
    toast({
      title: t('apiKeys.copied'),
      description: t('apiKeys.copiedToClipboard'),
    })
  }

  const handleToggleVisibility = (keyId: string) => {
    const newVisible = new Set(visibleKeys)
    if (newVisible.has(keyId)) {
      newVisible.delete(keyId)
    } else {
      newVisible.add(keyId)
    }
    setVisibleKeys(newVisible)
  }

  const toggleAllKeys = () => {
    setVisibleKeys(allKeysVisible ? new Set() : new Set(apiKeys.map(k => k.id)))
  }

  const formatDate = (timestamp: number) => {
    return new Date(timestamp).toLocaleString(i18n.resolvedLanguage ?? i18n.language ?? undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  }

  const maskKey = (key: string) => {
    if (key.length === 0) return ''
    if (key.length <= 10) return '****'
    return key.substring(0, 7) + '****' + key.substring(key.length - 4)
  }

  return (
    <div className="space-y-6">
      {!embedded && (
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">{t('apiKeys.title')}</h1>
            <p className="text-muted-foreground">{t('apiKeys.description')}</p>
          </div>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-5 w-5" />
            {t('apiKeys.apiKeyAuth')}
          </CardTitle>
          <CardDescription>
            {t('apiKeys.apiKeyAuthDesc')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            {t('apiKeys.currentStatus')}: {authActive ? t('common.enabled') : t('common.disabled')}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Key className="h-5 w-5" />
              {t('apiKeys.apiKeyList')}
            </CardTitle>
            <CardDescription>
              {t('apiKeys.totalKeys', { count: apiKeys.length })}, {t('apiKeys.enabledKeys', { count: apiKeys.filter(k => k.enabled).length })}
            </CardDescription>
          </div>
          <Button onClick={() => setShowAddDialog(true)}>
            <Plus className="h-4 w-4 mr-2" />
            {t('apiKeys.newApiKey')}
          </Button>
        </CardHeader>
        <CardContent>
          <p className="mb-4 text-sm text-muted-foreground">
            {t('apiKeys.maskHint')}
            <span className="ml-1 font-mono">
              {MASK_EXAMPLE_KEY} → {maskKey(MASK_EXAMPLE_KEY)}
            </span>
          </p>
          <div className="mb-2 flex justify-end">
            <Button
              size="sm"
              variant="outline"
              onClick={toggleAllKeys}
              disabled={apiKeys.length === 0}
              title={allKeysVisible ? t('apiKeys.hideAllKeys') : t('apiKeys.showAllKeys')}
            >
              {allKeysVisible ? t('apiKeys.hideAllKeys') : t('apiKeys.showAllKeys')}
            </Button>
          </div>
          {apiKeys.length === 0 ? (
            <div className="text-center py-12">
              <Key className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
              <p className="text-muted-foreground">{t('apiKeys.noApiKeys')}</p>
              <p className="text-sm text-muted-foreground mt-1">
                {t('apiKeys.clickToCreate')}
              </p>
            </div>
          ) : (
            <>
              <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('apiKeys.name')}</TableHead>
                  <TableHead>{t('apiKeys.apiKey')}</TableHead>
                  <TableHead>{t('apiKeys.status')}</TableHead>
                  <TableHead>{t('apiKeys.usageCount')}</TableHead>
                  <TableHead>{t('apiKeys.createdAt')}</TableHead>
                  <TableHead>{t('apiKeys.operations')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {apiKeys.map((apiKey) => (
                  <TableRow key={apiKey.id}>
                    <TableCell>
                      <div className="font-medium">{apiKey.name}</div>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <code
                          className={`text-sm bg-muted px-2 py-1 rounded ${
                            visibleKeys.has(apiKey.id) ? 'select-all' : 'select-none'
                          }`}
                        >
                          {visibleKeys.has(apiKey.id)
                            ? apiKey.key
                            : maskKey(apiKey.key)}
                        </code>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 gap-1.5 px-2"
                          onClick={() => handleToggleVisibility(apiKey.id)}
                          title={
                            visibleKeys.has(apiKey.id)
                              ? t('apiKeys.hideKey')
                              : t('apiKeys.showKey')
                          }
                          aria-label={
                            visibleKeys.has(apiKey.id)
                              ? t('apiKeys.hideKey')
                              : t('apiKeys.showKey')
                          }
                        >
                          {visibleKeys.has(apiKey.id) ? (
                            <>
                              <EyeOff className="h-4 w-4" />
                              <span>{t('apiKeys.hideKey')}</span>
                            </>
                          ) : (
                            <>
                              <Eye className="h-4 w-4" />
                              <span>{t('apiKeys.showKey')}</span>
                            </>
                          )}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => handleCopyKey(apiKey.key)}
                        >
                          <Copy className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Switch
                        checked={apiKey.enabled}
                        onCheckedChange={(checked) => 
                          handleToggleEnabled(apiKey.id, checked)
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <BarChart3 className="h-4 w-4 text-muted-foreground" />
                        {apiKey.usageCount}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1 text-sm text-muted-foreground">
                        <Clock className="h-4 w-4" />
                        {formatDate(apiKey.createdAt)}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-destructive hover:text-destructive"
                        onClick={() => setDeleteKeyId(apiKey.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>

      <Dialog open={showAddDialog} onOpenChange={setShowAddDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('apiKeys.createApiKey')}</DialogTitle>
            <DialogDescription>
              {t('apiKeys.createApiKeyDesc')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="key-name">{t('apiKeys.keyName')}</Label>
              <Input
                id="key-name"
                placeholder={t('apiKeys.keyNamePlaceholder')}
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAddDialog(false)}>
              {t('apiKeys.cancel')}
            </Button>
            <Button onClick={handleAddKey}>
              {t('apiKeys.create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteKeyId} onOpenChange={() => setDeleteKeyId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('apiKeys.confirmDelete')}</DialogTitle>
            <DialogDescription>
              {t('apiKeys.confirmDeleteDesc')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteKeyId(null)}>
              {t('apiKeys.cancel')}
            </Button>
            <Button variant="destructive" onClick={handleDeleteKey}>
              {t('apiKeys.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
