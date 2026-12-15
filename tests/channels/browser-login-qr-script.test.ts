/**
 * 豆包 / 小米浏览器登录二维码抓取脚本回归。
 *
 * 两份脚本分别服务 shell 控制台（`src/shell/main.ts`）与桌面宿主
 * （`src/main/runtime/electronHost.ts`），必须是同一份脚本；且要覆盖：
 * - 内联 SVG（豆包用 <svg> + rect，不是 canvas/img）；
 * - 同源 iframe（小米账号登录二维码在 account.xiaomi.com/pass/lp 的 iframe 里）；
 * - 相对地址按 iframe 文档 baseURI 解析；
 * - 隐藏窗口自动点击登录入口（to_login_button / 扫码登录 / qr-switch-wrap）；
 * - 防盗链图片经 fetch(credentials:'include') 转 data URL。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

const ROOT = process.cwd()

function extractScript(path: string, name: string): string {
  const source = readFileSync(join(ROOT, path), 'utf8')
  const marker = `const ${name} = \``
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `${path} 缺少 ${name}`)
  const bodyStart = start + marker.length
  const end = source.indexOf('})()`', bodyStart)
  assert.ok(end >= 0, `${name} 没有结束标记`)
  // 源码是模板字面量：把 \\ -> \ 还原成浏览器实际收到的脚本。
  return source.slice(bodyStart, end + 4).replace(/\\\\/g, '\\')
}

test('shell 与桌面宿主使用同一份二维码脚本，且脚本可被 JS 解析', () => {
  const shell = extractScript('src/shell/main.ts', 'BROWSER_LOGIN_QR_SCRIPT')
  const desktop = extractScript('src/main/runtime/electronHost.ts', 'QR_OBSERVER_SCRIPT')
  assert.equal(shell, desktop, '两份脚本必须逐字节一致')
  assert.doesNotMatch(shell, /`/, '模板字面量内不得再出现反引号')
  assert.doesNotMatch(shell, /\$\{/, '模板字面量内不得有 ${ 插值')
  new vm.Script(shell)
})

test('二维码脚本覆盖 SVG、同源 iframe、相对地址与自动点登录入口', () => {
  const script = extractScript('src/shell/main.ts', 'BROWSER_LOGIN_QR_SCRIPT')
  assert.match(script, /querySelectorAll\('svg'\)/, '豆包二维码是内联 SVG')
  assert.match(script, /contentDocument/, '小米二维码在同源 iframe 内')
  assert.match(script, /new URL\(src, root\.baseURI/, 'iframe 内相对地址按所在文档解析')
  assert.match(script, /to_login_button/, '豆包首页需自动点登录入口')
  assert.match(script, /qr-switch-wrap/, '小米密码页需自动切到扫码页')
  assert.match(script, /credentials: 'include'/, '防盗链二维码图要带着登录页 Cookie 取回')
})
