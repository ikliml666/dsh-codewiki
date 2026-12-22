import fs from 'node:fs'
import path from 'node:path'

// “有编译 Wiki”以 .codewiki 下存在对外可见的文章为准：与搜索的可见性判据一致，
// 路径任一段以 "_" 开头（_index/_meta/_native-state 等）不算文章。CodeWiki.md 单独存在不算。
export function hasCompiledWiki(cwd) {
  if (!cwd) return false
  const stack = [path.join(cwd, '.codewiki')]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('_')) continue
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name))
      else if (entry.isFile() && entry.name.endsWith('.md')) return true
    }
  }
  return false
}
