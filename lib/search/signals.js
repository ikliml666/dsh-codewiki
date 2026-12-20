import path from 'node:path'
import { normalizeWorkspace, toPosixPath } from './store.js'

export function createContextSignals() {
  const histories = new WeakMap()
  return {
    record(agent, workspace, filePath) {
      if (!agent || !filePath) return
      const root = normalizeWorkspace(workspace)
      const absolute = path.resolve(root, String(filePath))
      if (absolute !== root && !absolute.startsWith(root + path.sep)) return
      const relative = toPosixPath(path.relative(root, absolute))
      const previous = histories.get(agent) || []
      const next = [relative, ...previous.filter(item => item !== relative)].slice(0, 20)
      histories.set(agent, next)
    },
    recent(agent) {
      return agent ? (histories.get(agent) || []) : []
    },
    version(agent) {
      return agent ? (histories.get(agent) || []).join('|') : ''
    },
  }
}