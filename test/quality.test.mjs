import assert from 'node:assert/strict'
import test from 'node:test'

import { aggregateResult, renderAggregate } from '../lib/aggregate.js'
import {
  DEFAULT_CONFIG,
  HARD_MAX_SUBTASKS,
  resolveConfig,
} from '../lib/config.js'
import { contentText, extractJsonObject } from '../lib/json.js'
import {
  buildExecutorPrompt,
  buildExecutorReworkPrompt,
  buildPlanReworkPrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  PRECISION_REQUIREMENT,
  SCOPE_BOUNDARY,
} from '../lib/prompts.js'
import {
  normalizeForDedupe,
  parseDeliveryReport,
  parsePlanReply,
  parseReviewReport,
  validateCustomSubtasks,
  validateDeliveryReportData,
  validatePlanData,
  validateReviewReportData,
} from '../lib/quality.js'
import {
  SUBTASK_A,
  SUBTASK_B,
  TASK,
  deliveryReportFor,
  reviewReportFor,
  validPlan,
} from './fixtures.mjs'

test('config merges defaults, validates bounds and rejects unknown fields', () => {
  assert.deepEqual(resolveConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({ maxAttempts: 2 }), { ...DEFAULT_CONFIG, maxAttempts: 2 })
  assert.equal(resolveConfig({ minSubtasks: 1, maxSubtasks: 1 }).maxSubtasks, 1)
  assert.throws(() => resolveConfig({ nope: true }), /unknown config field "nope"/u)
  assert.throws(() => resolveConfig({ minSubtasks: 3, maxSubtasks: 2 }), /minSubtasks must not be greater/u)
  assert.throws(() => resolveConfig({ maxSubtasks: HARD_MAX_SUBTASKS + 1 }), /maxSubtasks must be an integer/u)
  assert.throws(() => resolveConfig({ maxAttempts: 0 }), /maxAttempts must be an integer/u)
  assert.throws(() => resolveConfig({ maxOutputChars: 1999 }), /maxOutputChars must be an integer/u)
  assert.throws(() => resolveConfig({ toolName: 'Bad-Name!' }), /toolName must match/u)
  assert.throws(() => resolveConfig({ provider: ' spawn ' }), /provider must be a non-empty string/u)
  assert.throws(() => resolveConfig({ defaultEnabled: 'yes' }), /defaultEnabled must be a boolean/u)
  assert.throws(() => resolveConfig('bad'), /config must be a plain object/u)
})

test('extractJsonObject handles prose, fences, braces in strings and multiple objects', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 })
  assert.deepEqual(extractJsonObject('here is the answer:\n```json\n{"status":"complete"}\n```\nthanks'), { status: 'complete' })
  assert.deepEqual(extractJsonObject('noise {not json} then {"text":"brace } inside string","n":2} tail'), {
    text: 'brace } inside string',
    n: 2,
  })
  assert.deepEqual(extractJsonObject('first {"which":1} final {"which":2}'), { which: 2 })
  assert.throws(() => extractJsonObject('plain text only'), /未找到可解析的 JSON 对象/u)
  assert.throws(() => extractJsonObject(''), /最终答复为空/u)
})

test('contentText joins only text blocks', () => {
  assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(contentText(undefined), '')
})

test('plan validation accepts a complete plan and reports concrete structure gaps', () => {
  const limits = { minSubtasks: 2, maxSubtasks: 3, requireCoverage: true }
  const good = validatePlanData(validPlan(), limits)
  assert.equal(good.ok, true)
  assert.equal(good.plan.subtasks.length, 2)
  assert.equal(good.plan.coverage.length, 1)

  const bad = validatePlanData({
    coverage: [],
    subtasks: [
      SUBTASK_A,
      {
        title: SUBTASK_A.title,
        instruction: '太短',
        deliverables: ['请尽量完善全部交付内容，让人感觉比较好'],
        acceptance_criteria: ['再精细一点，尽可能完整地补充所有细节'],
      },
    ],
  }, limits)
  assert.equal(bad.ok, false)
  const text = bad.gaps.join('\n')
  assert.match(text, /缺少 coverage/u)
  assert.match(text, /title 与前面的子任务重复/u)
  assert.match(text, /instruction 为空或过短/u)
  assert.match(text, /交付要求 D1.*模糊措辞/u)
  assert.match(text, /验收标准 C1.*模糊措辞/u)

  const tooMany = validatePlanData({ ...validPlan(), subtasks: [SUBTASK_A, SUBTASK_B, SUBTASK_A, SUBTASK_B] }, limits)
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.gaps.join('\n'), /子任务数量必须在 2–3 之间/u)

  const parsed = parsePlanReply(`说明：\n\`\`\`json\n${JSON.stringify(validPlan())}\n\`\`\``, limits)
  assert.equal(parsed.ok, true)
  const noJson = parsePlanReply('不是 JSON', limits)
  assert.equal(noJson.ok, false)
  assert.match(noJson.gaps[0], /计划不可解析/u)
})

