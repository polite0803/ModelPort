/**
 * LobsterAI 不得进入无人值守自动签到的回归。
 *
 * 用户已有两个账号被有道停用：自动签到是「账号池 × 渠道」次无人值守的认证请求，
 * 全是可避免的非官方客户端流量。因此把 lobsterai 放进与 zcode 同款的事前排除表
 * ——在调 claim（即发任何上游请求）之前就跳过。手动「一键领取」不受影响。
 *
 * 被测模块经 esbuild bundle 加载（与 auto-checkin-retry.test.ts 同款）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR_SRC = join(ROOT, 'vendor', 'channel-pack', 'src')
const COMPAT_LLM = join(ROOT, 'src', 'main', 'channelPack', 'compat', 'dshLlm.ts')
const COMPAT_SCHEMASTERY = join(ROOT, 'src', 'main', 'channelPack', 'compat', 'schemastery.ts')

async function loadAutoCheckin(t) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'channel-pack-auto-checkin-exclude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: `export { isAutoCheckinExcluded } from ${JSON.stringify(join(VENDOR_SRC, 'auto-checkin.ts'))}`,
      resolveDir: ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    logLevel: 'warning',
    alias: {
      '@deepseek-ai/dsh-llm': COMPAT_LLM,
      '@deepseek-ai/schemastery': COMPAT_SCHEMASTERY,
    },
  })
  return await import(pathToFileURL(outfile).href)
}

test('LobsterAI 与 zcode 都在自动签到排除表内，其他渠道不受影响', async (t) => {
  const { isAutoCheckinExcluded } = await loadAutoCheckin(t)
  assert.equal(isAutoCheckinExcluded('lobsterai'), true, 'LobsterAI 不得自动签到')
  assert.equal(isAutoCheckinExcluded('zcode'), true, 'zcode 原有的 captcha 排除保留')
  for (const provider of ['qoder', 'trae', 'buddy', 'cline', 'loomy', 'gemini']) {
    assert.equal(isAutoCheckinExcluded(provider), false, `${provider} 不应被排除`)
  }
})
