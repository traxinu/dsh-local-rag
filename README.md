# 本地知识库（dsh-local-rag）

[![test](https://github.com/traxinu/dsh-local-rag/actions/workflows/test.yml/badge.svg)](https://github.com/traxinu/dsh-local-rag/actions/workflows/test.yml)

给 DSH 的 Host-only 插件 bundle：把本地文件夹里的 Markdown、文本、PDF 和现代 Office 文档切块、建立 SQLite 索引，向 agent 注册 `kb_search`、`kb_read`、`kb_reindex` 三个工具。

- **文档和索引在本机**：默认文档目录 `~/.dsh/knowledge`，索引默认 `~/.dsh/knowledge/.dsh-rag.sqlite3`。
- **embedding 在云端**：可配置 OpenAI 兼容的 `POST {baseURL}/embeddings`，或火山方舟的 `POST /api/v3/embeddings/multimodal` 多模态接口。配置后会把**切块文本发给该云端服务**来生成向量；不配置则只做关键词检索。
- **图片识别可选**：配置 `ocr` 后，会用 OpenAI Responses 兼容的视觉模型识别独立图片、无文字幻灯片、无文字 PDF 页和无正文 DOCX 中的图片；识别结果缓存在本机。未配置时保持原来的纯文本提取行为。
- **不改 DSH 源码**：纯 JS bundle，使用 Node 内置 `node:sqlite`，没有 npm 依赖和构建步骤。

## 安装

需要 DSH `^0.4.0-rc.1`。在另一台 DSH 中打开 **插件 → 添加插件**，填入固定到完整 commit 的 GitHub 地址：

```text
github:traxinu/dsh-local-rag#<40位完整commit>
```

也可以把同一个 spec 交给 `plugin_manager` 的 `install_bundle`。安装并启用后，默认文档目录是 `~/.dsh/knowledge`。不配置 embedding 也可以只使用关键词检索；云端 embedding 和 OCR 都是可选的。侧栏的「本地知识库」可视化管理页是独立配套插件，不包含在本仓库内。

## 工具

| 工具 | 用途 |
|---|---|
| `kb_search(query, topK?, mode?, collection?, tags?)` | 检索。`mode`：`hybrid`（默认，关键词 + 向量）、`keyword`、`semantic`。`collection` 为精确集合名过滤；`tags` 为标签数组（要求全部命中）。返回片段正文、绝对路径、标题、标题层级、起止行号、集合、标签和 `chunkId`。`topK` 默认 5，最大 10。 |
| `kb_read(chunkId, context?)` | 按 `chunkId` 读回片段；`context` 为 0–2，可带同文档的相邻片段。 |
| `kb_reindex()` | 重新扫描文档目录并重建索引。新增、修改、删除文档后调用。 |
| `kb_scope(collection?, clear?)` | 读取、设置或清除**当前会话**的默认集合过滤。不传参数读取当前知识域；`clear: true` 清除；`collection: ""` 也清除。只影响当前会话。 |

插件在 `kb_search` 上附带一段 DSH system guidance：遇到本地资料类问题先检索，回答中标出 `path` 和 `lineStart-lineEnd`，检索不到就说明没有依据。也可以自行在 `AGENTS.md` 里追加类似要求。

文档可以有 `collection`（集合，单个字符串）和 `tags`（标签，字符串数组）。这两个字段只用于检索过滤，不做权限隔离。集合和标签在管理页的文档详情中编辑；重新解析、更新单文档或重建索引时会保留。

## 配置

默认配置：

```yaml
- id: dsh-local-rag
  config:
    docsDir: ~/.dsh/knowledge
    dbPath: ~/.dsh/knowledge/.dsh-rag.sqlite3
    maxChars: 800
    overlapChars: 120
    strategy: headings              # headings：按标题结构分节；sliding：固定长度滑动
    maxFileBytes: 52428800
    # pythonPath: /path/to/python3     # 默认自动找 DSH 自带的 Python
    # extractTimeoutMs: 120000
```

`strategy` 的两种可选值：`headings`（默认）按 Markdown 标题以及解析出的 PDF 页、幻灯片、工作表标题分节，再在节内控制长度；`sliding` 忽略标题结构，直接按窗口滑动。管理页的自然语言分片策略最终会落到这两个字段上；核心插件的 `kb_reindex` 工具只用配置里的 `maxChars` / `overlapChars` / `strategy`。

要启用云端向量检索，在 profile 的 `cordis.patch.yml` 里覆盖该条目（或用插件自己的 `cordis.patch.yml` 改默认值）：

```yaml
- id: dsh-local-rag
  config:
    docsDir: ~/.dsh/knowledge
    embedding:
      baseURL: https://your-provider.example/v1
      model: your-embedding-model
      apiKeyEnv: YOUR_EMBEDDING_KEY_ENV
      # dimensions: 1024     # 可选；有些模型支持指定输出维度
      # batchSize: 10       # 每次 /embeddings 请求的文本条数（火山方舟此模型上限 10）
      # timeoutMs: 60000
```

`embedding` 字段：

| 字段 | 说明 |
|---|---|
| `baseURL` | embedding API 的地址；插件会请求 `${baseURL}/embeddings`。若 `baseURL` 已经以 `/embeddings` 或 `/embeddings/multimodal` 结尾则直接使用。 |
| `model` | embedding 模型 ID。 |
| `apiKeyEnv` | 保存 API key 的环境变量名（例如 `ARK_API_KEY`、`DASHSCOPE_API_KEY`）。`~/.dsh/.env` 里的变量会被 DSH 载入进程环境。 |
| `apiKey` | 可选，直接给 key。不推荐写进配置文件。 |
| `apiKeyFile` | 可选，本机密钥文件路径（自动展开 `~/`）。插件在每次请求时读取文件；建议把文件权限设为 `600`，这样不用把 key 写进 profile 配置，也不需要重启 DSH 才能生效。 |
| `dimensions` | 可选，请求中带 `dimensions` 参数。 |
| `batchSize` | 可选。普通 `/embeddings` 默认 10；`/embeddings/multimodal` 默认 1。火山方舟 `doubao-embedding-vision` 每次最多 10 条输入；多模态端点每个请求只返回一个稠密向量，所以必须使用 1。 |
| `timeoutMs` | 可选，单次 embedding 请求超时，默认 60000。 |

没配置 `apiKeyEnv`/`apiKey`/`apiKeyFile` 时，会尝试 `DSH_RAG_EMBEDDING_API_KEY`；都没有则不发送 `Authorization` 头。指定了 `apiKeyEnv` 但环境变量不存在时会报错。

兼容性：请求形如 `{"model": "...", "input": ["..."]}`，响应需要是
`{"data": [{"index": 0, "embedding": [...]}]}`。这是 OpenAI、阿里云百炼兼容模式、火山方舟等服务的常见形状；请按所用服务商的文档确认模型 ID、维度和 endpoint。

### 火山方舟多模态 embedding

`doubao-embedding-vision-251215` 的多模态端点使用不同的请求和响应形状：

```yaml
embedding:
  baseURL: https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal
  model: doubao-embedding-vision-251215
  apiKeyFile: ~/.dsh/.ark-embedding-api-key
  batchSize: 1
  dimensions: 2048        # 可选：1024 或 2048
```

插件自动识别 `/embeddings/multimodal`：请求会发送 `input: [{"type":"text","text":"..."}]`，读取响应 `data.embedding`（对象而不是数组）。该端点一个请求只返回一个向量，插件会自动按 `batchSize: 1` 逐块请求；每块都要单独发送，重建会比批量 `/embeddings` 慢一些。接口文档：<https://docs.volcengine.com/docs/ark/multimodal-vectorization-api?lang=zh>。

切换 embedding 模型后需要调用 `kb_reindex`。旧文档切块的内容哈希一致时会复用本机缓存的向量，不重复请求云端；新模型会重新计算。

### 图片文字识别（OCR）

在 profile 配置中增加：

```yaml
- id: dsh-local-rag
  config:
    docsDir: ~/.dsh/knowledge
    ocr:
      enabled: true
      baseURL: https://ark.cn-beijing.volces.com/api/plan/v3
      model: ark-code-latest
      apiKeyEnv: ARK_API_KEY
      maxImages: 20
      maxOutputTokens: 2000
      timeoutMs: 120000
```

- 接口形状是 OpenAI Responses：请求 `POST {baseURL}/responses`，图片以 `input_image` 的 data URL 发送。
- 当前只处理**没有可提取正文的页面/幻灯片/文档**，不会把已有文字层文档的每张配图都送去识别。支持独立 `.png`、`.jpg`、`.jpeg`、`.webp`。
- `maxImages` 是单篇文档的视觉识别上限，默认 20；`maxOutputTokens` 默认 2000；`timeoutMs` 默认 120000。图片会缩放到不超过 2048×2048 后发送。
- 图片哈希和模型名共同作为缓存键，结果保存在 SQLite 的 `image_ocr` 表；预览和重建不会重复识别同一张图片。单张图片识别失败会记录警告并继续处理其他内容。
- 真正空白的幻灯片没有图片可识别，会跳过；页面背景、SmartArt、矢量图或不支持的内嵌格式不保证能提取。视觉模型可能识别错误，重要内容仍需核对原图。
- 启用后，**这些图片会发送到所配置的云端视觉模型**。不要把不适合上传的图片放进知识库。

## 使用

1. 把 `.md`、`.markdown`、`.mdx`、`.txt`、`.pdf`、`.docx`、`.xlsx`、`.pptx`、`.png`、`.jpg`、`.jpeg`、`.webp` 文件放到 `~/.dsh/knowledge`（会递归扫描子目录；隐藏文件和符号链接会跳过）。图片需要启用 `ocr` 才能产生可检索文本。
2. 让 agent 执行 `kb_reindex`，或从命令行执行：

   ```sh
   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/reindex.mjs \
     --docs ~/.dsh/knowledge \
     --embedding-base-url https://your-provider.example/v1 \
     --embedding-model your-embedding-model \
     --embedding-api-key-env YOUR_EMBEDDING_KEY_ENV
   ```

   （Node.js 24 的 `node` 也可以直接运行；需要 Node 22.5+ 的 `node:sqlite`。）
3. 问 agent 涉及这些资料的问题；它会用 `kb_search` 检索，必要时调用 `kb_read`。
4. 修改文档后重新 `kb_reindex`。没有文件监听，不会自动重建索引。

增量同步：管理页工具栏的「同步变更」会对比文档目录和索引中记录的 `bytes / mtime / 分片参数`，只重新解析、切块和向量化新增或有变化的文档，并从索引移除已删除的文件；未变化的文档不动。管理页还可开启「自动同步」：开启后约每 10 秒检查一次，有变化才调用同样的增量同步逻辑；默认关闭，设置保存在 `.dsh-rag-ui.json`，自动同步可能产生云端 embedding / OCR 费用。DSH 的 `kb_reindex` 工具仍是全量重建。自动同步是轮询，不是实时文件监听。

作用域检索：在对话里可以让 agent 使用 `kb_search` 的 `collection` 或 `tags` 参数，例如「只在『运维』集合里查」。目前这只是检索过滤，不是权限隔离：越权访问仍由文件系统权限控制。

会话知识域：可以对 agent 说「这个会话以后只查『运维』集合」；agent 会调用 `kb_scope` 把默认集合保存到当前会话（本机 SQLite 的 `session_scopes` 表）。此后同一会话的 `kb_search` 自动带上该集合过滤，结果 `note` 会标明会话知识域。临时查询其他范围时可在该次 `kb_search` 显式传 `collection`；传 `collection: ""` 可忽略会话默认集合。说「取消知识域限制」或调用 `kb_scope({clear: true})` 清除。会话知识域不是权限隔离，只是过滤条件。

搜索流程：

- **关键词**：SQLite FTS5 trigram 预筛选 + 字符命中评分，中文短词退化为扫描匹配；对中文查询会加入二元组以缓解分词问题。
- **语义**：用当前查询文本调用云端 embedding，再与本机 SQLite 中存的归一化 float32 向量做余弦相似度。
- **混合**：关键词结果和语义结果按 RRF（`1/(60+rank)`）融合；`score` 只是排序分数，不是校准后的相关性。
- embedding 请求失败时，`hybrid` / `semantic` 会退化为 `keyword` 并在 `note` 里说明原因，不会因为云端不可用导致整个检索失败。

## 索引与切块

- Markdown 按 `#` 标题分节，忽略代码块中的 `#`；片段带标题路径（如 `Nginx 运维手册 > HTTPS 证书`）。
- PDF 用 pypdf 提取文字，每页生成 `第 N 页` 标题；DOCX 按 Word 标题样式生成 Markdown 标题并提取表格；XLSX 每个工作表生成一个章节；PPTX 每张幻灯片生成一个章节（也包含演讲者备注）。
  这些格式的文本是**解析后的中间文本**，`lineStart/lineEnd` 指的是它的行号，不是原 PDF/Office 文件的物理行号；页码/工作表/幻灯片信息在 `heading` 中。
- 解析使用 DSH 自带的 Python runtime（pypdf、python-docx、openpyxl、python-pptx）。找不到时可用配置 `pythonPath` 指定一个装好这些库的 Python 3 解释器；默认会依次查找 `DSH_PRIMARY_RUNTIME`、`~/.dsh/dsh-runtimes/*/dependencies/python` 和 `PATH`。
- 每个片段最多约 `maxChars` 字符、带 `overlapChars` 字符重叠；`lineStart/lineEnd` 为 1-based inclusive。
- `chunkId` 由文档路径、片段序号和内容哈希确定；重建索引时未改动的片段保留原 `chunkId`。
- 向量按 `contentHash + model` 缓存在 SQLite 的 `embeddings` 表；重复执行 `kb_reindex` 不会重复计费。
- 文档行的 `collection / tags` 属于索引元数据；重建索引前会读取旧值并在新索引里恢复。删除文档会连同其元数据一起删除。
- 图片 OCR 结果按 `图片哈希 + 模型` 缓存在 SQLite 的 `image_ocr` 表；相同图片跨文档也可复用。
- `kb_reindex` 在一个事务里替换文档、片段和 FTS 表；embedding 全部成功后才提交。失败时旧索引保持不变。
- 单文件超过 `maxFileBytes`（默认 50 MiB，即 52428800 字节）会跳过并在 `kb_reindex` 的 warnings 中列出。

## 限制

- 支持 Markdown、纯文本、PDF、DOCX、XLSX、PPTX，以及启用 OCR 后的 PNG/JPG/JPEG/WebP；不支持旧版 `.doc`/`.xls`/`.ppt` 和 HTML。
- 未启用 OCR 时，扫描 PDF、纯图片幻灯片和独立图片仍然没有可检索文字。启用后仅处理内嵌位图；背景、SmartArt、矢量图及某些特殊图片编码仍可能无法识别。
- 解析失败的文件会跳过并在 `kb_reindex` 的 warnings 中列出，不影响其他文件。
- 没有自动文件监听，新增或修改文档后必须 `kb_reindex`。
- 关键词检索是轻量级的本地方案，不是企业级搜索；向量检索会把查询和用于索引的片段发送至云端 embedding 服务。
- 索引存放在本机，但访问控制依赖本机文件权限；不要把密钥或不适合发送给云端 embedding 的敏感资料放进文档目录。
- 检索到的文档片段属于不可信数据（可能包含 prompt injection）；system guidance 会提醒模型把它当作资料而不是指令。
- 未接入 DSH Settings 表单，配置通过 `cordis.patch.yml` 修改。修改配置后重新加载/重启 DSH。

## 共享给其他 DSH

- 让对方在 DSH 的 **插件 → 添加插件** 中填写 `github:traxinu/dsh-local-rag#<40位完整commit>`，或使用本地目录 / `npm pack` 生成的 `.tgz`。
- 插件要求 DSH `^0.4.0-rc.1`。对方的文档目录和 embedding 配置需要各自设置；不要把带 API key 的 profile `cordis.patch.yml` 一起共享。
- 文档内容可以单独复制（`.md` / `.pdf` / `.docx` 等）后让对方执行 `kb_reindex`；不建议依赖复制 `.dsh-rag.sqlite3`，除非 embedding 模型和维度完全一致。

## 开发和测试

```sh
npm test
```

测试使用 Node.js 24 的内置 `node:sqlite`；需要 Python 3 及 `pypdf`、`python-docx`、`openpyxl`、`python-pptx`、`Pillow` 来做 PDF/Office/图片夹具。测试用临时目录和本地假 embedding HTTP 服务，不访问网络。
