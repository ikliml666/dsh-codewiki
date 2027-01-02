// 宿主模型 loopback 桥（阶段 1B 薄桥）。
//
// 职责只有一件事：把 FSoft 引擎发来的 OpenAI-compatible 请求，翻译成宿主的
// `llm.stream(GenerateOptions)`，再把 chunk 流翻译回 OpenAI 响应。
//
// 凭证边界（这是整个迁移最不能破的一条）：
//   · 桥**不读**任何凭证文件、**不接收**真实 api_key、**不转发** Authorization 头；
//   · 引擎侧只拿到 `http://127.0.0.1:<随机端口>/v1` 和一个占位 key
//     （`dsh-bridge-...`），占位 key 的唯一作用是让引擎的 OpenAI 客户端肯发请求；
//   · 真实凭证只存在于宿主 provider 内部——桥通过传入的 `llm` 对象间接触发，
//     自己从头到尾看不见它；
//   · 访问日志与错误日志只记 method/path/状态/耗时/请求 id，**不记** Authorization。
//
// 为什么必须 loopback + 随机端口 + 占位 key 校验：
//   桥等于「用宿主凭证换任意模型调用」的开关。绑定 127.0.0.1 阻断外网；随机端口让
//   同机其它进程猜不到；占位 key 校验挡住误连/端口扫描。三者缺一都等于把宿主凭证
//   开放给本机任意进程。
//
// 协议面（只实现引擎真正用到的部分，不假装完整 OpenAI）：
//   POST /v1/chat/completions   非流式（stream 缺省/false）与流式（stream: true）
//   GET  /v1/models             引擎/探针的连通性检查
//   GET  /healthz               桥自身存活（不含任何模型信息）

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { PLACEHOLDER_KEY_PATTERN, chunksToCompletion, toLlmRequest, streamChunkToSse, finishFailureToHttp } from './openai-bridge.js'
import { stageTarget } from './stage-models.js'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_BODY_BYTES = 32 * 1024 * 1024
// 连续空产出熔断阈值。真机实测正常任务最大游程 1、故障任务 27，中间没有过渡带。
const DEFAULT_EMPTY_STREAK_LIMIT = 3
// 上游可恢复错误（EMPTY_RESPONSE / 5xx 等）在桥内的最大重试次数。429 限流例外：
// 它不重试也不等待（见 isRateLimitFailure），由引擎判整轮结束、上层重新提交任务接力。
// 背景：pydantic-ai agent 层不会重试 ModelHTTPError，OpenAI SDK 默认 max_retries=2 的退避
// 又不足 1 秒，短暂 5xx/空响应很容易穿透成模块失败；桥内先做带 providerRetryAfterMs 的退避。
const DEFAULT_UPSTREAM_RETRIES = 4
// 持续失败（含不可自动恢复的 4xx 配置/额度错误被各叶子反复撞）时，连续达到该次数即熔断本轮，
// 避免每个叶子各自烧完重试预算（单次桥内重试最多 5 次，12 次即至少 60 次上游请求仍全败）。
const DEFAULT_UPSTREAM_BREAKER_LIMIT = 12

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    if (signal?.aborted) return done()
    signal?.addEventListener('abort', done, { once: true })
  })
}

function retryDelayMs(err, attempt, baseMs) {
  const hint = Number(err?.retryAfterMs)
  if (Number.isFinite(hint) && hint > 0) return Math.min(hint, 60000)
  return Math.min(baseMs * (2 ** attempt), 15000) + Math.floor(Math.random() * (baseMs < 100 ? 10 : 300))
}

