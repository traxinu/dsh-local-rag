import os from 'node:os'
import path from 'node:path'
import { normalizeChunkStrategy } from './chunker.js'
import { isMultimodalEndpoint } from './embedding.js'

export const DEFAULT_DOCS_DIR = path.join(os.homedir(), '.dsh', 'knowledge')
export const DEFAULT_EMBEDDING_API_KEY_ENV = 'DSH_RAG_EMBEDDING_API_KEY'

export function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

function positiveInteger(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`dsh-local-rag: ${label} must be a positive integer`)
  }
  return number
}

/**
 * Resolve the plugin's config. The plugin deliberately has no Config schema
 * exported: it has no dependency on a DSH schema package and accepts a plain
 * cordis.patch.yml config object.
 */
export function resolveRagConfig(rawInput) {
  const raw = rawInput !== null && typeof rawInput === 'object' ? rawInput : {}
  const docsInput = typeof raw.docsDir === 'string' && raw.docsDir.trim() !== ''
    ? raw.docsDir.trim()
    : DEFAULT_DOCS_DIR
  const docsDir = path.resolve(expandHome(docsInput))
  const dbPath = typeof raw.dbPath === 'string' && raw.dbPath.trim() !== ''
    ? path.resolve(expandHome(raw.dbPath.trim()))
    : path.join(docsDir, '.dsh-rag.sqlite3')

  const maxChars = positiveInteger(raw.maxChars, 800, 'maxChars')
  const overlapChars = Math.min(positiveInteger(raw.overlapChars, 120, 'overlapChars'), Math.floor(maxChars / 2))
  const maxFileBytes = positiveInteger(raw.maxFileBytes, 50 * 1024 * 1024, 'maxFileBytes')
  const extractTimeoutMs = positiveInteger(raw.extractTimeoutMs, 120000, 'extractTimeoutMs')
  const pythonPath = typeof raw.pythonPath === 'string' && raw.pythonPath.trim() !== ''
    ? expandHome(raw.pythonPath.trim())
    : undefined
  const strategy = normalizeChunkStrategy(raw.strategy)

  let embedding = null
  const e = raw.embedding
  if (e !== undefined && e !== null) {
    if (typeof e !== 'object' || Array.isArray(e)) {
      throw new Error('dsh-local-rag: embedding must be an object')
    }
    const hasEmbeddingValue = e.baseURL !== undefined || e.model !== undefined
    if (hasEmbeddingValue) {
      const baseURL = typeof e.baseURL === 'string' ? e.baseURL.trim() : ''
      const model = typeof e.model === 'string' ? e.model.trim() : ''
      if (baseURL === '') throw new Error('dsh-local-rag: embedding.baseURL is required when embedding is configured')
      if (model === '') throw new Error('dsh-local-rag: embedding.model is required when embedding is configured')
      const apiKeyEnv = typeof e.apiKeyEnv === 'string' && e.apiKeyEnv.trim() !== ''
        ? e.apiKeyEnv.trim()
        : undefined
      const apiKey = typeof e.apiKey === 'string' && e.apiKey !== '' ? e.apiKey : undefined
      const apiKeyFile = typeof e.apiKeyFile === 'string' && e.apiKeyFile.trim() !== ''
        ? path.resolve(expandHome(e.apiKeyFile.trim()))
        : undefined
      const dimensions = e.dimensions === undefined || e.dimensions === null
        ? undefined
        : positiveInteger(e.dimensions, undefined, 'embedding.dimensions')
      embedding = {
        baseURL,
        model,
        ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(apiKeyFile !== undefined ? { apiKeyFile } : {}),
        ...(dimensions !== undefined ? { dimensions } : {}),
        // Volcengine Ark's doubao-embedding-vision accepts at most 10 inputs
        // per /embeddings request. The /embeddings/multimodal endpoint instead
        // returns one dense vector per request, so default that form to 1.
        batchSize: positiveInteger(e.batchSize, isMultimodalEndpoint(baseURL) ? 1 : 10, 'embedding.batchSize'),
        timeoutMs: positiveInteger(e.timeoutMs, 60000, 'embedding.timeoutMs'),
      }
    }
  }

  let ocr = null
  const vision = raw.ocr
  if (vision !== undefined && vision !== null && vision !== false) {
    if (typeof vision !== 'object' || Array.isArray(vision)) {
      throw new Error('dsh-local-rag: ocr must be an object')
    }
    const baseURL = typeof vision.baseURL === 'string' ? vision.baseURL.trim() : ''
    const model = typeof vision.model === 'string' ? vision.model.trim() : ''
    if (vision.enabled !== false) {
      if (baseURL === '') throw new Error('dsh-local-rag: ocr.baseURL is required when OCR is enabled')
      if (model === '') throw new Error('dsh-local-rag: ocr.model is required when OCR is enabled')
      ocr = {
        enabled: true,
        baseURL,
        model,
        ...(typeof vision.apiKeyEnv === 'string' && vision.apiKeyEnv.trim() !== ''
          ? { apiKeyEnv: vision.apiKeyEnv.trim() }
          : {}),
        ...(typeof vision.apiKey === 'string' && vision.apiKey !== '' ? { apiKey: vision.apiKey } : {}),
        maxImages: positiveInteger(vision.maxImages, 20, 'ocr.maxImages'),
        maxOutputTokens: positiveInteger(vision.maxOutputTokens, 2000, 'ocr.maxOutputTokens'),
        timeoutMs: positiveInteger(vision.timeoutMs, 120000, 'ocr.timeoutMs'),
      }
    }
  }

  return {
    docsDir,
    dbPath,
    maxChars,
    overlapChars,
    maxFileBytes,
    extractTimeoutMs,
    strategy,
    ...(pythonPath !== undefined ? { pythonPath } : {}),
    embedding,
    ocr,
  }
}
