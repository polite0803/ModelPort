export const IpcChannels = {
  PROXY_START: 'proxy:start',
  PROXY_STOP: 'proxy:stop',
  PROXY_GET_STATUS: 'proxy:getStatus',
  PROXY_STATUS_CHANGED: 'proxy:statusChanged',
  PROXY_GET_STATISTICS: 'proxy:getStatistics',
  PROXY_RESET_STATISTICS: 'proxy:resetStatistics',

  // Extra TLS listener (Claude Desktop's gateway refuses plain HTTP). Status is
  // read-only; installing the generated certificate into the OS trust store is
  // always a user click, never a silent startup action. `uninstall-trust` is the
  // inverse and is equally click-only - it removes the cert, not the file.
  TLS_STATUS: 'tls:status',
  TLS_INSTALL_TRUST: 'tls:install-trust',
  TLS_UNINSTALL_TRUST: 'tls:uninstall-trust',

  CONFIG_GET: 'config:get',
  CONFIG_UPDATE: 'config:update',
  CONFIG_CHANGED: 'config:changed',

  // 多路由 CRUD（R2）。返回 `{ok:true,…} | {ok:false,error:{code,message}}`，
  // 与 channels:* 系列同风格：错误必须原样到达 UI，不许在 IPC 层变成 undefined。
  // `config:update` 依旧能整表写 routes，但那条通道不做名字校验。
  ROUTES_LIST: 'routes:list',
  ROUTES_CREATE: 'routes:create',
  ROUTES_UPDATE: 'routes:update',
  ROUTES_DELETE: 'routes:delete',
  // 候选池预览：按路由配置跑一遍采集/策略/手动增删，返回逐模型状态与筛除原因。
  // 只读，不写任何状态（不扣冷却、不请求上游）。
  ROUTES_PREVIEW: 'routes:preview',
  // 逐路由的候选模型数（一次采集折全表，比逐条 preview 便宜一个量级）。只读。
  ROUTES_POOL_SIZES: 'routes:pool-sizes',
  // 模型可用性快照：渠道限流镜像（与选路同源）+ 聚合额度活标记，折叠成
  // `<providerId>/<modelId> -> { reason, until }`。模型页徽章读这一份——
  // 「使用前」就知道哪个模型此刻派不出去、什么时候回来。只读内存表，无上游请求。
  AVAILABILITY_BLOCKS: 'availability:blocks',
  /** 视觉读图两段式的读图器候选链（只读，供设置页下拉）。 */
  VISION_RELAY_READERS: 'visionRelay:readers',
  // 快捷切换模型（架构 A）：菜单快照、切换/点名、恢复自动排序。
  //
  // 分三条而不是一条 `routes:pin(...args)`：菜单是只读轮询面，切换是写操作，
  // 撤销是另一件事（还要连带清掉持久 `preferredModel`）。合成一条会让管理面的
  // 限流桶把「打开托盘」和「点了切换」算成同一个调用。
  ROUTES_MENU: 'routes:menu',
  ROUTES_SWITCH: 'routes:switch',
  ROUTES_UNPIN: 'routes:unpin',
  // 星级推荐（1–5，0 清除）：写路由配置的 `modelRatings`，纯标注不改选路。
  // 独立一条而不并入 switch：评分不是切换，限流桶与日志要分得开。
  ROUTES_RATE: 'routes:rate',
  // 手动排除/加回一个模型：写路由配置的 `excludeModels`。与 switch（固定）和
  // rate（星级）分开——三者是三种不同的写入，混用会让「点了之后到底改了什么」说不清。
  ROUTES_EXCLUDE: 'routes:exclude',
  // 主进程 → 界面：候选池的**结构**变了（供应商/账号/模型启停增删、能力标注、路由
  // 结构编辑）。路由页与托盘据此重取菜单。刻意不复用 config:changed —— 星级推荐也写
  // config，但它不改池成员，混在一起会让每次评分都触发整池重读（实测全池扫描 p50 4.7s）。
  ROUTES_POOL_CHANGED: 'routes:pool-changed',

  // Anthropic 客户端（Claude Desktop / Claude Code）的可发现名：一条只读预览、一条落库。
  // 分两条是因为客户端那一侧的白名单会筛名字，用户必须先看一眼「会新增哪几条」再写。
  ANTHROPIC_DISCOVERY_PLAN: 'anthropic:discovery-plan',
  ANTHROPIC_DISCOVERY_APPLY: 'anthropic:discovery-apply',

  STORE_GET: 'store:get',
  STORE_SET: 'store:set',
  STORE_DELETE: 'store:delete',
  STORE_CLEAR_ALL: 'store:clearAll',
  STORE_INIT_ERROR: 'store:initError',
  STORE_RETRY_INIT: 'store:retryInit',

  // 完整备份（全部数据与配置）。与 `providers:export`（单个自定义供应商）以及渲染层
  // localStorage 的「界面偏好导出」是三件事：这条通道搬的是 providers / accounts（含
  // 解密后的凭据）/ config / 路由 / 模型标注 / 渠道登录态。
  // `backup:pick` 把文件读进主进程并返回一次性 token，`backup:apply` 只认 token ——
  // 渲染层没有构造一份「备份」直接改账号表的能力。
  BACKUP_EXPORT: 'backup:export',
  BACKUP_PICK: 'backup:pick',
  BACKUP_UNLOCK: 'backup:unlock',
  BACKUP_APPLY: 'backup:apply',
  BACKUP_CANCEL: 'backup:cancel',
  BACKUP_RESTART: 'backup:restart',

  PROVIDERS_GET_ALL: 'providers:getAll',
  PROVIDERS_GET_BUILTIN: 'providers:getBuiltin',
  PROVIDERS_ADD: 'providers:add',
  PROVIDERS_UPDATE: 'providers:update',
  PROVIDERS_DELETE: 'providers:delete',
  PROVIDERS_CHECK_STATUS: 'providers:checkStatus',
  PROVIDERS_CHECK_ALL_STATUS: 'providers:checkAllStatus',
  PROVIDERS_DUPLICATE: 'providers:duplicate',
  PROVIDERS_EXPORT: 'providers:export',
  PROVIDERS_IMPORT: 'providers:import',
  PROVIDERS_UPDATE_MODELS: 'providers:updateModels',
  // 「同步模型」按钮：一次同步所选供应商（聚合 / 账号渠道 / 内置），逐家回报增删。
  PROVIDERS_SYNC_MODELS: 'providers:syncModels',
  PROVIDERS_GET_EFFECTIVE_MODELS: 'providers:getEffectiveModels',
  PROVIDERS_GET_MODEL_CATALOGUE: 'providers:getModelCatalogue',
  PROVIDERS_SET_MODELS_SERVED: 'providers:setModelsServed',
  PROVIDERS_ADD_CUSTOM_MODEL: 'providers:addCustomModel',
  PROVIDERS_REMOVE_MODEL: 'providers:removeModel',
  PROVIDERS_RESET_MODELS: 'providers:resetModels',
  // 手工能力标注（vision/tools/reasoning/context/...），优先级高于所有自动标注
  PROVIDERS_GET_MODEL_MARKS: 'providers:getModelMarks',
  PROVIDERS_SET_MODEL_MARK: 'providers:setModelMark',
  // 模型管理页的「重点」开关：独立的派发意图表，不进能力标注
  PROVIDERS_GET_KEY_MODELS: 'providers:getKeyModels',
  PROVIDERS_SET_KEY_MODEL: 'providers:setKeyModel',
  // 标准库逐字段采用台账：聚合页/渠道页回显批量补全结果（写入方是 modelCatalogService）
  PROVIDERS_GET_CATALOG_ADOPTIONS: 'providers:getCatalogAdoptions',
  // 元数据解析报表（覆盖率 + 待标注队列）与手动探测（打开页面不发起请求）
  PROVIDERS_GET_MODEL_METADATA: 'providers:getModelMetadata',
  /** 单个模型的解析结果：逐模型标注入口用它，避免为一次点击重算整张报表。 */
  PROVIDERS_GET_MODEL_METADATA_ONE: 'providers:getModelMetadataOne',
  // 模型管理页的「测试」：发一次最小真实请求，只回答「这个模型此刻能不能用」。
  // 与聚合详情页的 `aggregate:testModel` 同一类动作，但覆盖渠道/自定义供应商。
  PROVIDERS_TEST_MODEL: 'providers:testModel',
  PROVIDERS_PROBE_MODEL: 'providers:probeModel',
  PROVIDERS_CANCEL_PROBE: 'providers:cancelProbe',
  PROVIDERS_GET_PROBE_JOBS: 'providers:getProbeJobs',
  /** 主进程 → 界面的进度事件（单向推送，不是 invoke）。 */
  PROVIDERS_PROBE_PROGRESS: 'providers:probeProgress',
  // 标准模型库：读取快照只读磁盘；刷新必须由用户显式触发（无定时、无开页自动抓取）
  PROVIDERS_GET_CATALOG_STATUSES: 'providers:getCatalogStatuses',
  PROVIDERS_REFRESH_CATALOG: 'providers:refreshCatalog',
  PROVIDERS_GET_CATALOG_CANDIDATES: 'providers:getCatalogCandidates',
  PROVIDERS_ADOPT_CATALOG_FIELD: 'providers:adoptCatalogField',
  PROVIDERS_REVOKE_CATALOG_ADOPTION: 'providers:revokeCatalogAdoption',
  // 全部补齐：主进程持有任务，界面只订阅进度
  PROVIDERS_ESTIMATE_CATALOG_BATCH: 'providers:estimateCatalogBatch',
  PROVIDERS_START_CATALOG_BATCH: 'providers:startCatalogBatch',
  PROVIDERS_PAUSE_CATALOG_BATCH: 'providers:pauseCatalogBatch',
  PROVIDERS_RESUME_CATALOG_BATCH: 'providers:resumeCatalogBatch',
  PROVIDERS_CANCEL_CATALOG_BATCH: 'providers:cancelCatalogBatch',
  PROVIDERS_GET_CATALOG_BATCH_JOBS: 'providers:getCatalogBatchJobs',
  PROVIDERS_CATALOG_BATCH_PROGRESS: 'providers:catalogBatchProgress',

  AGGREGATE_LIST: 'aggregate:list',
  AGGREGATE_DETAIL: 'aggregate:detail',
  AGGREGATE_SAVE: 'aggregate:save',
  AGGREGATE_SET_ENABLED: 'aggregate:setEnabled',
  AGGREGATE_REMOVE: 'aggregate:remove',
  AGGREGATE_TEST: 'aggregate:test',
  AGGREGATE_SYNC_MODELS: 'aggregate:syncModels',
  AGGREGATE_ADD_KEY: 'aggregate:addKey',
  AGGREGATE_REMOVE_KEY: 'aggregate:removeKey',
  AGGREGATE_SET_KEY_ENABLED: 'aggregate:setKeyEnabled',
  // 写一把 Key 的声明额度（第五层证据）：聚合详情页就地编辑，不跳供应商页。
  AGGREGATE_SET_KEY_QUOTA: 'aggregate:setKeyQuota',
  AGGREGATE_VALIDATE_KEY: 'aggregate:validateKey',
  // 用户点「显示密钥」时才取这一把的明文，不随 aggregate:detail 下发、不落日志。
  AGGREGATE_REVEAL_KEY: 'aggregate:revealKey',
  AGGREGATE_ADD_MODEL: 'aggregate:addModel',
  AGGREGATE_REMOVE_MODEL: 'aggregate:removeModel',
  AGGREGATE_SET_MODEL_ENABLED: 'aggregate:setModelEnabled',
  AGGREGATE_SET_MODEL_PARAMS: 'aggregate:setModelParams',
  AGGREGATE_TEST_MODEL: 'aggregate:testModel',
  // 用户在详情页点一次才发一次：没有周期轮询，也没有开页自动查。
  AGGREGATE_QUERY_CREDITS: 'aggregate:queryCredits',
  // AMD Token Factory 今日用量：详情页点一次读一次 GET /v1/usage，结果不落盘、不参与选路。
  AGGREGATE_QUERY_AMD_USAGE: 'aggregate:queryAmdUsage',
  // AMD Token Factory 每日首调激活：开关写配置（并重排调度），手动触发走一轮检查。
  AGGREGATE_SET_AMD_DAILY_ACTIVATION: 'aggregate:setAmdDailyActivation',
  AGGREGATE_TRIGGER_AMD_DAILY_ACTIVATION: 'aggregate:triggerAmdDailyActivation',
  // 用户此刻确认"额度回来了"：只清这一家的上游拒绝记录，成功清除仍由路由自己完成。
  AGGREGATE_CLEAR_QUOTA_EXHAUSTIONS: 'aggregate:clearQuotaExhaustions',

  CHANNELS_LIST: 'channels:list',
  CHANNELS_ACCOUNT_COUNTS: 'channels:accountCounts',
  CHANNELS_RPC: 'channels:rpc',
  CHANNELS_CREDITS: 'channels:credits',
  CHANNELS_CREDITS_ALL: 'channels:creditsAll',
  CHANNELS_SET_ENABLED: 'channels:setEnabled',
  CHANNELS_REMOVE: 'channels:remove',
  CHANNELS_AUTO_CHECKIN: 'channels:autoCheckin',
  CHANNELS_MODELS: 'channels:models',
  CHANNELS_REFRESH_MODELS: 'channels:refreshModels',
  CHANNELS_SET_MODEL_DISABLED: 'channels:setModelDisabled',
  CHANNELS_CLEAR_DEAD_MODELS: 'channels:clearDeadModels',
  CHANNELS_CHANGED: 'channels:changed',
  // 豆包工作：官方网页扫码登录。start 打开隐藏窗口并把二维码推给 UI，
  // reveal 显示同一窗口走短信等交互分支，finish 只在主进程拿 Cookie 落盘。
  // 无头宿主没有窗口能力，start 返回 desktop-only。
  DOUBAO_BROWSER_LOGIN_START: 'doubao:browserLoginStart',
  DOUBAO_BROWSER_LOGIN_REVEAL: 'doubao:browserLoginReveal',
  DOUBAO_BROWSER_LOGIN_CANCEL: 'doubao:browserLoginCancel',
  DOUBAO_BROWSER_LOGIN_FINISH: 'doubao:browserLoginFinish',
  DOUBAO_LOGIN_PROGRESS: 'doubao:loginProgress',
  MIMO_BROWSER_LOGIN_START: 'mimo:browserLoginStart',
  MIMO_BROWSER_LOGIN_REVEAL: 'mimo:browserLoginReveal',
  MIMO_BROWSER_LOGIN_CANCEL: 'mimo:browserLoginCancel',
  MIMO_BROWSER_LOGIN_FINISH: 'mimo:browserLoginFinish',
  MIMO_BROWSER_LOGIN_REAUTHORIZE: 'mimo:browserLoginReauthorize',
  MIMO_LOGIN_PROGRESS: 'mimo:loginProgress',
  // PhanthyCode：PKCE 浏览器登录。隔离窗口从官方成功页取 code#state，
  // finish 把授权码直接交给渠道包换 token；授权码绝不进进度事件。
  PHANTHY_BROWSER_LOGIN_START: 'phanthy:browserLoginStart',
  PHANTHY_BROWSER_LOGIN_REVEAL: 'phanthy:browserLoginReveal',
  PHANTHY_BROWSER_LOGIN_CANCEL: 'phanthy:browserLoginCancel',
  PHANTHY_BROWSER_LOGIN_FINISH: 'phanthy:browserLoginFinish',
  PHANTHY_LOGIN_PROGRESS: 'phanthy:loginProgress',

  ACCOUNTS_GET_ALL: 'accounts:getAll',
  ACCOUNTS_GET_BY_ID: 'accounts:getById',
  ACCOUNTS_GET_BY_PROVIDER: 'accounts:getByProvider',
  ACCOUNTS_ADD: 'accounts:add',
  ACCOUNTS_UPDATE: 'accounts:update',
  ACCOUNTS_DELETE: 'accounts:delete',
  ACCOUNTS_VALIDATE: 'accounts:validate',
  ACCOUNTS_VALIDATE_TOKEN: 'accounts:validateToken',

  OAUTH_START_LOGIN: 'oauth:startLogin',
  OAUTH_CANCEL_LOGIN: 'oauth:cancelLogin',
  OAUTH_CALLBACK: 'oauth:callback',
  OAUTH_LOGIN_WITH_TOKEN: 'oauth:loginWithToken',
  OAUTH_VALIDATE_TOKEN: 'oauth:validateToken',
  OAUTH_REFRESH_TOKEN: 'oauth:refreshToken',
  OAUTH_GET_STATUS: 'oauth:getStatus',
  OAUTH_PROGRESS: 'oauth:progress',

  LOGS_GET: 'logs:get',
  LOGS_GET_STATS: 'logs:getStats',
  LOGS_GET_TREND: 'logs:getTrend',
  LOGS_GET_ACCOUNT_TREND: 'logs:getAccountTrend',
  LOGS_CLEAR: 'logs:clear',
  LOGS_EXPORT: 'logs:export',
  LOGS_GET_BY_ID: 'logs:getById',

  REQUEST_LOGS_GET: 'requestLogs:get',
  REQUEST_LOGS_GET_BY_ID: 'requestLogs:getById',
  REQUEST_LOGS_GET_STATS: 'requestLogs:getStats',
  REQUEST_LOGS_CLEAR: 'requestLogs:clear',
  REQUEST_LOGS_BUNDLE: 'requestLogs:bundle',
  REQUEST_LOGS_BUNDLE_SAVE: 'requestLogs:bundleSave',
  /** Main -> renderer: one already-persisted row, so the log list need not poll. */
  REQUEST_LOGS_NEW: 'requestLogs:new',

  STATISTICS_GET: 'statistics:get',
  STATISTICS_GET_TODAY: 'statistics:getToday',
  STATISTICS_GET_TOKEN_USAGE: 'statistics:getTokenUsage',
  STATISTICS_GET_TOKEN_USAGE_HISTORY: 'statistics:getTokenUsageHistory',
  STATISTICS_GET_TOKEN_USAGE_DAYS: 'statistics:getTokenUsageDays',
  /** Requests per client (attributed name) per day; survives the request-log window. */
  STATISTICS_GET_CLIENT_USAGE: 'statistics:getClientUsage',
  /** Read-only in-memory trace of recent coldResumed targets; empty after restart. */
  DIAGNOSTICS_GET_COLD_RESUME_TRACE: 'diagnostics:getColdResumeTrace',

  APP_GET_VERSION: 'app:getVersion',
  APP_CHECK_UPDATE: 'app:checkUpdate',
  APP_DOWNLOAD_UPDATE: 'app:downloadUpdate',
  APP_INSTALL_UPDATE: 'app:installUpdate',
  APP_UPDATE_CHECKING: 'app:updateChecking',
  APP_UPDATE_AVAILABLE: 'app:updateAvailable',
  APP_UPDATE_NOT_AVAILABLE: 'app:updateNotAvailable',
  APP_UPDATE_PROGRESS: 'app:updateProgress',
  APP_UPDATE_DOWNLOADED: 'app:updateDownloaded',
  APP_UPDATE_ERROR: 'app:updateError',
  APP_GET_UPDATE_STATUS: 'app:getUpdateStatus',
  // Docker 网关的在线更新（headless 也可用，与桌面安装器那组互不消费）。
  GATEWAY_CHECK_UPDATE: 'gateway:checkUpdate',
  GATEWAY_APPLY_UPDATE: 'gateway:applyUpdate',
  GATEWAY_UPDATE_STATUS: 'gateway:updateStatus',
  APP_MINIMIZE: 'app:minimize',
  APP_MAXIMIZE: 'app:maximize',
  APP_CLOSE: 'app:close',
  APP_SHOW_WINDOW: 'app:showWindow',
  APP_HIDE_WINDOW: 'app:hideWindow',
  APP_SET_TITLE_BAR_THEME: 'app:setTitleBarTheme',
  APP_OPEN_EXTERNAL: 'app:openExternal',

  MANAGEMENT_API_GET_CONFIG: 'managementApi:getConfig',
  MANAGEMENT_API_UPDATE_CONFIG: 'managementApi:updateConfig',
  MANAGEMENT_API_GENERATE_SECRET: 'managementApi:generateSecret',

  CONTEXT_MANAGEMENT_GET_CONFIG: 'contextManagement:getConfig',
  CONTEXT_MANAGEMENT_UPDATE_CONFIG: 'contextManagement:updateConfig',

  // 供应商模型清单定时刷新：状态只读（lastRun/nextRun/开关），配置走 config:update，
  // 立即刷新一把走 triggerNow。与 AGGREGATE_QUERY_CREDITS 同款"手动触发才发一次"纪律。
  MODEL_REFRESH_GET_STATUS: 'modelRefresh:getStatus',
  MODEL_REFRESH_TRIGGER_NOW: 'modelRefresh:triggerNow',

  // 渠道账号低频定时健康探测：配置走 config:update 的 channelAccountHealth 字段，
  // 手动探一次走 triggerNow（逐个启用账号串行 account.test，不查额度）。
  CHANNEL_HEALTH_TRIGGER_NOW: 'channelHealth:triggerNow',

  // 供应商卡片上的额度行（只读、零轮询）：渠道读 usage.badge 的宿主 TTL 缓存，
  // 聚合只读上次手点快照。进页一次调用，无定时器。
  PROVIDERS_CREDIT_SUMMARY: 'providers:creditSummary',
} as const

export type IpcChannel = (typeof IpcChannels)[keyof typeof IpcChannels]
