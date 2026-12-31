/**
 * Shared, contract-shaped fixtures. They deliberately meet every minimum
 * length/content rule so individual tests can mutate exactly one thing.
 */

export const TASK = '为示例项目编写一份完整、可照做的发布检查手册，逐项说明发布前必须执行的检查、命令和预期结果。'

export const SUBTASK_A = {
  title: '整理发布前检查项',
  instruction: '逐项阅读 docs/release.md 与 scripts/release.mjs，整理发布前必须执行的检查步骤，记录精确命令、预期结果和出处；不要修改源文件。',
  deliverables: [
    '在 out/checklist.md 生成发布前检查表，逐项包含命令、预期结果和出处（至少 5 项）。',
  ],
  acceptance_criteria: [
    'out/checklist.md 中每个发布检查项都包含可直接执行的命令和明确的预期结果。',
  ],
}

export const SUBTASK_B = {
  title: '验证检查表可执行性',
  instruction: '按 out/checklist.md 中的每个检查项在临时目录执行可行验证，记录实际退出码与输出差异，并形成核对结论。',
  deliverables: [
    '在 out/verification.md 记录每条检查项的实际验证结果、退出码与差异。',
  ],
  acceptance_criteria: [
    'out/verification.md 对检查表中的每一项都给出实际验证记录且没有未解释的失败。',
  ],
}

export function validPlan() {
  return {
    coverage: [
      '第一个子任务覆盖从源码与文档中提取发布检查项；第二个子任务覆盖逐项实际验证并记录结果。',
    ],
    subtasks: [SUBTASK_A, SUBTASK_B],
  }
}

export function deliveryReportFor(subtask) {
  return {
    status: 'complete',
    summary: '已实际完成本子任务并逐项核对，交付物和验收证据均已列明在最终报告中。',
    deliverables: subtask.deliverables.map((requirement, index) => ({
      id: `D${index + 1}`,
      location: `out/deliverable-${index + 1}.md`,
      evidence: `已实际生成并读取交付物，当前内容覆盖要求：${requirement}`,
    })),
    criteria: subtask.acceptance_criteria.map((requirement, index) => ({
      id: `C${index + 1}`,
      passed: true,
      evidence: `逐项核对后确认实际结果满足验收标准：${requirement}`,
      verification: `实际运行 node scripts/verify.mjs --case ${index + 1}，退出码为 0 并核对了输出。`,
    })),
    findings: ['已完成全部交付物并逐项实际验证，没有未解决缺口。'],
    gaps: [],
  }
}

export function reviewReportFor(subtask, options = {}) {
  const fail = options.fail === true
  return {
    verdict: fail ? 'fail' : 'pass',
    deliverables: subtask.deliverables.map((requirement, index) => ({
      id: `D${index + 1}`,
      exists: true,
      evidence: `已实际打开并检查交付物，看到的内容与要求相符：${requirement}`,
    })),
    criteria: subtask.acceptance_criteria.map((requirement, index) => ({
      id: `C${index + 1}`,
      passed: fail ? index !== 0 : true,
      evidence: fail && index === 0
        ? `未通过：没有实际执行验证命令，无法核对「${requirement}」的证据。`
        : `已实际读取交付物并逐项核对，确认满足验收标准：${requirement}`,
      verification: fail && index === 0
        ? '只阅读了执行者报告；未运行其声称的验证命令，无法确认结果。'
        : '实际读取 out/checklist.md，并运行 node scripts/verify.mjs 核对退出码与输出。',
    })),
    gaps: fail
      ? [options.gap ?? '验收标准 C1 未通过：未实际执行验证命令，缺少可核对的输出证据，请实际运行并提交结果。']
      : [],
  }
}
