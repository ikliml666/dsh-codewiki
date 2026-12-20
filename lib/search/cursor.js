function signature(args, mode, query) {
  return JSON.stringify({
    query,
    mode,
    corpus: args.corpus || 'code',
    path: args.path || '',
    include: args.include || '',
    limit: args.limit || 20,
  })
}

function parse(cursor) {
  try {
    return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
  } catch {
    throw new Error('INVALID_SEARCH_CURSOR: cursor 不是有效的分页游标')
  }
}

export function requestedHitCount(args, mode, query) {
  const limit = args.limit || 20
  if (!args.cursor) return limit + 1
  const cursor = parse(args.cursor)
  if (cursor.signature !== signature(args, mode, query)) {
    throw new Error('INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配')
  }
  if (!Number.isInteger(cursor.offset) || cursor.offset < 0) {
    throw new Error('INVALID_SEARCH_CURSOR: cursor 偏移无效')
  }
  return cursor.offset + limit + 1
}

export function cursorPage(hits, args, mode, query, revision) {
  const limit = args.limit || 20
  let offset = 0
  if (args.cursor) {
    const cursor = parse(args.cursor)
    if (cursor.signature !== signature(args, mode, query)) {
      throw new Error('INVALID_SEARCH_CURSOR: cursor 与当前查询参数不匹配')
    }
    if (cursor.revision !== revision) {
      throw new Error('STALE_SEARCH_RESULT: 分页期间结果已变化，请重新搜索')
    }
    offset = cursor.offset
  }
  const page = hits.slice(offset, offset + limit)
  const nextCursor = hits.length > offset + limit
    ? Buffer.from(JSON.stringify({
        signature: signature(args, mode, query),
        offset: offset + limit,
        revision,
      })).toString('base64url')
    : null
  return { hits: page, nextCursor }
}