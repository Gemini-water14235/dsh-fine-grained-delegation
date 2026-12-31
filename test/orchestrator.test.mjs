import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, inject, name } from '../index.js'
import { resolveConfig } from '../lib/config.js'
import { orchestrate, parseToolArgs } from '../lib/orchestrator.js'
import {
  SUBTASK_A,
  SUBTASK_B,
  TASK,
  deliveryReportFor,
  reviewReportFor,
  validPlan,
} from './fixtures.mjs'

function roleOf(name) {
  if (name.endsWith('-plan')) return 'planner'
  if (/-r\d+$/.test(name)) return 'reviewer'
  return 'executor'
}

function normalizeResponse(response) {
  if (response === undefined || response === null) throw new Error('test responder returned no response')
  if (typeof response === 'string') return { output: [{ type: 'text', text: response }], stopReason: 'completed' }
  if (response.output !== undefined) {
    return { output: response.output, stopReason: response.stopReason ?? 'completed' }
  }
  if (typeof response.text === 'string') {
    return { output: [{ type: 'text', text: response.text }], stopReason: response.stopReason ?? 'completed' }
  }
  if (response.json !== undefined) {
    return { output: [{ type: 'text', text: JSON.stringify(response.json) }], stopReason: response.stopReason ?? 'completed' }
  }
  throw new Error('test responder must return a string, {text}, {json}, or {output}')
}

/**
 * A fake of the public subagent service. It mirrors the ordering relied upon
 * by the plugin: end events are emitted before the corresponding initial
 * result resolves, and follow-up settlements are only emitted after
 * sendMessage has accepted the message.
 */
function makeWorld(responder, options = {}) {
  const handlers = new Map()
  const children = new Map()
  const starts = []
  const messages = []
  const interrupts = []
  let childSeq = 0
  let messageSeq = 0
  const provider = options.provider ?? {
    name: 'spawn',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
  }

  function emit(event, info) {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(info)
  }

  const service = {
    getProvider(providerName) {
      return provider.name === providerName ? provider : undefined
    },
    resolveMaxDepth() {
      return 1
    },
    async startActivation(spec) {
      childSeq += 1
      const childId = `child-${childSeq}`
      const childName = spec.name ?? `agent-${childSeq}`
      const child = {
        id: childId,
        name: childName,
        role: roleOf(childName),
        spec,
        calls: 0,
        disposed: 0,
        messages: [],
      }
      children.set(childId, child)
      const prompt = spec.prompt.map(block => block.text).join('\n')
      starts.push({ spec, childId, name: childName, role: child.role, prompt })

      const response = normalizeResponse(await responder({
        kind: 'start',
        role: child.role,
        name: childName,
        prompt,
        child,
        spec,
      }))
      const deferred = Promise.withResolvers()
      let settled = false
      const activation = {
        childId,
        name: childName,
        messageId: `initial-${childSeq}`,
        result: deferred.promise,
        async dispose() {
          child.disposed += 1
          if (settled) return
          settled = true
          deferred.resolve({ output: [], stopReason: 'aborted' })
        },
      }
      queueMicrotask(() => {
        if (settled) return
        settled = true
        child.calls += 1
        emit('subagent/end', {
          runId: `run-${childId}`,
          provider: provider.name,
          parentSessionId: 'root',
          id: childId,
          local: true,
          stopReason: response.stopReason,
          ...(response.output.length > 0 ? { lastAssistantMessage: response.output } : {}),
        })
        deferred.resolve(response)
      })
      return activation
    },
    async sendMessage(sender, targetId, content, opts) {
      if (opts?.signal?.aborted) throw new Error('test signal is aborted')
      const child = children.get(targetId)
      if (child === undefined) throw new Error(`no test child ${targetId}`)
      const text = content.map(block => block.text).join('\n')
      const entry = { sender, targetId, text }
      messages.push(entry)
      child.messages.push(text)
      const response = normalizeResponse(await responder({
        kind: 'followup',
        role: child.role,
        name: child.name,
        prompt: text,
        child,
      }))
      const messageId = `message-${++messageSeq}`
      queueMicrotask(() => {
        child.calls += 1
        emit('subagent/end', {
          runId: `run-${child.id}`,
          provider: provider.name,
          parentSessionId: 'root',
          id: child.id,
          local: true,
          stopReason: response.stopReason,
          ...(response.output.length > 0 ? { lastAssistantMessage: response.output } : {}),
        })
      })
      return messageId
    },
    interrupt(targetId, authority) {
      interrupts.push({ targetId, authority })
    },
  }

  const ctx = {
    subagents: service,
    get(serviceName) {
      return serviceName === 'subagents' ? service : undefined
    },
    on(event, handler) {
      let set = handlers.get(event)
      if (set === undefined) {
        set = new Set()
        handlers.set(event, set)
      }
      set.add(handler)
      return () => set.delete(handler)
    },
  }

  return { ctx, service, starts, messages, interrupts, children, emit }
}

