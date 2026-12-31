/**
 * Thin adapter over the installed subagent service.
 *
 * It uses only contracts confirmed in the local DSH installation:
 * - `ctx.subagents.getProvider(name)` for availability/capability checks
 * - `ctx.subagents.resolveMaxDepth()` for the host's delegation depth policy
 * - `ctx.subagents.startActivation(...)` for a caller-delivered fresh child
 * - `ctx.subagents.sendMessage(...)` for same-child rework
 * - `ctx.on('subagent/end', ...)` to observe the follow-up's final answer
 * - `ctx.subagents.interrupt(...)` and `activation.dispose()` for cancellation
 */

/** @param {unknown} error */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

/** @param {AbortSignal} signal */
export function throwIfAborted(signal) {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error('Operation aborted')
  error.name = 'AbortError'
  throw error
}

/** @param {any} ctx */
function rawSubagentService(ctx) {
  return (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents
}

/** @param {any} ctx */
export function requireSubagentService(ctx) {
  const subagents = rawSubagentService(ctx)
  if (subagents === undefined || subagents === null) {
    throw new Error(
      'fine-grained-delegation: the subagents service is unavailable; load @deepseek-ai/dsh-subagent and a provider such as @deepseek-ai/dsh-subagent-spawn-in-process',
    )
  }
  return subagents
}

/**
 * The plugin must be able to continue the SAME child for rework. External
 * one-shot providers cannot do that, so reject them before starting any work.
 *
 * @param {any} ctx
 * @param {string} providerName
 */
export function requireContinuableProvider(ctx, providerName) {
  const subagents = requireSubagentService(ctx)
  if (typeof subagents.getProvider !== 'function') {
    throw new Error('fine-grained-delegation: ctx.subagents.getProvider is unavailable; cannot verify the configured provider')
  }
  if (typeof subagents.startActivation !== 'function' || typeof subagents.sendMessage !== 'function') {
    throw new Error('fine-grained-delegation: ctx.subagents does not expose startActivation/sendMessage; same-child rework is unavailable')
  }
  const provider = subagents.getProvider(providerName)
  if (provider === undefined) {
    throw new Error(
      `fine-grained-delegation: subagent provider "${providerName}" is not registered; load an in-process provider such as @deepseek-ai/dsh-subagent-spawn-in-process`,
    )
  }
  if (provider.continuable !== true) {
    throw new Error(
      `fine-grained-delegation: provider "${providerName}" is not continuable; same-child rework requires an in-process provider such as spawn or fork`,
    )
  }
  return { subagents, provider }
}

/** @param {any} subagents */
function configuredMaxDepth(subagents) {
  if (typeof subagents.resolveMaxDepth !== 'function') return undefined
  const maxDepth = subagents.resolveMaxDepth()
  return Number.isSafeInteger(maxDepth) && maxDepth >= 0 ? maxDepth : undefined
}

/**
 * Start a fresh, caller-delivered child. Caller delivery means the runtime does
 * not inject a completion notice into the main agent for the initial attempt;
 * this orchestrator collects the result directly from `activation.result`.
 *
 * @param {any} ctx
 * @param {any} parent - exact live calling Agent
 * @param {{ provider: string }} config
 * @param {{ name: string, label: string, prompt: string, signal: AbortSignal }} input
 */
export async function startChild(ctx, parent, config, input) {
  const { subagents } = requireContinuableProvider(ctx, config.provider)
  const spec = {
    provider: config.provider,
    label: input.label,
    name: input.name,
    prompt: [{ type: 'text', text: input.prompt }],
    parent,
    signal: input.signal,
    delivery: 'caller',
  }
  const maxDepth = configuredMaxDepth(subagents)
  if (maxDepth !== undefined) spec.maxDepth = maxDepth
  return subagents.startActivation(spec)
}

/**
 * Wait for an initial activation while preserving cooperative cancellation.
 * After startActivation returns, `exec.signal` is the caller-owned cancellation
 * channel, so an abort disposes this exact activation and waits for its result
 * (which only settles after teardown quiescence).
 *
 * @param {any} activation
 * @param {AbortSignal} signal
 */
export async function awaitActivation(activation, signal) {
  throwIfAborted(signal)

  let stopping
  let cleanupError
  const stop = () => {
    if (stopping !== undefined) return
    stopping = Promise.resolve()
      .then(() => activation.dispose())
      .catch(error => {
        cleanupError = error
      })
  }

  const onAbort = () => stop()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await activation.result
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) {
      stop()
      await stopping
      if (cleanupError !== undefined) throw cleanupError
      throwIfAborted(signal)
    }
  }
}

/**
 * Subscribe to one child's next `subagent/end`. The listener is installed
 * BEFORE `sendMessage` so a fast settlement cannot be missed.
 *
 * @param {any} ctx
 * @param {any} parent
 * @param {string} childId
 * @param {AbortSignal} signal
 */
export function watchSubagentEnd(ctx, parent, childId, signal) {
  if (typeof ctx.on !== 'function') {
    throw new Error('fine-grained-delegation: ctx.on is unavailable; cannot await a rework settlement')
  }
  throwIfAborted(signal)

  let resolvePromise
  let rejectPromise
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  let settled = false
  let offEnd
  const cleanup = () => {
    signal.removeEventListener('abort', onAbort)
    if (typeof offEnd === 'function') offEnd()
    offEnd = undefined
  }
  const finish = (callback, value) => {
    if (settled) return
    settled = true
    cleanup()
    callback(value)
  }
  const onEvent = info => {
    if (!info || info.id !== childId) return
    finish(resolvePromise, info)
  }
  const onAbort = () => {
    try {
      const subagents = requireSubagentService(ctx)
      if (typeof subagents.interrupt !== 'function') {
        throw new Error('ctx.subagents.interrupt is unavailable; cannot cancel the rework child')
      }
      subagents.interrupt(childId, { kind: 'ancestor', agent: parent })
    } catch (error) {
      finish(rejectPromise, error)
    }
  }

  offEnd = ctx.on('subagent/end', onEvent)
  signal.addEventListener('abort', onAbort, { once: true })

  return {
    promise,
    cancel() {
      if (settled) return
      settled = true
      cleanup()
    },
  }
}

/**
 * Send a rework message to the SAME continuable child and resolve with the
 * next settled output observed through `subagent/end`.
 *
 * @param {any} ctx
 * @param {any} parent
 * @param {{ childId: string, prompt: string, signal: AbortSignal }} input
 */
export async function sendAndWaitForEnd(ctx, parent, input) {
  throwIfAborted(input.signal)
  const subagents = requireSubagentService(ctx)
  if (typeof subagents.sendMessage !== 'function') {
    throw new Error('fine-grained-delegation: ctx.subagents.sendMessage is unavailable; cannot rework the same child')
  }

  const watcher = watchSubagentEnd(ctx, parent, input.childId, input.signal)
  try {
    await subagents.sendMessage(
      parent,
      input.childId,
      [{ type: 'text', text: input.prompt }],
      { signal: input.signal },
    )
  } catch (error) {
    watcher.cancel()
    throw error
  }

  try {
    const info = await watcher.promise
    throwIfAborted(input.signal)
    return {
      output: Array.isArray(info.lastAssistantMessage) ? info.lastAssistantMessage : [],
      stopReason: info.stopReason,
    }
  } catch (error) {
    watcher.cancel()
    throw error
  }
}
