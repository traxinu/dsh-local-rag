import path from 'node:path'
import { openRagDatabase, indexFileExists, readIndexSummary } from './database.js'
import { documentMatchesFilter, normalizeTags, storedTags } from './document-meta.js'
import { embedTexts } from './embedding.js'
import { decodeVector, dotProduct, normalizeVector } from './vectors.js'

const RRF_K = 60
const MAX_TOP_K = 10

const ENGLISH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is',
  'it', 'of', 'on', 'or', 'the', 'to', 'what', 'when', 'where', 'which', 'who', 'why',
  'with', 'this', 'that', 'these', 'those',
])
const CJK_STOPWORDS = new Set([
  '的', '了', '吗', '呢', '和', '与', '及', '或', '在', '中', '是', '有', '把', '对', '将', '用',
  '这', '那', '我', '你', '他', '它', '如何', '怎么', '怎样', '什么', '为什么', '是否', '可以',
  '能否', '请问', '这个', '那个', '哪些', '哪个', '一下', '是不是', '有没有', '以及', '关于',
])

function clampTopK(value) {
  if (value === undefined || value === null) return 5
  if (!Number.isInteger(value)) return 5
  return Math.min(MAX_TOP_K, Math.max(1, value))
}

function clampContext(value) {
  if (value === undefined || value === null) return 0
  if (!Number.isInteger(value)) return 0
  return Math.min(2, Math.max(0, value))
}

export function queryTerms(query) {
  const lower = query.toLowerCase()
  const raw = lower.match(/[a-z0-9]+|[\u3400-\u9fff]+/g) ?? []
  const terms = []
  for (const token of raw) {
    const isCjk = /^[\u3400-\u9fff]+$/.test(token)
    if (isCjk ? CJK_STOPWORDS.has(token) : ENGLISH_STOPWORDS.has(token)) continue
    terms.push(token)
    if (isCjk && token.length >= 3) {
      for (let i = 0; i < token.length - 1; i++) {
        const bigram = token.slice(i, i + 2)
        if (!CJK_STOPWORDS.has(bigram)) terms.push(bigram)
      }
    }
  }
  if (terms.length === 0) terms.push(...raw)
  return [...new Set(terms)]
}

function countOccurrences(haystack, needle) {
  if (needle === '') return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = haystack.indexOf(needle, from)
    if (index === -1) return count
    count++
    from = index + needle.length
  }
}

function scoreCandidates(rows, terms, query, limit) {
  const phrase = query.trim().toLowerCase()
  const scored = []
  for (const row of rows) {
    const content = String(row.content ?? '').toLowerCase()
    const heading = String(row.heading ?? '').toLowerCase()
    let matched = 0
    let hits = 0
    for (const term of terms) {
      const contentHits = countOccurrences(content, term)
      const headingHits = countOccurrences(heading, term)
      if (contentHits + headingHits > 0) {
        matched++
        hits += contentHits + headingHits * 3
      }
    }
    if (matched === 0) continue
    if (phrase.length >= 2 && (content.includes(phrase) || heading.includes(phrase))) hits += 5
    scored.push({ row, matched, hits })
  }
  scored.sort((a, b) => b.matched - a.matched || b.hits - a.hits || a.row.id - b.row.id)
  return scored.slice(0, limit).map(entry => entry.row)
}

function ftsCandidateRows(db, terms) {
  const longTerms = terms.filter(term => term.length >= 3)
  if (longTerms.length === 0) return null
  const match = longTerms
    .map(term => `"${term.replaceAll('"', '""')}"`)
    .join(' AND ')
  try {
    return db.prepare(
      'SELECT c.id, c.doc_path, c.heading, c.content, c.line_start, c.line_end, d.title, d.collection, d.tags '
      + 'FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid '
      + 'JOIN documents d ON d.path = c.doc_path '
      + 'WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 60',
    ).all(match)
  } catch {
    return null
  }
}

