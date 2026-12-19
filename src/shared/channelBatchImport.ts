/**
 * 渠道账号 API key 的批量粘贴解析（纯函数，无任何 IO）。
 *
 * 使用场景：渠道页「批量导入」对话框把一整段文本（一行一个 key，可选
 * `昵称: key` 前缀）解析成逐条提交的载荷。解析只做**文本级**的判断，
 * key 的合法性（形状、重复与否）由渠道包的加账号端点自己把关 —— 本模块
 * 不联网、不读状态，重放同一份文本得到同一个结果。
 *
 * ⚠️ 返回新对象，绝不修改入参；`errors` 里的文案面向用户（简体中文），
 * 行号从 1 起按**原始文本**的行计（空行也占行号），否则用户对着粘贴内容
 * 找不到「第 N 行」是哪一行。
 */

/** 一条解析成功的 key（`nickname` 仅在行内给出且合法时存在）。 */
export interface ParsedBatchKey {
  /** 行内冒号前给出的昵称（已 trim）；整行只有 key 时缺省。 */
  nickname?: string
  /** key 本体（已 trim，不含冒号前缀）。 */
  key: string
}

/** 解析结果：可提交的 key 列表 + 逐条被跳过的原因。 */
export interface BatchKeyParseResult {
  keys: ParsedBatchKey[]
  /** 每条形如「第 N 行…」，N 是原始文本的行号（含空行计数）。 */
  errors: string[]
}

/** 昵称前缀的最大长度：超过视为没有昵称前缀（整行按 key 处理）。 */
const NICKNAME_MAX_LENGTH = 32

/**
 * 拆一行。返回 `undefined` 表示这一行没有合法的昵称前缀，
 * 整行（trim 后）就是 key 本体。
 *
 * 形如 `昵称: key` / `昵称： key`（中英文冒号都认，冒号后空白可省）且
 * 冒号前是 ≤32 字符、不含任何空白的短串时才算昵称；不满足该形状的行
 * 整行（trim 后）就是 key 本体。
 */
function splitNicknamePrefix(line: string): ParsedBatchKey | undefined {
  const match = line.match(/^([^:：]+)[：:]\s*(.*)$/)
  if (match === null) return undefined
  const nickname = match[1] ?? ''
  const rest = (match[2] ?? '').trim()
  if (nickname.length === 0 || nickname.length > NICKNAME_MAX_LENGTH) return undefined
  if (/\s/.test(nickname)) return undefined
  return { nickname, key: rest }
}

/**
 * 解析批量粘贴的 key 文本。
 *
 * 规则：
 * - 按行分割、逐行 trim、**跳过空行**（空行不计入 keys，也不报错）；
 * - 行内是 `昵称: key` / `昵称： key` 且冒号前 ≤32 字符无空白时拆出昵称，
 *   其余整行视为 key；
 * - **重复 key 去重**（整段文本内第一次出现生效），后续出现记入 errors；
 * - key 含空白或拆完后为空 → 记入 errors，不产出条目。
 *
 * @param text 粘贴的原始文本（`undefined`/非字符串按空文本处理）
 */
export function parseBatchKeys(text: string): BatchKeyParseResult {
  const keys: ParsedBatchKey[] = []
  const errors: string[] = []
  const seen = new Map<string, number>()
  const lines = typeof text === 'string' ? text.split(/\r?\n/) : []
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const lineNo = index + 1
    const prefixed = splitNicknamePrefix(line)
    const nickname = prefixed?.nickname
    const key = (prefixed !== undefined ? prefixed.key : line).trim()
    if (key.length === 0) {
      errors.push(`第 ${lineNo} 行没有 key，已跳过`)
      continue
    }
    if (/\s/.test(key)) {
      errors.push(`第 ${lineNo} 行的 key 含空白，已跳过`)
      continue
    }
    const firstAt = seen.get(key)
    if (firstAt !== undefined) {
      errors.push(`第 ${lineNo} 行重复，已跳过`)
      continue
    }
    seen.set(key, lineNo)
    keys.push(nickname === undefined ? { key } : { nickname, key })
  }
  return { keys, errors }
}
