/**
 * Deterministic quality contracts for the planner, executor and independent
 * reviewer. These checks decide whether a report is structurally acceptable;
 * the reviewer subagent supplies the independent judgment of the actual work.
 */

import { extractJsonObject, isObject } from './json.js'

export const LIMITS = Object.freeze({
  title: 4,
  instruction: 20,
  deliverable: 8,
  criterion: 12,
  coverage: 4,
  summary: 20,
  location: 2,
  evidence: 8,
  verification: 8,
  finding: 8,
  reviewGap: 12,
})

const VAGUE_PATTERN = /(尽可能|尽量|等等|如有需要|如有必要|视情况|酌情|大致|差不多|完善一下|优化一下|越详细越好|as much as possible|if needed|etc\.)/iu
const VAGUE_GAP_PATTERN = /(再精细|更精细|更细致|更完整|再完善|再优化|不够精细|不够完整|还需努力|继续努力|继续优化|继续完善)/u
const EXHAUSTIVE_AUDIT_PATTERN = /(全仓|全仓库|所有文件|全部文件|每个文件|逐文件|逐字节|全部字节|全量哈希|逐个文件|文件级哈希|全文件)/u

/** @param {unknown} value */
function clean(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @param {unknown} value */
function charLength(value) {
  return clean(value).length
}

/**
 * Canonical form used only for exact-duplicate removal. It deliberately keeps
 * word and symbol order intact; this is not semantic paraphrase detection.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeForDedupe(value) {
  return clean(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/[。.!！?？;；,，、]+$/u, '')
    .trim()
}

/** @param {unknown} value */
function isVague(value) {
  return VAGUE_PATTERN.test(clean(value))
}

/** @param {unknown} value */
function isVagueGap(value) {
  const text = clean(value)
  return text.length < LIMITS.reviewGap || VAGUE_PATTERN.test(text) || VAGUE_GAP_PATTERN.test(text)
}

/**
 * Reject a reviewer gap that silently expands the contract into an
 * exhaustive whole-repository / per-file / per-byte audit. The same words are
 * allowed when they are actually part of the subtask's own requirements.
 *
 * @param {string[]} gaps
 * @param {{ title?: unknown, instruction?: unknown, deliverables?: unknown[], acceptance_criteria?: unknown[] }} subtask
 */
function expandsScopeIntoExhaustiveAudit(gaps, subtask) {
  if (!gaps.some(gap => EXHAUSTIVE_AUDIT_PATTERN.test(gap))) return false
  const contractText = [
    clean(subtask.title),
    clean(subtask.instruction),
    ...contractOf(subtask).deliverables.map(item => item.requirement),
    ...contractOf(subtask).criteria.map(item => item.requirement),
  ].join('\n')
  return !EXHAUSTIVE_AUDIT_PATTERN.test(contractText)
}

/** @param {unknown} items */
function uniqueStrings(items) {
  const seen = new Set()
  const output = []
  for (const item of items) {
    const text = clean(item)
    if (text.length === 0) continue
    const key = normalizeForDedupe(text)
    if (seen.has(key)) continue
    seen.add(key)
    output.push(text)
  }
  return output
}

/**
 * Assign the stable D/C identifiers used in prompts, reports, and aggregation.
 *
 * @param {{ deliverables?: unknown[], acceptance_criteria?: unknown[] }} subtask
 */
export function contractOf(subtask) {
  const deliverables = Array.isArray(subtask.deliverables) ? subtask.deliverables : []
  const criteria = Array.isArray(subtask.acceptance_criteria) ? subtask.acceptance_criteria : []
  return {
    deliverables: deliverables.map((requirement, index) => ({
      id: `D${index + 1}`,
      requirement: clean(requirement),
    })),
    criteria: criteria.map((requirement, index) => ({
      id: `C${index + 1}`,
      requirement: clean(requirement),
    })),
  }
}

/**
 * Validate and normalize a plan's data (already parsed JSON).
 *
 * @param {unknown} data
 * @param {{ minSubtasks: number, maxSubtasks: number, requireCoverage?: boolean }} limits
 */
export function validatePlanData(data, limits) {
  const gaps = []
  const requireCoverage = limits.requireCoverage !== false

  if (!isObject(data)) {
    return { ok: false, plan: null, coverage: [], gaps: ['计划必须是一个 JSON 对象。'] }
  }

  let coverage = []
  if (requireCoverage) {
    if (!Array.isArray(data.coverage) || data.coverage.length === 0) {
      gaps.push('缺少 coverage：必须用非空字符串数组说明这些子任务如何覆盖原始任务。')
    } else {
      data.coverage.forEach((item, index) => {
        const text = clean(item)
        if (text.length < LIMITS.coverage) {
          gaps.push(`coverage 第 ${index + 1} 项必须至少 ${LIMITS.coverage} 个字符，并写清对应子任务覆盖了什么。`)
        } else {
          coverage.push(text)
        }
      })
    }
  } else if (Array.isArray(data.coverage)) {
    coverage = data.coverage.map(clean).filter(Boolean)
  }

  const rawSubtasks = data.subtasks
  if (!Array.isArray(rawSubtasks)) {
    gaps.push('subtasks 必须是子任务对象数组。')
    return { ok: false, plan: null, coverage, gaps }
  }

  if (rawSubtasks.length < limits.minSubtasks || rawSubtasks.length > limits.maxSubtasks) {
    gaps.push(`子任务数量必须在 ${limits.minSubtasks}–${limits.maxSubtasks} 之间，当前为 ${rawSubtasks.length} 个。`)
  }

  const titles = new Set()
  const subtasks = []
  rawSubtasks.forEach((raw, index) => {
    const label = `S${index + 1}`
    if (!isObject(raw)) {
      gaps.push(`${label} 必须是包含 title、instruction、deliverables、acceptance_criteria 的对象。`)
      return
    }

    const title = clean(raw.title)
    const instruction = clean(raw.instruction)

    if (title.length < LIMITS.title) {
      gaps.push(`${label} 的 title 为空或过短（至少 ${LIMITS.title} 个字符）。`)
    } else {
      const key = normalizeForDedupe(title)
      if (titles.has(key)) gaps.push(`${label} 的 title 与前面的子任务重复，请让边界清楚且不重叠。`)
      titles.add(key)
    }

    if (instruction.length < LIMITS.instruction) {
      gaps.push(`${label} 的 instruction 为空或过短（至少 ${LIMITS.instruction} 个字符），必须写成可独立执行的明确任务。`)
    }

    const deliverables = []
    if (!Array.isArray(raw.deliverables) || raw.deliverables.length === 0) {
      gaps.push(`${label} 缺少非空 deliverables 数组，请逐条写出要交付什么、放在哪里、包含什么。`)
    } else {
      const seen = new Set()
      raw.deliverables.forEach((item, itemIndex) => {
        const text = clean(item)
        const id = `D${itemIndex + 1}`
        if (text.length < LIMITS.deliverable) {
          gaps.push(`${label} 的交付要求 ${id} 为空或过短（至少 ${LIMITS.deliverable} 个字符，写明位置、格式和内容）。`)
        } else if (isVague(text)) {
          gaps.push(`${label} 的交付要求 ${id} 含模糊措辞，请改为可核对的位置、格式或内容要求。`)
        } else {
          const key = normalizeForDedupe(text)
          if (seen.has(key)) gaps.push(`${label} 的交付要求 ${id} 与前面的要求重复。`)
          seen.add(key)
          deliverables.push(text)
        }
      })
    }

    const criteria = []
    if (!Array.isArray(raw.acceptance_criteria) || raw.acceptance_criteria.length === 0) {
      gaps.push(`${label} 缺少非空 acceptance_criteria 数组，请逐条写出可观察、可验证的验收标准。`)
    } else {
      const seen = new Set()
      raw.acceptance_criteria.forEach((item, itemIndex) => {
        const text = clean(item)
        const id = `C${itemIndex + 1}`
        if (text.length < LIMITS.criterion) {
          gaps.push(`${label} 的验收标准 ${id} 为空或过短（至少 ${LIMITS.criterion} 个字符，写明确认方式或通过条件）。`)
        } else if (isVague(text)) {
          gaps.push(`${label} 的验收标准 ${id} 含模糊措辞，请改为可实际检查/运行的通过条件。`)
        } else {
          const key = normalizeForDedupe(text)
          if (seen.has(key)) gaps.push(`${label} 的验收标准 ${id} 与前面的标准重复。`)
          seen.add(key)
          criteria.push(text)
        }
      })
    }

    if (deliverables.length > 0 && criteria.length > 0 && title.length > 0 && instruction.length > 0) {
      subtasks.push({ title, instruction, deliverables, acceptance_criteria: criteria })
    }
  })

  if (gaps.length > 0) return { ok: false, plan: null, coverage, gaps }
  return { ok: true, plan: { coverage, subtasks }, coverage, gaps: [] }
}

/**
 * Parse and validate a planner's final text.
 *
 * @param {unknown} raw
 * @param {{ minSubtasks: number, maxSubtasks: number }} limits
 */
export function parsePlanReply(raw, limits) {
  let data
  try {
    data = extractJsonObject(raw)
  } catch (error) {
    return {
      ok: false,
      plan: null,
      coverage: [],
      gaps: [`计划不可解析：${error instanceof Error ? error.message : String(error)}。必须只返回符合约定结构的 JSON 对象。`],
    }
  }
  return validatePlanData(data, { ...limits, requireCoverage: true })
}

/**
 * Validate caller-provided subtasks, skipping planner-only fields.
 *
 * @param {unknown} values
 * @param {number} maxSubtasks
 */
export function validateCustomSubtasks(values, maxSubtasks) {
  if (!Array.isArray(values)) {
    return { ok: false, plan: null, coverage: [], gaps: ['subtasks 必须是数组。'] }
  }

  const allowed = new Set(['title', 'instruction', 'deliverables', 'acceptance_criteria'])
  const extraGaps = []
  values.forEach((item, index) => {
    if (!isObject(item)) return
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) extraGaps.push(`S${index + 1} 含未知字段 "${key}"。`)
    }
  })

  const result = validatePlanData(
    { subtasks: values },
    { minSubtasks: 1, maxSubtasks, requireCoverage: false },
  )
  if (extraGaps.length === 0) return result
  return { ok: false, plan: null, coverage: [], gaps: [...extraGaps, ...result.gaps] }
}

