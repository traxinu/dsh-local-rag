import fs from 'node:fs'

import { openRagDatabase } from './database.js'

const PROMPT_CACHE_VERSION = 'image-ocr-v1'
const OCR_INSTRUCTION = [
  '请识别这张图片中的文字和关键表格内容，用于本地知识库检索。',
  '只输出图片中实际可辨认的内容，不要解释图片、不要推测看不到的文字，也不要添加标题或评论。',
  '尽量保持原有换行和表格的行列关系；没有可读文字时只输出空字符串。',
].join('\n')

function ocrEndpoint(baseURL) {
  const trimmed = baseURL.replace(/\/+$/, '')
  return trimmed.endsWith('/responses') ? trimmed : `${trimmed}/responses`
}

function cacheModel(config) {
  return `${config.model}#${PROMPT_CACHE_VERSION}`
}

function readCache(dbPath, config) {
  const cache = new Map()
  if (typeof dbPath !== 'string' || !fs.existsSync(dbPath)) return cache
  const db = openRagDatabase(dbPath)
  try {
    const rows = db.prepare('SELECT content_hash, text FROM image_ocr WHERE model = ?').all(cacheModel(config))
    for (const row of rows) cache.set(row.content_hash, row.text)
  } finally {
    db.close()
  }
  return cache
}

function writeCache(dbPath, config, entries) {
  if (typeof dbPath !== 'string' || entries.length === 0) return
  const db = openRagDatabase(dbPath)
  try {
    const insert = db.prepare(
      'INSERT OR REPLACE INTO image_ocr(content_hash, model, text, created_at) VALUES (?, ?, ?, ?)',
    )
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const entry of entries) {
        insert.run(entry.hash, cacheModel(config), entry.text, new Date().toISOString())
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* preserve original */ }
      throw error
    }
  } finally {
    db.close()
  }
}

function responseText(payload) {
  if (typeof payload?.output_text === 'string') return payload.output_text
  if (!Array.isArray(payload?.output)) return ''
  const parts = []
  for (const item of payload.output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue
    for (const block of item.content) {
      if (block?.type === 'output_text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function apiKey(config) {
  if (typeof config.apiKey === 'string' && config.apiKey !== '') return config.apiKey
  if (typeof config.apiKeyEnv === 'string' && config.apiKeyEnv !== '') {
    const value = process.env[config.apiKeyEnv]
    if (!value) throw new Error(`视觉模型 API key 环境变量 ${config.apiKeyEnv} 未设置`)
    return value
  }
  return process.env.DSH_RAG_OCR_API_KEY || process.env.ARK_API_KEY || undefined
}

function errorMessage(error) {
  return String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 500)
}

async function recognizeOne(image, config, options = {}) {
  const timeout = AbortSignal.timeout(config.timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const headers = { 'content-type': 'application/json' }
  const key = apiKey(config)
  if (key !== undefined) headers.authorization = `Bearer ${key}`
  const data = fs.readFileSync(image.path).toString('base64')
  const body = {
    model: config.model,
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: OCR_INSTRUCTION },
        { type: 'input_image', image_url: `data:image/png;base64,${data}` },
      ],
    }],
    max_output_tokens: config.maxOutputTokens,
  }

  let response
  try {
    response = await fetch(ocrEndpoint(config.baseURL), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    throw new Error(`视觉模型请求失败：${errorMessage(error)}`)
  }
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = null }
  if (!response.ok) {
    const message = payload?.error?.message ?? payload?.message ?? text
    throw new Error(`视觉模型 HTTP ${response.status}：${String(message).slice(0, 400)}`)
  }
  const output = responseText(payload).trim()
  if (output.length > 20000) return output.slice(0, 20000)
  return output
}

/**
 * OCR the image candidates emitted by extract_text.py. Results are cached by
 * image hash and model so previews and subsequent reindexes do not repeatedly
 * send the same image to the cloud. Failures degrade to warnings by default;
 * existing text extraction still succeeds.
 */
export async function recognizeDocumentImages(images, config, options = {}) {
  if (!Array.isArray(images) || images.length === 0 || config === null || config?.enabled !== true) {
    return { sections: [], recognized: 0, cached: 0, failed: 0, warnings: [] }
  }
  const warnings = []
  const unique = []
  const seen = new Set()
  for (const image of images) {
    if (image === null || typeof image !== 'object' || typeof image.hash !== 'string') continue
    if (seen.has(image.hash)) continue
    seen.add(image.hash)
    unique.push(image)
  }
  const limited = unique.slice(0, config.maxImages)
  if (unique.length > limited.length) {
    warnings.push(`还有 ${unique.length - limited.length} 张图片未做视觉识别（单篇上限 ${config.maxImages} 张）`)
  }

  const cached = readCache(options.dbPath, config)
  const results = new Map()
  const pending = []
  let cachedCount = 0
  for (const image of limited) {
    if (cached.has(image.hash)) {
      results.set(image.hash, cached.get(image.hash))
      cachedCount++
    } else {
      pending.push(image)
    }
  }

  let nextIndex = 0
  let failed = 0
  const worker = async () => {
    for (;;) {
      if (options.signal?.aborted) return
      const index = nextIndex++
      if (index >= pending.length) return
      const image = pending[index]
      try {
        const text = await recognizeOne(image, config, options)
        results.set(image.hash, text)
      } catch (error) {
        failed++
        warnings.push(`${image.heading || '图片'}的视觉识别失败：${errorMessage(error)}`)
        if (options.required === true) throw error
      }
      if (typeof options.onProgress === 'function') {
        options.onProgress({ phase: 'ocr', completed: results.size - cachedCount, total: pending.length })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, pending.length) }, () => worker()))
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error('视觉识别已取消')
  }

  const newEntries = pending.filter(image => results.has(image.hash))
    .map(image => ({ hash: image.hash, text: results.get(image.hash) }))
  writeCache(options.dbPath, config, newEntries)

  const sections = []
  for (const image of limited) {
    const text = results.get(image.hash)
    if (typeof text !== 'string' || text.trim() === '') continue
    sections.push(`## ${image.heading || '图片'}\n\n### 图片文字\n\n${text.trim()}`)
  }
  return {
    sections,
    recognized: sections.length,
    cached: cachedCount,
    failed,
    warnings,
  }
}
