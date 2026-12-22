/**
 * PhanthyCode 成功页取码脚本（注入到隔离登录窗口的官方页面里）。
 *
 * 官方授权成功页 `https://code.phanthy.com/oauth/code/success` 展示
 * `<pre>code#state</pre>`；回调 URL 也可能是 `?code=…&state=…` 或
 * `#code=…&state=…`。脚本只从页面里读这段原文，存到
 * `window.__MODEL_PORT_PHANTHY_CODE__`，由主进程轮询取走。
 *
 * 授权码只在主进程内出现，绝不进进度事件、日志或页面 DOM 之外的地方。
 *
 * 注意：这是注入到官方页面的字符串，不能含反引号或 `${`（模板字面量转义会破坏它）。
 */
export const PHANTHY_SUCCESS_CODE_SCRIPT = `(() => {
  if (window.__MODEL_PORT_PHANTHY_CODE_OBSERVER__) return
  window.__MODEL_PORT_PHANTHY_CODE_OBSERVER__ = true
  const publish = () => {
    if (window.__MODEL_PORT_PHANTHY_CODE__ !== undefined) return
    // 回调 URL 形态：?code=…&state=… 或 #code=…&state=…
    try {
      const url = new URL(window.location.href)
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      if (code && state) { window.__MODEL_PORT_PHANTHY_CODE__ = code + '#' + state; return }
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''))
      const hashCode = hashParams.get('code')
      const hashState = hashParams.get('state')
      if (hashCode && hashState) { window.__MODEL_PORT_PHANTHY_CODE__ = hashCode + '#' + hashState; return }
    } catch {}
    // 成功页 <pre>code#state</pre>：只认恰好一个 #、两边都非空的文本。
    const pre = document.querySelector('pre')
    if (pre !== null) {
      const text = (pre.textContent || '').trim()
      const parts = text.split('#')
      if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') {
        window.__MODEL_PORT_PHANTHY_CODE__ = text
      }
    }
  }
  const observer = new MutationObserver(publish)
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true })
  window.setInterval(publish, 300)
  publish()
})()`
