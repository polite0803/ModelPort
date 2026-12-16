/**
 * 「加一条匿名槽」按钮的渲染门（2026-12-16）。
 *
 * 2026-12-16 实测缺陷：豆包 / 小米的手动凭据对话框里渲染了一条置灰的
 * 「加一条匿名槽」按钮。这两家走的是网页登录 + 凭据表单，目录里
 * `credentialAdd` 只声明了 `withKey`，从来没有 `anonymous`，但渲染层
 * 在「手动模式」分支里无条件渲染了这个按钮，只是用 disabled 置灰。
 *
 * 现在的契约：匿名槽按钮只在渠道目录**真正声明了** `anonymous`
 * （如 OpenCode）时才渲染。目录没声明的渠道（豆包 / 小米）不出现该入口，
 * 更不能留下一条点不动的置灰按钮——那等于把「没有这个能力」伪装成
 * 「有这个能力但点不了」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const PAGE = join(process.cwd(), 'src', 'renderer', 'src', 'pages', 'Channels.tsx')
const CATALOGUE = join(process.cwd(), 'src', 'main', 'providers', 'accountChannels', 'catalogue.ts')

test('匿名槽按钮只在渠道声明了 credentialAdd.anonymous 时才渲染', () => {
  const source = readFileSync(PAGE, 'utf8')
  // 按钮本体必须包在「声明了 anonymous」的条件里，不能裸渲染。
  assert.match(
    source,
    /credentialAdd\?\.channel\.credentialAdd\?\.anonymous !== undefined\s*&&\s*\(\s*<Button/,
    '加匿名槽按钮必须被 channel.credentialAdd.anonymous 的条件门包住',
  )
  // 旧的无条件渲染（只靠 disabled 置灰）必须不复存在。
  assert.doesNotMatch(
    source,
    /disabled=\{credentialAdd\?\.busy === true \|\| credentialAdd\?\.channel\.credentialAdd\?\.anonymous === undefined\}\s*\n\s*onClick=\{\(\) => void submitCredentialAdd\('anonymous'\)\}/,
    '不能再用「anonymous === undefined → disabled」的伪门来渲染匿名槽按钮',
  )
})

test('豆包与小米目录不声明匿名槽，OpenCode 声明', () => {
  const source = readFileSync(CATALOGUE, 'utf8')
  const mimo = source.slice(source.indexOf("id: 'mimo'"), source.indexOf("id: 'qwenwork'"))
  const doubao = source.slice(source.indexOf("id: 'doubao'"), source.indexOf("id: 'qwenwork'"))
  assert.match(mimo, /credentialAdd: \{ withKey: 'mimo\.addAccount' \}/, 'MiMo 只有 withKey')
  assert.doesNotMatch(mimo, /anonymous/, 'MiMo 不声明匿名槽')
  assert.match(doubao, /credentialAdd: \{ withKey: 'doubao\.addAccount' \}/, '豆包只有 withKey')
  assert.doesNotMatch(doubao, /anonymous/, '豆包不声明匿名槽')
  assert.match(source, /credentialAdd: \{ withKey: 'opencode\.addAccount', anonymous: 'opencode\.addAnonymous' \}/, 'OpenCode 是匿名槽的合法归属')
})
