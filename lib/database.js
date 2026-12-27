import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = '1'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS documents (
    path TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    mtime_ms REAL,
    chunk_count INTEGER NOT NULL,
    strategy TEXT NOT NULL DEFAULT 'headings',
    max_chars INTEGER NOT NULL DEFAULT 0,
    overlap_chars INTEGER NOT NULL DEFAULT 0,
    collection TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_path TEXT NOT NULL REFERENCES documents(path) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    heading TEXT NOT NULL,
    content TEXT NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    UNIQUE(doc_path, ordinal)
  );

  CREATE TABLE IF NOT EXISTS embeddings (
    content_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    vector BLOB NOT NULL,
    PRIMARY KEY (content_hash, model)
  );

  CREATE TABLE IF NOT EXISTS image_ocr (
    content_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (content_hash, model)
  );

  CREATE TABLE IF NOT EXISTS session_scopes (
    session_id TEXT PRIMARY KEY,
    collection TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    content,
    heading,
    tokenize = 'trigram'
  );
`

/**
 * Open (creating if needed) the local RAG index. The index and all document
 * text live in this SQLite file; embeddings are stored as little-endian
 * float32 BLOBs.
 */
export function openRagDatabase(dbPath) {
  const dir = path.dirname(dbPath)
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
  try {
    db.exec('PRAGMA journal_mode = WAL')
  } catch {
    // A read-only filesystem or a readonly DB may reject WAL; the rest of the
    // schema and queries still work.
  }
  db.exec(SCHEMA)
  // Indexes created before the strategy columns existed are migrated in place.
  const documentColumns = new Set(db.prepare('PRAGMA table_info(documents)').all().map(row => row.name))
  if (!documentColumns.has('strategy')) {
    db.exec("ALTER TABLE documents ADD COLUMN strategy TEXT NOT NULL DEFAULT 'headings'")
  }
  if (!documentColumns.has('max_chars')) {
    db.exec('ALTER TABLE documents ADD COLUMN max_chars INTEGER NOT NULL DEFAULT 0')
  }
  if (!documentColumns.has('overlap_chars')) {
    db.exec('ALTER TABLE documents ADD COLUMN overlap_chars INTEGER NOT NULL DEFAULT 0')
  }
  if (!documentColumns.has('collection')) {
    db.exec("ALTER TABLE documents ADD COLUMN collection TEXT NOT NULL DEFAULT ''")
  }
  if (!documentColumns.has('tags')) {
    db.exec("ALTER TABLE documents ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'")
  }
  try {
    fs.chmodSync(dbPath, 0o600)
  } catch {
    // Best effort only.
  }
  return db
}

export function readMeta(db) {
  const meta = {}
  for (const row of db.prepare('SELECT key, value FROM meta').all()) meta[row.key] = row.value
  return meta
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value))
}

export function readIndexSummary(db) {
  const meta = readMeta(db)
  return {
    schemaVersion: meta.schema_version ?? null,
    indexedAt: meta.indexed_at ?? null,
    documents: Number(meta.documents ?? 0),
    chunks: Number(meta.chunks ?? 0),
    embeddingModel: meta.embedding_model || null,
  }
}

export function indexFileExists(dbPath) {
  try {
    return fs.statSync(dbPath).isFile()
  } catch {
    return false
  }
}
