/**
 * 账号标签的归一化（`account.update` 的写入闸）。
 *
 * 标签是用户自由分组的**纯展示/过滤**字段，不参与任何选路逻辑。归一化放在
 * 独立模块而不是 rpc 文件里，是为了让测试与调用方都只依赖这一小块纯函数
 * （`channel-pack-rpc.ts` 的依赖图很重，直接 import 它做单测代价不成比例）。
 */

/** 标签个数上限：自由分组不是正文，8 个足够。 */
export const ACCOUNT_TAGS_MAX_COUNT = 8
/** 单个标签的最大字符数。 */
export const ACCOUNT_TAG_MAX_LENGTH = 32

/**
 * 归一化 `account.update` 传入的标签。
 *
 * 规则：必须是字符串数组；逐项 trim、去空、去重（保留首次出现）；最多
 * {@link ACCOUNT_TAGS_MAX_COUNT} 个、单个最长 {@link ACCOUNT_TAG_MAX_LENGTH}
 * 字符。空数组表示清除全部标签（落盘为 `[]`）。**非法类型整体拒绝** ——
 * 宁可让用户看到一句明确报错，也不静默丢掉半个输入（静默丢弃会让「保存成功」
 * 与「存进去的东西」不一致）。
 *
 * @param raw 请求里的 `tags` 原值
 * @returns `ok` 形态：合法时带归一化后的数组（可能为空）；非法时带可读错误。
 */
export function normalizeAccountTags(
  raw: unknown,
): { ok: true; tags: string[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: 'tags 必须是字符串数组（空数组表示清除全部标签）' }
  }
  const tags: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, message: `tags 的每一项都必须是字符串，收到 ${typeof item}` }
    }
    const tag = item.trim()
    if (tag.length === 0) continue
    if (tag.length > ACCOUNT_TAG_MAX_LENGTH) {
      return { ok: false, message: `单个标签最长 ${ACCOUNT_TAG_MAX_LENGTH} 字符：${tag.slice(0, 40)}…` }
    }
    if (!tags.includes(tag)) tags.push(tag)
  }
  if (tags.length > ACCOUNT_TAGS_MAX_COUNT) {
    return { ok: false, message: `标签最多 ${ACCOUNT_TAGS_MAX_COUNT} 个（收到 ${tags.length} 个）` }
  }
  return { ok: true, tags }
}
