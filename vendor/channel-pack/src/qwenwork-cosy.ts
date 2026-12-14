/**
 * 千问办公 COSY 信封算法：请求体编码 + 签名头构造。
 *
 * 算法从官方桌面端协议移植；所有身份输入（machineId / uid / token）必须由调用方
 * 显式传入，本模块不读文件、不读环境变量、不持久化任何状态。
 */
import {
  constants,
  createCipheriv,
  createHash,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import {
  QWENWORK_CLIENT_METADATA,
  type QwenworkCredential,
} from './qwenwork.js'

/** 官方 RSA 公钥（固定常量，非凭据）。 */
export const QWENWORK_COSY_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

const ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
const PAD = '$'

/** 把 UTF-8 文本编成 COSY 线路格式（6bit 分组 + 三段轮转）。 */
export function qwenworkEncodeBody(text: string): string {
  return swapThirds(segmentEncode(new TextEncoder().encode(text)))
}

/** 解码 COSY 线路格式为 UTF-8 文本；非法字符抛错。 */
export function qwenworkDecodeBody(wire: string): string {
  const s = swapThirds(wire)
  const out: number[] = []
  for (let g = 0; g + 4 <= s.length; g += 4) {
    const vals = [...s.slice(g, g + 4)].filter((c) => c !== PAD).map((c) => ALPHABET.indexOf(c))
    if (vals.some((v) => v < 0)) throw new Error('qwenwork: body 含未知字符，不是 COSY 编码')
    let x = 0
    for (const v of vals) x = x * 64 + v
    const n = Math.floor((6 * vals.length) / 8)
    for (let k = 0; k < n; k++) out.push(Math.floor(x / 2 ** (6 * vals.length - 8 * (k + 1))) & 255)
  }
  return new TextDecoder().decode(new Uint8Array(out))
}

/** 线路格式粗判：非 JSON 起始且全部字符属于 COSY 字母表。 */
export function qwenworkLooksEncoded(text: string): boolean {
  const t = String(text ?? '').trim()
  if (t === '') return false
  if (t.startsWith('{') || t.startsWith('[')) return false
  return [...t].every((c) => c === PAD || ALPHABET.includes(c))
}

export interface QwenworkCosySignParams {
  /** 完整请求 URL（签名只取 pathname，且去掉 `/algo` 前缀）。 */
  url: string
  credential: QwenworkCredential
  /** 必须由调用方显式传入，不能从本机文件推断。 */
  machineId: string
  cosyVersion: string
  mode?: 'chat' | 'json'
  /** 已编码的请求体；空 GET 传空串。 */
  body?: string
  modelKey?: string
  now?: () => number
}

/** 构造 COSY 签名头；抛错仅当显式输入缺失。 */
export function qwenworkBuildCosyHeaders(params: QwenworkCosySignParams): {
  headers: Record<string, string>
  payload: string
  signature: string
} {
  const user = params.credential.user ?? {}
  const uid = String(user.uid ?? user.id ?? '')
  if (uid === '' || params.credential.token.length === 0) {
    throw new Error('qwenwork: COSY 签名缺少 uid 或 token')
  }
  if (params.machineId.length === 0) throw new Error('qwenwork: COSY 签名缺少 machineId')
  const { info, key } = buildUserBlob({ uid, user, token: params.credential.token })
  const payload = Buffer.from(JSON.stringify({
    version: 'v1',
    requestId: randomUUID(),
    info,
    cosyVersion: params.cosyVersion,
    ideVersion: '',
  })).toString('base64')
  const path = signedPath(params.url)
  const ts = Math.floor((params.now?.() ?? Date.now()) / 1000)
  const body = params.body ?? ''
  const signature = createHash('md5')
    .update(`${payload}\n${key}\n${ts}\n${body}\n${path}`)
    .digest('hex')
  const headers: Record<string, string> = {
    Accept: params.mode === 'chat' ? 'text/event-stream' : 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer COSY.${payload}.${signature}`,
    'Cosy-Business-Product': QWENWORK_CLIENT_METADATA.businessProduct,
    'Cosy-Business-Type': QWENWORK_CLIENT_METADATA.businessType,
    'Cosy-ClientType': QWENWORK_CLIENT_METADATA.clientType,
    'Cosy-Data-Policy': user.data_policy_agreed === false ? 'disagree' : 'agree',
    'Cosy-Date': String(ts),
    'Cosy-Key': key,
    'Cosy-MachineId': params.machineId,
    'Cosy-MachineToken': params.machineId,
    'Cosy-MachineType': '5',
    ...(typeof user.organization_id === 'string' && user.organization_id !== ''
      ? { 'Cosy-Organization-Id': user.organization_id } : {}),
    'Cosy-Scene': QWENWORK_CLIENT_METADATA.scene,
    'Cosy-User': uid,
    'Cosy-Version': params.cosyVersion,
    'Login-Version': 'v2',
  }
  if (params.mode === 'chat') {
    headers['Cache-Control'] = 'no-cache'
    headers.Connection = 'keep-alive'
    if (typeof params.modelKey === 'string' && params.modelKey !== '') headers['X-Model-Key'] = params.modelKey
  }
  return { headers, payload, signature }
}

function buildUserBlob(params: { uid: string; user: QwenworkCredential['user']; token: string }): {
  info: string
  key: string
} {
  const raw = JSON.stringify({
    uid: params.uid,
    aid: '',
    name: typeof params.user.name === 'string' ? params.user.name : '',
    email: typeof params.user.email === 'string' ? params.user.email : '',
    security_oauth_token: params.token,
  })
  const key = Buffer.from(randomBytes(8).toString('hex').slice(0, 16))
  const cipher = createCipheriv('aes-128-cbc', key, key)
  const info = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]).toString('base64')
  const wrapped = publicEncrypt(
    { key: QWENWORK_COSY_PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING },
    key,
  ).toString('base64')
  return { info, key: wrapped }
}

function signedPath(url: string): string {
  let path = new URL(url).pathname
  if (path.startsWith('/algo')) path = path.slice(5)
  return path
}

function segmentEncode(bytes: Uint8Array): string {
  let s = ''
  let acc = 0
  let nb = 0
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffffff
    nb += 8
    while (nb >= 6) {
      nb -= 6
      s += ALPHABET[(acc >> nb) & 63]
    }
  }
  if (nb > 0) s += ALPHABET[(acc << (6 - nb)) & 63]
  while (s.length % 4) s += PAD
  return s
}

function swapThirds(s: string): string {
  const t = Math.floor(s.length / 3)
  return t > 0 ? s.slice(s.length - t) + s.slice(t, s.length - t) + s.slice(0, t) : s
}