function keywordSearch(db, query, limit, filter = null) {
  const terms = queryTerms(query)
  if (terms.length === 0) return []
  const candidateLimit = Math.max(limit * 4, 40)

  const fromFts = ftsCandidateRows(db, terms)
  const applyFilter = rows => filter === null ? rows : rows.filter(row => documentMatchesFilter(row, filter))
  let candidates = null
  if (fromFts !== null && fromFts.length > 0) {
    candidates = applyFilter(fromFts)
  }
  if (candidates === null || candidates.length === 0) {
    candidates = applyFilter(db.prepare(
      'SELECT c.id, c.doc_path, c.heading, c.content, c.line_start, c.line_end, d.title, d.collection, d.tags '
      + 'FROM chunks c JOIN documents d ON d.path = c.doc_path',
    ).all())
  }
  return scoreCandidates(candidates, terms, query, candidateLimit)
}

function vectorSearch(db, queryVector, model, limit, filter = null) {
  const normalizedQuery = normalizeVector(queryVector)
  const rows = db.prepare(
    'SELECT c.id, c.doc_path, c.heading, c.content, c.line_start, c.line_end, d.title, d.collection, d.tags, '
    + 'e.dimensions, e.vector '
    + 'FROM embeddings e '
    + 'JOIN chunks c ON c.content_hash = e.content_hash '
    + 'JOIN documents d ON d.path = c.doc_path '
    + 'WHERE e.model = ?',
  ).all(model)

  const hits = []
  for (const row of rows) {
    if (filter !== null && !documentMatchesFilter(row, filter)) continue
    let vector
    try {
      vector = decodeVector(row.vector)
    } catch {
      continue
    }
    if (vector.length !== normalizedQuery.length) continue
    const similarity = dotProduct(normalizedQuery, vector)
    if (Number.isFinite(similarity)) hits.push({ row, similarity })
  }
  hits.sort((a, b) => b.similarity - a.similarity || a.row.id - b.row.id)
  return hits.slice(0, limit).map(hit => hit.row)
}

function fuse(kwRows, vecRows, topK) {
  const merged = new Map()
  const add = (rows, key) => {
    rows.forEach((row, index) => {
      let entry = merged.get(row.id)
      if (entry === undefined) {
        entry = { row, score: 0 }
        merged.set(row.id, entry)
      }
      entry.score += 1 / (RRF_K + index + 1)
      entry[key] = index + 1
    })
  }
  add(kwRows, 'keywordRank')
  add(vecRows, 'vectorRank')
  const ordered = [...merged.values()].sort((a, b) => b.score - a.score
    || (a.keywordRank ?? Number.MAX_SAFE_INTEGER) - (b.keywordRank ?? Number.MAX_SAFE_INTEGER)
    || a.row.id - b.row.id)
  return ordered.slice(0, topK)
}

function makeResult(row, config, score) {
  return {
    chunkId: row.id,
    path: path.join(config.docsDir, row.doc_path),
    title: row.title ?? '',
    heading: row.heading ?? '',
    collection: row.collection ?? '',
    tags: storedTags(row.tags),
    lineStart: row.line_start,
    lineEnd: row.line_end,
    score,
    content: row.content,
  }
}

/**
 * Search the local index. `mode` is 'hybrid' (default), 'keyword', or 'semantic'.
 * Hybrid fuses keyword and semantic rankings with reciprocal-rank fusion.
 * A failed embedding request degrades to keyword search with a note instead of
 * failing the whole call.
 */
