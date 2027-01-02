// 阶段模型解析：把「某阶段用哪个 provider/model/思考档位」算成一次请求的目标。
//
// 模型路由只在两处发生：
//   · llm-bridge.js  —— 引擎侧请求（cluster / articles 等阶段，按 currentStage 取目标）
//   · index.js deps.chat —— JS 侧语义校对（stage='proofread'）
// 两边共用这里的解析，避免各算各的出现分叉。

/** 解析 `"provider/model"` 引用；非法（缺斜杠/空段）返回 null。 */
export function parseModelRef(ref) {
  const s = String(ref ?? '').trim()
  const i = s.indexOf('/')
  if (i <= 0 || i === s.length - 1) return null
  return { provider: s.slice(0, i), model: s.slice(i + 1) }
}

/**
 * 某阶段的一次请求目标。
 *
 * 规则：
 *   · 阶段配了独立模型（modelByStage[stage] 合法）→ 用它；思考档位取
 *     effortByStage[stage]，留空 = 该模型默认档（不套主模型的全局兜底档，
 *     另一个模型的档位表未必有那个值）。
 *   · 没配 → 主模型 provider/model；档位取 effortByStage[stage]，留空用全局兜底档。
 */
export function stageTarget({ stage, modelByStage, effortByStage, provider, model, reasoningEffort } = {}) {
  const ref = parseModelRef(modelByStage?.[stage])
  const stageEffort = String(effortByStage?.[stage] ?? '').trim()
  if (ref) {
    return { provider: ref.provider, model: ref.model, reasoningEffort: stageEffort || undefined, overridden: true }
  }
  return { provider, model, reasoningEffort: stageEffort || reasoningEffort, overridden: false }
}
