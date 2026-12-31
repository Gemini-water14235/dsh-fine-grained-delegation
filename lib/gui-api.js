/**
 * Same-origin HTTP endpoints used by the composer switch.
 *
 * These routes expose only the per-project boolean state. They reuse
 * `ctx.webServer.register`, which is the installed Web carrier also used by
 * local plugins such as dsh-continuous-mode. No credentials or conversation
 * data cross this endpoint; the webServer keeps its normal required-peer
 * admission policy, and a per-plugin header rejects plain cross-site form posts.
 */

import { resolveSessionProject } from './project-switch.js'

export const SWITCH_API_PREFIX = '/fine-grained-delegation/api'
export const SWITCH_TOGGLE_HEADER = 'x-fine-grained-delegation'
const MAX_BODY_BYTES = 8192

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function errorText(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

function writeJson(response, status, value) {
  if (response.writableEnded || response.destroyed) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) throw new HttpError(400, 'request body must be a JSON object')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'request body is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  return parsed
}

function validateSessionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
    throw new HttpError(400, 'sessionId must be a non-empty string')
  }
  return value
}

function responseState(switches, directory) {
  const state = switches.status(directory)
  return {
    ok: true,
    enabled: state.enabled,
    defaultEnabled: state.defaultEnabled,
    project: state.project,
    overridden: state.overridden,
  }
}

/**
 * Build the request handler. Exported separately so unit tests can exercise the
 * exact GET/POST contract without booting the Web server.
 *
 * @param {{ ctx: any, switches: any, onChanged?: () => void, logger?: any }} deps
 */
export function createGuiHandler({ ctx, switches, onChanged, logger }) {
  return async function handleGuiRequest(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://dsh.internal')
      const path = url.pathname

      if (path === `${SWITCH_API_PREFIX}/state`) {
        if (request.method !== 'GET') {
          response.setHeader?.('allow', 'GET')
          throw new HttpError(405, 'method not allowed')
        }
        const sessionId = validateSessionId(url.searchParams.get('sessionId'))
        const target = resolveSessionProject(ctx, sessionId)
        if (target === null) throw new HttpError(404, 'session is not available')
        writeJson(response, 200, responseState(switches, target.directory))
        return
      }

      if (path === `${SWITCH_API_PREFIX}/toggle`) {
        if (request.method !== 'POST') {
          response.setHeader?.('allow', 'POST')
          throw new HttpError(405, 'method not allowed')
        }
        if (request.headers?.[SWITCH_TOGGLE_HEADER] !== 'toggle') {
          throw new HttpError(403, 'missing same-origin toggle header')
        }
        const body = await readJsonBody(request)
        const sessionId = validateSessionId(body.sessionId)
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean')
        const target = resolveSessionProject(ctx, sessionId)
        if (target === null) throw new HttpError(404, 'session is not available')
        switches.setEnabled(target.directory, body.enabled)
        try {
          onChanged?.()
        } catch (error) {
          logger?.warn?.(`fine-grained-delegation: project mask sync failed after toggle: ${errorText(error)}`)
        }
        writeJson(response, 200, responseState(switches, target.directory))
        return
      }

      throw new HttpError(404, 'not found')
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (!(error instanceof HttpError)) {
        logger?.warn?.(`fine-grained-delegation: GUI request failed: ${error instanceof Error ? (error.stack ?? error.message) : errorText(error)}`)
      }
      writeJson(response, status, {
        ok: false,
        error: error instanceof HttpError ? error.message : 'internal error',
      })
    }
  }
}

/**
 * Register the switch API if this composition has a Web server. CLI/headless
 * profiles simply skip it and use `defaultEnabled` from the row config.
 */
export function registerGuiApi(ctx, options) {
  const webServer = options?.webServer
    ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (webServer === undefined || typeof webServer.register !== 'function') {
    return undefined
  }
  return webServer.register({
    kind: 'prefix',
    path: SWITCH_API_PREFIX,
    handler: createGuiHandler({ ...options, ctx }),
  })
}