function config(overrides = {}) {
  return resolveConfig(overrides)
}

function exec(signal = new AbortController().signal) {
  return { agent: { id: 'root-agent' }, signal }
}

test('plugin entry registers one host-independent tool with the planned arguments and output contract', () => {
  const registered = []
  const guards = []
  const ctx = {
    logger: { warn() {} },
    get() { return undefined },
    on() { return () => {} },
    effect(execute) {
      const dispose = execute()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
      guard(guard) {
        guards.push(guard)
        return () => {}
      },
    },
  }
  apply(ctx, {})
  assert.equal(name, 'fine-grained-delegation')
  assert.deepEqual(inject, ['tools', 'subagents'])
  assert.equal(registered.length, 1)
  const tool = registered[0]
  assert.equal(tool.name, 'delegate_fine_grained')
  assert.equal(tool.host, 'independent')
  assert.deepEqual(tool.parameters.required, ['task'])
  assert.equal(tool.parameters.properties.max_subtasks.type, 'integer')
  assert.deepEqual(tool.parameters.properties.subtasks.items.required, [
    'title', 'instruction', 'deliverables', 'acceptance_criteria',
  ])
  assert.equal(tool.output.schema.properties.complete.type, 'boolean')
  assert.match(tool.description, /请做到十分精细/u)
  assert.equal(tool.presentCall({ task: TASK }).card, 'generic')
  assert.equal(guards.length, 1)

  assert.throws(() => apply({ tools: { register() { throw new Error('must not register') } } }, { nope: true }), /unknown config field/u)
})

test('argument parsing rejects unknown fields and bounds max_subtasks by config', () => {
  const cfg = config()
  const parsed = parseToolArgs({ task: TASK, context: '补充', max_subtasks: 3 }, cfg)
  assert.equal(parsed.maxSubtasks, 3)
  assert.equal(parsed.minSubtasks, 2)
  assert.equal(parseToolArgs({ task: TASK, max_subtasks: 1 }, cfg).minSubtasks, 1)
  assert.throws(() => parseToolArgs({ task: TASK, extra: 1 }, cfg), /unknown argument "extra"/u)
  assert.throws(() => parseToolArgs({ task: '   ' }, cfg), /task must be a non-empty string/u)
  assert.throws(() => parseToolArgs({ task: TASK, context: 4 }, cfg), /context must be a string/u)
  assert.throws(() => parseToolArgs({ task: TASK, max_subtasks: 99 }, cfg), /max_subtasks must be an integer/u)
  assert.throws(() => parseToolArgs({ task: TASK, subtasks: 'no' }, cfg), /subtasks must be an array/u)
})

