const KIND_PRIORITY = { definition: 0, reference: 1, exact: 2, lexical: 3 }

export function graphPersonalization(components, calls, recentPaths, query) {
  const seeds = new Map()
  recentPaths.forEach((path, index) => seeds.set(path, (seeds.get(path) || 0) + 1 / (index + 1)))
  const paths = new Set(components.map(component => component.path))
  for (const component of components) {
    if (component.name === query) seeds.set(component.path, (seeds.get(component.path) || 0) + 1)
  }
  const totalSeed = [...seeds.values()].reduce((sum, value) => sum + value, 0)
  if (!totalSeed) return new Map()
  for (const [path, value] of seeds) {
    paths.add(path)
    seeds.set(path, value / totalSeed)
  }
  const outgoing = new Map()
  for (const call of calls) {
    if (!outgoing.has(call.callerPath)) outgoing.set(call.callerPath, new Set())
    outgoing.get(call.callerPath).add(call.calleePath)
    paths.add(call.callerPath)
    paths.add(call.calleePath)
  }
  let ranks = new Map([...paths].map(path => [path, seeds.get(path) || 0]))
  for (let iteration = 0; iteration < 30; iteration++) {
    const next = new Map([...paths].map(path => [path, 0.15 * (seeds.get(path) || 0)]))
    for (const [path, rank] of ranks) {
      const targets = [...(outgoing.get(path) || [])]
      if (!targets.length) {
        for (const [seed, weight] of seeds) next.set(seed, next.get(seed) + 0.85 * rank * weight)
        continue
      }
      for (const target of targets) next.set(target, next.get(target) + 0.85 * rank / targets.length)
    }
    ranks = next
  }
  return ranks
}

export function personalizeHits(hits, { recentPaths = [], graphScores = new Map() } = {}) {
  const recent = new Map(recentPaths.map((path, index) => [path, 1 / (index + 1)]))
  return hits.map((hit, index) => {
    const recentBoost = recent.get(hit.path) || 0
    const graphBoost = graphScores.get(hit.path) || 0
    return {
      hit: {
        ...hit,
        score: (hit.score || 0) * (1 + 0.2 * recentBoost + 0.15 * graphBoost),
        scoreBreakdown: { ...hit.scoreBreakdown, context: { recent: recentBoost, graph: graphBoost } },
      },
      index,
    }
  }).sort((a, b) => b.hit.score - a.hit.score || a.index - b.index).map(entry => entry.hit)
}

export function rrfFuse(sets, limit = 20) {
  const merged = new Map()
  for (const set of sets) {
    const weight = set.weight ?? 1
    set.hits.forEach((hit, index) => {
      const key = `${hit.path}:${hit.line}`
      const contribution = weight / (60 + index + 1)
      const current = merged.get(key)
      if (!current) {
        merged.set(key, {
          ...hit,
          score: contribution,
          scoreBreakdown: { ...hit.scoreBreakdown, rrf: contribution },
          matchedBy: [hit.kind],
        })
        return
      }
      current.score += contribution
      current.scoreBreakdown = {
        ...current.scoreBreakdown,
        ...hit.scoreBreakdown,
        rrf: current.score,
      }
      current.matchedBy = [...new Set([...current.matchedBy, hit.kind])]
      if ((KIND_PRIORITY[hit.kind] ?? 9) < (KIND_PRIORITY[current.kind] ?? 9)) {
        current.kind = hit.kind
        current.symbol = hit.symbol || current.symbol
        current.endLine = hit.endLine || current.endLine
      }
    })
  }
  return [...merged.values()].sort((a, b) =>
    b.score - a.score
    || (KIND_PRIORITY[a.kind] ?? 9) - (KIND_PRIORITY[b.kind] ?? 9)
    || a.path.localeCompare(b.path)
    || a.line - b.line,
  ).slice(0, limit)
}
