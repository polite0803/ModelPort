/** 估算区块只做展示与软告警：i18n 成对、接入detail、不碰五态 / gate / 换算。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const source = readFileSync(join(root, 'src/renderer/src/components/aggregate/AggregateDetail.tsx'), 'utf8')
const view = readFileSync(join(root, 'src/shared/aggregateEstimateView.ts'), 'utf8')
const manager = readFileSync(join(root, 'src/main/providers/aggregate/manager.ts'), 'utf8')

const keys = [
  'title', 'titleNote', 'actualLabel', 'fiveHourRow', 'monthRow', 'usdNote',
  'tokenBasis', 'source', 'near', 'reached',
]

test('both locales carry the estimate block labels with matching placeholders', () => {
  const locales = ['zh-CN', 'en-US'].map(name => JSON.parse(readFileSync(join(root, `src/renderer/src/i18n/locales/${name}.json`), 'utf8')))
  for (const locale of locales) {
    const block = locale.aggregate?.manage?.estimate ?? {}
    assert.deepEqual(Object.keys(block).sort(), [...keys].sort())
    for (const key of keys) assert.ok(block[key].length > 0, key)
    const slots = text => [...text.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]).sort()
    assert.deepEqual(slots(block.fiveHourRow), ['actual', 'estimate', 'model', 'tokens'])
    assert.deepEqual(slots(block.monthRow), ['actual', 'model', 'tokens'])
    assert.deepEqual(slots(block.usdNote), ['amount'])
  }
})

test('the estimate block stays display-only: no gate, no band, no money conversion', () => {
  assert.match(source, /aggregateEstimateRows/)
  assert.match(source, /estimateUsage=\{detail\.estimatedUsage\}/)
  assert.match(source, /quotaViewOf\(entry, \{ hasApiKey, usage \}\)/)
  assert.match(manager, /estimateUsageOf/)
  assert.match(manager, /ledger\.declaredWindow\([^\n]*'fiveHour', now, model\.modelId\)/)
  const viewCode = view.slice(view.indexOf('import '))
  assert.doesNotMatch(viewCode, /quotaViewOf|ENFORCEABLE|resolveCaps|tokensPerUsd|exchange|convert/i)
  assert.doesNotMatch(view, /estimatedMonthlyUsdCap[^\n]*\/|usdCapText[^\n]*\//)
  assert.doesNotMatch(source, /level[^\n]*quotaViewOf|quotaViewOf[^\n]*level/)
})

test('the estimate wording never claims a hard cap', () => {
  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
    .aggregate.manage.estimate
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en-US.json'), 'utf8'))
    .aggregate.manage.estimate
  // 估算不是硬上限：措辞里出现「已用尽 / 已达上限 / 额度用完」就是把估算说成了真上限。
  assert.doesNotMatch(JSON.stringify(zh), /已用尽|已达上限|额度用完|已耗尽/)
  assert.doesNotMatch(JSON.stringify(en), /exhausted|limit reached|used up/i)
  assert.match(zh.title, /非硬上限/)
  assert.match(zh.reached, /不拦截/)
})
