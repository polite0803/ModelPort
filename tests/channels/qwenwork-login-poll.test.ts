/**
 * 千问办公设备码 `login.poll` 的接线门（2026-12-14 用户实测「浏览器登录成功、
 * 应用一直等待」的根因）。
 *
 * 根因：`login.poll` 里通用的「凭据已写入」闸门（`if (!resolved) return
 * {done:false}`）原位于 qwenwork 分支**之前**，而 qwenwork 占位账号在首次
 * poll 成功前**没有凭据**（`account.create` 明确不落盘）—— 闸门把设备码轮询
 * 挡成死代码：浏览器侧正常完成登录，应用侧永远等不到 done，直到前端 5 分钟
 * 超时。
 *
 * 本测试锁死修复后的不变量，防止重构时按位置「顺手」挪回去：
 * 1. qwenwork 分支必须先于凭据闸门处理；
 * 2. 该分支内必须真正轮询设备码、成功后写回凭据；
 * 3. challenge 丢失时明确报失败（不傻等），且「凭据已落盘但解不开」时不删账号。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const RPC = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'src', 'channel-pack-rpc.ts'), 'utf8')

function loginPollBody(): string {
  const start = RPC.indexOf("case 'login.poll':")
  const next = RPC.indexOf("case 'login.sendSms':")
  assert.ok(start > 0 && next > start, '源码里应能找到 login.poll / login.sendSms 两个分支')
  return RPC.slice(start, next)
}

function qwenworkBranch(): string {
  const body = loginPollBody()
  const start = body.indexOf('entry.provider === QWENWORK.id')
  const gate = body.indexOf('if (!resolved) return')
  assert.ok(start > 0, 'login.poll 必须有 qwenwork 分支')
  assert.ok(gate > start, '凭据闸门应位于 qwenwork 分支之后（占位账号没有凭据，挡在前面就是死代码）')
  return body.slice(start, gate)
}

test('qwenwork 分支先于「凭据已写入」闸门', () => {
  qwenworkBranch() // 断言都内嵌在切片里；到这里说明两个位置关系都成立
})

test('qwenwork 分支真正轮询设备码，并在成功后写回凭据', () => {
  const branch = qwenworkBranch()
  assert.match(branch, /qwenworkPollDeviceTokenOnce\(/, '必须真正调设备码轮询，不能只查本地')
  assert.match(branch, /credentials\.set\(ref/, '成功后必须把凭据写回占位账号，否则该账号永远没凭据')
})

test('challenge 丢失报明确失败，不傻等到前端超时', () => {
  const branch = qwenworkBranch()
  assert.match(
    branch,
    /challenge === undefined[\s\S]*?done: true,[\s\S]*?success: false/,
    'challenge 丢失（worker 重启）必须回 done:true 失败（人话），不能回 done:false 傻等',
  )
})

test('凭据已落盘但解不开时不删账号', () => {
  const branch = qwenworkBranch()
  const configuredAt = branch.indexOf('.configured)')
  const removeAt = branch.indexOf('void pool.removeAccount')
  assert.ok(configuredAt > 0, '必须用 describe().configured 区分「占位」与「凭据损坏」')
  assert.ok(removeAt > configuredAt, '删账号只能发生在 configured 分支之后（即真正无凭据的占位）')
  assert.match(
    branch.slice(configuredAt, removeAt),
    /return/,
    '凭据损坏分支必须先 return，不得走到 removeAccount（凭据本体还在，修复密钥库后可恢复）',
  )
})

test('account.create 的 qwenwork 分支不落盘占位凭据（重排的前提）', () => {
  const start = RPC.indexOf("case 'account.create':")
  const end = RPC.indexOf("case 'account.update':")
  assert.ok(start > 0 && end > start, '源码里应能找到 account.create / account.update 两个分支')
  const chunk = RPC.slice(start, end)
  const qwStart = chunk.indexOf('provider === QWENWORK.id')
  const qwEnd = chunk.indexOf('} else {', qwStart)
  assert.ok(qwStart > 0 && qwEnd > qwStart, '应能找到 account.create 的 qwenwork 分支')
  const section = chunk.slice(qwStart, qwEnd)
  assert.doesNotMatch(section, /credentials\.set/, '占位凭据一旦落盘，login.poll 的重排就失去前提')
  assert.match(section, /pendingQwenworkChallenges\.set\(/, 'challenge 必须在 account.create 时登记')
})