/**
 * Index an array of ID-bearing report items, collecting concrete coverage gaps.
 *
 * @param {unknown} items
 * @param {{ id: string, requirement: string }[]} expected
 * @param {'交付物'|'验收标准'} kind
 * @param {string[]} gaps
 * @returns {Map<string, Record<string, unknown>>}
 */
function indexReportItems(items, expected, kind, gaps) {
  const map = new Map()
  if (!Array.isArray(items)) {
    gaps.push(`${kind}报告项必须是数组，并逐一覆盖 ${expected.map(item => item.id).join('、')}。`)
    return map
  }
  const expectedIds = new Set(expected.map(item => item.id))

  items.forEach((item, index) => {
    if (!isObject(item)) {
      gaps.push(`${kind}第 ${index + 1} 项必须是包含 id 的对象。`)
      return
    }
    const id = clean(item.id)
    if (id.length === 0) {
      gaps.push(`${kind}第 ${index + 1} 项缺少 id。`)
      return
    }
    if (!expectedIds.has(id)) {
      gaps.push(`${kind}出现未知编号 ${id}；只应覆盖 ${expected.map(item => item.id).join('、')}。`)
      return
    }
    if (map.has(id)) {
      gaps.push(`${kind} ${id} 出现多次，每个编号必须且只能出现一次。`)
      return
    }
    map.set(id, item)
  })

  for (const item of expected) {
    if (!map.has(item.id)) {
      gaps.push(`缺少${kind} ${item.id} 的报告项（要求：${item.requirement}）。`)
    }
  }
  return map
}

