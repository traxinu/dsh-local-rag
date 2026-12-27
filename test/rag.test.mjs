import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync, statSync, utimesSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { chunkDocument } from '../lib/chunker.js'
import { resolveRagConfig } from '../lib/config.js'
import { openRagDatabase } from '../lib/database.js'
import { findPython, readDocumentText } from '../lib/extract.js'
import { reindexKnowledge, syncKnowledge, updateDocumentKnowledge, updateDocumentMetadata } from '../lib/indexer.js'
import { readKnowledge, searchKnowledge, queryTerms } from '../lib/search.js'

const NGINX_DOC = `# Nginx 运维手册

## 反向代理

nginx 会把请求转发给上游服务。配置 proxy_pass 时需要保留 Host 请求头，并在长连接场景设置 Upgrade 和 Connection 头。

## HTTPS 证书

为域名申请证书后，在 server 块中配置 ssl_certificate 与 ssl_certificate_key。证书的 SAN 必须包含该域名。
设置 TLSv1.2 与 TLSv1.3 并保持私钥权限为 600。

## 排障

先运行 nginx -t 检查配置，再重载 nginx，并观察端口监听情况。
`

const NOTES_DOC = `# 周末笔记

## 美食

周末和朋友一起吃火锅，推荐去老城区的小店。

## 发布检查

发布前检查服务状态并确认回滚方案。
`

const TEXT_DOC = '这是一份纯文本资料，介绍备份策略：每天凌晨同步资料目录。\n'

function makeFakeVector(text) {
  const lower = text.toLowerCase()
  const vector = [0, 0, 0, 0]
  if (/nginx|https|证书|ssl|反向代理|proxy|加密|网站/.test(lower)) vector[0] = 1
  if (/火锅|美食|吃/.test(lower)) vector[1] = 1
  if (/发布|运维|检查|备份/.test(lower)) vector[2] = 1
  if (vector.every(value => value === 0)) vector[3] = 1
  return vector
}

async function startEmbeddingServer() {
  const state = { calls: 0 }
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || typeof req.url !== 'string' || !req.url.endsWith('/embeddings')) {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        state.calls++
        const inputs = body.input
        assert.ok(Array.isArray(inputs))
        const data = inputs.map((text, index) => ({
          object: 'embedding',
          index,
          embedding: makeFakeVector(text),
        }))
        // Deliberately reverse to verify we order by item.index.
        data.reverse()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data, model: body.model }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error))
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    state,
    async close() {
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function startMultimodalEmbeddingServer() {
  const state = { calls: 0, requests: [] }
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || typeof req.url !== 'string'
      || !req.url.endsWith('/api/v3/embeddings/multimodal')) {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        state.calls++
        state.requests.push(body)
        assert.equal(typeof body.model, 'string')
        assert.equal(body.encoding_format, 'float')
        assert.ok(Array.isArray(body.input))
        assert.equal(body.input.length, 1)
        assert.equal(body.input[0].type, 'text')
        assert.equal(typeof body.input[0].text, 'string')
        const vector = makeFakeVector(body.input[0].text)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'fake-multimodal-request',
          object: 'list',
          model: body.model,
          created: 1,
          data: { object: 'embedding', embedding: vector },
        }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error))
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    baseURL: `http://127.0.0.1:${address.port}/api/v3/embeddings/multimodal`,
    state,
    async close() {
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function makeFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-local-rag-test-'))
  const docsDir = path.join(root, 'docs')
  mkdirSync(docsDir)
  writeFileSync(path.join(docsDir, 'nginx.md'), NGINX_DOC)
  writeFileSync(path.join(docsDir, 'notes.md'), NOTES_DOC)
  writeFileSync(path.join(docsDir, 'plain.txt'), TEXT_DOC)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, docsDir, dbPath: path.join(root, 'index.sqlite3') }
}

