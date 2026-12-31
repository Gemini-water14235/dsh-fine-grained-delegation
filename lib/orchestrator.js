/**
 * The planner -> executor -> deterministic gate -> independent reviewer ->
 * bounded same-child rework loop. All model interactions go through the
 * installed `ctx.subagents` service; no private manager API is used.
 */

import { randomUUID } from 'node:crypto'

import { aggregateResult } from './aggregate.js'
import { contentText, isObject } from './json.js'
import {
  parseDeliveryReport,
  parsePlanReply,
  parseReviewReport,
  validateCustomSubtasks,
} from './quality.js'
import {
  buildExecutorPrompt,
  buildExecutorReworkPrompt,
  buildPlannerPrompt,
  buildPlanReworkPrompt,
  buildReviewerPrompt,
  buildReviewerRepairPrompt,
} from './prompts.js'
import {
  awaitActivation,
  errorMessage,
  requireContinuableProvider,
  sendAndWaitForEnd,
  startChild,
  throwIfAborted,
} from './subagents.js'

export const MAX_TASK_CHARS = 12000
export const MAX_CONTEXT_CHARS = 8000
const REVIEWER_ATTEMPTS = 2
const RAW_OUTPUT_CHARS = 6000
const LABEL_LIMIT = 80

function fail(message) {
  throw new Error(`fine-grained-delegation: ${message}`)
}

function clipRaw(text) {
  if (text.length <= RAW_OUTPUT_CHARS) return text
  return `${text.slice(0, RAW_OUTPUT_CHARS - 1)}…`
}

function labelFor(prefix, title) {
  const text = `${prefix}${title}`
  return text.length <= LABEL_LIMIT ? text : `${text.slice(0, LABEL_LIMIT - 1)}…`
}

/**
 * Validate tool arguments before any subagent is started.
 *
 * @param {unknown} raw
 * @param {any} config
 */
export function parseToolArgs(raw, config) {
  if (!isObject(raw)) fail('arguments must be a plain object')

  const allowed = new Set(['task', 'context', 'subtasks', 'max_subtasks'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) fail(`unknown argument "${key}"`)
  }

  if (typeof raw.task !== 'string' || raw.task.trim().length === 0) {
    fail('task must be a non-empty string')
  }
  if (raw.task.length > MAX_TASK_CHARS) {
    fail(`task is too long (${raw.task.length} characters; maximum ${MAX_TASK_CHARS})`)
  }

  let context = ''
  if (raw.context !== undefined) {
    if (typeof raw.context !== 'string') fail('context must be a string when provided')
    if (raw.context.length > MAX_CONTEXT_CHARS) {
      fail(`context is too long (${raw.context.length} characters; maximum ${MAX_CONTEXT_CHARS})`)
    }
    context = raw.context
  }

  let requestedMax = config.maxSubtasks
  if (raw.max_subtasks !== undefined) {
    if (!Number.isSafeInteger(raw.max_subtasks) || raw.max_subtasks < 1 || raw.max_subtasks > config.maxSubtasks) {
      fail(`max_subtasks must be an integer from 1 through ${config.maxSubtasks}`)
    }
    requestedMax = raw.max_subtasks
  }

  const maxSubtasks = Math.min(requestedMax, config.maxSubtasks)
  const minSubtasks = Math.min(config.minSubtasks, maxSubtasks)

  if (raw.subtasks !== undefined && !Array.isArray(raw.subtasks)) {
    fail('subtasks must be an array when provided')
  }

  return {
    task: raw.task,
    context,
    subtasks: raw.subtasks,
    minSubtasks,
    maxSubtasks,
  }
}

/**
 * @param {{ stopReason?: string, diagnostic?: string }} result
 * @returns {string[]}
 */
function stopReasonGaps(result) {
  if (result.stopReason === 'completed') return []
  const reason = typeof result.stopReason === 'string' ? result.stopReason : 'missing'
  const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic.trim().length > 0
    ? `；诊断：${result.diagnostic.trim()}`
    : ''
  return [`子代理未正常结束：stopReason=${reason}${diagnostic}。必须正常完成并提交完整报告。`]
}

/**
 * Make a unique model-facing name for this call's children. Names must be
 * lower-case letters/digits/hyphens, start with a letter, be unique among the
 * caller's children, and be at most 32 characters.
 */
function callTag() {
  return randomUUID().replaceAll('-', '').slice(0, 8)
}