test('an invalid delivery report is sent back to the SAME child and accepted after rework', async () => {
  const valid = deliveryReportFor(SUBTASK_A)
  const invalid = {
    ...valid,
    status: 'partial',
    deliverables: [],
    criteria: [],
    findings: [],
    gaps: ['还没有生成交付物'],
  }
  let executorCalls = 0
  const world = makeWorld(({ role }) => {
    if (role === 'executor') {
      executorCalls += 1
      return { json: executorCalls === 1 ? invalid : valid }
    }
    if (role === 'reviewer') return { json: reviewReportFor(SUBTASK_A) }
    throw new Error(`unexpected role ${role}`)
  })

  const result = await orchestrate(world.ctx, config(), {
    task: TASK,
    context: '不要修改已有插件源码。',
    subtasks: [SUBTASK_A],
  }, exec())

  const executorStarts = world.starts.filter(start => start.role === 'executor')
  const reviewerStarts = world.starts.filter(start => start.role === 'reviewer')
  assert.equal(executorStarts.length, 1, 'rework must not start a new executor child')
  assert.equal(reviewerStarts.length, 1)
  assert.equal(world.messages.length, 1)
  assert.equal(world.messages[0].targetId, executorStarts[0].childId)
  assert.equal(world.starts[0].spec.delivery, 'caller')
  assert.equal(world.starts[0].spec.maxDepth, 1)
  assert.ok(world.starts[0].prompt.includes('请做到十分精细、完整、逐项落实，不要偷懒简化。'))
  assert.match(world.starts[0].prompt, /- D1: /u)
  assert.match(world.starts[0].prompt, /- C1: /u)

  assert.match(world.messages[0].text, /status 必须为 "complete"/u)
  assert.match(world.messages[0].text, /缺少交付物 D1 的报告项/u)
  assert.match(world.messages[0].text, /缺少验收标准 C1 的报告项/u)
  assert.match(world.messages[0].text, /第 2\/3 次执行/u)
  assert.match(world.messages[0].text, /请做到十分精细/u)

  assert.equal(reviewerStarts[0].spec.delivery, 'caller')
  assert.ok(reviewerStarts[0].prompt.includes(valid.summary))
  assert.match(reviewerStarts[0].prompt, /不要替执行者修改交付物/u)

  assert.equal(result.complete, true)
  assert.equal(result.plan_source, 'caller')
  assert.equal(result.rework_triggered, true)
  assert.equal(result.total_subtasks, 1)
  assert.equal(result.completed_subtasks, 1)
  assert.equal(result.subtasks[0].attempts, 2)
  assert.equal(result.subtasks[0].status, 'complete')
  assert.equal(result.subtasks[0].history[0].passed, false)
  assert.match(result.subtasks[0].history[0].gaps.join('\n'), /缺少交付物 D1/u)
  assert.equal(result.subtasks[0].history[1].passed, true)
  assert.equal(result.subtasks[0].history[1].review_verdict, 'pass')
  assert.equal(result.subtasks[0].deliverables[0], SUBTASK_A.deliverables[0])
  assert.equal(result.subtasks[0].report.status, 'complete')
  assert.equal(result.unresolved.length, 0)
})

test('reviewer failure sends its concrete gaps back to the same child, then a new reviewer can pass', async () => {
  const valid = deliveryReportFor(SUBTASK_A)
  const failedReview = reviewReportFor(SUBTASK_A, { fail: true })
  let reviewerCalls = 0
  const world = makeWorld(({ role }) => {
    if (role === 'executor') return { json: valid }
    if (role === 'reviewer') {
      reviewerCalls += 1
      return { json: reviewerCalls === 1 ? failedReview : reviewReportFor(SUBTASK_A) }
    }
    throw new Error(`unexpected role ${role}`)
  })

  const result = await orchestrate(world.ctx, config(), {
    task: TASK,
    subtasks: [SUBTASK_A],
  }, exec())

  assert.equal(world.starts.filter(start => start.role === 'executor').length, 1)
  assert.equal(world.starts.filter(start => start.role === 'reviewer').length, 2)
  assert.equal(world.messages.length, 1)
  assert.match(world.messages[0].text, /验收标准 C1 未通过独立复核/u)
  assert.match(world.messages[0].text, /未实际执行验证命令/u)
  assert.equal(result.complete, true)
  assert.equal(result.subtasks[0].attempts, 2)
  assert.equal(result.subtasks[0].history[0].review_verdict, 'fail')
  assert.equal(result.subtasks[0].history[1].review_verdict, 'pass')
  assert.equal(result.subtasks[0].review.verdict, 'pass')
})

