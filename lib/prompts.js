/**
 * Model-facing prompt builders. Every executor prompt restates the original
 * task, the concrete deliverables and acceptance criteria, and the demanded
 * precision level; rework prompts add the exact gaps found by the quality gate.
 */

import { contractOf } from './quality.js'

export const PRECISION_REQUIREMENT = '请做到十分精细、完整、逐项落实，不要偷懒简化。'

export const SCOPE_BOUNDARY = '逐项核实不是逐文件逐字节穷举。只核对与本子任务交付要求和验收标准直接相关的交付物与样本；不要追加原始任务未要求的全仓扫描、逐文件哈希、逐字节比对、无关文件清单、额外交付物或超长验收清单。证据要具体但简洁，够证明对应标准通过即可。'

const DELIVERY_REPORT_EXAMPLE = `{
  "status": "complete",
  "summary": "用一小段话说明已经交付了什么",
  "deliverables": [
    { "id": "D1", "location": "文件路径、行范围或答复锚点", "evidence": "已经存在且可核对的事实" }
  ],
  "criteria": [
    { "id": "C1", "passed": true, "evidence": "实际看到或测到的结果", "verification": "执行过的检查、命令或核实方式" }
  ],
  "findings": ["一条可独立引用的结果；不要写重复的空话"],
  "gaps": []
}`

const REVIEW_REPORT_EXAMPLE = `{
  "verdict": "pass",
  "deliverables": [
    { "id": "D1", "exists": true, "evidence": "实际读取交付物后看到的事实" }
  ],
  "criteria": [
    { "id": "C1", "passed": true, "evidence": "逐项核对到的事实", "verification": "实际运行的检查或命令" }
  ],
  "gaps": []
}`

function taskBlock(task, context) {
  const lines = [
    '原始任务目标（原文，不得改写、不得缩小范围）：',
    '<<<',
    String(task),
    '>>>',
  ]
  if (typeof context === 'string' && context.trim().length > 0) {
    lines.push('', '补充约束/背景（同样必须遵守）：', '<<<', context.trim(), '>>>')
  }
  return lines.join('\n')
}

function numberedLines(items, prefix) {
  return items.map((item, index) => `- ${prefix}${index + 1}: ${item}`).join('\n')
}

function contractBlock(subtask) {
  const contract = contractOf(subtask)
  return [
    '交付要求（逐项完成，并在报告中使用这些 D 编号）：',
    numberedLines(contract.deliverables.map(item => item.requirement), 'D'),
    '',
    '验收标准（逐项实际核实或运行检查，并在报告中使用这些 C 编号）：',
    numberedLines(contract.criteria.map(item => item.requirement), 'C'),
  ].join('\n')
}

function reportRules() {
  return [
    '最终答复格式（强制）：',
    '- 只输出一个 JSON 对象，不要 Markdown 代码围栏，不要在 JSON 前后写解释。',
    '- 必须逐一覆盖本子任务的全部 D 编号和 C 编号，不能遗漏、重复或使用未知编号。',
    '- 需要真实证据：location 写出文件路径/行范围或清晰的答复锚点；evidence 写出实际存在的内容或测量结果；verification 写出实际执行的检查命令或核实方式。',
    '- 只有全部验收标准通过且没有缺口时，status 才能是 "complete"；否则如实写 "partial" 或 "blocked" 并在 gaps 中说明。',
    '- summary 用 2–4 句话概括交付结果即可；findings 控制在实际需要的条数，不要为了显得详细而堆砌无关统计或重复叙述。',
    '- findings 每条只写一个可独立引用的结果，避免彼此重复，也不要抄写整段 summary。',
    '- 不通过时会被退回返工；不要用笼统的“已完善”或“再精细一点”代替具体证据。',
    '',
    '交付报告的 JSON 结构示例（将占位文字替换为你的真实结果）：',
    DELIVERY_REPORT_EXAMPLE,
  ].join('\n')
}

/**
 * @param {{ task: string, context?: string, minSubtasks: number, maxSubtasks: number }} input
 */
