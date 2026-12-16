# ModelPort 五层「开启」状态同步审计报告

> **目的**：文档化 Provider/Account/Route 五层「enabled/served」字段在写入、结构传播、消费端读取层面的当前状态，标识已确认同步缺口、根因与修复建议。
> **约束**：不改代码；改代码须先经用户确认，改完须跑 `npm run gate` 四项全过。
> **已验证 vs 假设**：每个条目明确标注。

---

## 1. 五层「开启」字段定义与来源

| 层 | 字段 | 数据源（优先级） | 备注 |
|---|---|---|---|
| **供应商** | `Provider.enabled` | `src/main/store/types.ts:231` / `shared/types.ts:1155` | store 的核心标志，整包 sync 传播的根 |
| **账号** | `Account.status` | `src/main/store/types.ts:182` / `shared/types.ts:1123` | `'active'|'inactive'|'expired'|'error'` |
| **模型** | `CatalogueModel.served` | `shared/types.ts:2371`，由 `ProviderModelOverrides.excludedModels` 派生 | `!excluded.has(displayName)` 判定 |
| **别名** | `ModelMapping.disabled` | `src/main/store/types.ts:299` / `shared/types.ts:1199` | `isMappingActive` = `mapping !== undefined && mapping.disabled !== true` |
| **路由** | `ModelRoute.enabled` | `shared/types.ts:528` | 路由配置层面的 globally 开关 |

> **权威**：`getEffectiveModels(providerId)`（store.ts:2799）是 `served` 的单一读取入口；`collectCandidates`（autoRouter.ts:1163）是唯一候选采集点。

---

## 2. 结构写传播链路（权威）

`store.ts` 中的关键机制：

- **STRUCTURAL_KEYS**（157-165）：`['providers','accounts','config','userModelOverrides','userModelMarks','keyModels','catalogAdoptions']`。写入这些键会 bump `structuralRevision` 并发出 `IpcChannels.ROUTES_POOL_CHANGED`。
- **installStructuralWriteHook**（300-331）：整对象深比较（`dot=== -1` 且 `isDeepStrictEqual` 相等则 return，不 bump）。`config` 例外只 bump 不发事件。
- **notifyPoolChanged**（337-340）：推 `IpcChannels.ROUTES_POOL_CHANGED`（`routes:pool-changed`）。
- **getStructuralRevision**（348-350）：被 `autoRouter.preview` 缓存键包含。
- **structuralProjection**（192-199）：仅对 `accounts` 键剥离 `ACCOUNT_BOOKKEEPING_FIELDS`（`lastUsed/lastStatusCheck/requestCount/todayUsed/todayUsedDay/updatedAt`），providers/userModelOverrides 原样深比较。

> **结论**：`provider.enabled` 的写入（通过 `setEnabled`）会 bump revision、发 pool-changed 事件，所有订阅该事件的消费端会重新 `getEffectiveModels`。链路在**整包写入**层面是可靠的。

---

## 3. 已确认的同步缺口

### 3.1 账号渠道 `applyChannel` 的强制 `enabled:false`

**文件**：`src/main/providers/accountChannels/manager.ts`

- **setEnabled**（1196-1206）：
  ```ts
  storeManager.updateProvider(id, { enabled }) + void this.syncProviders()
  ```
- **applyChannel**（1473-1573）的关键逻辑：
  - `accountTotal === 0` → `dropProvider`（1485-1488），移除 provider。
  - 有账号但 `models.length === 0` → 若 `existing.enabled` 则
    `updateProvider(id, {supportedModels:[], modelMappings:{}, modelCapabilities:{}, loginKind, enabled:false})`
    （1516-1527）。
  - 有账号且 models > 0 → `enabled: existing?.type==='account' ? existing.enabled : true`（1553）。

**缺口描述**：
当 `model.list` RPC 返回 `[]`（无论是瞬时网络/限流失败、目录读取未完成还是真正无模型）时，`fetchModels`（1451-1471）会把失败折成 `{ models: [] }`。随后 `applyChannel` 判定 `models.length === 0`，因为 `existing.enabled` 已是 `false`（上次同步被折叠关掉），渠道被**持续强制 `enabled:false`**，且 `supportedModels/modelMappings/modelCapabilities` 被清空。用户 `setEnabled(true)` 后，`syncProviders` 立刻发起，但下一次同步（周期或手动）再次翻回关闭。

**证据**：
- `manager.ts:1196` `setEnabled` → `syncProviders`
- `manager.ts:1451-1471` `fetchModels` 把 `!ok` / 抛错 折成 `{ models: [] }`
- `manager.ts:1473-1527` `applyChannel`：有账号但 models 为空 → `enabled:false` + 清空 modelMappings 等
- `manager.ts:1301-1305` `pack===null` 护栏：只挡 `provider.status` 整包失败，**不挡单渠道 `model.list` 失败**

### 3.2 `/v1/models` 广告空池路由