test('caller-provided subtasks validate without coverage and reject unknown item fields', () => {
  const ok = validateCustomSubtasks([SUBTASK_A], 3)
  assert.equal(ok.ok, true)
  assert.equal(ok.plan.coverage.length, 0)

  const extra = validateCustomSubtasks([{ ...SUBTASK_A, owner: 'me' }], 3)
  assert.equal(extra.ok, false)
  assert.match(extra.gaps.join('\n'), /未知字段 "owner"/u)

  const tooMany = validateCustomSubtasks([SUBTASK_A, SUBTASK_B], 1)
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.gaps.join('\n'), /子任务数量必须在 1–1 之间/u)
})

test('delivery report validation passes a complete contract and names every missing point', () => {
  const report = deliveryReportFor(SUBTASK_A)
  assert.equal(validateDeliveryReportData(report, SUBTASK_A).ok, true)
  assert.equal(parseDeliveryReport(JSON.stringify(report), SUBTASK_A).ok, true)

  const partial = parseDeliveryReport(JSON.stringify({
    ...report,
    status: 'partial',
    summary: '短',
    deliverables: [],
    criteria: [{ id: 'C1', passed: false, evidence: '没有运行验证命令，结果未知。', verification: '没有' }],
    findings: [],
    gaps: ['还没有生成任何交付物'],
  }), SUBTASK_A)
  assert.equal(partial.ok, false)
  const text = partial.gaps.join('\n')
  assert.match(text, /status 必须为 "complete"/u)
  assert.match(text, /summary 为空或过短/u)
  assert.match(text, /缺少交付物 D1 的报告项/u)
  assert.match(text, /验收标准 C1 自评未通过/u)
  assert.match(text, /验收标准 C1 的 verification 为空或过短/u)
  assert.match(text, /findings 必须是非空字符串数组/u)
  assert.match(text, /执行者自报未解决缺口/u)

  const unknown = validateDeliveryReportData({
    ...report,
    deliverables: [{ ...report.deliverables[0], id: 'D9' }],
    criteria: [...report.criteria, { id: 'C9', passed: true, evidence: '足够长的证据文本内容', verification: '足够长的验证文本内容' }],
  }, SUBTASK_A)
  assert.equal(unknown.ok, false)
  assert.match(unknown.gaps.join('\n'), /未知编号 D9/u)
  assert.match(unknown.gaps.join('\n'), /未知编号 C9/u)

  const notJson = parseDeliveryReport('我做完了，但这是纯文本。', SUBTASK_A)
  assert.equal(notJson.ok, false)
  assert.match(notJson.gaps[0], /最终答复不是可解析的完整 JSON 交付报告/u)
})

test('review validation accepts pass/fail verdicts but rejects contradictory or vague reviews', () => {
  const subtask = SUBTASK_A
  assert.equal(validateReviewReportData(reviewReportFor(subtask), subtask).pass, true)

  const failed = validateReviewReportData(reviewReportFor(subtask, { fail: true }), subtask)
  assert.equal(failed.ok, true)
  assert.equal(failed.pass, false)
  assert.match(failed.gaps.join('\n'), /验收标准 C1 未通过独立复核/u)
  assert.match(failed.gaps.join('\n'), /未实际执行验证命令/u)

  const passWithFailedCriterion = reviewReportFor(subtask)
  passWithFailedCriterion.criteria[0].passed = false
  const contradictory = validateReviewReportData(passWithFailedCriterion, subtask)
  assert.equal(contradictory.ok, false)
  assert.match(contradictory.gaps.join('\n'), /结论互相矛盾/u)

  const vague = reviewReportFor(subtask, { fail: true, gap: '再精细一点' })
  const vagueResult = validateReviewReportData(vague, subtask)
  assert.equal(vagueResult.ok, false)
  assert.match(vagueResult.gaps.join('\n'), /过于笼统或过短/u)

  const missing = validateReviewReportData({ verdict: 'pass', deliverables: [], criteria: [], gaps: [] }, subtask)
  assert.equal(missing.ok, false)
  assert.match(missing.gaps.join('\n'), /缺少交付物 D1 的报告项/u)
  assert.match(missing.gaps.join('\n'), /缺少验收标准 C1 的报告项/u)

  const overreach = validateReviewReportData(
    reviewReportFor(subtask, { fail: true, gap: '未对全仓所有文件逐一计算哈希，请补齐全量哈希后再提交验收。' }),
    subtask,
  )
  assert.equal(overreach.ok, false)
  assert.match(overreach.gaps.join('\n'), /属于超出范围的加码/u)

  const hashSubtask = {
    ...subtask,
    acceptance_criteria: ['逐文件核对所有文件的哈希值，并在报告中给出全量哈希结果与文件路径。'],
  }
  const hashAllowed = validateReviewReportData(
    reviewReportFor(hashSubtask, { fail: true, gap: '未逐文件核对所有文件的哈希值，请列出全量哈希结果与文件路径。' }),
    hashSubtask,
  )
  assert.equal(hashAllowed.ok, true)
  assert.equal(hashAllowed.pass, false)

  assert.equal(parseReviewReport('```json\n' + JSON.stringify(reviewReportFor(subtask)) + '\n```', subtask).pass, true)
})