test('the executor attempt cap stops calls and leaves the subtask explicitly unmet', async () => {
  const valid = deliveryReportFor(SUBTASK_A)
  const failedReview = reviewReportFor(SUBTASK_A, { fail: true })
  const world = makeWorld(({ role }) => {
    if (role === 'executor') return { json: valid }
    if (role === 'reviewer') return { json: failedReview }
    throw new Error(`unexpected role ${role}`)
  })

  const result = await orchestrate(world.ctx, config({ maxAttempts: 2 }), {
    task: TASK,
    subtasks: [SUBTASK_A],
  }, exec())

  assert.equal(world.starts.filter(start => start.role === 'executor').length, 1)
  assert.equal(world.starts.filter(start => start.role === 'reviewer').length, 2)
  assert.equal(world.messages.length, 1, 'one rework only when maxAttempts=2')
  assert.equal(result.complete, false)
  assert.equal(result.completed_subtasks, 0)
  assert.equal(result.unmet_subtasks, 1)
  assert.equal(result.rework_triggered, true)
  assert.equal(result.subtasks[0].status, 'unmet')
  assert.equal(result.subtasks[0].attempts, 2)
  assert.equal(result.subtasks[0].max_attempts, 2)
  assert.match(result.subtasks[0].gaps.join('\n'), /C1 未通过独立复核/u)
  assert.match(result.unresolved.map(item => item.text).join('\n'), /C1 未通过独立复核/u)
})

test('planner path creates subtasks; an invalid plan is reworked in the same planner before execution', async () => {
  let plannerCalls = 0
  const world = makeWorld(({ role, name }) => {
    if (role === 'planner') {
      plannerCalls += 1
      return plannerCalls === 1 ? '我先想想，这不是 JSON。' : { json: validPlan() }
    }
    if (role === 'reviewer') {
      const subtask = name.includes('-s1-') ? SUBTASK_A : SUBTASK_B
      return { json: reviewReportFor(subtask) }
    }
    if (role === 'executor') {
      const subtask = name.endsWith('-s1') ? SUBTASK_A : SUBTASK_B
      return { json: deliveryReportFor(subtask) }
    }
    throw new Error(`unexpected role ${role}`)
  })

  const result = await orchestrate(world.ctx, config({ minSubtasks: 2, maxSubtasks: 2 }), {
    task: TASK,
  }, exec())

  const plannerStarts = world.starts.filter(start => start.role === 'planner')
  assert.equal(plannerStarts.length, 1)
  assert.equal(world.messages.length, 1)
  assert.equal(world.messages[0].targetId, plannerStarts[0].childId)
  assert.match(world.messages[0].text, /计划不可解析/u)
  assert.match(world.messages[0].text, /第 2\/3 次尝试/u)
  assert.match(plannerStarts[0].prompt, /2–2 个/u)
  assert.match(plannerStarts[0].prompt, /coverage/u)

  assert.equal(world.starts.filter(start => start.role === 'executor').length, 2)
  assert.equal(world.starts.filter(start => start.role === 'reviewer').length, 2)
  const executorStarts = world.starts.filter(start => start.role === 'executor')
  assert.match(executorStarts[0].prompt, new RegExp(SUBTASK_A.title, 'u'))
  assert.ok(executorStarts[0].prompt.includes(SUBTASK_A.deliverables[0]))
  assert.match(executorStarts[1].prompt, new RegExp(SUBTASK_B.title, 'u'))
  assert.ok(executorStarts[1].prompt.includes(SUBTASK_B.acceptance_criteria[0]))

  assert.equal(result.plan_source, 'planner')
  assert.equal(result.plan_attempts, 2)
  assert.equal(result.plan_rework_triggered, true)
  assert.equal(result.rework_triggered, false)
  assert.equal(result.complete, true)
  assert.equal(result.total_subtasks, 2)
  assert.equal(result.completed_subtasks, 2)
  assert.deepEqual(result.plan_coverage, validPlan().coverage)
  assert.equal(result.subtasks[1].id, 'S2')
})

test('planner failure after the cap aborts before any executor or reviewer starts', async () => {
  const world = makeWorld(({ role }) => {
    if (role === 'planner') return '还是无法解析。'
    throw new Error(`unexpected role ${role}`)
  })

  await assert.rejects(
    orchestrate(world.ctx, config({ minSubtasks: 2, maxSubtasks: 2, maxAttempts: 2 }), { task: TASK }, exec()),
    /规划子代理经过 2 次尝试仍未给出合格计划/u,
  )
  assert.equal(world.starts.filter(start => start.role === 'planner').length, 1)
  assert.equal(world.starts.length, 1)
  assert.equal(world.messages.length, 1)
  assert.equal(world.messages[0].targetId, world.starts[0].childId)
})