async function planWithSubagent({ ctx, config, parent, exec, input, tag }) {
  const name = `fde-${tag}-plan`
  const history = []
  let childId
  let lastGaps = []
  let prompt = buildPlannerPrompt({
    task: input.task,
    context: input.context,
    minSubtasks: input.minSubtasks,
    maxSubtasks: input.maxSubtasks,
  })

  for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
    throwIfAborted(exec.signal)
    let result
    try {
      if (attempt === 1) {
        const activation = await startChild(ctx, parent, config, {
          name,
          label: '精细委派规划：拆解原始任务',
          prompt,
          signal: exec.signal,
        })
        childId = activation.childId
        result = await awaitActivation(activation, exec.signal)
      } else {
        result = await sendAndWaitForEnd(ctx, parent, {
          childId,
          prompt,
          signal: exec.signal,
        })
      }
    } catch (error) {
      if (exec.signal.aborted) throw error
      throw new Error(
        `fine-grained-delegation: 规划子代理${attempt === 1 ? '启动' : '返工'}失败：${errorMessage(error)}`,
      )
    }

    const raw = contentText(result.output).trim()
    const reasonGaps = stopReasonGaps(result)
    const validation = parsePlanReply(raw, {
      minSubtasks: input.minSubtasks,
      maxSubtasks: input.maxSubtasks,
    })
    const gaps = [...reasonGaps, ...(validation.ok ? [] : validation.gaps)]

    if (gaps.length === 0) {
      history.push({ attempt, passed: true, gaps: [] })
      return {
        plan: validation.plan,
        source: 'planner',
        attempts: attempt,
        history,
        coverage: validation.plan.coverage,
      }
    }

    lastGaps = gaps
    history.push({ attempt, passed: false, gaps })
    if (attempt < config.maxAttempts) {
      prompt = buildPlanReworkPrompt({
        task: input.task,
        context: input.context,
        minSubtasks: input.minSubtasks,
        maxSubtasks: input.maxSubtasks,
        gaps,
        attempt: attempt + 1,
        maxAttempts: config.maxAttempts,
      })
    }
  }

  throw new Error(
    `fine-grained-delegation: 规划子代理经过 ${config.maxAttempts} 次尝试仍未给出合格计划：\n`
    + `${lastGaps.map((gap, index) => `${index + 1}. ${gap}`).join('\n')}\n`
    + '可在 subtasks 中直接给出明确子任务后重试。',
  )
}

/**
 * Check a delivery report with an independent reviewer. The reviewer may use
 * the workspace to inspect real artifacts. Its own JSON gets at most two
 * attempts (a format repair reuses the same reviewer child), and is not sent
 * to the executor unless it is a valid verdict.
 */
async function obtainReview({
  ctx,
  config,
  parent,
  exec,
  tag,
  input,
  subtask,
  index,
  total,
  report,
  executorAttempt,
}) {
  const name = `fde-${tag}-s${index + 1}-r${executorAttempt}`
  let childId
  let prompt = buildReviewerPrompt({
    task: input.task,
    context: input.context,
    subtask,
    index,
    total,
    report,
  })
  let lastGaps = []

  for (let reviewAttempt = 1; reviewAttempt <= REVIEWER_ATTEMPTS; reviewAttempt += 1) {
    throwIfAborted(exec.signal)
    let result
    try {
      if (reviewAttempt === 1) {
        const activation = await startChild(ctx, parent, config, {
          name,
          label: labelFor('独立复核：', subtask.title),
          prompt,
          signal: exec.signal,
        })
        childId = activation.childId
        result = await awaitActivation(activation, exec.signal)
      } else {
        result = await sendAndWaitForEnd(ctx, parent, {
          childId,
          prompt,
          signal: exec.signal,
        })
      }
    } catch (error) {
      if (exec.signal.aborted) throw error
      return {
        ok: false,
        pass: false,
        report: null,
        gaps: [...lastGaps, `独立复核子代理未正常执行：${errorMessage(error)}`],
        attempts: reviewAttempt - 1,
        childId,
      }
    }

    const raw = contentText(result.output).trim()
    const reasonGaps = stopReasonGaps(result)
    const validation = parseReviewReport(raw, subtask)
    if (reasonGaps.length === 0 && validation.ok) {
      return {
        ...validation,
        attempts: reviewAttempt,
        childId,
      }
    }

    lastGaps = [
      ...reasonGaps,
      ...(validation.ok ? [] : validation.gaps),
    ]
    if (reviewAttempt < REVIEWER_ATTEMPTS) {
      prompt = buildReviewerRepairPrompt({
        subtask,
        gaps: lastGaps,
      })
    }
  }

  return {
    ok: false,
    pass: false,
    report: null,
    gaps: lastGaps,
    attempts: REVIEWER_ATTEMPTS,
    childId,
  }
}

