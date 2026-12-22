/**
 * Stable MCP tool fingerprints and an in-memory drift tracker.
 *
 * A fingerprint is a hash of the observable tool surface (server + tool name,
 * description, and input schema). It contains no description or schema body,
 * and it never includes annotations: those are server-declared claims.
 *
 * The tracker in this version is intentionally memory-only. Persistence is a
 * separate, opt-in design (see docs/drift-baseline.md).
 */

import { createHash } from 'node:crypto'
import { parseMcpToolName } from './heuristics.js'

/**
 * Deterministic JSON encoding: object keys are sorted recursively, while array
 * order is preserved.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalize(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`
}

function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Fingerprint one registered MCP tool schema.
 * @param {Record<string, any>} schema
 * @returns {{key: string, server: string, name: string, sha256: string}|undefined}
 */
export function fingerprintTool(schema) {
  const fullName = String(schema?.name ?? '')
  if (!fullName.startsWith('mcp__')) return undefined
  const identity = parseMcpToolName(fullName)
  if (identity === undefined) return undefined
  const description = typeof schema?.description === 'string' ? schema.description : ''
  const parameters = schema?.parameters ?? {}
  const material = canonicalize({
    server: identity.server,
    name: identity.rawName,
    description,
    parameters,
  })
  return {
    key: `${identity.server}\u0000${identity.rawName}`,
    server: identity.server,
    name: identity.rawName,
    sha256: digest(material),
  }
}

/**
 * Fingerprint all MCP schemas. Native tools are ignored.
 * @param {Array<Record<string, any>>} schemas
 * @returns {Array<{key: string, server: string, name: string, sha256: string}>}
 */
export function fingerprintTools(schemas) {
  const output = []
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    const fingerprint = fingerprintTool(schema)
    if (fingerprint !== undefined) output.push(fingerprint)
  }
  return output
}

/**
 * Fingerprint one Skill surface: entry metadata/body plus the hashes of any
 * safely resolved referenced files. The fingerprint stores no text.
 * @param {{key?: string, name: string, description?: string, whenToUse?: string,
 *   content?: string, files?: Array<{path: string, sha256: string}>}} skill
 * @returns {{key: string, name: string, sha256: string, files: Array<{path: string, sha256: string}>}}
 */
export function fingerprintSkill(skill) {
  const name = String(skill?.name ?? '')
  const files = (Array.isArray(skill?.files) ? skill.files : [])
    .map((file) => ({ path: String(file?.path ?? ''), sha256: String(file?.sha256 ?? '') }))
    .filter((file) => file.path.length > 0)
    .sort((a, b) => a.path.localeCompare(b.path))
  const material = canonicalize({
    name,
    description: String(skill?.description ?? ''),
    whenToUse: String(skill?.whenToUse ?? ''),
    content: String(skill?.content ?? ''),
    files,
  })
  return {
    key: String(skill?.key ?? name),
    name,
    sha256: digest(material),
    files,
  }
}

/**
 * Memory-only Skill drift tracker. The first observation creates the baseline;
 * a changed surface remains visible until the Host restarts. It never writes.
 * @returns {{
 *   observe: (fingerprints: Array<Record<string, any>>, at?: number) => Record<string, any>,
 *   reset: () => void,
 * }}
 */
export function createSkillDriftTracker() {
  let baseline
  let baselineAt
  return {
    observe(fingerprints, at = Date.now()) {
      const current = new Map(fingerprints.map((fingerprint) => [fingerprint.key, fingerprint]))
      const observedAt = new Date(at).toISOString()
      if (baseline === undefined) {
        baseline = current
        baselineAt = observedAt
        return {
          mode: 'memory',
          status: 'baseline-created',
          baselineAt,
          checked: current.size,
          changed: [],
          added: [],
          removed: [],
        }
      }
      const changed = []
      const added = []
      const removed = []
      for (const [key, fingerprint] of current) {
        const previous = baseline.get(key)
        if (previous === undefined) {
          added.push({
            name: fingerprint.name,
            sha256: fingerprint.sha256,
            files: fingerprint.files ?? [],
          })
          continue
        }
        if (previous.sha256 === fingerprint.sha256) continue
        const previousFiles = new Map((previous.files ?? []).map((file) => [file.path, file.sha256]))
        const currentFiles = new Map((fingerprint.files ?? []).map((file) => [file.path, file.sha256]))
        const changedFiles = []
        const addedFiles = []
        for (const [path, sha256] of currentFiles) {
          if (!previousFiles.has(path)) addedFiles.push({ path, sha256 })
          else if (previousFiles.get(path) !== sha256) {
            changedFiles.push({ path, sha256, previousSha256: previousFiles.get(path) })
          }
        }
        const removedFiles = [...previousFiles]
          .filter(([path]) => !currentFiles.has(path))
          .map(([path, previousSha256]) => ({ path, previousSha256 }))
        changed.push({
          name: fingerprint.name,
          sha256: fingerprint.sha256,
          previousSha256: previous.sha256,
          changedFiles,
          addedFiles,
          removedFiles,
        })
      }
      for (const [key, previous] of baseline) {
        if (!current.has(key)) {
          removed.push({
            name: previous.name,
            previousSha256: previous.sha256,
          })
        }
      }
      return {
        mode: 'memory',
        status: changed.length > 0 || added.length > 0 || removed.length > 0 ? 'changed' : 'unchanged',
        baselineAt,
        checked: current.size,
        changed,
        added,
        removed,
      }
    },
    reset() {
      baseline = undefined
      baselineAt = undefined
    },
  }
}

