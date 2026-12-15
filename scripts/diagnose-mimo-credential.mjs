/**
 * 小米 MiMo 凭据只读诊断（脱敏）。
 *
 * 用法（在报障的那台机器、那个用户下跑）：
 *   node scripts/diagnose-mimo-credential.mjs [channel-pack 目录]
 *
 * 默认目录：~/.modelport/channel-pack （桌面端/WSL 用户态）；
 * 网关 root 部署一般是 /root/.modelport/channel-pack，传绝对路径即可。
 *
 * 只输出：账号的 credentialRef、凭据是否存在、JSON 顶层字段名、
 * passToken 的长度/是否以 EXPIRED 占位、**绝不输出任何凭据值**。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = resolve(process.argv[2] ?? join(homedir(), '.modelport', 'channel-pack'))
const credPath = join(dir, 'credentials.json')
const statePath = join(dir, 'state.json')

function readJson(path) {
  try {
    const obj = JSON.parse(readFileSync(path, 'utf8'))
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      return { error: '不是 JSON 对象' }
    }
    return { value: obj }
  } catch (e) {
    return { error: String(e) }
  }
}

const creds = readJson(credPath)
const state = readJson(statePath)
console.log(`凭据文件: ${credPath}`)
console.log(`账号文件: ${statePath}`)
if (creds.error) { console.log('凭据表读取失败:', creds.error); process.exit(1) }
if (state.error) { console.log('账号表读取失败:', state.error); process.exit(1) }
const credsMap = creds.value
const stateMap = state.value

// 递归找所有 {provider:'mimo', credentialRef:'...'} 的账号对象。
function walkAccounts(o, out = []) {
  if (Array.isArray(o)) {
    for (const v of o) walkAccounts(v, out)
  } else if (o !== null && typeof o === 'object') {
    if (String(o.provider ?? '').toLowerCase() === 'mimo' && typeof o.credentialRef === 'string') {
      out.push({ id: o.id, ref: o.credentialRef, nickname: o.nickname })
    }
    for (const v of Object.values(o)) walkAccounts(v, out)
  }
  return out
}

const accounts = []
walkAccounts(stateMap, accounts)
console.log(`\nstate.json 里的 mimo 账号数: ${accounts.length}`)
for (const a of accounts) {
  console.log(`\n账号 id=${a.id} nickname=${a.nickname ?? '-'} credentialRef=${a.ref}`)
  const stored = credsMap[a.ref]
  if (typeof stored !== 'string' || stored.length === 0) {
    console.log('  凭据条目：❌ 不存在或为空（vault 里没有这个 ref）')
    continue
  }
  console.log(`  凭据条目存在：是（密文长度 ${stored.length}，前缀 ${stored.slice(0, 18)}...）`)
  // 密文无法还原；若是历史明文 JSON，则检查字段形状。
  let parsed
  try { parsed = JSON.parse(stored) } catch { console.log('  密文无法当 JSON 解析（正常：加密存储，需应用自身解密）'); continue }
  if (parsed === null || typeof parsed !== 'object') {
    console.log('  明文 JSON 但不是对象')
    continue
  }
  const keys = Object.keys(parsed)
  console.log('  明文 JSON 字段:', keys.join(', ') || '(空对象)')
  const pt = parsed.passToken
  console.log(`  passToken: ${typeof pt === 'string' ? `字符串，长度 ${pt.length}${pt === 'EXPIRED' ? ' [EXPIRED]' : ''}` : `缺失或类型=${typeof pt}`}`)
}

console.log('\n=== 凭据表所有 key（脱敏，不显示值）===')
for (const k of Object.keys(credsMap)) console.log('  -', k)
console.log('\n说明：凭据值是加密的；本脚本不解密、不打印任何凭据内容。')
console.log('若账号存在但凭据 key 不在表里 → 账号占位与凭据表不同步，需在渠道页删除账号后重新登录。')
console.log('若凭据 key 在表里但解密失败 → 见应用日志「凭据无法解密」，通常 store.key/密钥库变化，需重新登录。')