export function buildPlannerPrompt(input) {
  return [
    '你是任务拆解规划子代理，只负责规划，不执行子任务，不修改文件。',
    '',
    taskBlock(input.task, input.context),
    '',
    `请把原始任务拆成 ${input.minSubtasks}–${input.maxSubtasks} 个按执行顺序排列的明确子任务。所有子任务合起来必须覆盖原始任务的全部目标，边界清楚、尽量不重叠；后项若依赖前项，必须排在其后。`,
    '',
    '硬性要求：',
    '- 每个子任务包含 title、instruction、deliverables、acceptance_criteria。',
    '- instruction 必须是可直接独立执行的明确任务（至少 20 个字符），不能只写“调研一下”或“处理剩余部分”。',
    '- deliverables 是非空字符串数组；每条至少 8 个字符，说清交付物的位置、格式和最低内容要求，禁止“尽可能完善”“等等”“视情况”等空话。',
    '- acceptance_criteria 是非空字符串数组；每条至少 12 个字符，写成可核对、可运行或可观察的通过条件，不能只有“质量好”“更完整”。',
    '- coverage 是非空字符串数组，逐条说明这些子任务分别覆盖原始任务的哪些要求。',
    '- 不要交给执行者重复规划或只交提纲；每个子任务必须能直接产出可复核的成果。',
    '- 验收标准只覆盖原始任务真正要求的结果，通常每个子任务 1–4 条，每条聚焦一个可验证结果；不要把多个无关检查塞进一条。',
    `- ${SCOPE_BOUNDARY} 除非原始任务明确要求，否则不要把逐文件检查、全仓哈希或大规模审计写进子任务。`,
    '',
    '只输出一个 JSON 对象，不要代码围栏、不要额外解释。结构必须为：',
    '{',
    '  "coverage": ["说明这些子任务如何覆盖原始目标"],',
    '  "subtasks": [',
    '    {',
    '      "title": "简短但明确的子任务名",',
    '      "instruction": "完整的可执行说明",',
    '      "deliverables": ["D1 的交付要求（位置、格式、内容）"],',
    '      "acceptance_criteria": ["C1 的可验证通过条件"]',
    '    }',
    '  ]',
    '}',
    '',
    PRECISION_REQUIREMENT,
    SCOPE_BOUNDARY,
  ].join('\n')
}

/**
 * @param {{ task: string, context?: string, minSubtasks: number, maxSubtasks: number, gaps: string[], attempt: number, maxAttempts: number }} input
 */
export function buildPlanReworkPrompt(input) {
  return [
    `这是任务规划的第 ${input.attempt}/${input.maxAttempts} 次尝试（同一规划子代理继续返工）。上一次规划没有通过格式或完整性校验。`,
    '',
    taskBlock(input.task, input.context),
    '',
    `仍需给出 ${input.minSubtasks}–${input.maxSubtasks} 个按执行顺序排列的子任务，并覆盖原始任务全部目标。`,
    '',
    '上次规划的具体缺口如下，请逐条修正：',
    ...input.gaps.map((gap, index) => `${index + 1}. ${gap}`),
    '',
    '不要只解释问题；请直接重新提交完整 JSON。保留合格的子任务，修正缺口，不要降低原始目标的范围。',
    '结构：{"coverage":["..."],"subtasks":[{"title":"...","instruction":"...","deliverables":["..."],"acceptance_criteria":["..."]}]}。',
    '只输出这个 JSON 对象，不要代码围栏或额外文本。',
    '',
    PRECISION_REQUIREMENT,
    SCOPE_BOUNDARY,
  ].join('\n')
}

/**
 * @param {{ task: string, context?: string, subtask: any, index: number, total: number }} input
 */
export function buildExecutorPrompt(input) {
  return [
    `你是负责第 ${input.index + 1}/${input.total} 个子任务（${input.subtask.id}）的执行子代理。请实际完成子任务，不要只复述计划、给建议或交提纲；不能完成时如实报告，绝不能伪造证据。`,
    '',
    taskBlock(input.task, input.context),
    '',
    `你的子任务 ${input.subtask.id}：${input.subtask.title}`,
    input.subtask.instruction,
    '',
    contractBlock(input.subtask),
    '',
    `精度要求：${PRECISION_REQUIREMENT} 必须逐项落实全部交付要求和验收标准，实际读取/修改相关文件并执行可行的验证命令；不要修改与子任务无关的文件。`,
    SCOPE_BOUNDARY,
    '',
    reportRules(),
    '',
    '你的最终文本就是交付报告；不要调用 send_message 向父代理汇报，也不要等待额外对话。',
  ].join('\n')
}

/**
 * @param {{ task: string, context?: string, subtask: any, index: number, total: number, gaps: string[], attempt: number, maxAttempts: number }} input
 */
