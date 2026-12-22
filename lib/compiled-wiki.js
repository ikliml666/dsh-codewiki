import fs from 'node:fs'
import path from 'node:path'

const HIDDEN_PREFIX = '_'

// 与搜索对 Wiki 文章的判据共用：CodeWiki.md，或 .codewiki 下路径段均不以 _ 开头的 .md。
export function isVisibleWikiPath(relativePath) {
  if (relativePath === 'CodeWiki.md') return true
  const parts = String(relativePath).split('/')
  return parts[0] === '.codewiki' && parts.at(-1).endsWith('.md')
    && parts.slice(1).every(part => !part.startsWith(HIDDEN_PREFIX))
}

// 有编译 Wiki 以 .codewiki 下存在可见文章为准，CodeWiki.md 单独存在不算；
// 目录不存在算没有，其它读盘错误向上抛，避免把权限/IO 故障误判成“未编译”。
export function hasCompiledWiki(cwd) {
  if (!cwd) return false
  const stack = [{ dir: path.join(cwd, '.codewiki'), rel: '.codewiki' }]
  while (stack.length) {
    const { dir, rel } = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw error
    }
    for (const entry of entries) {
      if (entry.name.startsWith(HIDDEN_PREFIX)) continue
      const childRel = `${rel}/${entry.name}`
      if (entry.isDirectory()) stack.push({ dir: path.join(dir, entry.name), rel: childRel })
      else if (entry.isFile() && isVisibleWikiPath(childRel)) return true
    }
  }
  return false
}
