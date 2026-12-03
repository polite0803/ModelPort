/**
 * 产品内置声明额度模板（`shared/declaredQuotaBuiltins.ts`）的审计约束。
 *
 * 内置档位一旦写错，用户照着填进表单就会在真实额度到达前被挡住。这里钉住三类事：
 * 1. 每条都有出处 URL、核对日期、口径说明（数字不是凭空来的）；
 * 2. limits 与用户模板同一套白名单/归一规则，填表幂等，不会悄悄改数字；
 * 3. 内置与用户模板的存储隔离：不写进 DEFAULT_CONFIG / store，也不占用户模板名额。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  BUILTIN_DECLARED_QUOTA_NAMES,
  BUILTIN_DECLARED_QUOTA_TEMPLATES,
} from '../../src/shared/declaredQuotaBuiltins.ts'
import {
  DECLARED_QUOTA_MAX_TEMPLATES,
  normalizeDeclaredQuota,
} from '../../src/shared/declaredQuota.ts'

const root = process.cwd()

test('every builtin carries an auditable official source, check date and note', () => {
  assert.ok(BUILTIN_DECLARED_QUOTA_TEMPLATES.length > 0)
  for (const template of BUILTIN_DECLARED_QUOTA_TEMPLATES) {
    assert.match(template.sourceUrl, /^https:\/\//, `${template.name}: sourceUrl must be an https URL`)
    assert.match(template.verifiedAt, /^\d{4}-\d{2}-\d{2}$/, `${template.name}: verifiedAt must be a date`)
    assert.ok(template.note.length > 0, `${template.name}: note is empty`)
    assert.ok(['official', 'skeleton'].includes(template.kind), `${template.name}: unknown kind`)
  }
})

test('builtin ids are unique and cannot collide with user template ids', () => {
  const ids = BUILTIN_DECLARED_QUOTA_TEMPLATES.map(template => template.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) {
    assert.match(id, /^builtin:/, `${id}: builtin ids must use the reserved prefix`)
  }
  const names = [...BUILTIN_DECLARED_QUOTA_NAMES]
  assert.equal(names.length, BUILTIN_DECLARED_QUOTA_TEMPLATES.length, 'builtin names must be unique')
})

test('builtin limits survive the shared declared-quota normalizer unchanged', () => {
  for (const template of BUILTIN_DECLARED_QUOTA_TEMPLATES) {
    assert.deepEqual(
      normalizeDeclaredQuota(template.limits),
      template.limits,
      `${template.name}: filling from this template must be idempotent`,
    )
  }
})

test('verified tiers match the official figures checked on 2026-12-02', () => {
  const byName = new Map(BUILTIN_DECLARED_QUOTA_TEMPLATES.map(template => [template.name, template]))
  for (const name of ['百炼 Coding Plan Pro', '讯飞星辰高效版']) {
    const template = byName.get(name)
    assert.ok(template, `${name} must be built in`)
    assert.equal(template.kind, 'official')
    assert.deepEqual(
      template.limits.map(limit => [limit.window, limit.unit, limit.limit]),
      [['fiveHour', 'requests', 6000], ['week', 'requests', 45000], ['month', 'requests', 90000]],
    )
  }
  const express = byName.get('讯飞星辰速通版')
  assert.ok(express)
  assert.deepEqual(express.limits, [{ window: 'month', unit: 'requests', limit: 30000 }])
})

test('skeletons use placeholder 1 and say so', () => {
  const skeletons = BUILTIN_DECLARED_QUOTA_TEMPLATES.filter(template => template.kind === 'skeleton')
  assert.ok(skeletons.length >= 4, 'OpenCode Go tiers and both Volcengine plans are skeletons')
  for (const template of skeletons) {
    assert.ok(template.limits.every(limit => limit.limit === 1), `${template.name}: skeleton limit must be placeholder 1`)
    assert.match(template.note, /占位|不是|实际/, `${template.name}: skeleton must warn in its note`)
  }
  for (const name of ['火山方舟 Agent Plan', '火山方舟 Coding Plan']) {
    const template = skeletons.find(entry => entry.name === name)
    assert.ok(template, `${name} must be built in as a skeleton`)
    assert.equal(template.windowsAreVerified, false, 'Volcengine windows were not published in a readable official page')
  }
})

test('builtins are code-only: never seeded into config or counted as user templates', () => {
  const builtinSource = readFileSync(join(root, 'src/shared/declaredQuotaBuiltins.ts'), 'utf8')
  assert.ok(!/from\s+['"]@?\.\.?\/?.*store/.test(builtinSource))
  for (const file of ['src/main/store/types.ts', 'src/main/store/store.ts']) {
    const source = readFileSync(join(root, file), 'utf8')
    assert.doesNotMatch(source, /import[^\n]*declaredQuotaBuiltins|require\([^\n]*declaredQuotaBuiltins/, `${file} must not import builtins into persisted config`)
  }
  assert.match(readFileSync(join(root, 'src/main/store/types.ts'), 'utf8'), /declaredQuotaTemplates:\s*\[\s*\]/)
  assert.ok(BUILTIN_DECLARED_QUOTA_TEMPLATES.length <= DECLARED_QUOTA_MAX_TEMPLATES)
})
