import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const NATIVE_TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.txt'])
export const EXTRACTABLE_EXTENSIONS = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.png', '.jpg', '.jpeg', '.webp'])
export const TEXT_EXTENSIONS = new Set([...NATIVE_TEXT_EXTENSIONS, ...EXTRACTABLE_EXTENSIONS])
export const CHUNK_STRATEGIES = Object.freeze(['headings', 'sliding'])

export function normalizeChunkStrategy(value) {
  if (value === undefined || value === null || value === '') return 'headings'
  if (value === 'headings' || value === 'sliding') return value
  throw new Error(`Unknown chunk strategy "${String(value)}". Supported: ${CHUNK_STRATEGIES.join(', ')}`)
}

export function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function normalizeText(value) {
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function newlineCount(value) {
  let count = 0
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 10) count++
  }
  return count
}

function isMarkdownExtension(ext) {
  return ext === '.md' || ext === '.markdown' || ext === '.mdx'
}

/**
 * Split Markdown into heading-delimited sections while ignoring headings
 * inside fenced code blocks. Each section carries the heading path and the
 * 1-based line number of its first content line.
 */
function splitMarkdownSections(text) {
  const lines = text.split('\n')
  const sections = []
  let title
  let stack = []
  let fence = null
  let current = { heading: '', startLine: 1, lines: [] }

  const flush = () => {
    const body = current.lines.join('\n')
    if (body.trim() !== '') {
      sections.push({ heading: current.heading, startLine: current.startLine, text: body })
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1][0]
      if (fence === null) fence = marker
      else if (fence === marker) fence = null
      current.lines.push(line)
      continue
    }
    if (fence === null) {
      const headingMatch = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)
      if (headingMatch !== null) {
        flush()
        const level = headingMatch[1].length
        const headingTitle = headingMatch[2].trim()
        if (level === 1 && (title === undefined || title === '')) title = headingTitle
        stack = stack.filter(entry => entry.level < level)
        stack.push({ level, title: headingTitle })
        current = {
          heading: stack.map(entry => entry.title).join(' > '),
          startLine: i + 2,
          lines: [],
        }
        continue
      }
    }
    current.lines.push(line)
  }
  flush()
  return { title, sections }
}

/**
 * Split a section's text into overlapping, size-bounded chunks, preferring
 * newline/sentence boundaries. Returned line numbers are 1-based inclusive.
 */
export function chunkText(text, startLine, options = {}) {
  const maxChars = options.maxChars ?? 800
  const overlapChars = options.overlapChars ?? 120
  const chunks = []
  let pos = 0

  while (pos < text.length) {
    let firstNonWhitespace = pos
    while (firstNonWhitespace < text.length && /\s/.test(text[firstNonWhitespace])) firstNonWhitespace++
    if (firstNonWhitespace >= text.length) break
    pos = firstNonWhitespace

    const hardEnd = Math.min(text.length, pos + maxChars)
    let end = hardEnd
    if (hardEnd < text.length) {
      const minEnd = pos + Math.max(1, Math.floor(maxChars * 0.5))
      for (let i = hardEnd; i > minEnd; i--) {
        const ch = text[i - 1]
        if (ch === '\n' || ch === '。' || ch === '！' || ch === '？' || ch === '；'
          || ch === '.' || ch === '!' || ch === '?' || ch === ';') {
          end = i
          break
        }
      }
    }
    // Never end the slice between a high and a low surrogate.
    if (end > pos && end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xD800 && code <= 0xDBFF) end++
    }

    let contentEnd = end
    while (contentEnd > pos && /\s/.test(text[contentEnd - 1])) contentEnd--
    if (contentEnd > pos) {
      chunks.push({
        content: text.slice(pos, contentEnd),
        lineStart: startLine + newlineCount(text.slice(0, pos)),
        lineEnd: startLine + newlineCount(text.slice(0, contentEnd)),
      })
    }

    if (end >= text.length) break
    let next = end - overlapChars
    if (next <= pos) next = end
    if (next > pos && next < text.length) {
      const newline = text.indexOf('\n', next)
      if (newline !== -1 && newline < end) next = newline + 1
    }
    if (next <= pos) next = end
    pos = next
  }
  return chunks
}

/**
 * Turn one document into chunks with a heading path, source line range, and
 * content hash. The hash also keys the embedding cache.
 */
export function chunkDocument(filePath, rawText, options = {}) {
  const text = normalizeText(rawText)
  const ext = path.extname(filePath).toLowerCase()
  const strategy = normalizeChunkStrategy(options.strategy)
  let title
  let sections
  // Extracted PDF/Office text is emitted as lightweight Markdown with page,
  // slide, or sheet headings, so the same heading-aware chunker applies.
  if (isMarkdownExtension(ext) || EXTRACTABLE_EXTENSIONS.has(ext)) {
    const parsed = splitMarkdownSections(text)
    title = parsed.title
    sections = strategy === 'headings'
      ? parsed.sections
      : [{ heading: '', startLine: 1, text }]
  } else {
    sections = [{ heading: '', startLine: 1, text }]
  }
  if (title === undefined || title.trim() === '') {
    title = path.basename(filePath, ext) || path.basename(filePath)
  }

  const chunks = []
  for (const section of sections) {
    if (section.text.trim() === '') continue
    const lead = section.text.search(/\S/)
    const startLine = section.startLine + newlineCount(section.text.slice(0, lead))
    const trimmed = section.text.trim()
    for (const chunk of chunkText(trimmed, startLine, options)) {
      const embeddingText = [title, section.heading, chunk.content].filter(part => part !== '').join('\n')
      chunks.push({
        heading: section.heading,
        content: chunk.content,
        lineStart: chunk.lineStart,
        lineEnd: chunk.lineEnd,
        contentHash: sha256Hex(embeddingText),
        embeddingText,
      })
    }
  }
  return { title, chunks }
}

/**
 * List supported documents under docsDir, skipping hidden entries and
 * symlinks. Missing directories yield an empty list.
 */
export function listDocumentFiles(docsDir) {
  const files = []
  const walk = dir => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      throw error
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(fullPath)
      else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) files.push(fullPath)
    }
  }
  walk(docsDir)
  return files
}
