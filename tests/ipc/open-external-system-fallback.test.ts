/**
 * `app:openExternal` 必须同时支持桌面宿主（desktop）与本地无窗口 Electron 网关
 * （只有 system，没有 desktop）。此前只读 `getHost().desktop`，本地网关下
 * Nuwax 等登录链接恒返回 `{opened:false}`，用户点了“打开链接”却没反应。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const handlers = readFileSync('src/main/ipc/handlers.ts', 'utf8').replace(/\r\n/g, '\n')
const gatewayHost = readFileSync('src/main/runtime/electronGatewayHost.ts', 'utf8')
const host = readFileSync('src/main/runtime/host.ts', 'utf8')

test('openExternal 在只有 system 的本地电子网关上也走系统处理器', () => {
  const start = handlers.indexOf('IpcChannels.APP_OPEN_EXTERNAL')
  assert.ok(start >= 0)
  const block = handlers.slice(start, handlers.indexOf('registerMainHandler(', start + 1))
  assert.match(block, /const system = getHost\(\)\.system \?\? getHost\(\)\.desktop/, '必须兼容只有 system 的宿主')
  assert.match(block, /await system\.openWithSystemHandler\(url\)/)
  assert.match(block, /return \{ opened: true, url \}/)
  assert.match(block, /protocol !== 'http:' && protocol !== 'https:'/, '协议白名单不能丢')
  assert.doesNotMatch(block, /const desktop = getHost\(\)\.desktop\s*\n\s*if \(!desktop\)/, '不能再只认 desktop')
})

test('本地网关确实绑定 system，无头 Node 宿主两者都没有', () => {
  assert.match(gatewayHost, /const system: SystemCapabilities = \{[\s\S]*?openWithSystemHandler: \(target\) => shell\.openExternal\(target\)/)
  assert.match(gatewayHost, /system,/)
  const nodeHostStart = host.indexOf('export function createNodeHost')
  assert.ok(nodeHostStart >= 0)
  const nodeHost = host.slice(nodeHostStart, host.indexOf('\n}', nodeHostStart))
  assert.doesNotMatch(nodeHost, /\bsystem\s*:/, '无头 daemon 没有 system 能力')
  assert.doesNotMatch(nodeHost, /\bdesktop\s*:/, '无头 daemon 没有 desktop 能力')
})