export async function searchKnowledge(config, options = {}) {
  const query = typeof options.query === 'string' ? options.query.trim() : ''
  if (query === '') throw new Error('kb_search requires a non-empty query string')
  const topK = clampTopK(options.topK)
  const collection = typeof options.collection === 'string' && options.collection.trim() !== ''
    ? options.collection.trim()
    : ''
  const tags = options.tags === undefined || options.tags === null ? [] : normalizeTags(options.tags)
  const filter = collection === '' && tags.length === 0 ? null : { collection, tags }
  const requestedMode = options.mode === undefined ? 'hybrid' : String(options.mode)
  if (requestedMode !== 'hybrid' && requestedMode !== 'keyword' && requestedMode !== 'semantic') {
    throw new Error(`kb_search mode must be hybrid, keyword, or semantic (got ${requestedMode})`)
  }

  if (!indexFileExists(config.dbPath)) {
    return {
      query,
      mode: 'keyword',
      results: [],
      note: 'Knowledge base index does not exist yet. Call kb_reindex first.',
    }
  }

  const db = openRagDatabase(config.dbPath)
  try {
    const summary = readIndexSummary(db)
    if (summary.indexedAt === null) {
      return {
        query,
        mode: 'keyword',
        results: [],
        note: 'Knowledge base index is empty. Call kb_reindex after adding documents to the docs folder.',
      }
    }

    const warnings = []
    let effectiveMode = requestedMode
    if (effectiveMode !== 'keyword') {
      if (config.embedding === null || config.embedding === undefined) {
        warnings.push('Embedding is not configured; using keyword search only.')
        effectiveMode = 'keyword'
      } else if (summary.embeddingModel !== config.embedding.model) {
        warnings.push(
          `The index uses embedding model ${summary.embeddingModel || '(none)'}, not ${config.embedding.model}. `
          + 'Run kb_reindex to rebuild it for this model; using keyword search for now.',
        )
        effectiveMode = 'keyword'
      }
    }

    const candidateLimit = Math.max(topK * 4, 20)
    const kwRows = keywordSearch(db, query, candidateLimit, filter)

    let vecRows = []
    if (effectiveMode !== 'keyword') {
      try {
        const vectors = await embedTexts([query], config.embedding, { signal: options.signal })
        vecRows = vectorSearch(db, vectors[0], config.embedding.model, candidateLimit, filter)
        if (vecRows.length === 0 && filter === null) {
          warnings.push('No embeddings were found for the configured model. Run kb_reindex to populate them.')
        }
      } catch (error) {
        warnings.push(`Semantic search failed; using keyword search only: ${error.message}`)
        effectiveMode = 'keyword'
        vecRows = []
      }
    }

    let ordered
    if (effectiveMode === 'keyword') {
      ordered = fuse(kwRows, [], topK)
    } else if (effectiveMode === 'semantic') {
      ordered = fuse([], vecRows, topK)
    } else if (kwRows.length === 0) {
      ordered = fuse([], vecRows, topK)
    } else if (vecRows.length === 0) {
      ordered = fuse(kwRows, [], topK)
    } else {
      ordered = fuse(kwRows, vecRows, topK)
    }

    return {
      query,
      mode: effectiveMode,
      results: ordered.map(entry => makeResult(entry.row, config, entry.score)),
      note: warnings.join(' '),
    }
  } finally {
    db.close()
  }
}

/** Read one chunk by id, optionally including its neighbouring chunks. */
export function readKnowledge(config, options = {}) {
  const chunkId = options.chunkId
  if (!Number.isInteger(chunkId) || chunkId < 1) {
    throw new Error('kb_read requires a positive integer chunkId from kb_search results')
  }
  const context = clampContext(options.context)
  if (!indexFileExists(config.dbPath)) {
    return { chunks: [], note: 'Knowledge base index does not exist yet. Call kb_reindex first.' }
  }

  const db = openRagDatabase(config.dbPath)
  try {
    const target = db.prepare(
      'SELECT id, doc_path, ordinal FROM chunks WHERE id = ?',
    ).get(chunkId)
    if (target === undefined) {
      return { chunks: [], note: `Chunk ${chunkId} was not found. Call kb_search to get a current chunkId.` }
    }
    const rows = db.prepare(
      'SELECT c.id, c.doc_path, c.heading, c.content, c.line_start, c.line_end, d.title, d.collection, d.tags '
      + 'FROM chunks c JOIN documents d ON d.path = c.doc_path '
      + 'WHERE c.doc_path = ? AND c.ordinal BETWEEN ? AND ? ORDER BY c.ordinal',
    ).all(target.doc_path, target.ordinal - context, target.ordinal + context)
    return {
      chunks: rows.map(row => makeResult(row, config, 1)),
      note: '',
    }
  } finally {
    db.close()
  }
}