test('an invalid reviewer conclusion stops the subtask as unmet without a blind executor retry', async () => {
  const valid = deliveryReportFor(SUBTASK_A)
  const world = makeWorld(({ role }) => {
    if (role === 'executor') return { json: valid }
    if (role === 'reviewer') return '我觉得很好，不需要 JSON。'
    throw new Error(`unexpected role ${role}`)
  })

  const result = await orchestrate(world.ctx, config({ maxAttempts: 3 }), {
    task: TASK,
    subtasks: [SUBTASK_A],
  }, exec())

  const reviewerStarts = world.starts.filter(start => start.role === 'reviewer')
  assert.equal(reviewerStarts.length, 1)
  assert.equal(world.messages.length, 1, 'only the reviewer gets a format repair; executor is not retried blindly')
  assert.equal(world.messages[0].targetId, reviewerStarts[0].childId)
  assert.match(world.messages[0].text, /复核结果不是可解析的 JSON 对象/u)
  assert.equal(result.complete, false)
  assert.equal(result.subtasks[0].attempts, 1)
  assert.equal(result.subtasks[0].status, 'unmet')
  assert.equal(result.subtasks[0].history[0].review_verdict, 'invalid')
  assert.match(result.subtasks[0].gaps.join('\n'), /复核结果不是可解析的 JSON 对象/u)
})

test('missing or non-continuable providers fail before any work is started', async () => {
  const never = () => { throw new Error('responder must not be called') }
  const externalWorld = makeWorld(never, {
    provider: {
      name: 'spawn',
      continuable: false,
      inheritsParentContext: false,
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    },
  })
  await assert.rejects(
    orchestrate(externalWorld.ctx, config(), { task: TASK, subtasks: [SUBTASK_A] }, exec()),
    /is not continuable/u,
  )
  assert.equal(externalWorld.starts.length, 0)

  const missingWorld = makeWorld(never)
  await assert.rejects(
    orchestrate(missingWorld.ctx, config({ provider: 'acp' }), { task: TASK, subtasks: [SUBTASK_A] }, exec()),
    /subagent provider "acp" is not registered/u,
  )
  assert.equal(missingWorld.starts.length, 0)
})

test('invalid caller subtasks fail before any subagent starts', async () => {
  const world = makeWorld(() => { throw new Error('responder must not be called') })
  await assert.rejects(
    orchestrate(world.ctx, config(), {
      task: TASK,
      subtasks: [{ ...SUBTASK_A, acceptance_criteria: ['再精细一点'] }],
    }, exec()),
    /调用方提供的 subtasks 未通过校验/u,
  )
  assert.equal(world.starts.length, 0)
})

test('aborting while an initial child is running disposes the exact activation and rejects', async () => {
  const deferred = Promise.withResolvers()
  let disposed = 0
  let startCalls = 0
  const service = {
    getProvider(providerName) {
      return providerName === 'spawn' ? { name: 'spawn', continuable: true } : undefined
    },
    resolveMaxDepth() {
      return 1
    },
    async startActivation(spec) {
      startCalls += 1
      return {
        childId: 'pending-child',
        name: spec.name,
        result: deferred.promise,
        async dispose() {
          disposed += 1
          deferred.resolve({ output: [], stopReason: 'aborted' })
        },
      }
    },
    async sendMessage() {
      throw new Error('not used')
    },
    interrupt() {},
  }
  const ctx = {
    subagents: service,
    get(serviceName) {
      return serviceName === 'subagents' ? service : undefined
    },
    on() {
      return () => {}
    },
  }
  const controller = new AbortController()
  const promise = orchestrate(ctx, config(), { task: TASK, subtasks: [SUBTASK_A] }, {
    agent: { id: 'root-agent' },
    signal: controller.signal,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(startCalls, 1)
  controller.abort(new Error('test abort signal'))
  await assert.rejects(promise, /test abort signal/u)
  assert.equal(disposed, 1)

  await assert.rejects(
    orchestrate(ctx, config(), { task: TASK, subtasks: [SUBTASK_A] }, {
      agent: { id: 'root-agent' },
      signal: controller.signal,
    }),
    /test abort signal/u,
  )
  assert.equal(startCalls, 1, 'an already-aborted signal must not start another child')
})