// 429 限流：上游或池给出一段冷却时间（真机 wb-cn-cooldown 可达一小时）。
// 在桥内退避重试只会把这一轮拖死且照样撞 429；这里不再等待也不要它重试，立即回 429 给
// 引擎，由引擎侧 channel_breaker 判整轮结束，上层再自动重新提交任务接力。
// ACCOUNT_QUOTA/QUOTA（额度耗尽）不算限流：它也被映射成 429，但重提只会白撞上游。
const QUOTA_CODES = new Set(['ACCOUNT_QUOTA', 'QUOTA'])
export function isRateLimitFailure(failure) {
  if (!failure) return false
  const code = String(failure.code ?? '')
  if (QUOTA_CODES.has(code)) return false
  if (code === 'RATE_LIMIT') return true
  return Number(failure.status) === 429
}

// 上游渠道级访问拒绝（如池化账号 access_rejected [U002] / code 4011）常被映射成 429。
// 它与普通 RATE_LIMIT 完全不同：立刻重提照样被拒，密集重提只会 8 分钟撞 7 次全灭。
export function isChannelRejectionFailure(failure) {
  if (!failure) return false
  const text = `${failure.code ?? ''} ${failure.message ?? ''}`
  return /access_rejected|\[U002\]|\b4011\b/i.test(text)
}

// 从流式/非流式 chunk 列表汇总本轮工具调用摘要（只含工具名与参数前 40 字符，不含正文）。
function summarizeToolCalls(chunks) {
  const byIdx = new Map()
  for (const c of chunks) {
    if (c?.type !== 'tool-call-delta' && c?.type !== 'tool-call') continue
    const idx = Number(c.index) || 0
    const cur = byIdx.get(idx) ?? { name: '', args: '' }
    if (c.name) cur.name = String(c.name)
    if (c.type === 'tool-call' && c.input !== undefined) {
      cur.args = typeof c.input === 'string' ? c.input : JSON.stringify(c.input)
    } else if (c.argumentsDelta) {
      cur.args += String(c.argumentsDelta)
    }
    byIdx.set(idx, cur)
  }
  const out = []
  for (const [idx, v] of [...byIdx.entries()].sort((a, b) => a[0] - b[0])) {
    if (!v.name) continue
    let brief = ''
    try {
      const obj = JSON.parse(v.args || '{}')
      if (obj && typeof obj === 'object') {
        const pick = ['command', 'path', 'file_path', 'name', 'query', 'component_ids']
          .filter((k) => obj[k] !== undefined)
          .map((k) => `${k}=${Array.isArray(obj[k]) ? `[${obj[k].length}项]` : String(obj[k]).slice(0, 40)}`)
        brief = pick.join(' ')
      }
    } catch {
      brief = v.args.slice(0, 40).replace(/\s+/g, ' ')
    }
    out.push(brief ? `${v.name}(${brief})` : v.name)
    if (out.length >= 4) break
  }
  return out.join('; ').slice(0, 240)
}

