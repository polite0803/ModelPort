/**
 * 账号渠道「在线获取模型」修复的行为证明（用户报障 2026-12：客户端有
 * `Hy4 flash` 等模型，账号渠道却看不到）。
 *
 * 根因：`BuddyAdapter` 旧的 `reconcileWithFallback` 是**白名单式重建**——只保留编译期
 * `product.fallbackModels` 里声明的 id，远端新上线的模型（不在静态表里）被静默丢弃。
 *
 * 修复口径（用户明确指示「不要做兜底补缺，就是在线获取远端全量」）：
 * 远端拉取成功时，渠道目录**原样**等于远端全量（`remoteModels = models`），
 * 不与静态兜底表合并、不追加静态独有的模型；静态表只在远端**不可用**
 * （拉取为空/失败）时经 `remoteModels ?? staticFallbackModels()` 兜底。
 *
 * 用 esbuild 按生产别名打包真实 `buddy-adapter.ts`（与 `buddy-cache-key.test.ts`
 * 同一套 harness），注入 fake `fetchRemoteModels` 驱动 `ensureRemoteModels`，
 * 再读 `listAllModels()`（设置页「显示列表」走的正是这条，非门控）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const VENDOR = join(ROOT, 'vendor', 'channel-pack')
const VENDOR_SRC = join(VENDOR, 'src')
const COMPAT = join(ROOT, 'src', 'main', 'channelPack', 'compat')

// 与 scripts/build-channel-pack.mjs 同一套 alias/桩；额外导出 CODEBUDDY，
// 让测试用**真实**的国内版兜底表当 product，验证「远端全量」对真实静态表生效。
async function loadHarness(t) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-online-models-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'bundle.mjs')
  await esbuild.build({
    stdin: {
      contents: [
        `export { BuddyAdapter } from ${JSON.stringify(join(VENDOR_SRC, 'buddy-adapter.ts'))};`,
        `export { CODEBUDDY } from ${JSON.stringify(join(VENDOR_SRC, 'product.ts'))};`,
      ].join('\n'),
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
      '@deepseek-ai/dsh-llm': join(COMPAT, 'dshLlm.ts'),
      '@deepseek-ai/dsh-credentials': join(COMPAT, 'dshCredentials.ts'),
      '@deepseek-ai/cordis': join(COMPAT, 'cordis.ts'),
      '@deepseek-ai/schemastery': join(COMPAT, 'schemastery.ts'),
      '@deepseek-ai/dsh-agent': join(COMPAT, 'dshAgent.ts'),
    },
    plugins: [{
      name: 'channel-pack-compat',
      setup(build) {
        build.onResolve({ filter: /^undici$/ }, args => {
          if (!args.importer.startsWith(VENDOR + sep)) return undefined
          return { path: join(COMPAT, 'undici.ts') }
        })
        build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/src\/image-pricing\.js$/ }, args => {
          if (!args.importer.startsWith(VENDOR + sep)) return undefined
          return { path: join(COMPAT, 'imagePricing.ts') }
        })
      },
    }],
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
  const mod = await import(pathToFileURL(outfile).href)
  return { BuddyAdapter: mod.BuddyAdapter, CODEBUDDY: mod.CODEBUDDY }
}

/** 构造：真实 CODEBUDDY product + fake 远端目录。 */
function makeAdapter(BuddyAdapter, CODEBUDDY, { remoteModels }) {
  return new BuddyAdapter({
    credentialRef: 'BUDDY_ACCESS_TOKEN',
    product: CODEBUDDY,
    resolveCredential: async () => ({ access_token: 'test-token', expires_at: String(Date.now() + 3_600_000) }),
    refresh: async () => {},
    fetchRemoteModels: async () => remoteModels,
  })
}

/**
 * 触发在线拉取（`isFreeModel` 内部 `await ensureRemoteModels()`，远端全量原样落库），
 * 再读 `listAllModels()`（RPC「显示列表」同源、非门控）。
 */
async function catalogOf(adapter) {
  await adapter.isFreeModel('probe')
  return adapter.listAllModels().map((m) => m.id)
}

test('远端全量原样上抛：远端新模型保留，静态独有模型不回填', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const remoteModels = [
    { id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 204_800, supportsImages: true },
    { id: 'step-5', name: 'Step-5', creditsRate: 'x0.33' },
    { id: 'hy4-flash', name: 'Hy4 flash', creditsRate: 'x0' },
  ]
  const adapter = makeAdapter(BuddyAdapter, CODEBUDDY, { remoteModels })
  const ids = await catalogOf(adapter)
  // 新模型（不在国内版静态表）必须保留：
  assert.ok(ids.includes('step-5'), '远端新模型 step-5 必须保留（旧白名单会丢弃它）')
  assert.ok(ids.includes('hy4-flash'), '远端限免变体 hy4-flash 必须保留（用户报障的缺失项）')
  // 静态表独有、远端没给的模型**不得**回填：
  assert.ok(!ids.includes('glm-5.3'), '远端成功时静态独有模型 glm-5.3 不应被回填')
  // 渠道目录恰等于远端全量（不多不少）：
  assert.equal(ids.length, remoteModels.length, '远端成功时目录数量应等于远端数量（无静态混入）')
})

test('重叠模型的能力字段以远端为准（远端全量原样，不取静态值）', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  // 远端下发的窗口值（204800）必须压过国内版静态表的 1_000_000。
  const adapter = makeAdapter(BuddyAdapter, CODEBUDDY, {
    remoteModels: [{ id: 'hy4-preview', name: 'Hy4 preview', contextWindow: 204_800, supportsImages: true }],
  })
  const resolved = await adapter.resolveModel('buddy', 'hy4-preview')
  assert.equal(resolved.context?.contextWindow, 204_800, '重叠模型上下文窗口必须以远端为准')
})

test('限免变体 hy4-flash（creditsRate x0）被识别为免费', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const adapter = makeAdapter(BuddyAdapter, CODEBUDDY, {
    remoteModels: [{ id: 'hy4-flash', name: 'Hy4 flash', creditsRate: 'x0' }],
  })
  // 在线目录把新模型保留后，isFreeModel 才能从 remoteMeta 读到 x0 → 免费。
  assert.equal(await adapter.isFreeModel('hy4-flash'), true, 'x0 倍率的新模型应判为免费')
})

test('远端拉取为空 → 回退静态兜底表（远端不可用时的降级形态）', async (t) => {
  const { BuddyAdapter, CODEBUDDY } = await loadHarness(t)
  const adapter = makeAdapter(BuddyAdapter, CODEBUDDY, { remoteModels: [] })
  const ids = await catalogOf(adapter)
  // 空结果不写 remoteModels（保持 undefined），listAllModels 走 staticFallbackModels。
  assert.ok(ids.includes('glm-5.3'), '远端不可用时应回退静态表')
  assert.ok(ids.includes('deepseek-v4.1-flash'), '静态表的既有模型仍在')
})
