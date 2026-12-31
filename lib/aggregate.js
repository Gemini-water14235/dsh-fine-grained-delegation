/**
 * Assemble the final, model-facing result. Only subtasks that passed both the
 * deterministic gate and independent review contribute merged outcomes and
 * evidence. Merging removes normalized exact duplicates while preserving all
 * contributing subtask identifiers. Incomplete subtasks remain first-class
 * blockers and are never presented as completed work.
 */

import { contractOf, normalizeForDedupe } from './quality.js'

function uniquePush(array, value) {
  if (!array.includes(value)) array.push(value)
}

function clipText(text, maxChars) {
  if (text.length <= maxChars) return text
  const marker = `\n…[输出已截断：上限 ${maxChars} 字符]`
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`
}

function addGrouped(map, key, value, source, merge) {
  const existing = map.get(key)
  if (existing === undefined) {
    map.set(key, merge(value, source))
    return
  }
  uniquePush(existing.sources, source)
}

/**
 * @param {{
 *   task: string,
 *   context?: string,
 *   planSource: 'planner' | 'caller',
 *   planAttempts: number,
 *   planHistory?: Array<Record<string, unknown>>,
 *   planCoverage?: string[],
 *   subtasks: Array<Record<string, any>>,
 *   maxAttempts: number,
 * }} input
 */
export function aggregateResult(input) {
  const subtasks = input.subtasks
  const completed = subtasks.filter(subtask => subtask.status === 'complete')
  const unmet = subtasks.filter(subtask => subtask.status !== 'complete')
  const reworkTriggered = subtasks.some(subtask => (subtask.attempts ?? 0) > 1)
  const planAttempts = input.planAttempts ?? 0
  const planSource = input.planSource === 'caller' ? 'caller' : 'planner'

  const outcomes = new Map()
  const findings = new Map()
  const deliverables = new Map()
  const criteria = new Map()
  const unresolved = new Map()

  for (const subtask of completed) {
    const report = subtask.report
    if (report && typeof report === 'object') {
      if (typeof report.summary === 'string' && report.summary.trim().length > 0) {
        const text = report.summary.trim()
        addGrouped(outcomes, normalizeForDedupe(text), text, subtask.id, (value, source) => ({ text: value, sources: [source] }))
      }
      if (Array.isArray(report.findings)) {
        for (const item of report.findings) {
          if (typeof item !== 'string' || item.trim().length === 0) continue
          const text = item.trim()
          addGrouped(findings, normalizeForDedupe(text), text, subtask.id, (value, source) => ({ text: value, sources: [source] }))
        }
      }
      const contract = contractOf(subtask)
      const requirementById = new Map(contract.deliverables.map(item => [item.id, item.requirement]))
      if (Array.isArray(report.deliverables)) {
        for (const item of report.deliverables) {
          if (!item || typeof item !== 'object') continue
          const location = typeof item.location === 'string' ? item.location.trim() : ''
          const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
          if (location.length === 0 || evidence.length === 0) continue
          const key = `${normalizeForDedupe(location)}\u0000${normalizeForDedupe(evidence)}`
          addGrouped(
            deliverables,
            key,
            { requirements: [requirementById.get(item.id) ?? String(item.id ?? '')], location, evidence },
            `${subtask.id}:${String(item.id ?? '')}`,
            (value, source) => ({ ...value, sources: [source] }),
          )
          const grouped = deliverables.get(key)
          const requirement = requirementById.get(item.id)
          if (requirement && !grouped.requirements.some(text => normalizeForDedupe(text) === normalizeForDedupe(requirement))) {
            grouped.requirements.push(requirement)
          }
        }
      }
    }

    const review = subtask.review
    if (review && typeof review === 'object' && Array.isArray(review.criteria)) {
      const contract = contractOf(subtask)
      const requirementById = new Map(contract.criteria.map(item => [item.id, item.requirement]))
      for (const item of review.criteria) {
        if (!item || typeof item !== 'object') continue
        const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
        const verification = typeof item.verification === 'string' ? item.verification.trim() : ''
        if (evidence.length === 0 || verification.length === 0) continue
        const key = `${normalizeForDedupe(evidence)}\u0000${normalizeForDedupe(verification)}`
        addGrouped(
          criteria,
          key,
          {
            requirements: [requirementById.get(item.id) ?? String(item.id ?? '')],
            evidence,
            verification,
          },
          `${subtask.id}:${String(item.id ?? '')}`,
          (value, source) => ({ ...value, sources: [source] }),
        )
        const grouped = criteria.get(key)
        const requirement = requirementById.get(item.id)
        if (requirement && !grouped.requirements.some(text => normalizeForDedupe(text) === normalizeForDedupe(requirement))) {
          grouped.requirements.push(requirement)
        }
      }
    }
  }

  for (const subtask of unmet) {
    for (const gap of subtask.gaps ?? []) {
      if (typeof gap !== 'string' || gap.trim().length === 0) continue
      const text = gap.trim()
      addGrouped(unresolved, normalizeForDedupe(text), text, subtask.id, (value, source) => ({ text: value, sources: [source] }))
    }
  }

  return {
    task: input.task,
    context: typeof input.context === 'string' ? input.context : '',
    plan_source: planSource,
    plan_attempts: planAttempts,
    plan_rework_triggered: planSource === 'planner' && planAttempts > 1,
    plan_history: Array.isArray(input.planHistory) ? input.planHistory : [],
    plan_coverage: Array.isArray(input.planCoverage) ? input.planCoverage : [],
    complete: unmet.length === 0 && subtasks.length > 0,
    total_subtasks: subtasks.length,
    completed_subtasks: completed.length,
    unmet_subtasks: unmet.length,
    attempts_per_subtask: input.maxAttempts,
    rework_triggered: reworkTriggered,
    subtasks: subtasks.map(subtask => ({
      id: subtask.id,
      title: subtask.title,
      instruction: subtask.instruction,
      deliverables: subtask.deliverables,
      acceptance_criteria: subtask.acceptance_criteria,
      status: subtask.status,
      attempts: subtask.attempts,
      max_attempts: subtask.max_attempts,
      rework_triggered: (subtask.attempts ?? 0) > 1,
      gaps: Array.isArray(subtask.gaps) ? subtask.gaps : [],
      history: Array.isArray(subtask.history) ? subtask.history : [],
      report: subtask.report ?? null,
      review: subtask.review ?? null,
      ...(typeof subtask.raw_output === 'string' ? { raw_output: subtask.raw_output } : {}),
    })),
    merged: {
      outcomes: [...outcomes.values()],
      findings: [...findings.values()],
      deliverables: [...deliverables.values()],
      criteria: [...criteria.values()],
    },
    unresolved: [...unresolved.values()],
  }
}

function renderRequirements(requirements) {
  if (!Array.isArray(requirements) || requirements.length === 0) return ''
  const unique = []
  for (const requirement of requirements) {
    if (typeof requirement === 'string' && requirement.trim().length > 0 && !unique.includes(requirement.trim())) {
      unique.push(requirement.trim())
    }
  }
  return unique.map((text, index) => (unique.length === 1 ? text : `${index + 1}) ${text}`)).join('；')
}

/**
 * Render a compact, status-first summary for the main agent. The priority
 * order puts the goal, completeness and unmet gaps before merged details, so
 * clipping at maxOutputChars cannot hide a failed gate behind routine prose.
 *
 * @param {ReturnType<typeof aggregateResult>} result
 * @param {number} maxChars
 */
export function renderAggregate(result, maxChars) {
  const lines = []
  lines.push(`# 精细委派结果：${result.complete ? '全部达标' : '未全部达标'}`)
  lines.push(`原始任务目标（未改写）：${result.task}`)
  if (result.context) lines.push(`补充约束/背景：${result.context}`)
  lines.push(
    `总览：完成 ${result.completed_subtasks}/${result.total_subtasks} 个子任务；未达标 ${result.unmet_subtasks} 个；`
    + `执行返工${result.rework_triggered ? '已触发' : '未触发'}（同一子任务最多 ${result.attempts_per_subtask} 次，含首次）；`
    + `计划来源：${result.plan_source === 'planner' ? '规划子代理' : '调用方提供'}${result.plan_source === 'planner' ? `（尝试 ${result.plan_attempts} 次${result.plan_rework_triggered ? '，规划返工已触发' : ''}）` : ''}。`,
  )
  if (Array.isArray(result.plan_coverage) && result.plan_coverage.length > 0) {
    lines.push('覆盖说明：')
    for (const item of result.plan_coverage) lines.push(`- ${item}`)
  }
  lines.push('')

  lines.push('## 未达标子任务（不得当作已完成）')
  const unmet = result.subtasks.filter(subtask => subtask.status !== 'complete')
  if (unmet.length === 0) {
    lines.push('无。')
  } else {
    for (const subtask of unmet) {
      lines.push(`- ${subtask.id}「${subtask.title}」—— 尝试 ${subtask.attempts}/${subtask.max_attempts} 次，未达标`)
      for (const gap of subtask.gaps) lines.push(`  - 缺失点：${gap}`)
      if (typeof subtask.raw_output === 'string' && subtask.raw_output.length > 0) {
        lines.push(`  - 最后原始输出节选：${clipText(subtask.raw_output, 600).replace(/\n/g, ' ')}`)
      }
    }
  }
  lines.push('')

  lines.push('## 去重后的结果摘要')
  if (result.merged.outcomes.length === 0) {
    lines.push('无已通过复核的结果摘要。')
  } else {
    for (const item of result.merged.outcomes) lines.push(`- [${item.sources.join(', ')}] ${item.text}`)
  }
  lines.push('')

  lines.push('## 去重后的核心发现')
  if (result.merged.findings.length === 0) {
    lines.push('无。')
  } else {
    for (const item of result.merged.findings) lines.push(`- [${item.sources.join(', ')}] ${item.text}`)
  }
  lines.push('')

  lines.push('## 去重后的交付物')
  if (result.merged.deliverables.length === 0) {
    lines.push('无。')
  } else {
    for (const item of result.merged.deliverables) {
      lines.push(`- [${item.sources.join(', ')}]`)
      lines.push(`  - 交付要求：${renderRequirements(item.requirements)}`)
      lines.push(`  - 位置：${item.location}`)
      lines.push(`  - 证据：${item.evidence}`)
    }
  }
  lines.push('')

  lines.push('## 独立复核通过的验收证据（已去重）')
  if (result.merged.criteria.length === 0) {
    lines.push('无。')
  } else {
    for (const item of result.merged.criteria) {
      lines.push(`- [${item.sources.join(', ')}]`)
      lines.push(`  - 验收要求：${renderRequirements(item.requirements)}`)
      lines.push(`  - 证据：${item.evidence}`)
      lines.push(`  - 验证：${item.verification}`)
    }
  }
  lines.push('')

  lines.push('## 各子任务状态')
  for (const subtask of result.subtasks) {
    const passed = subtask.status === 'complete'
    const finalStep = subtask.history.at(-1)
    const review = finalStep?.review_verdict === 'pass'
      ? '，独立复核通过'
      : finalStep?.review_verdict === 'fail'
        ? '，独立复核未通过'
        : finalStep?.review_verdict === 'invalid'
          ? '，独立复核结论无效'
          : ''
    lines.push(
      `- ${subtask.id}「${subtask.title}」—— ${passed ? '达标' : '未达标'}，尝试 ${subtask.attempts}/${subtask.max_attempts} 次`
      + `${subtask.rework_triggered ? '，发生过返工' : ''}${review}`,
    )
    if (passed && subtask.history.length > 1) {
      const firstFailure = subtask.history.find(entry => !entry.passed)
      if (firstFailure && Array.isArray(firstFailure.gaps) && firstFailure.gaps.length > 0) {
        lines.push(`  - 首次未通过原因：${firstFailure.gaps.join('；')}`)
      }
    }
  }
  lines.push('')

  lines.push('## 未解决缺口（已去重）')
  if (result.unresolved.length === 0) {
    lines.push('无。')
  } else {
    for (const item of result.unresolved) lines.push(`- [${item.sources.join(', ')}] ${item.text}`)
  }
  lines.push('')
  lines.push('说明：本汇总只对规范化后的精确重复文本去重；它不自动改写或语义合并不同表述。未达标项必须向用户如实说明。')

  return clipText(`${lines.join('\n')}\n`, maxChars)
}
