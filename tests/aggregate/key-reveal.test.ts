/**
 * 聚合详情页的「显示/隐藏密钥」后端契约。
 *
 * 截图里的「API Key」卡片是 `AggregateDetail.tsx::KeysCard`，不是
 * `pages/ApiKeys.tsx` 的代理 Key 管理页 —— 这里显示的是 `key.maskedKey`，
 * 原先根本没有显示/隐藏按钮。修法不是把所有明文塞进 `aggregate:detail`，
 * 而是用户点「显示」时经 `aggregate:revealKey` 逐把取，保持列表不带明文。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { bootstrapStore, loadModule } from '../routes/harness.mjs'

const PLAIN_KEY = 'sk-aggregate-reveal-secret-1234'
const harness = await bootstrapStore({})
const { aggregateProviderManager } = await loadModule('main/providers/aggregate/manager.ts')
const { IpcChannels } = await loadModule('main/ipc/channels.ts')

after(() => harness.dispose())

aggregateProviderManager.save({
  id: 'opencode_go',
  baseUrl: 'https://opencode.ai/zen/go/v1',
  apiKeys: [PLAIN_KEY],
  models: [],
})

const detail = aggregateProviderManager.detail('opencode_go')!
assert.ok(detail?.keys?.length === 1, 'saved key must appear in the detail')

test('aggregate:detail never exposes the plaintext key, only its mask', () => {
  assert.equal(detail.keys[0].maskedKey.includes(PLAIN_KEY), false)
  assert.equal(
    Object.values(detail.keys[0]).some(value => typeof value === 'string' && value.includes(PLAIN_KEY)),
    false,
    'no field of the key row may carry the plaintext',
  )
})

test('aggregate:revealKey returns the plaintext of one aggregate key on demand', async () => {
  assert.equal(IpcChannels.AGGREGATE_REVEAL_KEY, 'aggregate:revealKey')
  const result = aggregateProviderManager.getKey(detail.keys[0].id)
  assert.deepEqual(result, { success: true, key: PLAIN_KEY })
})

test('revealKey refuses non-aggregate accounts and unknown ids', async () => {
  harness.storeManager.addAccount({
    id: 'custom-acct',
    providerId: 'custom-reveal-test',
    name: 'custom',
    credentials: { apiKey: 'sk-not-aggregate' },
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
  } as never)
  assert.ok(harness.storeManager.getAccountById('custom-acct', true))
  assert.deepEqual(
    aggregateProviderManager.getKey('custom-acct'),
    { success: false, reason: 'api_key_not_found' },
  )
  assert.deepEqual(
    aggregateProviderManager.getKey('missing-id'),
    { success: false, reason: 'api_key_not_found' },
  )
})

test('the key card and the shared API wire the reveal channel end to end', () => {
  const card = readFileSync('src/renderer/src/components/aggregate/AggregateDetail.tsx', 'utf8')
  assert.match(card, /aggregate\.revealKey\(key\.id\)/, 'the per-row button fetches the key on demand')
  assert.match(card, /revealedKeys\[key\.id\] \?\? key\.maskedKey/, 'rows show the mask until revealed')
  assert.match(card, /aggregate\.manage\.keys\.showAll/, 'there is a show-all control')
  assert.match(card, /aggregate\.manage\.keys\.hideAll/, 'there is a hide-all control')
  assert.match(card, /aggregate\.manage\.keys\.show/, 'there is a per-row show control')
  assert.match(card, /aggregate\.manage\.keys\.hide/, 'there is a per-row hide control')

  const api = readFileSync('src/shared/api.ts', 'utf8')
  assert.match(api, /revealKey: \(accountId: string\)[\s\S]*?IpcChannels\.AGGREGATE_REVEAL_KEY/)
  const handlers = readFileSync('src/main/ipc/handlers.ts', 'utf8')
  assert.match(handlers, /registerMainHandler\(IpcChannels\.AGGREGATE_REVEAL_KEY,[\s\S]*?aggregateProviderManager\.getKey/)

  for (const locale of ['zh-CN', 'en-US']) {
    const messages = JSON.parse(readFileSync(`src/renderer/src/i18n/locales/${locale}.json`, 'utf8'))
    for (const key of ['show', 'hide', 'showAll', 'hideAll']) {
      assert.equal(typeof messages.aggregate?.manage?.keys?.[key], 'string', `${locale} missing aggregate.manage.keys.${key}`)
    }
  }
})
