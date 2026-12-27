/** Helpers for document collections and tags stored on the documents row. */

export function normalizeCollection(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('collection must be a string')
  return value.replace(/\s+/g, ' ').trim().slice(0, 200)
}

function tagList(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return value.split(/[,，;；\n]+/)
  return []
}

export function normalizeTags(value) {
  const tags = []
  const seen = new Set()
  for (const raw of tagList(value)) {
    if (typeof raw !== 'string') continue
    const tag = raw.replace(/\s+/g, ' ').trim().slice(0, 100)
    if (tag === '') continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= 50) break
  }
  return tags
}

export function storedTags(value) {
  if (typeof value !== 'string' || value === '') return []
  try {
    return normalizeTags(JSON.parse(value))
  } catch {
    return []
  }
}

export function documentMatchesFilter(row, filter) {
  if (filter === null || filter === undefined) return true
  if (typeof filter.collection === 'string' && filter.collection !== '') {
    if (String(row.collection ?? '').toLowerCase() !== filter.collection.toLowerCase()) return false
  }
  if (Array.isArray(filter.tags) && filter.tags.length > 0) {
    const present = new Set(storedTags(row.tags).map(tag => tag.toLowerCase()))
    if (!filter.tags.every(tag => present.has(tag))) return false
  }
  return true
}
