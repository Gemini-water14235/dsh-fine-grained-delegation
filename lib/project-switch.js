/**
 * Per-project on/off state for fine-grained delegation.
 *
 * The state is intentionally outside the session log: it controls tool
 * availability, is keyed by the Session's current working directory (the
 * project root DSH uses for relative paths), and is shared by Sessions opened
 * in that same directory. The small JSON file is plugin-owned UI state, like
 * other local plugins' toggle state; it contains no conversation data.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const SWITCH_STATE_VERSION = 1

/**
 * @param {unknown} cwd
 * @returns {string} normalized lookup key, or '' when cwd is not a usable path
 */
export function normalizeProjectPath(cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return ''
  const absolute = resolve(cwd)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** @param {NodeJS.ProcessEnv} [env] */
export function defaultSwitchStateFile(env = process.env) {
  return join(env.DSH_HOME || join(homedir(), '.dsh'), 'fine-grained-delegation', 'state.json')
}

function warn(logger, message) {
  try {
    if (typeof logger?.warn === 'function') logger.warn(message)
    else console.warn(message)
  } catch {
    // A logger failure must not break the toggle.
  }
}

/** Read the committed working directory for a live or cached Session. */
export function directoryOfSession(ctx, session) {
  if (!session) return null
  let directory
  try {
    const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    if (workingDirectory !== undefined && typeof workingDirectory.get === 'function') {
      directory = workingDirectory.get(session)
    }
  } catch {
    // Fall back to the immutable Session header below.
  }
  if (typeof directory !== 'string' || directory.length === 0) {
    directory = session.header?.cwd
  }
  if (typeof directory !== 'string' || directory.length === 0) return null
  return resolve(directory)
}

/** @param {any} ctx */
export function projectPathForAgent(ctx, agent) {
  if (!agent || typeof agent !== 'object') return null
  const directory = directoryOfSession(ctx, agent.session)
  return directory
}

/**
 * Resolve the project controlled by a GUI switch request.
 * The slot always passes a live Session id; still fall back through the
 * Session registry and the header cwd so a briefly-unloaded Session can answer.
 */
export function resolveSessionProject(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  const session = agent?.session
    ?? (sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined)
  if (!session) return null
  const directory = directoryOfSession(ctx, session)
  if (directory === null) return null
  return { agent, session, directory }
}

/** Persistent project switch store. All reads/writes are synchronous because toggles are rare and tiny. */
export class ProjectSwitchStore {
  /**
   * @param {{ defaultEnabled?: boolean, stateFile?: string, logger?: any }} [options]
   */
  constructor(options = {}) {
    this.defaultEnabled = options.defaultEnabled === true
    this.stateFile = options.stateFile || defaultSwitchStateFile()
    this.logger = options.logger
    /** @type {Map<string, { enabled: boolean, updatedAt: number, project: string }>} */
    this.projects = new Map()
    this.load()
  }

  load() {
    let raw
    try {
      raw = readFileSync(this.stateFile, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        warn(this.logger, `fine-grained-delegation: could not read project switch state ${this.stateFile}: ${error?.message ?? error}`)
      }
      return
    }

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      warn(this.logger, `fine-grained-delegation: ignoring invalid project switch state JSON: ${error?.message ?? error}`)
      return
    }
    if (!parsed || parsed.version !== SWITCH_STATE_VERSION
      || !parsed.projects || typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)) {
      warn(this.logger, 'fine-grained-delegation: ignoring unsupported project switch state')
      return
    }

    for (const [storedKey, entry] of Object.entries(parsed.projects)) {
      if (!entry || typeof entry.enabled !== 'boolean') continue
      const key = normalizeProjectPath(storedKey)
      if (!key) continue
      this.projects.set(key, {
        enabled: entry.enabled,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        project: typeof entry.project === 'string' && entry.project.length > 0 ? entry.project : storedKey,
      })
    }
  }

  /**
   * @param {string} cwd
   * @returns {{ project: string, key: string, enabled: boolean, defaultEnabled: boolean, overridden: boolean }}
   */
  status(cwd) {
    const key = normalizeProjectPath(cwd)
    if (!key) throw new TypeError('fine-grained-delegation: project path must be a non-empty string')
    const entry = this.projects.get(key)
    return {
      project: resolve(cwd),
      key,
      enabled: entry?.enabled ?? this.defaultEnabled,
      defaultEnabled: this.defaultEnabled,
      overridden: entry !== undefined,
    }
  }

  isEnabled(cwd) {
    return this.status(cwd).enabled
  }

  /**
   * Commit a boolean for one project. The file is written before memory changes,
   * so a failed disk write does not leave a UI-visible state that cannot persist.
   *
   * @param {string} cwd
   * @param {boolean} enabled
   */
  setEnabled(cwd, enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    const key = normalizeProjectPath(cwd)
    if (!key) throw new TypeError('fine-grained-delegation: project path must be a non-empty string')
    const next = new Map(this.projects)
    next.set(key, { enabled, updatedAt: Date.now(), project: resolve(cwd) })
    this.persist(next)
    this.projects = next
    return this.status(cwd)
  }

  /** @param {Map<string, { enabled: boolean, updatedAt: number, project: string }>} projects */
  persist(projects) {
    const serialized = JSON.stringify({
      version: SWITCH_STATE_VERSION,
      projects: Object.fromEntries(projects),
    }, null, 2) + '\n'
    mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 })
    const temporary = `${this.stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    writeFileSync(temporary, serialized, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temporary, this.stateFile)
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        // Best-effort cleanup of our own temporary file.
      }
      throw error
    }
  }
}