- `advertisedPool()`（autoRouter.ts:1011-1014）→ `collectCandidates`，供 `/v1/models` 广告用。
- `/v1/models` 只广告 `enabledModelRoutes()`，窗口/模态走 `advertisedContextFloors`/`advertisedVision`。
- 若某路由 `enabled=true` 但池内所有 provider 均已停用（空池），客户端能看到该路由，请求时返回 503 `no_available_model`。

> **现象**：非错误，但用户可能看到「有路由但无可用模型」的状态，若期望只广告有模型的路由，需在 `collectCandidates`/ `enabledModelRoutes` 做额外过滤。

### 3.3 结构写中 `config` 例外：只 bump 不发事件

- `installStructuralWriteHook` 中 `config` 键的处理：深比较相等则 return，**只 bump structuralRevision**，**不发** `ROUTES_POOL_CHANGED`。
- 若只改 `config` 而不改 `providers/accounts`，pool 消费端不会自动重取。

> **确认**：这是有意为之，配置相关变更不触发 pool 重算，符合设计预期。

---

## 4. 次要/待标注观察（非 bug，作 UX 提示）

| 观察 | 位置 | 说明 |
|---|---|---|
| `/v1/models` 会广告 `route.enabled=true` 但池内所有 provider 均已停用的路由 | `advertisedPool` / `collectCandidates` | 客户端能看到、请求 503。非同步缺口，但在 UX 层面值得说明。 |
| `setModelEnabled` / `setModelsServed`（aggregate manager） | `aggregate/manager.ts:868-878` | 通过 `setModelsServed` 写 `excludedModels`，served 状态的派生链路与 provider.enabled 并行但独立，手动停用模型时两处均需写入。 |
| `isMappingActive` 读 `mapping.disabled` | `store/modelServing.ts:110` | 别名激活判定，与 `ModelRoute.enabled` 正交。 |

---

## 5. 修复建议（待用户确认）

> **优先级**：先不改代码，确认后按建议修复，改完跑 `npm run gate`。

### 5.1 缺口一：`applyChannel` 中因 `model.list` 瞬时失败而强制关渠道

**建议**：在 `fetchModels` 中区分「读失败」与「确无 served 模型」，或让 `applyChannel` 在模型为空时**保留用户的 `enabled` 设置**，而非强制 `enabled:false`。

**实现思路**（任选其一，或自行提出）：

1. **`fetchModels`** 增加错误分类：`{ models: [], error: 'transient' }` vs `{ models: [], error: 'no_models' }`。`applyChannel` 只对 `error === 'no_models'` 才清空 `enabled`。
2. **`applyChannel`** 修改逻辑：当 `models.length === 0` 但 `existing.enabled === true` 时，**不**强制改写 `enabled`，仅清空 `supportedModels/modelMappings/modelCapabilities`，并在 UI 层标记「暂无模型」而非禁用渠道。
3. **兼容性**：确保 `syncProviders` 的周期里，若用户未改动，保留上一次的 `enabled` 状态。

### 5.2 缺口二：`/v1-models` 广告空池路由

**建议**：在 `collectCandidates` 或 `enabledModelRoutes` 中，对 `provider.enabled === false` 的路由进行二次过滤，或在 pool 为空时不广告。

### 5.3 其他：`config` 例外行为确认

**建议**：确认无需改动；如需让 `config` 变更也触发 pool 重算，可在 `installStructuralWriteHook` 中扩展事件派发逻辑，但需权衡副作用。

---

## 6. 验证方法（不改代码）

1. **`setEnabled(true)` + 立即 `syncProviders`**：观察 provider.enabled 是否在同一次同步里被 flip 回 `false`。若是，证实 3.1 缺口。
2. **`/v1/models` 广告检查**：请求 `/v1/models`，检查是否出现 `enabled=true` 但 pool 为空的路由。若是，确认 3.2 现象。
3. **`structuralRevision`  bump 检查**：写入 `provider.enabled` 后检查 `structuralRevision` 是否递增，`ROUTES_POOL_CHANGED` 是否被发出。

---

## 7. 报告生成说明

- **已验证**：基于代码阅读、grep 结果、现有总结中的定位点，标记为 `已验证` 的均为确认存在的行为或链路。
- **假设/观察**：标记为 `观察` 或 `待确认` 的为推测或非关键行为，未进行全链路跟踪验证。
- **未动代码**：本报告仅文档化，未执行任何写入/重构操作。

---

## 8. 后续行动

| 步骤 | 负责 | 说明 |
|---|---|---|
| 用户确认是否接受修复建议 | 用户 | 确认后开始改代码 |
| 如确认，按 5.1/5.2 修改对应文件 | Agent / 开发者 | 仅在确认后进行 |
| 改完后跑 `npm run gate`（build + build:daemon + 2× tsc --noEmit + node --test） | CI | 四项全过才算完成 |
| 若有未验证假设需要证实，可再做 read+grep 确认 | Agent | 不占用主干工作流 |

---

*报告生成时间：2026-12-16*
*基于代码库状态：main 分支，最近提交 800babf chore: release v1.10.2*