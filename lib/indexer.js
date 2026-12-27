import fs from 'node:fs'
import path from 'node:path'
import { chunkDocument, listDocumentFiles, sha256Hex } from './chunker.js'
import { openRagDatabase, readMeta, setMeta } from './database.js'
import { normalizeCollection, normalizeTags, storedTags } from './document-meta.js'
import { embedTexts } from './embedding.js'
import { readDocumentText } from './extract.js'
import { encodeVector, normalizeVector } from './vectors.js'

/** Stable per-chunk id, so an unchanged chunk keeps its kb_read handle across reindexes. */
function stableChunkId(chunk) {
  const digest = sha256Hex(`${chunk.docPath}\u0000${chunk.ordinal}\u0000${chunk.contentHash}`)
  const value = Number.parseInt(digest.slice(0, 12), 16)
  return value === 0 ? 1 : value
}

/**
 * Walk the documents directory and produce the complete in-memory snapshot
 * that a reindex will commit. Returns documents and chunks with relative
 * source paths so the index is self-contained.
 */
export async function buildSnapshot(config, options = {}) {
  const documents = []
  const chunks = []
  const warnings = []

  const files = listDocumentFiles(config.docsDir)
  for (const fullPath of files) {
    const relativePath = path.relative(config.docsDir, fullPath).split(path.sep).join('/')
    let stat
    try {
      stat = fs.statSync(fullPath)
    } catch (error) {
      warnings.push(`Skipped ${relativePath}: ${error.message}`)
      continue
    }
    if (stat.size > config.maxFileBytes) {
      warnings.push(`Skipped ${relativePath}: file is ${stat.size} bytes, over the ${config.maxFileBytes}-byte limit`)
      continue
    }
    let text
    try {
      const extracted = await readDocumentText(fullPath, {
        pythonPath: config.pythonPath,
        timeoutMs: config.extractTimeoutMs,
        ocr: config.ocr,
        dbPath: config.dbPath,
        signal: options.signal,
      })
      text = extracted.text
      for (const warning of extracted.warnings) warnings.push(`${relativePath}: ${warning}`)
    } catch (error) {
      if (options.signal !== undefined && options.signal.aborted) throw error
      warnings.push(`Skipped ${relativePath}: ${error.message}`)
      continue
    }
    if (text.includes('\u0000')) {
      warnings.push(`Skipped ${relativePath}: file looks binary`)
      continue
    }
    const parsed = chunkDocument(fullPath, text, {
      maxChars: config.maxChars,
      overlapChars: config.overlapChars,
      strategy: config.strategy,
    })
    if (parsed.chunks.length === 0) {
      warnings.push(`Skipped ${relativePath}: no extractable text`)
      continue
    }
    documents.push({
      path: relativePath,
      title: parsed.title,
      sha256: sha256Hex(text),
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      chunkCount: parsed.chunks.length,
      collection: '',
      tags: '[]',
    })
    for (let ordinal = 0; ordinal < parsed.chunks.length; ordinal++) {
      chunks.push({ docPath: relativePath, ordinal, ...parsed.chunks[ordinal] })
    }
  }
  return { documents, chunks, warnings }
}

function readCachedEmbeddings(dbPath, embedding) {
  const cache = new Map()
  if (!fs.existsSync(dbPath)) return cache
  const db = openRagDatabase(dbPath)
  try {
    const rows = db.prepare('SELECT content_hash, dimensions, vector FROM embeddings WHERE model = ?').all(embedding.model)
    for (const row of rows) {
      const dimensions = Number(row.dimensions)
      if (embedding.dimensions !== undefined && dimensions !== embedding.dimensions) continue
      cache.set(row.content_hash, { dimensions, vector: Buffer.from(row.vector) })
    }
  } finally {
    db.close()
  }
  return cache
}

function throwIfAborted(signal) {
  if (signal !== undefined && signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Knowledge base reindex aborted')
  }
}

