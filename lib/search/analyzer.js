import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { terminateProcessTree } from '../engine/process-tree.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEFAULT_ENTRY = path.join(pluginRoot, 'lib', 'engine', 'python', 'search_index.py')

export async function analyzeWorkspace({ workspace, python, signal, timeoutMs = 5000 }) {
  const command = String(python || process.env.DSH_CODEWIKI_PYTHON || 'python')
  const child = spawn(command, [DEFAULT_ENTRY, '--repo', workspace], {
    cwd: workspace,
    windowsHide: true,
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      CODEWIKI_NO_KEYRING: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let stopMessage = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const stop = (message) => {
      if (settled || stopMessage !== null) return
      stopMessage = message
      void Promise.resolve().then(() => terminateProcessTree(child.pid, { graceMs: 500 })).then(
        () => finish(new Error(message)),
        error => finish(new Error(`${message}; 进程终止失败：${error?.message || error}`)),
      )
    }
    const onAbort = () => stop('ABORTED: 代码索引分析已取消')
    const timer = setTimeout(
      () => stop(`INDEX_NOT_READY: FSoft 分析超过 ${timeoutMs}ms，请稍后重试`),
      timeoutMs,
    )
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000) })
    child.on('error', error => {
      if (stopMessage === null) finish(new Error(`INDEX_NOT_READY: 无法启动 FSoft 分析器：${error.message}`))
    })
    child.on('close', code => {
      if (settled || stopMessage !== null) return
      if (code !== 0) {
        finish(new Error(`INDEX_NOT_READY: FSoft 分析退出码 ${code}：${stderr.trim()}`))
        return
      }
      try {
        const value = JSON.parse(stdout)
        if (value.schemaVersion !== 1 || !Array.isArray(value.components) || !Array.isArray(value.calls)) {
          throw new Error('缺少 schemaVersion/components/calls')
        }
        finish(null, value)
      } catch (error) {
        finish(new Error(`INDEX_NOT_READY: FSoft 分析结果无效：${error.message}; ${stderr.trim()}`))
      }
    })
  })
}
