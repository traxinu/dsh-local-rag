#!/usr/bin/env node
/**
 * Rebuild the DSH local knowledge base without going through the agent tools.
 *
 * Example:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/reindex.mjs \
 *     --docs ~/.dsh/knowledge \
 *     --embedding-base-url https://ark.cn-beijing.volces.com/api/v3 \
 *     --embedding-model doubao-embedding-large-text-250515 \
 *     --embedding-api-key-env ARK_API_KEY
 */
import { resolveRagConfig } from '../lib/config.js'
import { reindexKnowledge } from '../lib/indexer.js'

function usage() {
  console.log(`Usage: node scripts/reindex.mjs [options]

Options:
  --docs <dir>                     documents folder (default: ~/.dsh/knowledge)
  --db <file>                      SQLite index path (default: <docs>/.dsh-rag.sqlite3)
  --embedding-base-url <url>       OpenAI-compatible embeddings endpoint base URL
  --embedding-model <name>         embeddings model name
  --embedding-api-key-env <ENV>    environment variable holding the API key
  --embedding-dimensions <n>       optional output dimensions
  --embedding-batch-size <n>       texts per embeddings request (default: 16)
  --max-chars <n>                  chunk size in characters (default: 800)
  --overlap-chars <n>              overlap between chunks (default: 120)
  --help
`)
}

function parseArgs(argv) {
  const values = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      usage()
      process.exit(0)
    }
    if (!arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`)
    values[arg.slice(2)] = value
    i++
  }
  return values
}

const rawArgs = parseArgs(process.argv.slice(2))
const embedding = rawArgs['embedding-base-url'] !== undefined || rawArgs['embedding-model'] !== undefined
  ? {
      baseURL: rawArgs['embedding-base-url'],
      model: rawArgs['embedding-model'],
      ...(rawArgs['embedding-api-key-env'] !== undefined
        ? { apiKeyEnv: rawArgs['embedding-api-key-env'] }
        : {}),
      ...(rawArgs['embedding-dimensions'] !== undefined
        ? { dimensions: Number(rawArgs['embedding-dimensions']) }
        : {}),
      ...(rawArgs['embedding-batch-size'] !== undefined
        ? { batchSize: Number(rawArgs['embedding-batch-size']) }
        : {}),
    }
  : undefined

try {
  const config = resolveRagConfig({
    ...(rawArgs.docs !== undefined ? { docsDir: rawArgs.docs } : {}),
    ...(rawArgs.db !== undefined ? { dbPath: rawArgs.db } : {}),
    ...(rawArgs['max-chars'] !== undefined ? { maxChars: Number(rawArgs['max-chars']) } : {}),
    ...(rawArgs['overlap-chars'] !== undefined ? { overlapChars: Number(rawArgs['overlap-chars']) } : {}),
    ...(embedding !== undefined ? { embedding } : {}),
  })
  const result = await reindexKnowledge(config, {
    onProgress: ({ completed, total }) => {
      process.stderr.write(`\rEmbedding ${completed}/${total}`)
    },
  })
  if (result.embedded > 0) process.stderr.write('\n')
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(error && error.message ? error.message : error)
  process.exitCode = 1
}