/**
 * Rebuild the keyword index and refresh embeddings for the configured model.
 * Existing embeddings are reused by content hash, so unchanged chunks do not
 * call the cloud endpoint again. The index is committed atomically.
 */
export async function reindexKnowledge(config, options = {}) {
  const signal = options.signal
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : undefined

  fs.mkdirSync(config.docsDir, { recursive: true })
  const snapshot = await buildSnapshot(config, { signal })
  const warnings = [...snapshot.warnings]
  let embedded = 0
  let reused = 0
  let finalEmbeddings = null

  if (config.embedding !== null && config.embedding !== undefined) {
    const embedding = config.embedding
    const cached = readCachedEmbeddings(config.dbPath, embedding)
    const unique = new Map()
    for (const chunk of snapshot.chunks) {
      if (!unique.has(chunk.contentHash)) unique.set(chunk.contentHash, chunk.embeddingText)
    }

    finalEmbeddings = new Map()
    const missing = []
    for (const [contentHash, text] of unique) {
      const existing = cached.get(contentHash)
      if (existing !== undefined) {
        finalEmbeddings.set(contentHash, existing)
        reused++
      } else {
        missing.push({ contentHash, text })
      }
    }

    for (let offset = 0; offset < missing.length; offset += embedding.batchSize) {
      throwIfAborted(signal)
      const batch = missing.slice(offset, offset + embedding.batchSize)
      const vectors = await embedTexts(batch.map(item => item.text), embedding, { signal })
      throwIfAborted(signal)
      for (let index = 0; index < batch.length; index++) {
        const vector = vectors[index]
        const normalized = normalizeVector(vector)
        finalEmbeddings.set(batch[index].contentHash, {
          dimensions: vector.length,
          vector: encodeVector(normalized),
        })
        embedded++
      }
      if (onProgress !== undefined) {
        onProgress({
          phase: 'embedding',
          completed: Math.min(offset + batch.length, missing.length),
          total: missing.length,
        })
      }
    }
  } else {
    warnings.push('Embedding is not configured: only keyword search is available.')
  }

  throwIfAborted(signal)
  const indexedAt = new Date().toISOString()
  const db = openRagDatabase(config.dbPath)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const previousMetadata = new Map(
        db.prepare('SELECT path, collection, tags FROM documents').all()
          .map(row => [row.path, row]),
      )
      db.exec('DELETE FROM chunks_fts;')
      db.exec('DELETE FROM chunks;')
      db.exec('DELETE FROM documents;')

      const insertDocument = db.prepare(
        'INSERT INTO documents(path, title, sha256, bytes, mtime_ms, chunk_count, strategy, max_chars, overlap_chars, collection, tags) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      for (const document of snapshot.documents) {
        const previous = previousMetadata.get(document.path)
        insertDocument.run(
          document.path,
          document.title,
          document.sha256,
          document.bytes,
          document.mtimeMs,
          document.chunkCount,
          config.strategy,
          config.maxChars,
          config.overlapChars,
          previous?.collection ?? document.collection ?? '',
          previous?.tags ?? document.tags ?? '[]',
        )
      }

      const insertChunk = db.prepare(
        'INSERT INTO chunks(id, doc_path, ordinal, heading, content, line_start, line_end, content_hash) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      const insertFts = db.prepare('INSERT INTO chunks_fts(rowid, content, heading) VALUES (?, ?, ?)')
      for (const chunk of snapshot.chunks) {
        const chunkId = stableChunkId(chunk)
        insertChunk.run(
          chunkId,
          chunk.docPath,
          chunk.ordinal,
          chunk.heading,
          chunk.content,
          chunk.lineStart,
          chunk.lineEnd,
          chunk.contentHash,
        )
        insertFts.run(chunkId, chunk.content, chunk.heading)
      }

      if (config.embedding !== null && config.embedding !== undefined) {
        const model = config.embedding.model
        db.prepare('DELETE FROM embeddings WHERE model = ?').run(model)
        const insertEmbedding = db.prepare(
          'INSERT INTO embeddings(content_hash, model, dimensions, vector) VALUES (?, ?, ?, ?)',
        )
        for (const [contentHash, info] of finalEmbeddings) {
          insertEmbedding.run(contentHash, model, info.dimensions, info.vector)
        }
        setMeta(db, 'embedding_model', model)
        const dimensions = finalEmbeddings.size > 0 ? [...finalEmbeddings.values()][0].dimensions : ''
        setMeta(db, 'embedding_dimensions', dimensions)
      } else {
        setMeta(db, 'embedding_model', '')
        setMeta(db, 'embedding_dimensions', '')
      }
      setMeta(db, 'schema_version', '1')
      setMeta(db, 'indexed_at', indexedAt)
      setMeta(db, 'documents', snapshot.documents.length)
      setMeta(db, 'chunks', snapshot.chunks.length)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Keep the original error.
      }
      throw error
    }
  } finally {
    db.close()
  }

  const summaryParts = [
    `索引完成：${snapshot.documents.length} 篇文档、${snapshot.chunks.length} 个片段。`,
  ]
  if (config.embedding !== null && config.embedding !== undefined) {
    summaryParts.push(`向量：${embedded} 个新计算，${reused} 个复用（模型 ${config.embedding.model}）。`)
  } else {
    summaryParts.push('未配置 embedding，当前只建立了关键词索引。')
  }
  if (warnings.length > 0) summaryParts.push(`警告：${warnings.join('；')}`)

  return {
    documents: snapshot.documents.length,
    chunks: snapshot.chunks.length,
    embedded,
    reused,
    indexedAt,
    warnings,
    summary: summaryParts.join('\n'),
  }
}

