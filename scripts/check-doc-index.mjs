#!/usr/bin/env node
/**
 * 仓库文档核对（跨平台）。
 *
 * 项目文档的唯一入口已迁到 Obsidian 知识库（`01 Docs` / `docs/AGENTS-full`），
 * 设计、计划、审计与功能手册不再落进仓库的 `docs/`。仓库里只保留数据票据、上游快照、
 * 截图，以及这些残留文档的短索引 `docs/README.md`。
 *
 * 本脚本把这条新约定变成可验证的事实：
 * 1. `AGENTS.md` 与 `docs/README.md` 都声明 Obsidian 入口；
 * 2. `docs/README.md` 的相对链接没有指向已删除的文件（文档迁移最容易留这种断链）；
 * 3. 仓库 `docs/` 下每一份 Markdown 都被索引覆盖，不留新的孤儿文档；
 * 4. `docs/design|plan|audit|features/` 不再被用来存项目文档。
 *
 * 用法：
 *   node scripts/check-doc-index.mjs                  # 核对当前仓库，发现问题退出 1
 *   node scripts/check-doc-index.mjs --root <dir>     # 指定仓库根（测试用）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..')

/** 相对链接解析后指向目录时，视作覆盖该目录下全部 Markdown。 */
const LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g
const OBSIDIAN_INDEX_NOTE = '[[02 项目/Codex工作区/ModelPort-cb344be0/01 Docs]]'
const OBSIDIAN_FULL_NOTE = '[[02 项目/Codex工作区/ModelPort-cb344be0/docs/AGENTS-full]]'
const MIGRATED_DIRS = ['design', 'plan', 'audit', 'features']

function listMarkdown(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listMarkdown(full))
    } else if (entry.name.endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

/**
 * 核对仓库残留文档索引。返回问题数组，空数组表示自洽。
 * @param {string} root 仓库根目录
 */
export function collectIndexIssues(root = DEFAULT_ROOT) {
  const docsDir = path.join(root, 'docs')
  const indexPath = path.join(docsDir, 'README.md')
  const agentsPath = path.join(root, 'AGENTS.md')
  const issues = []

  if (!existsSync(indexPath)) return [`docs/README.md 不存在（残留文档索引缺失）`]
  if (!existsSync(agentsPath)) return [`AGENTS.md 不存在（智能体规则入口缺失）`]

  const indexText = readFileSync(indexPath, 'utf8')
  const agentsText = readFileSync(agentsPath, 'utf8')
  if (!agentsText.includes(OBSIDIAN_INDEX_NOTE) || !agentsText.includes(OBSIDIAN_FULL_NOTE)) {
    issues.push('AGENTS.md 未声明 Obsidian 的 01 Docs / AGENTS-full 为项目文档入口')
  }
  if (!indexText.includes(OBSIDIAN_INDEX_NOTE)) {
    issues.push('docs/README.md 未指向 Obsidian 的 01 Docs 索引')
  }

  const linkedFiles = new Set()
  const linkedDirs = new Set()
  for (const match of indexText.matchAll(LINK_RE)) {
    const raw = match[1].split('#', 1)[0].trim()
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue // 跳过空锚点与 URL
    const target = path.resolve(docsDir, raw)
    if (!existsSync(target)) {
      issues.push(`索引链接指向不存在的路径：${raw}`)
      continue
    }
    if (statSync(target).isDirectory()) linkedDirs.add(target)
    else linkedFiles.add(target)
  }

  for (const dir of MIGRATED_DIRS) {
    const full = path.join(docsDir, dir)
    if (existsSync(full) && listMarkdown(full).length > 0) {
      issues.push(`docs/${dir}/ 仍有 Markdown：设计 / 计划 / 审计 / 手册应写进 Obsidian 知识库`)
    }
  }

  // docs/README.md 自身即索引；data/ 等旁支目录由索引里的目录链接统一覆盖。
  const self = path.resolve(indexPath)
  for (const file of listMarkdown(docsDir)) {
    const resolved = path.resolve(file)
    if (resolved === self) continue
    const covered =
      linkedFiles.has(resolved) ||
      [...linkedDirs].some((dir) => resolved.startsWith(dir + path.sep))
    if (!covered) {
      issues.push(`仓库残留文档未被索引覆盖：docs/${path.relative(docsDir, file).split(path.sep).join('/')}`)
    }
  }

  return issues
}

function parseRoot(argv) {
  const idx = argv.indexOf('--root')
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1])
  return DEFAULT_ROOT
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  const issues = collectIndexIssues(parseRoot(process.argv.slice(2)))
  if (issues.length) {
    for (const issue of issues) console.error(`[check-doc-index] ${issue}`)
    process.exitCode = 1
  } else {
    console.log('[check-doc-index] 仓库残留文档索引自洽：无孤儿文档、无失效链接，Obsidian 入口已声明')
  }
}
