/**
 * 非上游模型目录必须在界面上显式提醒（2026-11-08 用户要求）。
 *
 * 背景：TRAE 官方已换模型接口，网关改读官方客户端缓存；这份清单**能用**，
 * 但不是上游现取。把它画得像正常刷新结果，用户就会按滞后的目录做选择。
 * 本用例锁死「页面渲染入口 + 两个语言包的文案」都在位。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

test('渠道页对 official-cache / static-fallback 渲染来源提醒', () => {
  const page = read('src/renderer/src/pages/Channels.tsx')
  assert.match(page, /modelSourceNoticeKey/, '缺少来源 → 文案键的映射')
  assert.match(page, /modelSourceBadgeKey/, '缺少卡片来源徽标')
  assert.match(page, /channels\.models\.source\.noticeCache/)
  assert.match(page, /channels\.models\.source\.noticeFallback/)
  assert.match(page, /channels\.models\.source\.badgeCache/)
  assert.match(page, /channels\.models\.source\.badgeFallback/)
  // 刷新成功的提示必须把来源一起说出来，不能只报数量。
  assert.match(page, /result\.source/)
  // 反重力目录拉取失败时，来源三态之外还要把具体原因带到面板/toast。
  assert.match(page, /modelSourceNoticeText/)
  assert.match(page, /result\.note/)
  assert.match(page, /setModelNotes/)
})

test('model.list 在强制刷新时绕过适配器 TTL，并把目录失败原因上抛', () => {
  const rpc = read('vendor/channel-pack/src/channel-pack-rpc.ts')
  const types = read('vendor/channel-pack/src/types.ts')
  const index = read('vendor/channel-pack/src/index.ts')
  const adapter = read('vendor/channel-pack/src/gemini-adapter.ts')
  assert.match(types, /interface RpcModelListRequest[\s\S]*?force\?: boolean/)
  assert.match(types, /interface RpcModelListResponse[\s\S]*?note\?: string/)
  assert.match(rpc, /refreshCatalog\?\(signal\?: AbortSignal, force\?: boolean\): Promise<void>/)
  assert.match(rpc, /req\.force === true && catalogRefresher\?\.refreshCatalog !== undefined/)
  assert.match(rpc, /catalogRefresher\.refreshCatalog\(undefined, true\)/)
  assert.match(rpc, /catalogFailure\?\(\): string \| undefined/)
  assert.match(index, /refreshCatalog\?\(signal\?: AbortSignal, force\?: boolean\): Promise<void>/)
  assert.match(adapter, /catalogFailure\(\): string \| undefined/)
  assert.match(adapter, /async refreshCatalog\(signal\?: AbortSignal, force = false\)/)
})

test('宿主手动刷新给 model.list 传 force，并把 note 一路带到界面结果', () => {
  const manager = read('src/main/providers/accountChannels/manager.ts')
  const catalog = read('src/main/providers/accountChannels/modelCatalog.ts')
  const shared = read('src/shared/channels.ts')
  assert.match(manager, /bridge\.rpc\('model\.list', \{ provider: id, force: true \}\)/)
  assert.match(manager, /noteByChannel/)
  assert.match(manager, /readModelListNote\(result\.value\)/)
  assert.match(catalog, /export function readModelListNote/)
  assert.match(shared, /interface ChannelRefreshResult[\s\S]*?note\?: string/)
  assert.match(shared, /interface ChannelModelsResult[\s\S]*?note\?: string/)
})

test('非上游目录的原因来自真实失败记录，成功刷新后必须清空', () => {
  const source = read('vendor/channel-pack/src/gemini-adapter.ts')
  assert.match(source, /catalogFailure\(\): string \| undefined \{\n    return this\.catalogFailureNote\n  \}/)
  assert.match(source, /this\.catalog = \{ at: Date\.now\(\), entries \}\n\s+this\.catalogFailureNote = undefined/)
  assert.match(source, /recordCatalogFailure\(/)
  // 回归（2026-12-16 线上 `catalogSource?.catalogFailure is not a function`）：
  // 私有字段与公开方法同名时，ES class fields 的实例字段会遮蔽原型方法，
  // 实例上读到的是 undefined —— 旧构建直接抛 TypeError，新构建也会静默丢原因。
  assert.doesNotMatch(source, /private catalogFailure\?: string/, '失败原因字段不得与 catalogFailure() 方法同名')
  assert.match(source, /private catalogFailureNote\?: string/)
})

test('两个语言包都带来源提醒的完整文案', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    const json = JSON.parse(read(`src/renderer/src/i18n/locales/${locale}.json`)) as {
      channels?: { models?: { source?: Record<string, string> } }
    }
    const source = json.channels?.models?.source
    assert.ok(source, `${locale} 缺少 channels.models.source`)
    for (const key of ['badgeCache', 'badgeFallback', 'noticeCache', 'noticeFallback', 'toastCache', 'toastFallback']) {
      assert.equal(typeof source[key], 'string', `${locale} 缺少 channels.models.source.${key}`)
      assert.ok(source[key].trim().length > 0)
    }
  }
})