/**
 * Update exactly one document in an existing index. The document is re-read,
 * re-parsed, re-chunked with the current strategy/settings, and only its
 * documents/chunks_fts/embeddings rows are replaced. Other documents stay
 * untouched. The write is atomic, while embedding requests happen before the
 * transaction so a network failure leaves the previous index unchanged.
 */
export async function updateDocumentKnowledge(config, docPath, options = {}) {
  const signal = options.signal
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : undefined
  if (typeof docPath !== 'string' || docPath.trim() === '') {
    throw new Error('updateDocumentKnowledge requires a document path')
  }

  const absolute = path.resolve(config.docsDir, docPath)
  const relative = path.relative(config.docsDir, absolute).split(path.sep).join('/')
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Document path must be inside the documents directory')
  }

  let stat
  try {
    stat = fs.statSync(absolute)
  } catch (error) {
    throw new Error(`Could not read document ${relative}: ${error.message}`)
  }
  if (!stat.isFile()) throw new Error(`Not a regular file: ${relative}`)
  if (stat.size > config.maxFileBytes) {
    throw new Error(`Document is ${stat.size} bytes, over the ${config.maxFileBytes}-byte limit`)
  }
  throwIfAborted(signal)

  const extracted = await readDocumentText(absolute, {
    pythonPath: config.pythonPath,
    timeoutMs: config.extractTimeoutMs,
    ocr: config.ocr,
    dbPath: config.dbPath,
    signal,
  })
  const warnings = [...extracted.warnings]
  const parsed = chunkDocument(absolute, extracted.text, {
    maxChars: config.maxChars,
    overlapChars: config.overlapChars,
    strategy: config.strategy,
  })
  if (parsed.chunks.length === 0) {
    const error = new Error('No extractable text was found in this document')
    error.code = 'EMPTY_DOCUMENT'
    throw error
  }

  // A single-document update cannot make the per-model embedding layout
  // consistent again; changing models is a full-index operation.
  if (fs.existsSync(config.dbPath)) {
    const meta = readIndexMeta(config.dbPath)
    const indexedAt = meta?.indexed_at ?? null
    const existingModel = meta?.embedding_model ?? ''
    const nextModel = config.embedding?.model ?? ''
    if (indexedAt !== null && existingModel !== nextModel) {
      const error = new Error(
        `当前索引使用 embedding 模型「${existingModel || '无'}」，与配置的「${nextModel || '无'}」不一致。请先重建整个索引。`,
      )
      error.code = 'EMBEDDING_MODEL_MISMATCH'
      throw error
    }
  }

  let finalEmbeddings = null
  let embedded = 0
  let reused = 0
  if (config.embedding !== null && config.embedding !== undefined) {
    const embedding = config.embedding
    const cached = readCachedEmbeddings(config.dbPath, embedding)
    const unique = new Map()
    for (const chunk of parsed.chunks) {
      if (!unique.has(chunk.contentHash)) unique.set(chunk.contentHash, chunk.embeddingText)
    }
    finalEmbeddings = new Map()
    const missing = []
    for (const [contentHash, text] of unique) {
      const existing = cached.get(contentHash)
      if (existing !== undefined) {
        finalEmbeddings.set(contentHash, existing)
        reused++
      } else {
        missing.push({ contentHash, text })
      }
    }
    for (let offset = 0; offset < missing.length; offset += embedding.batchSize) {
      throwIfAborted(signal)
      const batch = missing.slice(offset, offset + embedding.batchSize)
      const vectors = await embedTexts(batch.map(item => item.text), embedding, { signal })
      throwIfAborted(signal)
      for (let index = 0; index < batch.length; index++) {
        const vector = vectors[index]
        finalEmbeddings.set(batch[index].contentHash, {
          dimensions: vector.length,
          vector: encodeVector(normalizeVector(vector)),
        })
        embedded++
      }
      if (onProgress !== undefined) {
        onProgress({
          phase: 'embedding',
          completed: Math.min(offset + batch.length, missing.length),
          total: missing.length,
        })
      }
    }
  }

  throwIfAborted(signal)
  const indexedAt = new Date().toISOString()
  const db = openRagDatabase(config.dbPath)
  let totalDocuments = 0
  let totalChunks = 0
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const previousMetadata = db.prepare('SELECT collection, tags FROM documents WHERE path = ?').get(relative)
      const staleChunks = db.prepare('SELECT id FROM chunks WHERE doc_path = ?').all(relative)
      const deleteFts = db.prepare('DELETE FROM chunks_fts WHERE rowid = ?')
      for (const row of staleChunks) deleteFts.run(Number(row.id))
      db.prepare('DELETE FROM chunks WHERE doc_path = ?').run(relative)
      db.prepare('DELETE FROM documents WHERE path = ?').run(relative)

      db.prepare(
        'INSERT INTO documents(path, title, sha256, bytes, mtime_ms, chunk_count, strategy, max_chars, overlap_chars, collection, tags) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        relative,
        parsed.title,
        sha256Hex(extracted.text),
        stat.size,
        stat.mtimeMs,
        parsed.chunks.length,
        config.strategy,
        config.maxChars,
        config.overlapChars,
        previousMetadata?.collection ?? '',
        previousMetadata?.tags ?? '[]',
      )

      const insertChunk = db.prepare(
        'INSERT INTO chunks(id, doc_path, ordinal, heading, content, line_start, line_end, content_hash) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      const insertFts = db.prepare('INSERT INTO chunks_fts(rowid, content, heading) VALUES (?, ?, ?)')
      for (let ordinal = 0; ordinal < parsed.chunks.length; ordinal++) {
        const chunk = parsed.chunks[ordinal]
        const chunkId = stableChunkId({ docPath: relative, ordinal, contentHash: chunk.contentHash })
        insertChunk.run(
          chunkId,
          relative,
          ordinal,
          chunk.heading,
          chunk.content,
          chunk.lineStart,
          chunk.lineEnd,
          chunk.contentHash,
        )
        insertFts.run(chunkId, chunk.content, chunk.heading)
      }

      if (config.embedding !== null && config.embedding !== undefined) {
        const model = config.embedding.model
        const insertEmbedding = db.prepare(
          'INSERT OR REPLACE INTO embeddings(content_hash, model, dimensions, vector) VALUES (?, ?, ?, ?)',
        )
        for (const [contentHash, info] of finalEmbeddings) {
          insertEmbedding.run(contentHash, model, info.dimensions, info.vector)
        }
        // Only orphaned hashes lose their cached embedding; hashes still used
        // by another document remain available.
        db.prepare(
          'DELETE FROM embeddings WHERE model = ? '
          + 'AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.content_hash = embeddings.content_hash)',
        ).run(model)
        setMeta(db, 'embedding_model', model)
        setMeta(db, 'embedding_dimensions', [...finalEmbeddings.values()][0]?.dimensions ?? '')
      } else {
        setMeta(db, 'embedding_model', '')
        setMeta(db, 'embedding_dimensions', '')
      }
      setMeta(db, 'schema_version', '1')
      setMeta(db, 'indexed_at', indexedAt)
      totalDocuments = Number(db.prepare('SELECT COUNT(*) AS n FROM documents').get().n)
      totalChunks = Number(db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n)
      setMeta(db, 'documents', totalDocuments)
      setMeta(db, 'chunks', totalChunks)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Keep the original error.
      }
      throw error
    }
  } finally {
    db.close()
  }

  const summary = `已更新「${parsed.title}」：${parsed.chunks.length} 个片段，新向量 ${embedded}，复用 ${reused}。`
  return {
    path: relative,
    title: parsed.title,
    documentChunks: parsed.chunks.length,
    documents: totalDocuments,
    chunks: totalChunks,
    embedded,
    reused,
    indexedAt,
    warnings,
    summary,
  }
}