test('prompts always include the precision demand, concrete contract ids and exact rework gaps', () => {
  const subtask = { ...SUBTASK_A, id: 'S1' }
  const prompt = buildExecutorPrompt({
    task: TASK,
    context: '不得修改既有源码。',
    subtask,
    index: 0,
    total: 2,
  })
  assert.ok(prompt.includes(PRECISION_REQUIREMENT))
  assert.ok(prompt.includes(TASK))
  assert.ok(prompt.includes('不得修改既有源码。'))
  assert.match(prompt, /- D1: /u)
  assert.match(prompt, /- C1: /u)
  assert.match(prompt, /只输出一个 JSON 对象/u)
  assert.match(prompt, /不要调用 send_message/u)
  assert.ok(prompt.includes(SCOPE_BOUNDARY))
  assert.match(prompt, /不是逐文件逐字节穷举/u)
  assert.match(prompt, /不要为了显得详细而堆砌/u)

  const gaps = ['交付物 D1 的 evidence 为空或过短。', '验收标准 C1 自评未通过（passed=false）。']
  const rework = buildExecutorReworkPrompt({
    task: TASK,
    subtask,
    index: 0,
    total: 2,
    gaps,
    attempt: 2,
    maxAttempts: 3,
  })
  assert.match(rework, /第 2\/3 次执行/u)
  for (const gap of gaps) assert.ok(rework.includes(gap))
  assert.ok(rework.includes(PRECISION_REQUIREMENT))
  assert.match(rework, /- D1: /u)
  assert.ok(rework.includes(SCOPE_BOUNDARY))
  assert.match(rework, /返工只针对缺失点和原有交付要求/u)

  const planPrompt = buildPlannerPrompt({ task: TASK, minSubtasks: 2, maxSubtasks: 4 })
  assert.match(planPrompt, /2–4 个/u)
  assert.match(planPrompt, /acceptance_criteria/u)
  assert.match(planPrompt, /coverage/u)
  assert.match(planPrompt, /不要把逐文件检查、全仓哈希或大规模审计写进子任务/u)

  const planRework = buildPlanReworkPrompt({
    task: TASK, minSubtasks: 2, maxSubtasks: 4, gaps, attempt: 2, maxAttempts: 3,
  })
  for (const gap of gaps) assert.ok(planRework.includes(gap))
  assert.match(planRework, /第 2\/3 次尝试/u)
  assert.ok(planRework.includes(SCOPE_BOUNDARY))

  const report = deliveryReportFor(SUBTASK_A)
  const reviewer = buildReviewerPrompt({ task: TASK, subtask, index: 0, total: 2, report })
  assert.ok(reviewer.includes(PRECISION_REQUIREMENT))
  assert.ok(reviewer.includes(report.summary))
  assert.match(reviewer, /不要替执行者修改交付物/u)
  assert.match(reviewer, /不得只凭报告措辞判通过/u)
  assert.match(reviewer, /不得因为执行者没有做未被要求的全仓扫描/u)
  assert.ok(reviewer.includes(SCOPE_BOUNDARY))
  assert.match(reviewer, /verdict/u)
})

function stateFor(subtask, id, overrides = {}) {
  const report = overrides.report ?? deliveryReportFor(subtask)
  const review = overrides.review ?? reviewReportFor(subtask)
  const status = overrides.status ?? 'complete'
  const attempts = overrides.attempts ?? 1
  return {
    id,
    ...subtask,
    status,
    attempts,
    max_attempts: 3,
    gaps: overrides.gaps ?? (status === 'complete' ? [] : ['验收标准 C1 未通过：缺少实际可核对证据。']),
    history: overrides.history ?? [{
      attempt: 1,
      stop_reason: 'completed',
      report_ok: true,
      review_verdict: status === 'complete' ? 'pass' : 'fail',
      passed: status === 'complete',
      gaps: overrides.gaps ?? [],
    }],
    report,
    review,
    ...(overrides.raw_output === undefined ? {} : { raw_output: overrides.raw_output }),
  }
}

