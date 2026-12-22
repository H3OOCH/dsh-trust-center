/**
 * Safe, bounded loading of local files referenced by a Skill.
 *
 * Skill entry bodies are often thin wrappers around templates or guides. This
 * module follows *relative* references that stay inside the Skill directory,
 * with explicit depth/file/size limits. Absolute paths, URLs, traversal,
 * symlinks, binary files, and oversized files are skipped with a warning.
 *
 * File contents stay on the Host for scanning. Callers must only expose
 * derived metadata (path, hash, counters) and bounded findings to the browser.
 */

import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const MAX_REFERENCED_FILES = 24
export const MAX_REFERENCE_DEPTH = 2
export const MAX_REFERENCED_FILE_BYTES = 256 * 1024
export const MAX_REFERENCED_TOTAL_BYTES = 512 * 1024

const REMOTE = /https?:\/\/[^\s)\]>]+|mailto:[^\s)\]>]+|ftp:\/\/[^\s)\]>]+/gi
const LOCAL_REFERENCE = /(?:^|[\s`'"(\[])((?:\.{0,2}[\\/])?[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._ -]+)+\.[A-Za-z0-9]{1,10})(?:#[A-Za-z0-9._-]+)?(?=$|[\s`'")\],.;:])/gm

/**
 * Find relative file references in Skill text. Remote URLs and bare words are
 * ignored; the result contains only reference strings, never file contents.
 * @param {string} content
 * @returns {string[]}
 */
export function findLocalFileReferences(content) {
  if (typeof content !== 'string' || content.length === 0) return []
  const text = content.replace(REMOTE, ' ')
  const references = []
  const seen = new Set()
  for (const match of text.matchAll(LOCAL_REFERENCE)) {
    const reference = String(match[1] ?? '').trim()
    if (reference.length === 0 || reference.includes('://') || seen.has(reference)) continue
    seen.add(reference)
    references.push(reference)
  }
  return references
}

/**
 * Read bounded files referenced by one Skill entry body.
 *
 * @param {{entryPath?: string, content?: string, name?: string, maxFiles?: number,
 *   maxDepth?: number, maxFileBytes?: number, maxTotalBytes?: number}} [input]
 * @returns {Promise<{files: Array<{path: string, content: string, bytes: number, sha256: string, depth: number}>,
 *   warnings: Array<{code: string, message: string}>}>}
 */
export async function collectSkillFiles({
  entryPath,
  content,
  name = 'Skill',
  maxFiles = MAX_REFERENCED_FILES,
  maxDepth = MAX_REFERENCE_DEPTH,
  maxFileBytes = MAX_REFERENCED_FILE_BYTES,
  maxTotalBytes = MAX_REFERENCED_TOTAL_BYTES,
} = {}) {
  const references = findLocalFileReferences(content)
  const files = []
  const warnings = []
  if (references.length === 0) return { files, warnings }

  const label = `Skill "${name}"`
  if (typeof entryPath !== 'string' || entryPath.length === 0 || !isAbsolute(entryPath)) {
    warnings.push({
      code: 'skill-path-unavailable',
      message: `${label} references local files, but its entry path is unavailable; referenced files were not scanned.`,
    })
    return { files, warnings }
  }

  let entryReal
  try {
    entryReal = await realpath(entryPath)
  } catch {
    warnings.push({
      code: 'skill-path-unavailable',
      message: `${label} references local files, but its entry file could not be resolved; referenced files were not scanned.`,
    })
    return { files, warnings }
  }
  const root = dirname(entryReal)
  const seen = new Set([entryReal])
  const queue = references.map((reference) => ({ reference, depth: 1, base: root }))
  let totalBytes = 0

  const warn = (code, reference, reason) => {
    warnings.push({
      code,
      message: `${label} skipped reference "${reference}": ${reason}`,
    })
  }
  const inside = (base, candidate) => {
    const rel = relative(base, candidate)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }

  while (queue.length > 0) {
    if (files.length >= maxFiles) {
      warnings.push({
        code: 'skill-reference-limit',
        message: `${label} reached the ${maxFiles}-file reference limit; remaining files were not scanned.`,
      })
      break
    }
    const { reference, depth, base } = queue.shift()
    const raw = String(reference ?? '').trim().replace(/\\/g, '/').replace(/#.*$/u, '')
    if (raw.length === 0 || raw.startsWith('~/') || raw.includes('://') || /^[A-Za-z]:\//u.test(raw) || isAbsolute(raw)) {
      warn('skill-reference-invalid', reference, 'absolute paths and remote URLs are not followed')
      continue
    }
    const candidate = resolve(base, raw)
    if (!inside(root, candidate)) {
      warn('skill-reference-outside-root', reference, 'the path leaves the Skill directory')
      continue
    }
    let stats
    try {
      stats = await lstat(candidate)
    } catch {
      warn('skill-reference-unreadable', reference, 'the file does not exist or cannot be read')
      continue
    }
    if (stats.isSymbolicLink()) {
      warn('skill-reference-symlink', reference, 'symbolic links are not followed')
      continue
    }
    if (!stats.isFile()) {
      warn('skill-reference-invalid', reference, 'the reference is not a regular file')
      continue
    }
    if (stats.size > maxFileBytes) {
      warn('skill-reference-too-large', reference, `the file exceeds ${maxFileBytes} bytes`)
      continue
    }
    if (totalBytes + stats.size > maxTotalBytes) {
      warn('skill-reference-too-large', reference, `the scan would exceed ${maxTotalBytes} total bytes`)
      continue
    }
    let real
    try {
      real = await realpath(candidate)
    } catch {
      warn('skill-reference-unreadable', reference, 'the resolved file could not be read')
      continue
    }
    if (!inside(root, real)) {
      warn('skill-reference-outside-root', reference, 'the resolved file leaves the Skill directory')
      continue
    }
    if (seen.has(real)) continue
    let buffer
    try {
      buffer = await readFile(real)
    } catch {
      warn('skill-reference-unreadable', reference, 'the file could not be read')
      continue
    }
    if (buffer.includes(0)) {
      warn('skill-reference-binary', reference, 'binary content is not scanned')
      continue
    }
    const fileContent = buffer.toString('utf8')
    const filePath = relative(root, real).split(sep).join('/')
    seen.add(real)
    totalBytes += buffer.length
    files.push({
      path: filePath,
      content: fileContent,
      bytes: buffer.length,
      sha256: createHash('sha256').update(fileContent, 'utf8').digest('hex'),
      depth,
    })
    if (depth < maxDepth) {
      for (const nested of findLocalFileReferences(fileContent)) {
        queue.push({ reference: nested, depth: depth + 1, base: dirname(real) })
      }
    }
  }

  return { files, warnings }
}