/** Read or change the collection/tags stored for one indexed document. */
export function updateDocumentMetadata(config, docPath, patch = {}) {
  const absolute = path.resolve(config.docsDir, docPath)
  const relative = path.relative(config.docsDir, absolute).split(path.sep).join('/')
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Document path must be inside the documents directory')
  }
  if (!fs.existsSync(config.dbPath)) throw new Error('Knowledge base index does not exist yet')
  const db = openRagDatabase(config.dbPath)
  try {
    const row = db.prepare('SELECT collection, tags FROM documents WHERE path = ?').get(relative)
    if (row === undefined) throw new Error(`Document is not in the index: ${relative}`)
    const collection = patch.collection === undefined
      ? row.collection ?? ''
      : normalizeCollection(patch.collection)
    const tags = patch.tags === undefined ? storedTags(row.tags) : normalizeTags(patch.tags)
    db.prepare('UPDATE documents SET collection = ?, tags = ? WHERE path = ?')
      .run(collection, JSON.stringify(tags), relative)
    return { path: relative, collection, tags }
  } finally {
    db.close()
  }
}

/** Remove one document and its chunks from the index without touching other documents. */
export function removeDocumentFromIndex(config, docPath) {
  const absolute = path.resolve(config.docsDir, docPath)
  const relative = path.relative(config.docsDir, absolute).split(path.sep).join('/')
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Document path must be inside the documents directory')
  }
  if (!fs.existsSync(config.dbPath)) return { path: relative, removed: false }
  const db = openRagDatabase(config.dbPath)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const rows = db.prepare('SELECT id, content_hash FROM chunks WHERE doc_path = ?').all(relative)
      const deleteFts = db.prepare('DELETE FROM chunks_fts WHERE rowid = ?')
      for (const row of rows) deleteFts.run(Number(row.id))
      db.prepare('DELETE FROM chunks WHERE doc_path = ?').run(relative)
      const deleted = db.prepare('DELETE FROM documents WHERE path = ?').run(relative)
      const deleteOrphan = db.prepare(
        'DELETE FROM embeddings WHERE content_hash = ? '
        + 'AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.content_hash = embeddings.content_hash)',
      )
      for (const hash of new Set(rows.map(row => row.content_hash))) deleteOrphan.run(hash)
      setMeta(db, 'documents', Number(db.prepare('SELECT COUNT(*) AS n FROM documents').get().n))
      setMeta(db, 'chunks', Number(db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n))
      db.exec('COMMIT')
      return { path: relative, removed: Number(deleted.changes) > 0 }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* preserve original */ }
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Incremental sync: hash-free cheap change detection from file stats and the
 * chunk settings stored with each indexed document. Only new/changed files are
 * re-parsed, re-chunked and re-embedded; deleted files leave the index alone.
 */
