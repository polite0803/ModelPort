/**
 * Nuwax 短信验证码本地登录页（宿主侧承载弹窗页）。
 *
 * ## 为什么需要本地页面
 *
 * 官方登录是两步：先 `POST /api/user/code/send` 发短信，再
 * `POST /api/user/codeLogin` 用验证码换 token。官方桌面端把这套流程放在
 * 自己的 Electron 窗口里；本插件是宿主侧 Node 进程，故起本地服务器承载
 * 同型表单：
 *
 * ```
 * 本地服务器（127.0.0.1:随机端口）
 *   GET  /nuwax/login        → 弹窗页：手机号 → 验证码两步表单
 *   POST /nuwax/sms/send     → 发短信验证码
 *   POST /nuwax/sms/verify   → 提交验证码完成登录，凭据只在宿主侧持久化
 * ```
 *
 * ## 职责边界（安全约束）
 *
 * - 宿主侧持有 token 与凭据；页面侧只收手机号/验证码，**看不到 token**
 * - 绑 `127.0.0.1` 随机端口，不对外暴露
 * - 结果落定（成功/失败/超时/关闭）即关服务器，避免悬挂
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { NUWAX } from './nuwax-product.js'
import { loginNuwaxWithSmsCode, sendNuwaxSmsCode, type NuwaxLoginResult } from './nuwax-sms.js'

/** 本地登录页路径。 */
export const NUWAX_LOGIN_PAGE_PATHS = {
  login: '/nuwax/login',
  smsSend: '/nuwax/sms/send',
  smsVerify: '/nuwax/sms/verify',
  captchaConfig: '/nuwax/captcha-config',
} as const

/** 一次登录流程的句柄。 */
export interface StartedNuwaxLoginFlow {
  /** 弹窗地址（本地服务器）。 */
  loginUrl: string
  /** 登录结果（token + 过期日期）。 */
  result: Promise<NuwaxLoginResult>
  /** 主动关闭本地服务器。 */
  close: () => Promise<void>
}