// 从 Authorization 头里取出 bearer token。只用于**校验占位 key**，取完即弃，
// 绝不写入日志、绝不放进请求对象、绝不传给 llm。
function bearerOf(req) {
  const raw = req.headers?.authorization
  if (typeof raw !== 'string') return ''
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return m ? m[1].trim() : ''
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(text)
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (total > limit) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// 把上游异常翻译成 OpenAI 风格的错误体（引擎按 status + error.message 记账）。
function errorBody(message, type = 'bridge_error', code = null) {
  return { error: { message: String(message ?? 'unknown'), type, code: code ?? null } }
}

/**
 * 启动桥。返回 {url, placeholderKey, port, close(), stats()}。
 *
 * @param {object} opts
 * @param {{stream: Function}} opts.llm  宿主 llm 服务（只用 stream，不碰凭证）
 * @param {string} opts.provider         宿主 provider id（如 volces-ark）
 * @param {string} opts.model            模型 id（如 glm-5.3-flash）
 * @param {string} [opts.reasoningEffort]
 * @param {number} [opts.timeoutMs]      单次模型调用超时
 * @param {(entry:object)=>void} [opts.onLog]  结构化日志回调（**不含** Authorization）
 * @param {number} [opts.emptyStreakLimit]  连续空产出熔断阈值（默认 3，0 = 关闭）。
 *        上游连续这么多次 200 却零产出时，桥进入熔断态：后续请求不再转发上游，
 *        直接回 400 + `error.code='empty_response_breaker'`。400 是 openai SDK 唯一
 *        既不自动重试、也不进 pydantic fallback 分类的拒绝码；引擎侧读到该 code 就
 *        把整轮判停（channel_breaker.py）。已发出的调用照常计费，但后面成百次注定
 *        失败的调用不再烧额度。
 * @param {string} [opts.fallbackProvider] 备选提供商（与 fallbackModel 同时非空才启用）
 * @param {string} [opts.fallbackModel] 备选模型：主模型限流、渠道拒绝或持续失败/空产出时自动切换，本轮内粘滞使用
 * @param {string} [opts.fallbackReasoningEffort] 备选模型思考档位（留空用备选模型默认档位）
 */
export function startLlmBridge({ llm, provider, model, reasoningEffort, fallbackProvider = '', fallbackModel = '', fallbackReasoningEffort = '', effortByStage = {}, modelByStage = {}, timeoutMs = DEFAULT_TIMEOUT_MS, emptyStreakLimit = DEFAULT_EMPTY_STREAK_LIMIT, upstreamRetries = DEFAULT_UPSTREAM_RETRIES, upstreamBreakerLimit = DEFAULT_UPSTREAM_BREAKER_LIMIT, onLog } = {}) {
  if (!llm || typeof llm.stream !== 'function') throw new Error('startLlmBridge: 需要宿主 llm 服务（llm.stream）')
  if (!provider) throw new Error('startLlmBridge: 需要 provider')
  if (!model) throw new Error('startLlmBridge: 需要 model')

  // 占位 key 每次启动随机生成：不复用、不落盘、不进日志。
  const placeholderKey = `dsh-bridge-${randomBytes(32).toString('hex')}`
  // emptyResponses：上游 200 但一个产出型 chunk 都没有的调用次数。这是「引擎说这页
  // 无需改动、实际一篇文章没写」的唯一可量化源头——没有它，只能靠翻 chunk 日志数条数。
  //
  // emptyStreak：连续空产出的当前游程。真机数据里正常任务的最大游程是 1（偶发一次后立刻
  // 恢复正常），而故障任务（job-mw80h05t-2）是 27 次连续空返回——两者之间没有过渡带，
  // 阈值 3 既不会误伤正常任务，又能在故障第 4 次请求时停手。
  // 熔断后 rejectedAfterBreak：被挡下的请求数，不进 emptyResponses（它们压根没打上游）。
  const stats = { requests: 0, stageRequests: {}, streamRequests: 0, authRejected: 0, failures: 0, emptyResponses: 0, emptyStreak: 0, emptyStreakMax: 0, rejectedAfterBreak: 0, tripped: false, lastError: null, upstreamErrors: 0, upstreamRetries: 0, upstreamErrorStreak: 0, rateLimitFailures: 0, lastRateLimit: null, switchesToFallback: 0, fallbackRequests: 0, usedFallback: false, inputTokens: 0, outputTokens: 0, cachedTokens: 0 }
  const log = (entry) => { try { onLog?.(entry) } catch { /* 日志失败不影响请求 */ } }
  const streakLimit = Math.max(0, Math.floor(Number(emptyStreakLimit) || 0))
  const retryBudget = Math.max(0, Math.floor(Number(upstreamRetries) || 0))
  const upstreamBreaker = Math.max(1, Math.floor(Number(upstreamBreakerLimit) || DEFAULT_UPSTREAM_BREAKER_LIMIT))

  const fbProvider = String(fallbackProvider ?? '').trim()
  const fbModel = String(fallbackModel ?? '').trim()
  const fbEffort = String(fallbackReasoningEffort ?? '').trim()
  const hasFallback = Boolean(fbProvider && fbModel)
  // 本轮内主模型一旦不可用即粘滞切到备选，后续请求直接打备选，不再反复撞主模型。
  let activeTarget = 'primary'
  const switchToFallback = (reason, failed = { provider, model }, failedStage = '') => {
    activeTarget = 'fallback'
    stats.switchesToFallback++
    stats.usedFallback = true
    stats.emptyStreak = 0
    stats.upstreamErrorStreak = 0
    log({
      at: new Date().toISOString(),
      kind: 'model-switch',
      detail: `${failedStage ? `阶段 ${failedStage} 的` : ''}模型 ${failed.provider}/${failed.model} 不可用（${String(reason).slice(0, 200)}），已切换至备选模型 ${fbProvider}/${fbModel}，本轮后续请求继续使用备选模型`,
    })
  }

  const noteUpstreamFailure = (err) => {
    stats.upstreamErrors++
    stats.upstreamErrorStreak++
    stats.lastError = `${err.code}: ${err.message}`.slice(0, 400)
    log({
      at: new Date().toISOString(),
      kind: 'upstream-error',
      detail: `上游错误（${err.code}，HTTP ${err.status}）：${err.message.slice(0, 200)}`,
    })
    if (stats.upstreamErrorStreak >= upstreamBreaker && !stats.tripped) {
      stats.tripped = true
      log({
        at: new Date().toISOString(),
        kind: 'empty-breaker',
        detail: `模型通道持续上游失败达 ${stats.upstreamErrorStreak} 次，已熔断本轮：后续请求不再转发上游`,
      })
    }
  }

  // 空产出的同义词：一次调用既没正文、也没工具调用。只吃 reasoning 的调用也算空——
  // 它既不能让引擎写文章，也已经在计费，正是要熔断掉的那种。
  //
  // 计数用**衰减**而不是「有产出即清零」，与引擎侧 channel_breaker 保持同一语义：
  // 多个环节共享通道时一个模块异常、其他模块还在正常写，清零语义会
  // 让健康流量不断把故障计数冲回 0，熔断永不触发；衰减语义下空产出与正常产出 1:1
  // 交替时计数持平，故障占比过半才持续上涨，通道真恢复（持续有产出）时照样归零。
  const noteOutcome = (producedContent) => {
    if (producedContent) {
      stats.emptyStreak = Math.max(0, stats.emptyStreak - 1)
      return
    }
    stats.emptyResponses++
    stats.emptyStreak++
    if (stats.emptyStreak > stats.emptyStreakMax) stats.emptyStreakMax = stats.emptyStreak
    if (streakLimit > 0 && stats.emptyStreak >= streakLimit && !stats.tripped) {
      if (activeTarget === 'primary' && hasFallback) return
      stats.tripped = true
      log({
        at: new Date().toISOString(),
        kind: 'empty-breaker',
        detail: `模型通道空产出压力达 ${stats.emptyStreak}（上游 200 却无正文、无工具调用），已熔断：后续请求不再转发上游`,
      })
    }
  }

  // 当前引擎阶段：native-run 在 onProgress 里同步过来，桥按阶段选模型与档位。
  // 缺省用主模型 + reasoningEffort（兜底），环节没单独配时行为与之前完全一致。
  let currentStage = ''
  const targetOf = (stage) => stageTarget({ stage, modelByStage, effortByStage, provider, model, reasoningEffort })
  const setStage = (stage) => { currentStage = String(stage ?? '').trim() }

  const server = createServer(async (req, res) => {
    const started = Date.now()
    // 请求开始时的阶段快照：请求在途时引擎可能已推进到下一阶段，日志/记账要按发出时算。
    const requestStage = currentStage
    const pathName = String(req.url ?? '').split('?')[0]
    // 每个请求收到的 chunk 类型计数。这是判断「模型真的返回空」与「桥丢包」的唯一手段：
    // 没有它，一次空产出既可能是上游没给内容，也可能是我们没把 tool-call 转出去。
    // 只记类型名与条数，正文一律不落日志（可能含源码与文章内容）。
    let chunkKinds = {}
    let chunkTotal = 0
    let usageSeen = null
    // 首个产出型 chunk（正文/工具调用）到达的时刻：ttftMs = 首 token 等待，
    // decodeMs = 从首个产出版分片到收尾的生成时间。吞吐要看生成阶段，不能把等待算进去。
    let firstProduceAt = 0
    // 产出型 chunk：正文或工具调用。只有 reasoning / usage / finish 的调用等于「模型
    // 什么也没做」，引擎却会把它记成这一页无需改动。
    let produced = false
    let responseChunks = []
    const finish = (status) => {
      const tools = status === 200 ? summarizeToolCalls(responseChunks) : ''
      log({
        at: new Date().toISOString(),
        method: req.method,
        path: pathName,
        status,
        ms: Date.now() - started,
        ...(requestStage ? { stage: requestStage } : {}),
        ...(tools ? { tools } : {}),
        ...(firstProduceAt ? { ttftMs: firstProduceAt - started, decodeMs: Date.now() - firstProduceAt } : {}),
        ...(chunkTotal ? { chunks: chunkKinds, chunkTotal } : {}),
        ...(usageSeen ? { usage: usageSeen } : {}),
      })
    }
    // 只在「上游正常结束」的出口调用：中途失败已经由 failures 记账，不该再算空产出，
    // 也不该把熔断游程清零——一次网络失败不代表模型恢复了。
    const markProduced = () => noteOutcome(produced)

    try {
      if (req.method === 'GET' && pathName === '/healthz') {
        finish(200)
        return sendJson(res, 200, { ok: true, provider, model })
      }

      // 所有 /v1 请求都必须带占位 key：这是桥唯一的准入闸门。
      if (pathName.startsWith('/v1')) {
        const token = bearerOf(req)
        if (!PLACEHOLDER_KEY_PATTERN.test(token) || token !== placeholderKey) {
          stats.authRejected++
          finish(401)
          // 错误体里不回显收到的 key（哪怕它是错的）——避免把用户误配的真实 key 写进日志
          return sendJson(res, 401, errorBody('invalid bridge key', 'invalid_request_error', 'invalid_api_key'))
        }
      }

      if (req.method === 'GET' && pathName === '/v1/models') {
        finish(200)
        return sendJson(res, 200, { object: 'list', data: [{ id: model, object: 'model', owned_by: provider }] })
      }

      if (req.method !== 'POST' || pathName !== '/v1/chat/completions') {
        finish(404)
        return sendJson(res, 404, errorBody(`unsupported route: ${pathName}`, 'invalid_request_error'))
      }

      // 熔断：连续空产出到头后不再转发上游。这一层必须在读 body 与建立会话记录之前——
      // 被挡下的请求既不该进上游计费，也不该在面板上再长出一条「这条请求干了什么」的记录
      // （它们根本没有向模型发出任何东西）。
      //
      // 状态码选 400 而不是 502/503：引擎侧的 openai SDK 只对 408/409/429/>=500 自动
      // 重试（_base_client.py:843-863），>=500 还会被 pydantic-ai 归成
      // ModelUnavailableError 命中 FallbackModel 的 fallback_on，等于让同一条坏上游再烧
      // 一遍。400 是唯一「既不重试、也不进 fallback 分类」的 4xx。引擎侧据此在
      // channel_breaker 里把整轮判停（读 error.code 的 empty_response_breaker）。
      if (stats.tripped) {
        stats.rejectedAfterBreak++
        finish(400)
        return sendJson(res, 400, errorBody(
          `模型通道已熔断：连续 ${stats.upstreamErrorStreak >= upstreamBreaker ? `上游失败 ${stats.upstreamErrorStreak} 次` : `空产出 ${stats.emptyStreak} 次`}，本轮不再向上游发请求`,
          'bridge_error', 'empty_response_breaker',
        ))
      }

      stats.requests++
      if (requestStage) stats.stageRequests[requestStage] = (stats.stageRequests[requestStage] ?? 0) + 1
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        stats.failures++
        finish(400)
        return sendJson(res, 400, errorBody('请求体不是合法 JSON', 'invalid_request_error'))
      }

      let options
      const primaryStage = requestStage
      const primary = targetOf(primaryStage)
      try {
        options = toLlmRequest({ provider: primary.provider, model: primary.model, reasoningEffort: primary.reasoningEffort, body })
      } catch (err) {
        stats.failures++
        stats.lastError = String(err?.message ?? err)
        finish(400)
        return sendJson(res, 400, errorBody(err?.message ?? err, 'invalid_request_error'))
      }
      const wantsStream = body?.stream === true
      if (wantsStream) stats.streamRequests++

      const sseHeaders = () => ({
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const flushBufferedSse = (buffered, frameModel) => {
        if (!res.headersSent) res.writeHead(200, sseHeaders())
        for (const item of buffered) {
          for (const frame of streamChunkToSse(item, { id: `chatcmpl-${started}`, model: frameModel, created: started })) {
            res.write(frame)
          }
        }
      }
      const sendHttpError = (err) => {
        stats.failures++
        stats.lastError = `${err.code}: ${err.message}`.slice(0, 400)
        if (wantsStream && res.headersSent) {
          // 流已写出正文/工具分片后不能再改 HTTP 状态码或重发（会重复拼接正文/参数）：
          // 发 OpenAI 标准流内 error 对象，code 用十进制状态码让 pydantic-ai stream_error 还原状态。
          res.write(`data: ${JSON.stringify(errorBody(`[${err.code}] ${err.message}`, err.type, String(err.status)))}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          finish(err.status)
          return
        }
        finish(err.status)
        sendJson(res, err.status, errorBody(err.message, err.type, err.code))
      }

      // 请求级取消信号：客户端断连（响应未写完就 close）在整个请求周期（含重试退避）有效。
      const reqAc = new AbortController()
      const onClientGone = () => {
        if (!res.writableEnded) reqAc.abort()
      }
      res.on('close', onClientGone)
      const finishClientGone = () => {
        stats.failures++
        stats.lastError = 'client disconnected'
        finish(499)
        if (!res.writableEnded) {
          if (!res.headersSent) sendJson(res, 499, errorBody('客户端连接已关闭', 'upstream_error'))
          else res.end()
        }
      }

      // 桥内退避重试循环：单次引擎请求内部最多试 (1 + retryBudget) 次。
      for (let attempt = 0; ; attempt++) {
        const onFallback = activeTarget === 'fallback'
        if (onFallback) stats.fallbackRequests = (stats.fallbackRequests || 0) + 1
        let reqOptions
        try {
          reqOptions = onFallback
            ? toLlmRequest({ provider: fbProvider, model: fbModel, reasoningEffort: fbEffort || undefined, body })
            : options
        } catch (err) {
          stats.failures++
          finish(400)
          return sendJson(res, 400, errorBody(err?.message ?? err, 'invalid_request_error'))
        }
        const currentModel = onFallback ? fbModel : primary.model
        const ac = new AbortController()
        const onReqAbort = () => ac.abort()
        reqAc.signal.addEventListener('abort', onReqAbort, { once: true })
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          ac.abort()
        }, timeoutMs)

        const chunks = []
        // 本次 attempt 实际消耗的 token：流中途断开或切备选重发时，前面 attempt 烧掉的
        // token 也是真实成本，必须逐次累加进桥统计（引擎崩了账本丢了也能从桥兜底）。
        const attemptUsage = { input: 0, output: 0, cached: 0 }
        let attemptProduced = false
        let failure = null
        // 流式在首个正文/工具分片前先攒着：如果失败只带 reasoning/usage/finish 就来了，
        // 尚未写 200 头，就能直接回 HTTP 状态码让 OpenAI SDK 按状态重试。
        let buffered = []
        let streamLive = false

        try {
          for await (const chunk of llm.stream({ ...reqOptions, signal: ac.signal })) {
            if (ac.signal.aborted) throw new Error(timedOut ? 'upstream timeout' : 'client aborted')
            chunkTotal++
            const kind = String(chunk?.type ?? 'unknown')
            chunkKinds[kind] = (chunkKinds[kind] ?? 0) + 1
            if (chunk?.type === 'usage') {
              usageSeen = {
                input: chunk.usage?.inputTokens ?? null,
                output: chunk.usage?.outputTokens ?? null,
                cacheRead: chunk.usage?.cacheReadTokens ?? null,
                cacheWrite: chunk.usage?.cacheWriteTokens ?? null,
              }
              attemptUsage.input = Number(chunk.usage?.inputTokens) || attemptUsage.input
              attemptUsage.output = Number(chunk.usage?.outputTokens) || attemptUsage.output
              attemptUsage.cached = Number(chunk.usage?.cacheReadTokens) || attemptUsage.cached
            }
            if (chunk?.type === 'finish') {
              const ff = finishFailureToHttp(chunk.reason)
              if (ff) {
                failure = ff
                break
              }
            }
            chunks.push(chunk)
            const isProducing = chunk?.type === 'text-delta' || chunk?.type === 'tool-call-delta'
            if (isProducing) {
              attemptProduced = true
              if (!firstProduceAt) firstProduceAt = Date.now()
            }
            if (wantsStream) {
              if (!streamLive && isProducing) {
                streamLive = true
                flushBufferedSse(buffered, currentModel)
                buffered = []
              }
              if (streamLive) {
                for (const frame of streamChunkToSse(chunk, { id: `chatcmpl-${started}`, model: currentModel, created: started })) {
                  res.write(frame)
                }
              } else {
                buffered.push(chunk)
              }
            }
          }
        } catch (err) {
          if (reqAc.signal.aborted) {
            clearTimeout(timer)
            reqAc.signal.removeEventListener('abort', onReqAbort)
            res.off('close', onClientGone)
            return finishClientGone()
          }
          failure = timedOut
            ? { status: 504, message: `上游模型调用超时（${timeoutMs}ms）`, code: 'TIMEOUT', type: 'upstream_error', retryable: true }
            : {
              status: 502,
              message: String(err?.message ?? err),
              code: String(err?.code ?? 'UPSTREAM_STREAM_ERROR'),
              type: 'upstream_error',
              retryable: true,
              retryAfterMs: err?.providerRetryAfterMs ?? err?.retryAfterMs,
            }
        } finally {
          clearTimeout(timer)
          reqAc.signal.removeEventListener('abort', onReqAbort)
          stats.inputTokens += attemptUsage.input
          stats.outputTokens += attemptUsage.output
          stats.cachedTokens += attemptUsage.cached
        }

        // 上游流被 signal 中止后可能不抛错而直接结束迭代：若异常退出（超时/取消）却无 failure，绝不能落进 200 成功出口。
        if (!failure && ac.signal.aborted) {
          if (reqAc.signal.aborted) {
            res.off('close', onClientGone)
            return finishClientGone()
          }
          if (timedOut) {
            failure = { status: 504, message: `上游模型调用超时（${timeoutMs}ms）`, code: 'TIMEOUT', type: 'upstream_error', retryable: true }
          }
        }
        if (reqAc.signal.aborted) {
          res.off('close', onClientGone)
          return finishClientGone()
        }

        if (failure) {
          // 主模型不可用：有备选模型且本轮尚未切换时，先切备选并重发当前请求。
          // 覆盖普通 429 限流、access_rejected 渠道拒绝（均映射为 429）与重试耗尽的上游故障；
          // 切到备选后不再回跳，避免两个模型在故障期来回抖动。
          const modelUnavailable = isRateLimitFailure(failure) || failure.status === 401 || failure.status === 403 || failure.status === 404 || (failure.retryable && attempt >= retryBudget)
          // 流已写出正文后不能重发：客户端已收到半截内容，换备选重发会拼接两份正文。
          // 并发场景：本请求在切换前已开始打主模型（onFallback=false），另一请求先切了备选，
          // 本请求回来仍拿到主模型 429 时也要直接改打备选，不能透传给引擎触发整轮限流判停。
          if (!onFallback && hasFallback && !(wantsStream && streamLive) && modelUnavailable) {
            if (activeTarget === 'primary') switchToFallback(`${failure.code ?? failure.status}: ${failure.message}`, primary, primaryStage)
            attempt = -1
            continue
          }
          // 429 限流：不等待、不重试。立即判本次请求失败并把 429 回给引擎；引擎的
          // channel_breaker 据此判整轮结束，上层再自动重新提交任务接力（见 index.js）。
          if (isRateLimitFailure(failure)) {
            stats.rateLimitFailures++
            const channelRejection = isChannelRejectionFailure(failure)
            stats.lastRateLimit = {
              status: Number(failure.status) || 429,
              code: String(failure.code ?? 'RATE_LIMIT'),
              message: String(failure.message ?? '').slice(0, 500),
              ...(channelRejection ? { channelRejection: true } : {}),
              retryAfterMs: Number.isFinite(Number(failure.retryAfterMs)) && Number(failure.retryAfterMs) > 0 ? Number(failure.retryAfterMs) : null,
              at: new Date().toISOString(),
            }
            noteUpstreamFailure(failure)
            sendHttpError(failure)
            res.off('close', onClientGone)
            return
          }
          // 如果流式已经写出部分正文后失败，不重试（避免正文重复），直接发流内 error。
          if (wantsStream && streamLive) {
            noteUpstreamFailure(failure)
            sendHttpError(failure)
            res.off('close', onClientGone)
            return
          }
          if (failure.retryable && attempt < retryBudget && !stats.tripped) {
            stats.upstreamRetries++
            const delay = retryDelayMs(failure, attempt, 800)
            log({
              at: new Date().toISOString(),
              kind: 'upstream-retry',
              detail: `上游 ${failure.code}（第 ${attempt + 1}/${retryBudget} 次重试，${Math.round(delay)}ms 后重发）`,
            })
            await sleep(delay, reqAc.signal)
            if (reqAc.signal.aborted) {
              res.off('close', onClientGone)
              return finishClientGone()
            }
            continue
          }
          noteUpstreamFailure(failure)
          sendHttpError(failure)
          res.off('close', onClientGone)
          return
        }

        // 成功：上游恢复了，失败压力清零；正文产出同时衰减空产出游程。
        responseChunks = chunks
        produced = attemptProduced
        stats.upstreamErrorStreak = 0
        markProduced()
        // 主模型空产出压力已到阈值：不立刻熔断整轮，先切备选模型再试一次（仅限切换时未开流）。
        if (!produced && !(wantsStream && streamLive) && activeTarget === 'primary' && hasFallback && streakLimit > 0 && stats.emptyStreak >= streakLimit) {
          switchToFallback(`连续 ${stats.emptyStreak} 次空产出`, primary, primaryStage)
          attempt = -1
          continue
        }
        if (wantsStream) {
          if (!streamLive) flushBufferedSse(buffered, currentModel)
          res.write('data: [DONE]\n\n')
          res.end()
        }
        finish(200)
        res.off('close', onClientGone)
        if (wantsStream) return
        return sendJson(res, 200, chunksToCompletion({ id: `chatcmpl-${started}`, model: currentModel, chunks }))
      }
    } catch (err) {
      stats.failures++
      stats.lastError = String(err?.message ?? err)
      finish(500)
      if (!res.headersSent) sendJson(res, 500, errorBody(err?.message ?? err, 'bridge_error'))
      else res.end()
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        placeholderKey,
        port,
        stats: () => ({ ...stats }),
        setStage,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}