export async function syncKnowledge(config, options = {}) {
  const signal = options.signal
  const indexed = new Map()
  if (fs.existsSync(config.dbPath)) {
    const db = openRagDatabase(config.dbPath)
    try {
      for (const row of db.prepare(
        'SELECT path, bytes, mtime_ms, strategy, max_chars, overlap_chars FROM documents',
      ).all()) indexed.set(row.path, row)
    } finally {
      db.close()
    }
  }

  const disk = new Map()
  for (const absolute of listDocumentFiles(config.docsDir)) {
    let stat
    try { stat = fs.statSync(absolute) } catch { continue }
    const relative = path.relative(config.docsDir, absolute).split(path.sep).join('/')
    disk.set(relative, { absolute, stat })
  }

  const added = []
  const updated = []
  const removed = []
  for (const [relative, item] of disk) {
    const row = indexed.get(relative)
    if (row === undefined) {
      added.push(relative)
      continue
    }
    const changed = Number(row.bytes) !== item.stat.size
      || Math.abs(Number(row.mtime_ms) - item.stat.mtimeMs) > 1
      || (row.strategy ?? '') !== config.strategy
      || Number(row.max_chars) !== config.maxChars
      || Number(row.overlap_chars) !== config.overlapChars
    if (changed) updated.push(relative)
  }
  for (const relative of indexed.keys()) {
    if (!disk.has(relative)) removed.push(relative)
  }

  const warnings = []
  let removedCount = 0
  let addedCount = 0
  let updatedCount = 0
  let embedded = 0
  let reused = 0
  let failed = 0
  for (const relative of removed) {
    throwIfAborted(signal)
    try {
      removeDocumentFromIndex(config, relative)
      removedCount++
    } catch (error) {
      failed++
      warnings.push(`Skipped ${relative}: ${error.message}`)
    }
  }

  const changed = [...added, ...updated]
  for (let index = 0; index < changed.length; index++) {
    throwIfAborted(signal)
    const relative = changed[index]
    const isNew = added.includes(relative)
    try {
      const result = await updateDocumentKnowledge(config, relative, { signal })
      embedded += result.embedded
      reused += result.reused
      if (isNew) addedCount++
      else updatedCount++
      for (const warning of result.warnings) warnings.push(`${relative}: ${warning}`)
    } catch (error) {
      if (signal?.aborted) throw error
      failed++
      warnings.push(`Skipped ${relative}: ${error.message}`)
    }
    if (typeof options.onProgress === 'function') {
      options.onProgress({ phase: 'sync', completed: index + 1, total: changed.length })
    }
  }

  const meta = readIndexMeta(config.dbPath)
  const summaryParts = [
    `同步完成：新增 ${addedCount}、更新 ${updatedCount}、移除 ${removedCount}。`,
  ]
  if (embedded > 0 || reused > 0) summaryParts.push(`向量：${embedded} 个新计算，${reused} 个复用。`)
  if (failed > 0) summaryParts.push(`${failed} 篇处理失败。`)
  return {
    added: addedCount,
    updated: updatedCount,
    removed: removedCount,
    unchanged: disk.size - added.length - updated.length,
    failed,
    documents: Number(meta?.documents ?? 0),
    chunks: Number(meta?.chunks ?? 0),
    embedded,
    reused,
    indexedAt: meta?.indexed_at ?? null,
    warnings,
    summary: summaryParts.join('\n'),
  }
}

export function readIndexMeta(dbPath) {
  if (!fs.existsSync(dbPath)) return null
  const db = openRagDatabase(dbPath)
  try {
    return readMeta(db)
  } finally {
    db.close()
  }
}