/**
 * Collect fingerprints from a Host context, used by the explicit baseline
 * write route. Missing tools is an error rather than an empty baseline.
 * @param {object} ctx
 * @returns {Array<Record<string, any>>}
 */
export function fingerprintsFromContext(ctx) {
  const tools = ctx?.get?.('tools')
  if (tools === undefined || typeof tools.schemas !== 'function') {
    const error = new Error('The tools service is not available; cannot record a baseline.')
    error.status = 503
    throw error
  }
  const schemas = tools.schemas()
  if (!Array.isArray(schemas)) {
    const error = new Error('tools.schemas() did not return an array; cannot record a baseline.')
    error.status = 500
    throw error
  }
  return fingerprintTools(schemas)
}

/**
 * Memory-only or optional profile-file baseline. First observation records the
 * baseline; later observations compare against it and do not advance it.
 * A profile-file baseline is read on first observation and is written only by
 * an explicit `record()` call.
 * @param {{store?: {read: Function, write: Function}}} [options]
 * @returns {{
 *   observe: (fingerprints: Array<Record<string, any>>, at?: number) => Record<string, any>,
 *   record: (fingerprints: Array<Record<string, any>>, at?: number) => Record<string, any>,
 *   reset: () => void,
 * }}
 */
export function createDriftTracker({ store } = {}) {
  let baseline
  let baselineAt
  let mode = 'memory'
  let warning
  let initialized = false

  function loadStore() {
    if (store === undefined) return
    const loaded = store.read()
    if (loaded.status === 'ok') {
      baseline = new Map(loaded.data.tools.map((tool) => [
        `${tool.server}\u0000${tool.name}`,
        { key: `${tool.server}\u0000${tool.name}`, server: tool.server, name: tool.name, sha256: tool.sha256 },
      ]))
      baselineAt = loaded.data.createdAt || undefined
      mode = 'file'
      warning = undefined
    } else if (loaded.status === 'invalid') {
      warning = `Persistent baseline ignored: ${loaded.error}`
      mode = 'memory'
    }
  }

  return {
    observe(fingerprints, at = Date.now()) {
      if (!initialized) {
        initialized = true
        loadStore()
      }
      const current = new Map(fingerprints.map((fingerprint) => [fingerprint.key, fingerprint]))
      const observedAt = new Date(at).toISOString()
      if (baseline === undefined) {
        baseline = current
        baselineAt = observedAt
        return {
          mode,
          status: 'baseline-created',
          baselineAt,
          checked: current.size,
          changed: [],
          added: [],
          removed: [],
          ...(warning === undefined ? {} : { warning }),
        }
      }

      const changed = []
      const added = []
      const removed = []
      for (const [key, fingerprint] of current) {
        const previous = baseline.get(key)
        if (previous === undefined) {
          added.push({ server: fingerprint.server, name: fingerprint.name, sha256: fingerprint.sha256 })
        } else if (previous.sha256 !== fingerprint.sha256) {
          changed.push({
            server: fingerprint.server,
            name: fingerprint.name,
            sha256: fingerprint.sha256,
            previousSha256: previous.sha256,
          })
        }
      }
      for (const [key, previous] of baseline) {
        if (!current.has(key)) {
          removed.push({ server: previous.server, name: previous.name, previousSha256: previous.sha256 })
        }
      }
      // Keep the first baseline for the lifetime of this process. A changed
      // surface should stay visible on every refresh; accepting a new baseline
      // is an explicit record() action.
      return {
        mode,
        status: changed.length > 0 || added.length > 0 || removed.length > 0 ? 'changed' : 'unchanged',
        baselineAt,
        checked: current.size,
        changed,
        added,
        removed,
        ...(warning === undefined ? {} : { warning }),
      }
    },
    record(fingerprints, at = Date.now()) {
      if (store === undefined) {
        const error = new Error('Persistent baseline storage is not available for this profile.')
        error.status = 503
        throw error
      }
      const result = store.write(fingerprints, { now: at })
      baseline = new Map(fingerprints.map((fingerprint) => [fingerprint.key, fingerprint]))
      baselineAt = result.createdAt
      mode = 'file'
      warning = undefined
      initialized = true
      return {
        mode,
        status: 'baseline-recorded',
        baselineAt,
        checked: baseline.size,
        recorded: result.recorded,
        changed: [],
        added: [],
        removed: [],
      }
    },
    reset() {
      baseline = undefined
      baselineAt = undefined
      mode = 'memory'
      warning = undefined
      initialized = false
    },
  }
}