export function buildExecutorReworkPrompt(input) {
  return [
    `这是同一个子任务 ${input.subtask.id} 的第 ${input.attempt}/${input.maxAttempts} 次执行（返工；同一执行子代理继续，不得换人）。`,
    '原始任务目标、交付要求和验收标准都没有改变；上一轮已通过的部分可以保留，但必须逐条补齐下面的缺口，并重新提交完整报告。',
    '',
    taskBlock(input.task, input.context),
    '',
    `你的子任务 ${input.subtask.id}：${input.subtask.title}`,
    input.subtask.instruction,
    '',
    contractBlock(input.subtask),
    '',
    '上一轮未通过质检，缺失点如下（必须逐条解决，不能只回复“已修复”）：',
    ...input.gaps.map((gap, index) => `${index + 1}. ${gap}`),
    '',
    `精度要求：${PRECISION_REQUIREMENT} 请实际补齐、修正并重新验证上述缺口；不得编造证据，不得降低范围。`,
    '返工只针对缺失点和原有交付要求/验收标准，不要扩大范围，也不要额外增加未被要求的检查或交付物。',
    SCOPE_BOUNDARY,
    '',
    reportRules(),
    '',
    '你的最终文本就是新的完整交付报告；不要调用 send_message 向父代理汇报，也不要等待额外对话。',
  ].join('\n')
}

/**
 * @param {{ task: string, context?: string, subtask: any, index: number, total: number, report: unknown }} input
 */
export function buildReviewerPrompt(input) {
  return [
    `你是独立复核子代理，只负责检查第 ${input.index + 1}/${input.total} 个子任务（${input.subtask.id}）；不要替执行者修改交付物。`,
    '执行者是另一个子代理；下面的执行者报告只是待核实的声明，不是事实。你必须实际读取交付物、检查内容并运行可行的验证，不得只凭报告措辞判通过。无法核实时必须判为未通过并写明具体缺口。',
    '',
    taskBlock(input.task, input.context),
    '',
    `被复核的子任务 ${input.subtask.id}：${input.subtask.title}`,
    input.subtask.instruction,
    '',
    contractBlock(input.subtask),
    '',
    '执行者提交的交付报告（尚未被采信）：',
    JSON.stringify(input.report, null, 2),
    '',
    '复核要求：',
    '- deliverables：每个 D 编号给出 exists（实际存在才为 true）与可核对 evidence。',
    '- criteria：每个 C 编号给出 passed（实际满足才为 true）、evidence 与 verification。',
    '- verdict 只有在所有交付物存在、所有验收标准通过且无缺口时才能是 "pass"；否则为 "fail"。',
    '- 判 fail 时，gaps 必须逐条写清：对应的 D/C 编号、缺什么、为什么未通过、要如何补齐以及怎样验证。禁止“再精细一点”“还可以更完整”等笼统表述。',
    '- 复核范围以本子任务的交付要求和验收标准为限；不得因为执行者没有做未被要求的全仓扫描、逐文件哈希、逐字节比对或无关文件清单而判失败，也不得在 gaps 中要求这些额外工作。',
    `- ${SCOPE_BOUNDARY}`,
    '- 不要调用 send_message，不要修改文件；你的最终文本就是复核 JSON，只输出一个对象。',
    '',
    `精度要求：${PRECISION_REQUIREMENT}`,
    '',
    '复核 JSON 的结构示例：',
    REVIEW_REPORT_EXAMPLE,
  ].join('\n')
}

/**
 * @param {{ subtask: any, gaps: string[] }} input
 */
export function buildReviewerRepairPrompt(input) {
  return [
    `你的独立复核结果（子任务 ${input.subtask.id}）没有通过格式校验，所以还不能作为质检结论。请只修正复核 JSON 自身，不要改变已核实的事实，也不要转去修改交付物。`,
    '',
    contractBlock(input.subtask),
    '',
    '格式校验发现以下问题，必须逐条修正：',
    ...input.gaps.map((gap, index) => `${index + 1}. ${gap}`),
    '',
    '请重新实际核对，并重新提交完整复核 JSON：必须逐一覆盖全部 D/C 编号；verdict 为 pass 时全部 exists/passed 为 true 且 gaps 为 []；verdict 为 fail 时给出具体、可执行的 gaps。',
    SCOPE_BOUNDARY,
    '只输出这个 JSON 对象，不要代码围栏或额外解释：',
    REVIEW_REPORT_EXAMPLE,
    '',
    `精度要求：${PRECISION_REQUIREMENT}`,
  ].join('\n')
}
