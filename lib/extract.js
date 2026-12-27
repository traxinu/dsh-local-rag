import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { EXTRACTABLE_EXTENSIONS, NATIVE_TEXT_EXTENSIONS } from './chunker.js'
import { recognizeDocumentImages } from './ocr.js'

const execFileAsync = promisify(execFile)
const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'extract_text.py')

let cachedPython

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function runtimePythonCandidates() {
  const roots = [
    process.env.DSH_PRIMARY_RUNTIME,
    path.join(os.homedir(), '.dsh', 'dsh-runtimes'),
  ].filter(value => typeof value === 'string' && value !== '')
  const candidates = []
  for (const root of roots) {
    const direct = [
      path.join(root, 'dependencies', 'python', 'bin', 'python3'),
      path.join(root, 'dependencies', 'python', 'python.exe'),
    ]
    candidates.push(...direct)
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        candidates.push(
          path.join(root, entry.name, 'dependencies', 'python', 'bin', 'python3'),
          path.join(root, entry.name, 'dependencies', 'python', 'python.exe'),
        )
      }
    } catch {
      // The runtime directory is optional.
    }
  }
  return candidates
}

/**
 * Find a Python interpreter for the bundled extraction helper. An explicit
 * config path wins; otherwise prefer DSH's own runtime Python (which carries
 * pypdf) and finally fall back to python3 on PATH.
 */
export function findPython(explicitPath) {
  if (typeof explicitPath === 'string' && explicitPath.trim() !== '') {
    const expanded = explicitPath.trim().replace(/^~(?=$|[\\/])/, os.homedir())
    if (!isExecutable(expanded)) {
      throw new Error(`pythonPath is not an executable file: ${expanded}`)
    }
    return expanded
  }
  if (cachedPython !== undefined && isExecutable(cachedPython)) return cachedPython

  const candidates = []
  if (typeof process.env.DSH_RAG_PYTHON === 'string' && process.env.DSH_RAG_PYTHON !== '') {
    candidates.push(process.env.DSH_RAG_PYTHON)
  }
  candidates.push(...runtimePythonCandidates())
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    candidates.push(path.join(dir, 'python3'), path.join(dir, 'python'))
  }
  candidates.push('/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3')

  for (const candidate of candidates) {
    if (isExecutable(candidate)) {
      cachedPython = candidate
      return candidate
    }
  }
  throw new Error(
    'No Python interpreter was found for PDF/Office extraction. '
    + 'Set pythonPath to a Python 3 interpreter with pypdf, python-docx, openpyxl, and python-pptx installed.',
  )
}

function shortError(error) {
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
  const message = stderr || error?.message || String(error)
  return message.replace(/\s+/g, ' ').slice(0, 600)
}

/**
 * Read a document as UTF-8 text. Plain text and Markdown are read directly;
 * PDF/Office files are extracted by scripts/extract_text.py using DSH's
 * bundled Python libraries when available.
 */
export async function readDocumentText(filePath, options = {}) {
  const ext = path.extname(filePath).toLowerCase()
  if (NATIVE_TEXT_EXTENSIONS.has(ext)) {
    return { text: fs.readFileSync(filePath, 'utf8'), warnings: [], meta: null }
  }
  if (!EXTRACTABLE_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported document type: ${ext || '(none)'}`)
  }

  const python = findPython(options.pythonPath)
  const assetsDir = options.ocr?.enabled === true
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rag-images-'))
    : undefined
  try {
    const args = [scriptPath, ext.slice(1), filePath]
    if (assetsDir !== undefined) args.push('--assets-dir', assetsDir)
    const result = await execFileAsync(python, args, {
      maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeoutMs ?? 120000,
      signal: options.signal,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const stdout = result.stdout
    let parsed
    try {
      parsed = JSON.parse(stdout)
    } catch {
      throw new Error(`Text extraction for ${path.basename(filePath)} returned invalid JSON: ${shortError(stdout.slice(0, 400))}`)
    }
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.text !== 'string') {
      throw new Error(`Text extraction for ${path.basename(filePath)} returned no text field`)
    }

    const ocr = await recognizeDocumentImages(parsed.images, options.ocr, {
      dbPath: options.dbPath,
      signal: options.signal,
      required: options.ocrRequired === true,
      onProgress: options.onOcrProgress,
    })
    const text = [parsed.text.trim(), ...ocr.sections].filter(value => value !== '').join('\n\n') + '\n'
    const genericEmptyWarnings = new Set([
      'PDF 中没有可提取的文本',
      'Word 文档中没有可提取的文本',
      'PowerPoint 演示文稿中没有可提取的文本',
    ])
    const extractionWarnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.filter(value => typeof value === 'string')
        .filter(value => ocr.recognized === 0 || !genericEmptyWarnings.has(value))
      : []
    return {
      text,
      warnings: [
        ...extractionWarnings,
        ...ocr.warnings,
      ],
      meta: {
        ...(parsed.meta !== null && typeof parsed.meta === 'object' ? parsed.meta : {}),
        ...(assetsDir !== undefined ? {
          ocr: {
            candidates: Array.isArray(parsed.images) ? parsed.images.length : 0,
            recognized: ocr.recognized,
            cached: ocr.cached,
            failed: ocr.failed,
          },
        } : {}),
      },
    }
  } catch (error) {
    if (error?.message?.startsWith('Text extraction') || error?.message?.startsWith('视觉模型')) throw error
    throw new Error(`Could not extract text from ${path.basename(filePath)}: ${shortError(error)}`)
  } finally {
    if (assetsDir !== undefined) {
      try { fs.rmSync(assetsDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
}
