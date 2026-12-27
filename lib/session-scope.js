import { indexFileExists, openRagDatabase } from './database.js'
import { normalizeCollection } from './document-meta.js'

/** Return the default collection filter for a session, or an empty string. */
export function getSessionScope(config, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return ''
  if (!indexFileExists(config.dbPath)) return ''
  const db = openRagDatabase(config.dbPath)
  try {
    const row = db.prepare('SELECT collection FROM session_scopes WHERE session_id = ?').get(sessionId)
    return row?.collection ?? ''
  } finally {
    db.close()
  }
}

/** Set or clear the default collection filter for one session. */
export function setSessionScope(config, sessionId, collection) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('A session id is required to set a session knowledge scope.')
  }
  const normalized = normalizeCollection(collection ?? '')
  const db = openRagDatabase(config.dbPath)
  try {
    if (normalized === '') {
      db.prepare('DELETE FROM session_scopes WHERE session_id = ?').run(sessionId)
    } else {
      db.prepare(
        'INSERT INTO session_scopes(session_id, collection, updated_at) VALUES (?, ?, ?) '
        + 'ON CONFLICT(session_id) DO UPDATE SET collection = excluded.collection, updated_at = excluded.updated_at',
      ).run(sessionId, normalized, new Date().toISOString())
    }
    return normalized
  } finally {
    db.close()
  }
}

/** List non-empty collections currently present in the index. */
export function listCollections(config) {
  if (!indexFileExists(config.dbPath)) return []
  const db = openRagDatabase(config.dbPath)
  try {
    return db.prepare(
      "SELECT DISTINCT collection FROM documents WHERE collection <> '' ORDER BY collection",
    ).all().map(row => row.collection)
  } finally {
    db.close()
  }
}
