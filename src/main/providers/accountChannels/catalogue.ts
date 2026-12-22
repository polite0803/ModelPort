/**
 * The twenty account channels shipped by the vendored pack.
 *
 * This is metadata only: login flows, account pools, credit claims and model
 * catalogues all come from `vendor/channel-pack` at runtime. The ids here must
 * match the pack's provider ids exactly, because they double as the provider
 * record id and the model namespace (`<id>/<model>`).
 */
import type { ChannelDefinition } from '../../../shared/channels'

export const ACCOUNT_CHANNELS: readonly ChannelDefinition[] = [
  {
    id: 'lobsterai',
    upstreamIdentity: { declared: 'User-Agent: LobsterAI/<动态版本> · X-LobsterAI-Client-Version: 官方最新版本 · keyfrom=official（对齐开源官方客户端）', risk: 'high' },
    name: 'LobsterAI (有道)',
    vendor: '有道',
    loginKind: 'browser',
    dailyCheckin: true,
    growthTasks: false,
    description: '网页登录后领取每日积分，走有道龙虾的免费模型额度。',
  },
{
    id: 'qoder',
    upstreamIdentity: { declared: 'User-Agent: qoder（动态版本）· COSY 签名（WASM 1.1.49）· 领取时调用官方 runtime-info.exe', risk: 'high' },
    name: 'Qoder',
    vendor: 'Qoder',
    loginKind: 'device-code',
    dailyCheckin: true,
    growthTasks: false,
    description: '设备码登录，账号池按顺序分担请求并共享每日积分。',
},
{
    id: 'qodercn',
    upstreamIdentity: { declared: 'User-Agent: qoder（动态版本）· COSY 签名（WASM 1.1.49）· 领取时调用官方 runtime-info.exe', risk: 'high' },
    name: 'Qoder (中国版)',
    vendor: '阿里',
    loginKind: 'device-code',
    dailyCheckin: true,
    growthTasks: false,
    description: '中国版 Qoder，与海外版同协议、不同产品线。',
},
  {
    id: 'trae',
    upstreamIdentity: { declared: 'User-Agent: Trae/<appVersion> · X-Ide-Version: <appVersion> · X-Ide-Version-Code: <构建日期 YYYYMMDD> · 设备头按宿主实取', risk: 'high' },
    name: 'TRAE (字节)',
    vendor: '字节跳动',
    loginKind: 'browser',
    dailyCheckin: true,
    growthTasks: false,
    description: '浏览器登录 TRAE，用签到积分驱动其内置模型。',
  },
  {
    id: 'cline',
    upstreamIdentity: { declared: 'X-CLIENT-TYPE: cline-sdk（官方 SDK 头）· WorkOS 设备码 OAuth', risk: 'low' },
    name: 'Cline',
    vendor: 'Cline',
    loginKind: 'device-code',
    // 上游没有签到端点（整个 sidecar 扫不到 checkin/campaign），只有订阅额度窗口。
    dailyCheckin: false,
    growthTasks: false,
    description: '设备码授权 Cline，按订阅额度（不是余额）计费；后端没有签到接口。',
    // 上游 Vercel AI Gateway 硬限 tools ≤ 128，超限 400（以流内错误帧浮现，
    // 换家循环拦不到，用户报障 2026-10-30）——auto 选候选时前置跳过。
    maxTools: 128,
  },
  {
    id: 'loomy',
    upstreamIdentity: { declared: '仅 Authorization + token（不发 User-Agent，也没有官方签名）', risk: 'medium' },

    // 前缀缓存：适配器不发 prompt_cache_key，但上游隐式缓存实测有效
    // （GLM-5.3-Flash 2026-11-15/16 两天 98.9% / 98.4% 命中，来自 usage 上报）。
    promptCache: { mode: 'implicit-prefix' },
    name: '讯飞',
    vendor: '科大讯飞',
    loginKind: 'browser',
    dailyCheckin: true,
    growthTasks: false,
    description: '网页登录 Loomy；积分读工作区的永久积分与今日赠送额度两池（今日额度需在「一键领取」里签到）。',
  },
  {
    id: 'raccoon',
    upstreamIdentity: { declared: 'X-Client-Platform: desktop-windows · X-Org-Code（无 User-Agent）', risk: 'medium' },
    name: 'Raccoon (商汤)',
    vendor: '商汤',
    loginKind: 'browser',
    // 每日 300 积分由服务端按日自动发放，没有「领取」这个动作。
    dailyCheckin: false,
    growthTasks: false,
    description: '浏览器登录 Raccoon，多个模型共用一份免费额度；每日积分由服务端自动发放，没有签到接口。',
  },
  {
    id: 'minimax',
    upstreamIdentity: { declared: '仅 Authorization 头（不发客户端身份）· 官方设备码 OAuth', risk: 'low' },
    name: 'MiniMax Code',
    vendor: 'MiniMax',
    loginKind: 'device-code',
    dailyCheckin: true,
    growthTasks: false,
    description: 'OAuth 设备码授权，支持每日签到领取。',
  },
{
    id: 'zcode',
    upstreamIdentity: { declared: 'User-Agent: ZCode（动态版本）· X-ZCode-App-Version · 内置官方身份块', risk: 'high' },

    // 显式断点缓存：适配器在最后一个 tool 与 system 块上打 cache_control
    // （vendor/channel-pack zcode-adapter withToolCacheBreakpoint）。
    promptCache: { mode: 'explicit-breakpoints' },
    name: 'ZCode (智谱)',
    vendor: '智谱',
    loginKind: 'browser',
    dailyCheckin: true,
    growthTasks: false,
    description: '浏览器登录 ZCode，按免费套餐余额扣费。',
},
  {
    id: 'gemini',
    upstreamIdentity: { declared: 'antigravity/hub/<官方最新版本>（官方 update 站现取）', risk: 'high' },
    // 上游已把个人版迁到 Antigravity 套件，本渠道复刻的就是它的客户端身份与后端；
    // 卡片名跟着用户实际使用的产品走。id 仍是 `gemini`（账号、凭据与模型命名空间
    // 的主键），改名只动显示层。
    name: '反重力 (Antigravity)',
    vendor: 'Google',
    loginKind: 'oauth',
    // 免费线是配额窗口（5 小时 / 周），既没有积分也没有签到。
    dailyCheckin: false,
    growthTasks: false,
    description:
      '本地回调 OAuth 授权 Google 账号，以 Antigravity 客户端身份走 Cloud Code Assist 后端；'
      + '模型表按账号从上游准入表现取（免费档与 Pro/Ultra 可见集不同），按配额窗口计量，后端没有签到接口。',
  },
  {
    id: 'buddy',
    upstreamIdentity: { declared: 'User-Agent: WorkBuddy/<version> WorkBuddy/<version> CLI/<cliVersion>（官方桌面端托管形态，三段）· X-IDE-Type: WorkBuddy · X-Product: SaaS（部署类型）· X-Agent-Type: main · X-IDE-Version: <version> · 版本线与国际版分开取（copilot.tencent.com 源）', risk: 'high' },

    // 前缀缓存：适配器每个请求体带 prompt_cache_key（vendor/channel-pack buddy-adapter）。
    promptCache: { mode: 'implicit-prefix' },
    name: 'WorkBuddy (国内版)',
    vendor: '腾讯',
    loginKind: 'browser',
    dailyCheckin: true,
    growthTasks: true,
    description: 'WorkBuddy 国内版（原 CodeBuddy）：浏览器授权，支持每日签到领取免费积分（国际版是同族产品的另一区域发行，计奖方式不同）。',
  },
  {
    id: 'workbuddy',
    upstreamIdentity: { declared: 'User-Agent: WorkBuddy AI/<version> WorkBuddy AI/<version> CLI/<cliVersion>（官方桌面端托管形态，三段）· X-IDE-Type: WorkBuddy · X-Product: SaaS（部署类型）· X-Agent-Type: main · X-IDE-Version: <version> · 版本线取 www.workbuddy.ai（与国际版安装目录一致）', risk: 'high' },

    // 前缀缓存：与 buddy 共用同一适配器，每个请求体带 prompt_cache_key。
    promptCache: { mode: 'implicit-prefix' },
    name: 'WorkBuddy (国际版)',
    vendor: '腾讯',
    loginKind: 'browser',
    // 国际版没有「手动签到」：其积分是「限时每日活跃奖励」——Free 30/天、Pro 50/天，
    // 系统自动发放（当天在官方 WorkBuddy / CodeBuddy 客户端发起过至少一次有效对话或
    // 任务，网页端不计入；次日到账，每账号每天最多一次）。没有可点击的领取动作，
    // 因此不渲染领取按钮；机制写在下方描述里。
    dailyCheckin: false,
    growthTasks: false,
    description: '浏览器授权 WorkBuddy 国际版账号，共享一份每日额度。积分是「限时每日活跃奖励」：Free 30/天、Pro 50/天，系统自动发放——当天在官方 WorkBuddy / CodeBuddy 客户端发起至少一次有效对话或任务（网页端不计入），次日自动到账，每账号每天最多一次；没有手动签到动作。',
  },
  {
    id: 'opencode',
    upstreamIdentity: { declared: 'User-Agent: opencode/latest/<version>/cli · 仿官方 project id / session id 形状', risk: 'medium' },
    name: 'OpenCode',
    vendor: 'OpenCode',
    // 这一家不跳浏览器：要么加一条匿名槽（免费车道，无需凭据），要么粘贴 API key。
    loginKind: 'api-key',
    credentialAdd: { withKey: 'opencode.addAccount', anonymous: 'opencode.addAnonymous' },
    // 纯 API key 表单渠道：key 是无形状语义的普通密钥，一行一个可批量粘贴导入
    // （重复 key 由 `opencode.addAccount` 幂等回 `existed`）。cookie / 设备码语义的
    // 表单渠道（mimo / doubao）不声明这一位 —— 整段 cookie 不能按行拆。
    batchKeyImport: true,
    // 匿名额度按出口 IP 计：一条槽一条出口才是扩容手段（同 IP 的多槽共享一份额度）。
    proxyEdit: { set: 'opencode.setProxy', test: 'opencode.testProxy' },
    // Zen 后端既没有签到端点、也没有余额查询端点（实测 15 个候选路径全 404）：
    // 免费车道按出口 IP 限流，额度只能在官网控制台看。
    dailyCheckin: false,
    growthTasks: false,
    description:
      'OpenCode 免费车道：匿名槽无需凭据即可用，按出口 IP 限流；粘贴 API key 可解锁收费模型。没有每日签到接口。',
  },
  {
    id: 'codearts',
    upstreamIdentity: {
      declared: '华为 IAM OAuth（DPoP ES256）· SDK-HMAC-SHA256 签名 · 码道 IDE 的 AK/SK 临时凭据 · 不发送自定义 UA · 排队重投 10s→30s 退避 · Chat-Id 每请求唯一/Session-Id 按账号派生',
      risk: 'high',
    },

    // 前缀缓存：适配器请求体带 prompt_cache_key（按账号派生的 Session-Id，
    // vendor/channel-pack llm-adapter CodeArtsAdapter）。
    promptCache: { mode: 'implicit-prefix' },
    name: 'CodeArts 码道 (华为云)',
    vendor: '华为云',
    loginKind: 'oauth',
    dailyCheckin: true,
    growthTasks: false,
    description: '华为云码道（CodeArts）OAuth 登录，用临时 AK/SK 签名调用；支持每日签到领积分。',
  },
  {
    id: 'nuwax',
    upstreamIdentity: { declared: 'Authorization: Bearer <token> · X-Client-Type: nuwax-desktop（桌面端注入）', risk: 'medium' },
    name: 'Nuwax',
    vendor: 'Nuwax',
    // 本地承载页两张表单（手机号 → 短信验证码），与 Loomy/Raccoon 同型。
    loginKind: 'browser',
    // 「每日登录赠送积分」由服务端在登录时自动计入活动积分（官方「我的订阅」页
    // 只展示 daily-gift-tip 提示，无领取按钮、全 bundle 无 claim/sign 端点）。
    // 与 WorkBuddy 国际版的「限时每日活跃奖励」同型：没有可点击的领取动作。
    dailyCheckin: false,
    growthTasks: false,
    description: '本地承载页短信验证码登录 Nuwax（手机号 → 验证码），账号池按顺序分担请求；每日登录赠送积分由服务端在登录时自动发放（活动积分），没有手动签到接口。',
  },
  {
    id: 'mimo',
    upstreamIdentity: { declared: 'User-Agent: MiClaw/1.0 · Cookie: passToken/cUserId/userId + 短期 serviceToken（跟随 /api/user/xiaomi/me 重定向铸造）', risk: 'high' },
    name: 'MiMo (小米)',
    vendor: '小米',
    // 支持网页登录自动抓取 Cookie；同时保留表单兜底（高级凭据 JSON），
    // 与豆包同属「表单型」入口，二者都在页面里额外显示网页登录按钮。
    loginKind: 'api-key',
    credentialAdd: { withKey: 'mimo.addAccount' },
    dailyCheckin: false,
    growthTasks: false,
    description: '小米 MiMo：使用官方客户端登录态中的 passToken/cUserId/userId 请求 OpenAI 兼容接口；按积分计费，账号会话可读 Token Plan 的剩余积分数（creditRemaining），百分比只作辅助展示；短期 serviceToken 在进程内铸造，没有签到端点。',
  },
  {
    id: 'doubao',
    upstreamIdentity: { declared: 'User-Agent: 豆包桌面端 3.45.7 · Cookie: sessionid/ttwid/s_v_web_id/msToken · 动态 webid/query 指纹', risk: 'high' },
    name: '豆包工作',
    vendor: '字节跳动',
    loginKind: 'api-key',
    credentialAdd: { withKey: 'doubao.addAccount' },
    // 协议层虽然有 campaign 解析，但当前没有可幂等的「领取状态 + 领取动作」闭环：
    // 目录能力与 RPC 分支必须一致，故先如实标 false、RPC 给可读拒绝。
    dailyCheckin: false,
    growthTasks: false,
    description: '粘贴豆包网页登录 cookie（必须含 sessionid），走 /chat/completion 官方 SSE；多轮靠服务端 conversation_id，网关不写历史标签，工具调用不支持。',
  },
  {
    id: 'qwenwork',
    upstreamIdentity: { declared: 'Cosy-Version: 1.1.x · 设备码 OAuth（PKCE S256）· COSY 签名（machineId/uid/token）', risk: 'high' },
    name: '千问办公',
    vendor: '阿里',
    loginKind: 'device-code',
    dailyCheckin: false,
    growthTasks: false,
    description: '设备码登录千问办公，网关按官方 Cosy 协议签名转发；按积分计费（生成内容、处理文档、制作 PPT 等），有免费积分可领取；余额读账户额度的剩余积分（每日/月度等明细分档）；模型目录 5 分钟缓存。',
  },
  {
    id: 'comate',
    upstreamIdentity: {
      declared: 'User-Agent: zulucli/2.0.0（官方 Comate CLI 协议复刻）· X-Source: COMATE · login-name 携带 License · autowork agent 协议 · agent 工具由桥接层翻译成客户端 tools（网关不执行 shell/文件）',
      risk: 'high',
    },
    name: '文心快码 (百度)',
    vendor: '百度',
    loginKind: 'browser',
    // 额度由服务端按套餐/小时配额发放，没有签到端点。
    dailyCheckin: false,
    growthTasks: false,
    description: '浏览器授权 Comate 账号，使用 Auto-Free 免费额度（主动查上游 autoModelCheck 与官方 daily_cost，读官方 TUI 同款人民币额度：已用/本月上限/剩余，单位元不折算成积分）；agent 的工具调用会翻译成 Codex/Claude Code/Cline 类客户端的工具，在客户端工作区执行；网关不执行 shell/文件操作。',
    // 工具由客户端执行：网关只做工具名/参数映射与结果回传。
    capabilities: { tools: true },
  },
  {
    id: 'phanthy',
    upstreamIdentity: {
      declared: 'Authorization: Bearer <OAuth access_token> · X-Phanthy-Product: phanthy_code · X-Phanthy-Client-Source: cli · 不发送 x-api-key · 官方 CLI phanthy-code-cli 的 PKCE S256 授权码流',
      risk: 'medium',
    },
    name: 'PhanthyCode Token Plan',
    vendor: 'Phanthy',
    loginKind: 'browser',
    // 每日开工 300 积分由已认证桌面端自动检查，没有面向 API 的手动签到端点；
    // 套餐剩余积分可读 `GET /api/oauth/usage` 的 `current_plan.remaining_credits`。
    dailyCheckin: false,
    growthTasks: false,
    description: '浏览器 PKCE 登录后用 OAuth access_token 调用官方 Messages / Chat Completions 线，refresh_token 静默续期；Phai-A1 限时免费，其余模型按积分倍率计费。套餐为积分制（体验版每月 3,000 积分），剩余积分由官方用量接口给出；每日开工 300 积分仅由已认证桌面端自动领取，没有手动签到接口。',
  },
]

const CHANNEL_IDS = new Set(ACCOUNT_CHANNELS.map(channel => channel.id))

export function isAccountChannelId(id: string): boolean {
  return CHANNEL_IDS.has(id)
}

export function getChannelDefinition(id: string): ChannelDefinition | undefined {
  return ACCOUNT_CHANNELS.find(channel => channel.id === id)
}

/** Provider-record id for a channel. Same as the pack provider id on purpose. */
export function channelProviderId(id: string): string {
  return id
}

/** Display name for a model exposed by a channel (`<channel>/<model>`). */
export function channelModelName(channelId: string, modelId: string): string {
  return `${channelId}/${modelId}`
}