test('aggregation preserves the task, removes exact duplicates, and never promotes unmet work', () => {
  const baseReport = deliveryReportFor(SUBTASK_A)
  const baseReview = reviewReportFor(SUBTASK_A)
  const secondReport = {
    ...deliveryReportFor(SUBTASK_B),
    summary: baseReport.summary,
    findings: baseReport.findings,
    deliverables: baseReport.deliverables,
  }
  const secondReview = {
    ...reviewReportFor(SUBTASK_B),
    deliverables: baseReview.deliverables,
    criteria: baseReview.criteria,
  }
  const stateA = stateFor(SUBTASK_A, 'S1', { report: baseReport, review: baseReview })
  const stateB = stateFor(SUBTASK_B, 'S2', { report: secondReport, review: secondReview })

  const allPassed = aggregateResult({
    task: TASK,
    context: '必须保留原始范围。',
    planSource: 'planner',
    planAttempts: 1,
    planHistory: [{ attempt: 1, passed: true, gaps: [] }],
    planCoverage: validPlan().coverage,
    subtasks: [stateA, stateB],
    maxAttempts: 3,
  })
  assert.equal(allPassed.task, TASK)
  assert.equal(allPassed.complete, true)
  assert.equal(allPassed.total_subtasks, 2)
  assert.equal(allPassed.completed_subtasks, 2)
  assert.equal(allPassed.merged.outcomes.length, 1)
  assert.equal(allPassed.merged.findings.length, 1)
  assert.deepEqual(allPassed.merged.findings[0].sources, ['S1', 'S2'])
  assert.equal(allPassed.merged.deliverables.length, 1)
  assert.deepEqual(allPassed.merged.deliverables[0].sources, ['S1:D1', 'S2:D1'])
  assert.equal(allPassed.merged.criteria.length, 1)
  assert.deepEqual(allPassed.merged.criteria[0].sources, ['S1:C1', 'S2:C1'])
  assert.match(renderAggregate(allPassed, 100000), /\[S1, S2\]/u)

  const unmetState = stateFor(SUBTASK_B, 'S2', {
    status: 'unmet',
    attempts: 3,
    gaps: ['验收标准 C1 未通过独立复核：没有实际执行验证命令，缺少可核对的输出证据。'],
    history: [
      { attempt: 1, stop_reason: 'completed', report_ok: true, review_verdict: 'fail', passed: false, gaps: ['第一次失败的具体缺口。'] },
      { attempt: 2, stop_reason: 'completed', report_ok: true, review_verdict: 'fail', passed: false, gaps: ['第二次仍缺少实际验证输出。'] },
      { attempt: 3, stop_reason: 'completed', report_ok: true, review_verdict: 'fail', passed: false, gaps: ['第三次未通过，达到上限。'] },
    ],
  })
  const partial = aggregateResult({
    task: TASK,
    planSource: 'caller',
    planAttempts: 0,
    planCoverage: [],
    subtasks: [stateA, unmetState],
    maxAttempts: 3,
  })
  assert.equal(partial.complete, false)
  assert.equal(partial.completed_subtasks, 1)
  assert.equal(partial.unmet_subtasks, 1)
  assert.equal(partial.rework_triggered, true)
  assert.equal(partial.merged.outcomes.length, 1, 'unmet report summaries must not enter the merged results')
  assert.match(partial.unresolved.map(item => item.text).join('\n'), /未通过独立复核/u)

  const rendered = renderAggregate(partial, 100000)
  assert.match(rendered, /未全部达标/u)
  assert.match(rendered, /未达标子任务（不得当作已完成）/u)
  assert.match(rendered, /S2「验证检查表可执行性」/u)
  assert.match(rendered, /验收标准 C1 未通过独立复核/u)
  assert.match(rendered, /原始任务目标（未改写）/u)
  assert.match(rendered, /\[S1\]/u)
  assert.ok(normalizeForDedupe('Ａ  B。') === normalizeForDedupe('a b'))

  const huge = structuredClone(partial)
  huge.merged.findings = Array.from({ length: 200 }, (_, index) => ({
    text: `重复次数很多但内容不同的发现编号 ${index}，用于验证输出长度上限不会无限膨胀。`,
    sources: ['S1'],
  }))
  const capped = renderAggregate(huge, 3000)
  assert.ok(capped.length <= 3000)
  assert.match(capped, /输出已截断/u)
  assert.match(capped, /未全部达标/u)
  assert.match(capped, /未达标子任务/u)
})