function writeOfficeFixtures(root, docsDir) {
  const python = findPython()
  const scriptPath = path.join(root, 'make-fixtures.py')
  writeFileSync(scriptPath, [
    'import sys',
    'from docx import Document',
    'from openpyxl import Workbook',
    'from pptx import Presentation',
    'from PIL import Image, ImageDraw',
    'docs = sys.argv[1]',
    'doc = Document()',
    "doc.add_heading('DOCX 标题', level=1)",
    "doc.add_paragraph('这是 DOCX 独角兽内容。')",
    "doc.add_heading('二级章节', level=2)",
    "doc.add_paragraph('说明文字')",
    'table = doc.add_table(rows=1, cols=2)',
    "table.cell(0, 0).text = '项目'",
    "table.cell(0, 1).text = '状态'",
    "doc.save(docs + '/sample.docx')",
    'workbook = Workbook()',
    'sheet = workbook.active',
    "sheet.title = '发布清单'",
    "sheet.append(['任务', '负责人'])",
    "sheet.append(['浆果证书更新', '张三'])",
    "workbook.save(docs + '/sample.xlsx')",
    'workbook.close()',
    'presentation = Presentation()',
    'slide = presentation.slides.add_slide(presentation.slide_layouts[1])',
    "slide.shapes.title.text = '银河演示'",
    "slide.placeholders[1].text = '这是 PPTX 幻灯片内容'",
    'image = Image.new("RGB", (512, 256), "white")',
    'ImageDraw.Draw(image).text((40, 60), "IMAGE OCR TEST", fill="black")',
    'image.save(docs + "/image-only.png")',
    'image_slide = presentation.slides.add_slide(presentation.slide_layouts[6])',
    'image_slide.shapes.add_picture(docs + "/image-only.png", 0, 0)',
    'presentation.slides.add_slide(presentation.slide_layouts[6])',
    "presentation.save(docs + '/sample.pptx')",
  ].join('\n'))
  execFileSync(python, [scriptPath, docsDir], { timeout: 60000 })

  if (process.platform === 'darwin' && existsSync('/usr/sbin/cupsfilter')) {
    const source = path.join(root, 'sample-pdf.txt')
    writeFileSync(source, '珊瑚PDF 测试内容：Nginx HTTPS 反向代理证书。\n\n第二段 PDF 文本。\n')
    const pdf = execFileSync('/usr/sbin/cupsfilter', [source], {
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    writeFileSync(path.join(docsDir, 'sample.pdf'), pdf)
  }
}

async function startOcrServer() {
  const state = { calls: 0 }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      state.calls++
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      assert.equal(body.model, 'fake-vision')
      assert.ok(body.input[0].content.some(part => part.type === 'input_image'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        output: [{
          type: 'message',
          content: [{ type: 'output_text', text: '视觉识别独角兽' }],
        }],
      }))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    state,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('chunkDocument tracks markdown heading paths and line numbers', () => {
  const doc = chunkDocument('guide.md', NGINX_DOC, { maxChars: 800, overlapChars: 120 })
  assert.equal(doc.title, 'Nginx 运维手册')
  const headings = doc.chunks.map(chunk => chunk.heading)
  assert.ok(headings.includes('Nginx 运维手册 > 反向代理'))
  assert.ok(headings.includes('Nginx 运维手册 > HTTPS 证书'))
  const ssl = doc.chunks.find(chunk => chunk.content.includes('ssl_certificate'))
  assert.ok(ssl)
  const lines = NGINX_DOC.split('\n')
  assert.ok(lines.slice(ssl.lineStart - 1, ssl.lineEnd).join('\n').includes('ssl_certificate'))
  assert.ok(ssl.lineStart < ssl.lineEnd)
})

test('resolved defaults allow 50 MiB uploads', () => {
  const config = resolveRagConfig({})
  assert.equal(config.maxFileBytes, 50 * 1024 * 1024)
  assert.equal(config.strategy, 'headings')
  const embedded = resolveRagConfig({ embedding: { baseURL: 'http://example.invalid/v1', model: 'm' } })
  assert.equal(embedded.embedding.batchSize, 10)
})

test('chunkDocument supports heading and sliding strategies', () => {
  const text = '# 标题\n\n## 第一节\n\n甲段落。\n\n## 第二节\n\n乙段落。'
  const headings = chunkDocument('strategy.md', text, { maxChars: 80, overlapChars: 10, strategy: 'headings' })
  assert.ok(headings.chunks.some(chunk => chunk.heading.includes('第一节')))
  assert.ok(headings.chunks.every(chunk => !chunk.content.includes('## 第二节') || chunk.heading !== ''))
  const sliding = chunkDocument('strategy.md', text, { maxChars: 80, overlapChars: 10, strategy: 'sliding' })
  assert.ok(sliding.chunks.every(chunk => chunk.heading === ''))
  assert.ok(sliding.chunks.map(chunk => chunk.content).join('').includes('乙段落'))
})

test('keyword, semantic, hybrid search and kb_read work after reindex', async t => {
  const fixture = makeFixture(t)
  const server = await startEmbeddingServer()
  t.after(() => server.close())

  const config = resolveRagConfig({
    docsDir: fixture.docsDir,
    dbPath: fixture.dbPath,
    maxChars: 220,
    overlapChars: 40,
    embedding: { baseURL: server.baseURL, model: 'fake-embed', batchSize: 3, timeoutMs: 5000 },
  })

  // Before the first reindex, search explains what to do.
  const before = await searchKnowledge(config, { query: 'nginx' })
  assert.equal(before.results.length, 0)
  assert.match(before.note, /kb_reindex/)

  const first = await reindexKnowledge(config)
  assert.equal(first.documents, 3)
  assert.ok(first.chunks >= 5)
  assert.ok(first.embedded > 0)
  assert.equal(first.reused, 0)

  const keyword = await searchKnowledge(config, { query: 'nginx 反向代理', topK: 3, mode: 'keyword' })
  assert.equal(keyword.mode, 'keyword')
  assert.ok(keyword.results.length > 0)
  assert.ok(keyword.results[0].content.includes('proxy_pass'))
  assert.ok(keyword.results[0].path.startsWith(fixture.docsDir))

  const semantic = await searchKnowledge(config, { query: '怎样给网站加上加密访问', topK: 3, mode: 'semantic' })
  assert.equal(semantic.mode, 'semantic')
  assert.ok(semantic.results.some(result => result.content.includes('ssl_certificate')))

  const hybrid = await searchKnowledge(config, { query: '证书', topK: 5 })
  assert.equal(hybrid.mode, 'hybrid')
  assert.ok(hybrid.results.length > 0)

  const eat = await searchKnowledge(config, { query: '周末吃什么', topK: 3, mode: 'semantic' })
  assert.ok(eat.results.some(result => result.content.includes('火锅')))

  const target = hybrid.results[0]
  const read = readKnowledge(config, { chunkId: target.chunkId, context: 1 })
  assert.ok(read.chunks.some(chunk => chunk.chunkId === target.chunkId))
  assert.ok(read.chunks.every(chunk => chunk.path.startsWith(fixture.docsDir)))

  const missing = readKnowledge(config, { chunkId: 999999 })
  assert.equal(missing.chunks.length, 0)

  // Reindex again without document changes: embeddings must be reused.
  const callsBefore = server.state.calls
  const second = await reindexKnowledge(config)
  assert.equal(second.embedded, 0)
  assert.ok(second.reused > 0)
  assert.equal(server.state.calls, callsBefore)
  // Unchanged chunks keep their chunkId across a reindex.
  const readAfterReindex = readKnowledge(config, { chunkId: target.chunkId })
  assert.ok(readAfterReindex.chunks.some(chunk => chunk.chunkId === target.chunkId))

  // Deleting a document removes its chunks from the index.
  unlinkSync(path.join(fixture.docsDir, 'notes.md'))
  const third = await reindexKnowledge(config)
  assert.equal(third.documents, 2)
  const afterDelete = await searchKnowledge(config, { query: '火锅', mode: 'keyword' })
  assert.equal(afterDelete.results.length, 0)
})

test('hybrid search falls back to keyword search when the embedding endpoint is down', async t => {
  const fixture = makeFixture(t)
  const server = await startEmbeddingServer()
  const config = resolveRagConfig({
    docsDir: fixture.docsDir,
    dbPath: fixture.dbPath,
    embedding: { baseURL: server.baseURL, model: 'fake-embed' },
  })
  await reindexKnowledge(config)
  await server.close()

  const result = await searchKnowledge(config, { query: 'nginx 证书', mode: 'hybrid' })
  assert.equal(result.mode, 'keyword')
  assert.ok(result.results.length > 0)
  assert.match(result.note, /Semantic search failed/)
})

test('queryTerms handles mixed CJK and English text', () => {
  const terms = queryTerms('如何配置 nginx 的 HTTPS 证书')
  assert.ok(terms.includes('nginx'))
  assert.ok(terms.includes('https'))
  assert.ok(terms.includes('配置'))
})

test('apply registers the four tools and executes kb_search directly', async t => {
  const fixture = makeFixture(t)
  const config = resolveRagConfig({ docsDir: fixture.docsDir, dbPath: fixture.dbPath })
  await reindexKnowledge(config)

  const tools = []
  const fakeCtx = {
    effect(callback) {
      return callback()
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
  }
  apply(fakeCtx, { docsDir: fixture.docsDir, dbPath: fixture.dbPath })
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['kb_read', 'kb_reindex', 'kb_scope', 'kb_search'])

  const search = tools.find(tool => tool.name === 'kb_search')
  const result = await search.execute(
    { query: 'nginx 反向代理', mode: 'keyword' },
    { signal: new AbortController().signal },
  )
  assert.equal(result.mode, 'keyword')
  const blocks = search.output.render({ query: 'nginx 反向代理' }, result)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /Source:/)
  assert.match(blocks[0].text, /chunkId=/)

  const read = tools.find(tool => tool.name === 'kb_read')
  const readResult = await read.execute({ chunkId: result.results[0].chunkId }, { signal: new AbortController().signal })
  assert.equal(readResult.chunks.length, 1)
})

test('kb_scope applies a session default collection and supports explicit override', async t => {
  const fixture = makeFixture(t)
  const config = resolveRagConfig({ docsDir: fixture.docsDir, dbPath: fixture.dbPath })
  await reindexKnowledge(config)
  updateDocumentMetadata(config, 'nginx.md', { collection: '运维' })
  updateDocumentMetadata(config, 'notes.md', { collection: '生活' })

  const tools = []
  apply({
    effect(callback) { return callback() },
    tools: { register(tool) { tools.push(tool); return () => {} } },
  }, { docsDir: fixture.docsDir, dbPath: fixture.dbPath })
  const scope = tools.find(tool => tool.name === 'kb_scope')
  const search = tools.find(tool => tool.name === 'kb_search')
  const exec = { agent: { id: 'session-scope-test' }, signal: new AbortController().signal }

  let state = await scope.execute({ collection: '运维' }, exec)
  assert.equal(state.collection, '运维')
  assert.ok(state.availableCollections.includes('运维'))
  const scoped = await search.execute({ query: 'nginx', mode: 'keyword' }, exec)
  assert.ok(scoped.results.length > 0)
  assert.ok(scoped.results.every(result => result.collection === '运维'))
  assert.match(scoped.note, /会话知识域/)

  await scope.execute({ collection: '生活' }, exec)
  const excluded = await search.execute({ query: 'nginx', mode: 'keyword' }, exec)
  assert.equal(excluded.results.length, 0)
  const bypass = await search.execute({ query: 'nginx', mode: 'keyword', collection: '' }, exec)
  assert.ok(bypass.results.length > 0)

  await scope.execute({ clear: true }, exec)
  state = await scope.execute({}, exec)
  assert.equal(state.collection, '')
  const all = await search.execute({ query: 'nginx', mode: 'keyword' }, exec)
  assert.ok(all.results.some(result => result.path.endsWith('nginx.md')))
})

test('PDF and Office documents are extracted, chunked, and searchable', async t => {
  const fixture = makeFixture(t)
  writeOfficeFixtures(fixture.root, fixture.docsDir)
  const config = resolveRagConfig({ docsDir: fixture.docsDir, dbPath: fixture.dbPath })
  const stats = await reindexKnowledge(config)
  assert.ok(stats.documents >= 7)
  assert.ok(!stats.warnings.some(warning => warning.includes('Skipped') && !warning.includes('image-only.png')))
  assert.ok(stats.warnings.some(warning => warning.includes('Skipped image-only.png')))

  const queries = [
    ['独角兽', 'sample.docx'],
    ['浆果', 'sample.xlsx'],
    ['银河', 'sample.pptx'],
    ['珊瑚PDF', 'sample.pdf'],
  ]
  for (const [query, expectedFile] of queries) {
    const result = await searchKnowledge(config, { query, mode: 'keyword' })
    assert.ok(result.results.length > 0, `expected results for ${query}`)
    assert.ok(result.results[0].path.endsWith(expectedFile), `${query} should hit ${expectedFile}`)
  }

  const pdf = await searchKnowledge(config, { query: '珊瑚PDF', mode: 'keyword' })
  assert.match(pdf.results[0].heading, /第 1 页/)
  const pptx = await searchKnowledge(config, { query: '银河', mode: 'keyword' })
  assert.match(pptx.results[0].heading, /第 1 张幻灯片/)
  assert.ok(!stats.warnings.some(warning => warning.includes('幻灯片没有可提取的文本')))
  const xlsx = await searchKnowledge(config, { query: '浆果', mode: 'keyword' })
  assert.match(xlsx.results[0].heading, /发布清单/)
})

test('updateDocumentKnowledge updates one document and leaves others untouched', async t => {
  const fixture = makeFixture(t)
  const server = await startEmbeddingServer()
  t.after(() => server.close())
  const config = resolveRagConfig({
    docsDir: fixture.docsDir,
    dbPath: fixture.dbPath,
    maxChars: 220,
    overlapChars: 40,
    embedding: { baseURL: server.baseURL, model: 'fake-embed', batchSize: 3, timeoutMs: 5000 },
  })

  await reindexKnowledge(config)
  const before = (() => {
    const db = openRagDatabase(fixture.dbPath)
    try {
      return {
        notes: db.prepare('SELECT id, ordinal, content, content_hash FROM chunks WHERE doc_path = ? ORDER BY ordinal').all('notes.md'),
        nginx: db.prepare('SELECT id, ordinal, content, content_hash FROM chunks WHERE doc_path = ? ORDER BY ordinal').all('nginx.md'),
        documents: Number(db.prepare('SELECT COUNT(*) AS n FROM documents').get().n),
      }
    } finally {
      db.close()
    }
  })()

  writeFileSync(
    path.join(fixture.docsDir, 'nginx.md'),
    NGINX_DOC + '\n## 新增章节\n\n单文档更新专用关键字：银河独角兽。\n',
  )
  const result = await updateDocumentKnowledge(config, 'nginx.md')
  assert.ok(result.documentChunks > 0)
  assert.equal(result.documents, before.documents)
  assert.ok(result.embedded > 0)
  assert.match(result.summary, /Nginx/)

  const after = (() => {
    const db = openRagDatabase(fixture.dbPath)
    try {
      return {
        notes: db.prepare('SELECT id, ordinal, content, content_hash FROM chunks WHERE doc_path = ? ORDER BY ordinal').all('notes.md'),
        nginx: db.prepare('SELECT id, ordinal, content, content_hash FROM chunks WHERE doc_path = ? ORDER BY ordinal').all('nginx.md'),
      }
    } finally {
      db.close()
    }
  })()
  assert.deepEqual(after.notes, before.notes)
  assert.notDeepEqual(after.nginx, before.nginx)

  const search = await searchKnowledge(config, { query: '银河独角兽', mode: 'keyword' })
  assert.ok(search.results.some(item => item.path.endsWith('nginx.md') && item.content.includes('银河独角兽')))

  // A document that was never in the index can also be added by itself.
  writeFileSync(path.join(fixture.docsDir, 'new-doc.md'), '# 新文档\n\n新文档的独有词：蓝色鲸鱼。\n')
  const added = await updateDocumentKnowledge(config, 'new-doc.md')
  assert.equal(added.documents, before.documents + 1)
  const newSearch = await searchKnowledge(config, { query: '蓝色鲸鱼', mode: 'keyword' })
  assert.ok(newSearch.results.some(item => item.path.endsWith('new-doc.md')))
})

test('optional vision OCR reads image-only slides and caches results', async t => {
  const fixture = makeFixture(t)
  writeOfficeFixtures(fixture.root, fixture.docsDir)
  const server = await startOcrServer()
  t.after(() => server.close())
  const ocr = {
    enabled: true,
    baseURL: server.baseURL,
    model: 'fake-vision',
    maxImages: 5,
    maxOutputTokens: 100,
    timeoutMs: 5000,
  }
  const first = await readDocumentText(path.join(fixture.docsDir, 'sample.pptx'), {
    ocr,
    dbPath: fixture.dbPath,
  })
  assert.match(first.text, /视觉识别独角兽/)
  assert.match(first.text, /图片文字/)
  assert.equal(first.meta.ocr.recognized, 1)
  assert.equal(server.state.calls, 1)

  const second = await readDocumentText(path.join(fixture.docsDir, 'image-only.png'), {
    ocr,
    dbPath: fixture.dbPath,
  })
  assert.match(second.text, /视觉识别独角兽/)
  assert.equal(second.meta.ocr.cached, 1)
  assert.equal(server.state.calls, 1)
})

test('collections and tags persist through rebuilds and scope search results', async t => {
  const fixture = makeFixture(t)
  const config = resolveRagConfig({ docsDir: fixture.docsDir, dbPath: fixture.dbPath, maxChars: 220, overlapChars: 40 })
  await reindexKnowledge(config)

  const metadata = updateDocumentMetadata(config, 'nginx.md', { collection: '运维', tags: ['nginx', '证书'] })
  assert.deepEqual(metadata.tags, ['nginx', '证书'])
  updateDocumentMetadata(config, 'notes.md', { collection: '生活', tags: ['周末'] })

  const scoped = await searchKnowledge(config, { query: 'nginx', mode: 'keyword', collection: '运维' })
  assert.ok(scoped.results.length > 0)
  assert.ok(scoped.results.every(result => result.collection === '运维'))
  const wrongCollection = await searchKnowledge(config, { query: 'nginx', mode: 'keyword', collection: '生活' })
  assert.equal(wrongCollection.results.length, 0)
  const byTag = await searchKnowledge(config, { query: 'nginx', mode: 'keyword', tags: ['证书'] })
  assert.ok(byTag.results.length > 0)
  assert.ok(byTag.results.every(result => result.tags.includes('证书')))

  await reindexKnowledge(config)
  const preserved = await searchKnowledge(config, { query: 'nginx', mode: 'keyword', collection: '运维' })
  assert.ok(preserved.results.length > 0)
  assert.ok(preserved.results.some(result => result.tags.includes('nginx')))

  writeFileSync(path.join(fixture.docsDir, 'nginx.md'), NGINX_DOC + '\n## 新补充\n\n集合与标签测试内容。\n')
  await updateDocumentKnowledge(config, 'nginx.md')
  const afterUpdate = await searchKnowledge(config, { query: 'nginx', mode: 'keyword', collection: '运维' })
  assert.ok(afterUpdate.results.length > 0)
  assert.ok(afterUpdate.results.every(result => result.tags.includes('证书')))
})

test('syncKnowledge only adds, updates and removes changed documents', async t => {
  const fixture = makeFixture(t)
  const config = resolveRagConfig({ docsDir: fixture.docsDir, dbPath: fixture.dbPath, maxChars: 220, overlapChars: 40 })
  await reindexKnowledge(config)

  const unchanged = await syncKnowledge(config)
  assert.equal(unchanged.added, 0)
  assert.equal(unchanged.updated, 0)
  assert.equal(unchanged.removed, 0)
  assert.equal(unchanged.failed, 0)

  writeFileSync(path.join(fixture.docsDir, 'extra.md'), '# 新增文档\n\n同步新增的独有词：紫色长颈鹿。\n')
  const added = await syncKnowledge(config)
  assert.equal(added.added, 1)
  assert.equal(added.updated, 0)
  assert.equal(added.removed, 0)
  const addedSearch = await searchKnowledge(config, { query: '紫色长颈鹿', mode: 'keyword' })
  assert.ok(addedSearch.results.some(result => result.path.endsWith('extra.md')))

  const nginxPath = path.join(fixture.docsDir, 'nginx.md')
  const previousMtime = statSync(nginxPath).mtimeMs
  writeFileSync(nginxPath, NGINX_DOC + '\n## 同步更新\n\n同步更新的独有词：橙色海豚。\n')
  utimesSync(nginxPath, new Date(previousMtime + 5000), new Date(previousMtime + 5000))
  const changed = await syncKnowledge(config)
  assert.equal(changed.updated, 1)
  assert.equal(changed.added, 0)
  assert.equal(changed.removed, 0)
  const changedSearch = await searchKnowledge(config, { query: '橙色海豚', mode: 'keyword' })
  assert.ok(changedSearch.results.some(result => result.path.endsWith('nginx.md')))

  unlinkSync(path.join(fixture.docsDir, 'notes.md'))
  const removed = await syncKnowledge(config)
  assert.equal(removed.removed, 1)
  const removedSearch = await searchKnowledge(config, { query: '火锅', mode: 'keyword' })
  assert.equal(removedSearch.results.length, 0)

  const settled = await syncKnowledge(config)
  assert.equal(settled.added, 0)
  assert.equal(settled.updated, 0)
  assert.equal(settled.removed, 0)
  assert.ok(settled.documents >= 3)
})

test('multimodal embedding endpoint uses content parts, single-vector response, and one-item batches', async t => {
  const fixture = makeFixture(t)
  const server = await startMultimodalEmbeddingServer()
  t.after(() => server.close())
  const config = resolveRagConfig({
    docsDir: fixture.docsDir,
    dbPath: fixture.dbPath,
    maxChars: 220,
    overlapChars: 40,
    embedding: {
      baseURL: server.baseURL,
      model: 'doubao-embedding-vision-251215',
      timeoutMs: 5000,
    },
  })
  assert.equal(config.embedding.batchSize, 1)
  const first = await reindexKnowledge(config)
  assert.ok(first.embedded > 0)
  assert.equal(server.state.calls, first.embedded)
  assert.ok(server.state.requests.every(body => (
    body.model === 'doubao-embedding-vision-251215'
    && body.input.length === 1
    && body.input[0].type === 'text'
  )))

  const semantic = await searchKnowledge(config, {
    query: '怎样给网站加上加密访问',
    mode: 'semantic',
    topK: 3,
  })
  assert.equal(semantic.mode, 'semantic')
  assert.ok(semantic.results.some(result => result.content.includes('ssl_certificate')))
  assert.equal(server.state.calls, first.embedded + 1)

  const second = await reindexKnowledge(config)
  assert.equal(second.embedded, 0)
  assert.equal(server.state.calls, first.embedded + 1)
})