async function runSubtask({ ctx, config, parent, exec, tag, input, subtask, index, total }) {
  const name = `fde-${tag}-s${index + 1}`
  const history = []
  const contract = subtask
  let attempts = 0
  let childId
  let lastGaps = []
  let lastReport = null
  let lastReview = null
  let lastRaw = ''
  let status = 'unmet'
  let prompt = buildExecutorPrompt({
    task: input.task,
    context: input.context,
    subtask: contract,
    index,
    total,
  })

  while (attempts < config.maxAttempts) {
    throwIfAborted(exec.signal)
    const initial = attempts === 0 && childId === undefined
    let result
    try {
      if (initial) {
        const activation = await startChild(ctx, parent, config, {
          name,
          label: labelFor('精细执行：', subtask.title),
          prompt,
          signal: exec.signal,
        })
        childId = activation.childId
        result = await awaitActivation(activation, exec.signal)
      } else {
        result = await sendAndWaitForEnd(ctx, parent, {
          childId,
          prompt,
          signal: exec.signal,
        })
      }
    } catch (error) {
      if (exec.signal.aborted) throw error
      lastGaps = [
        ...lastGaps,
        initial
          ? `执行子代理启动失败：${errorMessage(error)}`
          : `返工消息未送达（未新增一次执行）：${errorMessage(error)}`,
      ]
      break
    }

    attempts += 1
    lastReport = null
    lastReview = null
    lastRaw = contentText(result.output).trim()

    let gaps = [...stopReasonGaps(result)]
    const delivery = parseDeliveryReport(lastRaw, subtask)
    if (!delivery.ok) gaps.push(...delivery.gaps)
    if (delivery.report !== null) lastReport = delivery.report

    let reviewer = null
    let passed = false
    let reviewVerdict = null

    if (gaps.length === 0) {
      reviewer = await obtainReview({
        ctx,
        config,
        parent,
        exec,
        tag,
        input,
        subtask,
        index,
        total,
        report: delivery.report,
        executorAttempt: attempts,
      })
      if (reviewer.ok) {
        reviewVerdict = reviewer.pass ? 'pass' : 'fail'
        lastReview = reviewer.report
        if (reviewer.pass) {
          passed = true
          gaps = []
        } else {
          gaps = [...reviewer.gaps]
        }
      } else {
        reviewVerdict = 'invalid'
        gaps = [...reviewer.gaps]
      }
    }

    lastGaps = passed ? [] : gaps
    history.push({
      attempt: attempts,
      stop_reason: typeof result.stopReason === 'string' ? result.stopReason : 'missing',
      report_ok: delivery.ok,
      review_verdict: reviewVerdict,
      passed,
      gaps: passed ? [] : gaps,
    })

    if (passed) {
      status = 'complete'
      break
    }

    // A reviewer that cannot produce a valid verdict is a quality-check
    // failure, not an executor defect; another executor run would be blind.
    if (reviewVerdict === 'invalid') break
    // sendMessage was accepted and its activation settled; another send here
    // would exceed the bound.
    if (attempts >= config.maxAttempts) break

    prompt = buildExecutorReworkPrompt({
      task: input.task,
      context: input.context,
      subtask,
      index,
      total,
      gaps,
      attempt: attempts + 1,
      maxAttempts: config.maxAttempts,
    })
  }

  return {
    id: subtask.id,
    title: subtask.title,
    instruction: subtask.instruction,
    deliverables: subtask.deliverables,
    acceptance_criteria: subtask.acceptance_criteria,
    status,
    attempts,
    max_attempts: config.maxAttempts,
    rework_triggered: attempts > 1,
    gaps: status === 'complete' ? [] : lastGaps,
    history,
    report: lastReport,
    review: lastReview,
    ...(status !== 'complete' && lastRaw.length > 0 ? { raw_output: clipRaw(lastRaw) } : {}),
  }
}

/**
 * @param {any} ctx
 * @param {any} config
 * @param {unknown} rawArgs
 * @param {{ agent?: any, signal: AbortSignal }} exec
 */
export async function orchestrate(ctx, config, rawArgs, exec) {
  const signal = exec?.signal
  if (!exec || exec.agent === undefined || exec.agent === null) {
    fail('delegate_fine_grained requires a calling agent (exec.agent was undefined)')
  }
  if (!signal) fail('delegate_fine_grained requires an AbortSignal (exec.signal was undefined)')
  throwIfAborted(signal)

  const input = parseToolArgs(rawArgs, config)
  const parent = exec.agent
  requireContinuableProvider(ctx, config.provider)
  const tag = callTag()

  let planInfo
  if (input.subtasks !== undefined) {
    const validation = validateCustomSubtasks(input.subtasks, input.maxSubtasks)
    if (!validation.ok) {
      throw new Error(
        'fine-grained-delegation: 调用方提供的 subtasks 未通过校验：\n'
        + validation.gaps.map((gap, index) => `${index + 1}. ${gap}`).join('\n'),
      )
    }
    planInfo = {
      plan: validation.plan,
      source: 'caller',
      attempts: 0,
      history: [],
      coverage: [],
    }
  } else {
    planInfo = await planWithSubagent({ ctx, config, parent, exec, input, tag })
  }

  throwIfAborted(signal)
  const subtasks = planInfo.plan.subtasks.map((subtask, index) => ({
    ...subtask,
    id: `S${index + 1}`,
  }))
  const results = []

  for (let index = 0; index < subtasks.length; index += 1) {
    throwIfAborted(signal)
    results.push(await runSubtask({
      ctx,
      config,
      parent,
      exec,
      tag,
      input,
      subtask: subtasks[index],
      index,
      total: subtasks.length,
    }))
  }
  throwIfAborted(signal)

  return aggregateResult({
    task: input.task,
    context: input.context,
    planSource: planInfo.source,
    planAttempts: planInfo.attempts,
    planHistory: planInfo.history,
    planCoverage: planInfo.coverage,
    subtasks: results,
    maxAttempts: config.maxAttempts,
  })
}
