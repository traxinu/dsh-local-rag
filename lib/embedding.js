import fs from 'node:fs'

const DEFAULT_API_KEY_ENV = 'DSH_RAG_EMBEDDING_API_KEY'

export function embeddingConfigured(embedding) {
  return embedding !== null && embedding !== undefined
    && typeof embedding.baseURL === 'string' && embedding.baseURL !== ''
    && typeof embedding.model === 'string' && embedding.model !== ''
}

export function embeddingEndpoint(baseURL) {
  const trimmed = baseURL.replace(/\/+$/, '')
  return trimmed.endsWith('/embeddings') || isMultimodalEndpoint(trimmed)
    ? trimmed
    : `${trimmed}/embeddings`
}

/** Ark's multimodal embedding endpoint takes content parts and returns one dense vector. */
export function isMultimodalEndpoint(baseURL) {
  return typeof baseURL === 'string' && baseURL.replace(/\/+$/, '').endsWith('/embeddings/multimodal')
}

function apiKeyFor(embedding) {
  if (typeof embedding.apiKey === 'string' && embedding.apiKey !== '') return embedding.apiKey
  if (typeof embedding.apiKeyFile === 'string' && embedding.apiKeyFile !== '') {
    let value
    try {
      value = fs.readFileSync(embedding.apiKeyFile, 'utf8').trim()
    } catch (error) {
      throw new Error(
        `Embedding API key file ${embedding.apiKeyFile} could not be read: ${error && error.message ? error.message : error}`,
      )
    }
    if (value === '') throw new Error(`Embedding API key file ${embedding.apiKeyFile} is empty.`)
    return value
  }
  if (typeof embedding.apiKeyEnv === 'string' && embedding.apiKeyEnv !== '') {
    const value = process.env[embedding.apiKeyEnv]
    if (value === undefined || value === '') {
      throw new Error(
        `Embedding API key environment variable ${embedding.apiKeyEnv} is not set. `
        + 'Set it in the environment or add apiKeyEnv to the embedding config.',
      )
    }
    return value
  }
  const fallback = process.env[DEFAULT_API_KEY_ENV]
  return fallback === undefined || fallback === '' ? undefined : fallback
}

function shortMessage(text) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 400)
}

/**
 * Call an OpenAI-compatible POST {baseURL}/embeddings endpoint.
 * `input` is always sent as an array. The configured provider must return
 * `{ data: [{ index, embedding: number[] }] }`.
 */
export async function embedTexts(texts, embedding, options = {}) {
  if (!embeddingConfigured(embedding)) throw new Error('Embedding is not configured')
  if (!Array.isArray(texts) || texts.length === 0) return []
  if (texts.length > embedding.batchSize) {
    throw new Error(`embedTexts batch is ${texts.length}, larger than embedding.batchSize ${embedding.batchSize}`)
  }

  const apiKey = apiKeyFor(embedding)
  const endpoint = embeddingEndpoint(embedding.baseURL)
  const multimodal = isMultimodalEndpoint(endpoint)
  if (multimodal && texts.length !== 1) {
    throw new Error('The multimodal embedding endpoint returns one vector per request; set embedding.batchSize to 1.')
  }
  const timeout = AbortSignal.timeout(embedding.timeoutMs)
  const signal = options.signal === undefined || options.signal === null
    ? timeout
    : AbortSignal.any([options.signal, timeout])
  const body = multimodal
    ? {
      model: embedding.model,
      input: texts.map(text => ({ type: 'text', text })),
      encoding_format: 'float',
    }
    : { model: embedding.model, input: texts }
  if (embedding.dimensions !== undefined) body.dimensions = embedding.dimensions

  const headers = { 'content-type': 'application/json' }
  if (apiKey !== undefined) headers.authorization = `Bearer ${apiKey}`

  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    throw new Error(`Embedding request failed: ${shortMessage(error && error.message ? error.message : error)}`)
  }

  const responseText = await response.text()
  let json
  try {
    json = JSON.parse(responseText)
  } catch {
    throw new Error(`Embedding API returned non-JSON (HTTP ${response.status}): ${shortMessage(responseText)}`)
  }
  if (!response.ok) {
    const message = json && (json.error?.message ?? json.message ?? json.error ?? responseText)
    throw new Error(`Embedding API HTTP ${response.status}: ${shortMessage(typeof message === 'string' ? message : JSON.stringify(message))}`)
  }

  const rawData = json && json.data
  const data = Array.isArray(rawData)
    ? rawData
    : rawData !== null && typeof rawData === 'object' && Array.isArray(rawData.embedding)
      ? [{ index: 0, embedding: rawData.embedding }]
      : rawData
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error(`Embedding API returned ${Array.isArray(data) ? data.length : 'no'} vectors for ${texts.length} inputs`)
  }

  const ordered = new Array(texts.length)
  for (let position = 0; position < data.length; position++) {
    const item = data[position]
    const index = Number.isInteger(item && item.index) ? item.index : position
    if (index < 0 || index >= texts.length || ordered[index] !== undefined) {
      throw new Error(`Embedding API returned an invalid or duplicate index: ${index}`)
    }
    const vector = item && (item.embedding ?? item.vector)
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error(`Embedding API returned no vector at index ${index}`)
    }
    if (embedding.dimensions !== undefined && vector.length !== embedding.dimensions) {
      throw new Error(
        `Embedding dimension mismatch: got ${vector.length}, configured ${embedding.dimensions}`,
      )
    }
    for (const value of vector) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Embedding API returned a non-finite value at index ${index}`)
      }
    }
    ordered[index] = vector
  }
  for (let i = 0; i < ordered.length; i++) {
    if (ordered[i] === undefined) throw new Error(`Embedding API omitted index ${i}`)
  }
  return ordered
}
