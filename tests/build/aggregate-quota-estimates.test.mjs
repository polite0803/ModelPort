/** 官方估算字段只做展示；生成器与产物必须对账，且绝不把估算变成可执行数字。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AGGREGATE_QUOTA, isQuotaEnforceable } from '../../src/shared/aggregateQuota.ts'

const receipt = JSON.parse(readFileSync(new URL('../../docs/data/free-quota-research/g6.json', import.meta.url), 'utf8'))
  .find(row => row.entryId === 'opencode_go')
const generated = AGGREGATE_QUOTA.opencode_go

test('OpenCode estimates come from an audited receipt and stay display-only', () => {
  assert.equal(receipt.estimateSourceUrl, 'https://opencode.ai/console/go#models')
  assert.equal(receipt.estimateVerifiedAt, '2026-12-03')
  assert.ok(receipt.estimateNote.includes('不是请求数硬上限'))
  assert.equal(generated.estimateSourceUrl, receipt.estimateSourceUrl)
  assert.equal(generated.estimateVerifiedAt, receipt.estimateVerifiedAt)
  assert.equal(generated.estimateMonthlyUsdCap, receipt.estimateMonthlyUsdCap)
  assert.equal(isQuotaEnforceable('opencode_go'), false)
  assert.equal(generated.source, 'undocumented')
  for (const metric of ['rpm', 'rpd', 'tpm', 'tpd', 'monthlyTokens']) {
    assert.equal(generated[metric], undefined, `${metric} must stay absent, not zero`)
  }
})

test('every generated estimate is a positive integer copied from the receipt', () => {
  const receiptModels = new Map(receipt.perModel.map(model => [model.modelId, model]))
  assert.ok(generated.perModel.length >= 20)
  for (const model of generated.perModel) {
    const source = receiptModels.get(model.modelId)
    assert.ok(source, `${model.modelId}: unexpected model in generated product`)
    assert.equal(model.estimatedRequestsPer5h, source.estimatedRequestsPer5h)
    assert.ok(Number.isSafeInteger(model.estimatedRequestsPer5h) && model.estimatedRequestsPer5h > 0)
    assert.ok(Number.isFinite(model.estimatedMonthlyUsdCap) && model.estimatedMonthlyUsdCap > 0)
    assert.equal(model.estimatePlan, 'go')
  }
})