/**
 * Validate a parsed executor delivery report against the subtask contract.
 *
 * @param {unknown} report
 * @param {{ deliverables?: unknown[], acceptance_criteria?: unknown[] }} subtask
 */
export function validateDeliveryReportData(report, subtask) {
  const gaps = []
  if (!isObject(report)) {
    return { ok: false, report: null, gaps: ['交付报告必须是一个 JSON 对象。'] }
  }

  const { deliverables: deliverableContract, criteria: criterionContract } = contractOf(subtask)

  if (report.status !== 'complete') {
    const actual = typeof report.status === 'string' ? report.status : '缺失'
    gaps.push(`status 必须为 "complete"，实际为 "${actual}"；未完成时请如实写明原因和缺口。`)
  }

  if (charLength(report.summary) < LIMITS.summary) {
    gaps.push(`summary 为空或过短（至少 ${LIMITS.summary} 个字符），需要明确说明交付了什么。`)
  }

  const deliverableMap = indexReportItems(report.deliverables, deliverableContract, '交付物', gaps)
  for (const expected of deliverableContract) {
    const entry = deliverableMap.get(expected.id)
    if (entry === undefined) continue
    if (charLength(entry.location) < LIMITS.location) {
      gaps.push(`交付物 ${expected.id} 的 location 必须是明确的位置（文件路径、行范围或答复锚点）。`)
    }
    if (charLength(entry.evidence) < LIMITS.evidence) {
      gaps.push(`交付物 ${expected.id} 的 evidence 为空或过短（至少 ${LIMITS.evidence} 个字符），需要写出可核对的现有事实。`)
    }
  }

  const criterionMap = indexReportItems(report.criteria, criterionContract, '验收标准', gaps)
  for (const expected of criterionContract) {
    const entry = criterionMap.get(expected.id)
    if (entry === undefined) continue
    if (entry.passed !== true) {
      const why = clean(entry.evidence)
      gaps.push(`验收标准 ${expected.id} 自评未通过（passed=${String(entry.passed)}）${why ? `：${why}` : '，且没有说明证据'}。`)
    }
    if (charLength(entry.evidence) < LIMITS.evidence) {
      gaps.push(`验收标准 ${expected.id} 的 evidence 为空或过短（至少 ${LIMITS.evidence} 个字符），需要写清实际看到/测到的结果。`)
    }
    if (charLength(entry.verification) < LIMITS.verification) {
      gaps.push(`验收标准 ${expected.id} 的 verification 为空或过短（至少 ${LIMITS.verification} 个字符），需要写明检查命令、读取位置或核实方式。`)
    }
  }

  if (!Array.isArray(report.findings) || report.findings.length === 0) {
    gaps.push('findings 必须是非空字符串数组，至少列出本轮已交付的一条可独立引用的结果。')
  } else {
    report.findings.forEach((item, index) => {
      if (charLength(item) < LIMITS.finding) {
        gaps.push(`findings 第 ${index + 1} 项为空或过短（至少 ${LIMITS.finding} 个字符）。`)
      }
    })
  }

  if (!Array.isArray(report.gaps)) {
    gaps.push('gaps 必须是数组；没有缺口时也必须写 []。')
  } else {
    report.gaps.forEach((item, index) => {
      const text = clean(item)
      if (text.length > 0) gaps.push(`执行者自报未解决缺口 ${index + 1}：${text}`)
    })
  }

  return { ok: gaps.length === 0, report, gaps: uniqueStrings(gaps) }
}