/** 启动选项。 */
export interface NuwaxLoginFlowOptions {
  apiBase?: string
  fetcher?: typeof fetch
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000

/** 启动一次短信登录流程。 */
export async function startNuwaxLoginFlow(
  options: NuwaxLoginFlowOptions = {},
): Promise<StartedNuwaxLoginFlow> {
  const apiBase = options.apiBase ?? NUWAX.apiBase
  const fetcher = options.fetcher ?? fetch
  let resolveResult!: (value: NuwaxLoginResult) => void
  let rejectResult!: (error: unknown) => void
  const result = new Promise<NuwaxLoginResult>((resolve, reject) => {
    resolveResult = resolve
    rejectResult = reject
  })
  result.catch(() => {})

  let settled = false
  const settleOk = (value: NuwaxLoginResult): void => {
    if (settled) return
    settled = true
    resolveResult(value)
  }
  const settleErr = (error: unknown): void => {
    if (settled) return
    settled = true
    rejectResult(error)
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response, { apiBase, fetcher, settleOk }).catch((error: unknown) => {
      try {
        response
          .writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end(`内部错误：${error instanceof Error ? error.message : String(error)}`)
      } catch {
        // 响应可能已发出，忽略
      }
    })
  })

  const port = await listenOnRandomPort(server)
  const loginUrl = `http://127.0.0.1:${port}${NUWAX_LOGIN_PAGE_PATHS.login}`

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    settleErr(new Error('nuwax: 登录流程已关闭'))
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timer = setTimeout(() => {
    settleErr(new Error(`nuwax: 登录超时（${Math.round(timeoutMs / 1000)} 秒内未完成）`))
  }, timeoutMs)
  timer.unref?.()

  void result.catch(() => {}).finally(() => {
    clearTimeout(timer)
    if (!closed) {
      closed = true
      void new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  return { loginUrl, result, close }
}

interface HandleDeps {
  apiBase: string
  fetcher: typeof fetch
  settleOk: (value: NuwaxLoginResult) => void
}

/**
 * 读取官方公开租户配置里的验证码 scene/prefix。
 *
 * 2026-12-15 起 `code/send` 强校验阿里云无痕验证码：不带 `captchaVerifyParam`
 * 一律 `code:0001 校验参数异常`。scene 与 prefix 是租户级公开配置
 * （`GET /api/tenant/config` 匿名可读），在服务端读取并只把这两个字段交给本地页，
 * 不硬编码、不把整份租户配置（含密钥字段）暴露出去。
 */
async function readCaptchaConfig(deps: HandleDeps): Promise<{ sceneId: string; prefix: string } | undefined> {
  try {
    const resp = await deps.fetcher(`${deps.apiBase}/api/tenant/config`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!resp.ok) return undefined
    const payload = await resp.json() as {
      code?: string | number
      data?: { openCaptcha?: number; captchaSceneId?: string; captchaPrefix?: string }
    }
    if (String(payload.code) !== '0000' && payload.code !== 0 && payload.code !== '0') return undefined
    const data = payload.data
    if (data?.openCaptcha !== 1) return undefined
    if (typeof data.captchaSceneId !== 'string' || data.captchaSceneId.length === 0) return undefined
    if (typeof data.captchaPrefix !== 'string' || data.captchaPrefix.length === 0) return undefined
    return { sceneId: data.captchaSceneId, prefix: data.captchaPrefix }
  } catch {
    return undefined
  }
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  deps: HandleDeps,
): Promise<void> {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${request.socket.localPort ?? 0}`)
  if (request.method === 'GET' && url.pathname === NUWAX_LOGIN_PAGE_PATHS.login) {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(renderNuwaxLoginPage())
    return
  }
  if (request.method === 'GET' && url.pathname === NUWAX_LOGIN_PAGE_PATHS.captchaConfig) {
    const config = await readCaptchaConfig(deps)
    jsonOk(response, { enabled: config !== undefined, ...config })
    return
  }
  if (request.method === 'POST' && url.pathname === NUWAX_LOGIN_PAGE_PATHS.smsSend) {
    const body = await readJsonBody(request)
    const phone = String(body.phone ?? '').trim()
    if (phone.length === 0) {
      jsonError(response, 400, '请填写手机号')
      return
    }
    try {
      await sendNuwaxSmsCode(phone, deps.fetcher, deps.apiBase,
        typeof body.captchaVerifyParam === 'string' ? body.captchaVerifyParam : undefined)
      jsonOk(response, { ok: true })
    } catch (error) {
      jsonError(response, 400, error instanceof Error ? error.message : String(error))
    }
    return
  }
  if (request.method === 'POST' && url.pathname === NUWAX_LOGIN_PAGE_PATHS.smsVerify) {
    const body = await readJsonBody(request)
    const phone = String(body.phone ?? '').trim()
    const code = String(body.code ?? '').trim()
    if (phone.length === 0 || code.length === 0) {
      jsonError(response, 400, '请填写手机号和验证码')
      return
    }
    try {
      const login = await loginNuwaxWithSmsCode(phone, code, deps.fetcher, deps.apiBase)
      jsonOk(response, { ok: true })
      deps.settleOk(login)
    } catch (error) {
      jsonError(response, 400, error instanceof Error ? error.message : String(error))
    }
    return
  }
  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found')
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.length === 0) return {}
  const parsed = JSON.parse(raw) as unknown
  return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
}

function jsonOk(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value))
}

function jsonError(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(JSON.stringify({ ok: false, error: message }))
}

function listenOnRandomPort(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      const address = server.address()
      if (address !== null && typeof address === 'object') resolve(address.port)
      else reject(new Error('nuwax: 无法获取本地端口'))
    })
  })
}

/** 渲染两步短信登录页（纯静态 HTML + 原生 JS，无外部依赖/CDN）。 */
export function renderNuwaxLoginPage(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 Nuwax</title>
<style>
  :root { color-scheme: dark; font-family: system-ui,-apple-system,"Segoe UI",sans-serif; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#111318; color:#e8e8ea; }
  .card { width:360px; padding:28px; background:#1c1f26; border-radius:14px;
          box-shadow:0 12px 40px rgba(0,0,0,.45); }
  h1 { margin:0 0 6px; font-size:20px; }
  p.hint { margin:0 0 20px; color:#9aa0aa; font-size:13px; }
  label { display:block; margin:14px 0 6px; font-size:13px; color:#b9bec8; }
  input { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px;
          border:1px solid #343945; background:#14161b; color:#e8e8ea; font-size:14px; }
  .row { display:flex; gap:8px; }
  .row input { flex:1; }
  button { width:100%; margin-top:20px; padding:11px; border:0; border-radius:8px;
           background:#4f7cff; color:#fff; font-size:14px; cursor:pointer; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  #send { width:auto; margin-top:0; padding:10px 12px; white-space:nowrap; background:#2f3542; }
  #captcha { min-height:8px; }
  .msg { min-height:18px; margin-top:12px; font-size:13px; color:#ff7a7a; }
  .msg.ok { color:#5ad18a; }
</style></head>
<body><div class="card">
  <h1>登录 Nuwax</h1>
  <p class="hint">短信验证码登录，凭据仅保存在本机 ModelPort</p>
  <label for="phone">手机号</label>
  <input id="phone" inputmode="tel" placeholder="请输入手机号" autocomplete="tel">
  <label for="code">验证码</label>
  <div class="row"><input id="code" inputmode="numeric" placeholder="6 位验证码" autocomplete="one-time-code">
    <button id="send" type="button">发送验证码</button></div>
  <div id="captcha"></div>
  <button id="submit" type="button">登录</button>
  <div class="msg" id="msg"></div>
</div>
<script src="https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"></script>
<script>
  var phoneEl=document.getElementById('phone'), codeEl=document.getElementById('code');
  var sendEl=document.getElementById('send'), submitEl=document.getElementById('submit');
  var msgEl=document.getElementById('msg');
  var captchaToken='', captchaReady=false, captchaEl=document.getElementById('captcha');
  function say(text,ok){ msgEl.textContent=text||''; msgEl.className='msg'+(ok?' ok':''); }
  async function post(path,body){
    var res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    var data=await res.json().catch(function(){return {}});
    if(!res.ok||data.ok===false) throw new Error(data.error||('请求失败 '+res.status));
    return data;
  }
  function runCaptcha(){
    return new Promise(function(resolve,reject){
      if(!captchaReady){ reject(new Error('验证码组件未就绪，请稍后重试')); return; }
      captchaToken='';
      try{
        window.initAliyunCaptcha({
          SceneId:window.__nuwaxCaptcha.sceneId, prefix:window.__nuwaxCaptcha.prefix,
          region:'cn', mode:'popup', captchaStyle:'popup',
          element:'#captcha',
          verifyType:'3.0',
          success:function(token){ captchaToken=token||''; resolve(captchaToken); },
          error:function(){ reject(new Error('验证码验证失败，请重试')); }
        });
      }catch(e){ reject(e); }
    });
  }
  (async function initCaptcha(){
    try{
      var res=await fetch('${NUWAX_LOGIN_PAGE_PATHS.captchaConfig}');
      var cfg=await res.json();
      if(!cfg.enabled){ say('上游未启用验证码，仍可尝试发送'); return; }
      window.__nuwaxCaptcha=cfg;
      await new Promise(function(resolve,reject){
        var waited=0;
        (function poll(){
          if(typeof window.initAliyunCaptcha==='function'){ resolve(); return; }
          if(waited>10000){ reject(new Error('验证码组件加载超时')); return; }
          waited+=200; setTimeout(poll,200);
        })();
      });
      captchaReady=true;
    }catch(e){ say(e.message||String(e)); }
  })();
  sendEl.addEventListener('click',async function(){
    var phone=phoneEl.value.trim(); if(!phone){say('请填写手机号');return;}
    sendEl.disabled=true; say('正在发送…',true);
    try{
      if(window.__nuwaxCaptcha&&window.__nuwaxCaptcha.enabled){
        if(!captchaToken) await runCaptcha();
        if(!captchaToken) throw new Error('验证码未完成');
      }
      await post('${NUWAX_LOGIN_PAGE_PATHS.smsSend}',{phone:phone,captchaVerifyParam:captchaToken||undefined});
      captchaToken=''; say('验证码已发送',true);
    }
    catch(e){ say(e.message||String(e)); captchaToken=''; } finally{ sendEl.disabled=false; }
  });
  submitEl.addEventListener('click',async function(){
    var phone=phoneEl.value.trim(), code=codeEl.value.trim();
    if(!phone||!code){say('请填写手机号和验证码');return;}
    submitEl.disabled=true; say('正在登录…',true);
    try{ await post('${NUWAX_LOGIN_PAGE_PATHS.smsVerify}',{phone:phone,code:code});
         say('登录成功，窗口即将关闭',true); setTimeout(function(){window.close();},1200); }
    catch(e){ say(e.message||String(e)); submitEl.disabled=false; }
  });
</script></body></html>`
}
