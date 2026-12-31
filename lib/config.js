/**
 * Configuration defaults and strict validation for fine-grained-delegation.
 *
 * The plugin follows the workspace's zero-dependency convention: it accepts
 * its loader row config directly, merges documented defaults, and refuses
 * unknown keys rather than quietly ignoring a typo.
 */

export const HARD_MAX_SUBTASKS = 8
export const HARD_MAX_ATTEMPTS = 5
export const HARD_MIN_OUTPUT_CHARS = 2000
export const HARD_MAX_OUTPUT_CHARS = 100000

export const DEFAULT_CONFIG = Object.freeze({
  provider: 'spawn',
  toolName: 'delegate_fine_grained',
  defaultEnabled: false,
  minSubtasks: 2,
  maxSubtasks: 5,
  maxAttempts: 3,
  maxOutputChars: 24000,
})

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{2,63}$/

function fail(message) {
  throw new Error(`fine-grained-delegation: ${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertInteger(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${name} must be an integer from ${min} through ${max}`)
  }
}

/**
 * Merge loader-row defaults and validate all supported fields.
 *
 * @param {unknown} raw - Loader row config (may be undefined).
 * @returns {typeof DEFAULT_CONFIG} Fully resolved, validated configuration.
 */
export function resolveConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (!isPlainObject(raw)) fail('config must be a plain object')

  const known = new Set(Object.keys(DEFAULT_CONFIG))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) fail(`unknown config field "${key}"`)
  }

  const config = { ...DEFAULT_CONFIG, ...raw }

  if (typeof config.provider !== 'string' || config.provider.trim().length === 0
    || config.provider !== config.provider.trim()) {
    fail('provider must be a non-empty string without surrounding whitespace')
  }
  if (typeof config.toolName !== 'string' || !TOOL_NAME_PATTERN.test(config.toolName)) {
    fail('toolName must match ^[a-z][a-z0-9_]{2,63}$')
  }
  if (typeof config.defaultEnabled !== 'boolean') {
    fail('defaultEnabled must be a boolean')
  }

  assertInteger(config.minSubtasks, 'minSubtasks', 1, HARD_MAX_SUBTASKS)
  assertInteger(config.maxSubtasks, 'maxSubtasks', 1, HARD_MAX_SUBTASKS)
  if (config.minSubtasks > config.maxSubtasks) {
    fail('minSubtasks must not be greater than maxSubtasks')
  }

  assertInteger(config.maxAttempts, 'maxAttempts', 1, HARD_MAX_ATTEMPTS)
  assertInteger(config.maxOutputChars, 'maxOutputChars', HARD_MIN_OUTPUT_CHARS, HARD_MAX_OUTPUT_CHARS)

  return config
}