/**
 * Parse a final executor answer into a delivery report.
 *
 * @param {unknown} raw
 * @param {{ deliverables?: unknown[], acceptance_criteria?: unknown[] }} subtask
 */
export function parseDeliveryReport(raw, subtask) {
  let report
  try {
    report = extractJsonObject(raw)
  } catch (error) {
    return {
      ok: false,
      report: null,
      gaps: [`最终答复不是可解析的完整 JSON 交付报告：${error instanceof Error ? error.message : String(error)}。必须只返回符合约定结构的 JSON 对象。`],
    }
  }
  return validateDeliveryReportData(report, subtask)
}

/**
 * Validate a parsed independent-review verdict.
 *
 * `ok` means the reviewer produced a contract-shaped verdict; `pass` is the
 * actual quality verdict. If `ok` is false, the caller should ask the same
 * reviewer to repair its own answer instead of blaming the executor.
 *
 * @param {unknown} report
 * @param {{ deliverables?: unknown[], acceptance_criteria?: unknown[] }} subtask
 */
export function validateReviewReportData(report, subtask) {
  const formatGaps = []
  if (!isObject(report)) {
    return { ok: false, pass: false, report: null, gaps: ['复核结果必须是一个 JSON 对象。'] }
  }

  const { deliverables: deliverableContract, criteria: criterionContract } = contractOf(subtask)
  const verdictValid = report.verdict === 'pass' || report.verdict === 'fail'
  if (!verdictValid) formatGaps.push('verdict 必须为 "pass" 或 "fail"。')

  const deliverableGaps = []
  const deliverableMap = indexReportItems(report.deliverables, deliverableContract, '交付物', formatGaps)
  for (const expected of deliverableContract) {
    const entry = deliverableMap.get(expected.id)
    if (entry === undefined) continue
    if (typeof entry.exists !== 'boolean') {
      formatGaps.push(`复核的交付物 ${expected.id} 必须给出布尔字段 exists。`)
    }
    if (charLength(entry.evidence) < LIMITS.evidence) {
      formatGaps.push(`复核的交付物 ${expected.id} 必须给出至少 ${LIMITS.evidence} 个字符的 evidence，说明实际看到了什么。`)
    }
    if (entry.exists === false) {
      deliverableGaps.push(`交付物 ${expected.id} 未通过存在性复核：${clean(entry.evidence) || '复核未给出证据'}`)
    }
  }

  const criterionGaps = []
  const criterionMap = indexReportItems(report.criteria, criterionContract, '验收标准', formatGaps)
  for (const expected of criterionContract) {
    const entry = criterionMap.get(expected.id)
    if (entry === undefined) continue
    if (typeof entry.passed !== 'boolean') {
      formatGaps.push(`复核的验收标准 ${expected.id} 必须给出布尔字段 passed。`)
    }
    if (charLength(entry.evidence) < LIMITS.evidence) {
      formatGaps.push(`复核的验收标准 ${expected.id} 必须给出至少 ${LIMITS.evidence} 个字符的 evidence，说明实际核对到的事实。`)
    }
    if (charLength(entry.verification) < LIMITS.verification) {
      formatGaps.push(`复核的验收标准 ${expected.id} 必须给出至少 ${LIMITS.verification} 个字符的 verification，说明检查或命令。`)
    }
    if (entry.passed === false) {
      criterionGaps.push(`验收标准 ${expected.id} 未通过独立复核：${clean(entry.evidence) || '复核未给出证据'}`)
    }
  }

  const reviewerGaps = []
  if (!Array.isArray(report.gaps)) {
    formatGaps.push('复核结果的 gaps 必须是数组；通过时写 []。')
  } else {
    report.gaps.forEach((item, index) => {
      const text = clean(item)
      if (text.length === 0) return
      if (isVagueGap(text)) {
        formatGaps.push(`复核的 gaps 第 ${index + 1} 项过于笼统或过短；必须写明对应 D/C 编号、缺什么以及怎样补齐/验证。`)
      } else {
        reviewerGaps.push(text)
      }
    })
  }

  const concreteGaps = uniqueStrings([...deliverableGaps, ...criterionGaps, ...reviewerGaps])

  if (expandsScopeIntoExhaustiveAudit(concreteGaps, subtask)) {
    formatGaps.push(
      '复核缺口要求了原交付要求/验收标准未要求的全仓、逐文件或逐字节检查，属于超出范围的加码；请删除该要求，只依据本子任务原有的 D/C 标准给出缺口。',
    )
  }

  if (report.verdict === 'pass') {
    if (concreteGaps.length > 0) {
      formatGaps.push('verdict 为 "pass"，但存在未通过的交付物/验收标准或非空 gaps，结论互相矛盾。')
    }
  } else if (report.verdict === 'fail') {
    if (concreteGaps.length === 0) {
      formatGaps.push('verdict 为 "fail"，但没有给出任何未通过的验收标准、未验证的交付物或具体缺口。')
    }
  }

  if (formatGaps.length > 0) {
    return { ok: false, pass: false, report, gaps: uniqueStrings(formatGaps) }
  }
  if (report.verdict === 'pass') {
    return { ok: true, pass: true, report, gaps: [] }
  }
  return { ok: true, pass: false, report, gaps: concreteGaps }
}

/**
 * Parse an independent reviewer's final text.
 *
 * @param {unknown} raw
 * @param {{ deliverables?: unknown[], acceptance_criteria?: unknown[] }} subtask
 */
export function parseReviewReport(raw, subtask) {
  let report
  try {
    report = extractJsonObject(raw)
  } catch (error) {
    return {
      ok: false,
      pass: false,
      report: null,
      gaps: [`复核结果不是可解析的 JSON 对象：${error instanceof Error ? error.message : String(error)}。必须只返回符合约定结构的 JSON 对象。`],
    }
  }
  return validateReviewReportData(report, subtask)
}
