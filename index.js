/**
 * Fine-grained delegation for DeepSeek Harness.
 *
 * A broad task is split by a planner subagent (or by caller-provided subtasks),
 * each executor gets a precision-demanding prompt with numbered deliverables
 * and acceptance criteria, and every delivery passes a deterministic contract
 * gate plus an independent reviewer. Concrete gaps go back to the SAME
 * continuable child for a bounded number of rework attempts. The final summary
 * preserves the original task, removes exact duplicates, and marks any unmet
 * subtask instead of presenting it as complete.
 */

import { renderAggregate } from './lib/aggregate.js'
import { resolveConfig } from './lib/config.js'
import { registerGuiApi } from './lib/gui-api.js'
import { orchestrate } from './lib/orchestrator.js'
import { ProjectSwitchStore, projectPathForAgent } from './lib/project-switch.js'

export const name = 'fine-grained-delegation'
export const inject = ['tools', 'subagents']

const TOOL_DESCRIPTION = '把一个宽泛任务拆成精细子任务并逐个委派给可继续的子代理。'
  + '仅在当前工作目录对应的「精细委派」GUI 开关打开时可用。'
  + '未提供 subtasks 时先用规划子代理拆解；每个执行子任务会收到包含「请做到十分精细、完整、逐项落实，不要偷懒简化」、'
  + '编号交付要求（D1…）与验收标准（C1…）的完整提示词。执行子代理必须提交结构化 JSON 交付报告；'
  + '先做确定性覆盖检查，再由独立复核子代理实际检查交付物和逐项证据。'
  + '未通过时把具体缺失点发回同一执行子代理返工，达到 maxAttempts 后停止并如实标记 complete=false。'
  + '子任务按顺序执行；最终汇总保留原始任务目标、按规范化文本去重，并列出未解决缺口。'
  + '需要 continuable 的进程内 provider（默认 spawn）。'

const PROJECT_DISABLED_MESSAGE = '精细委派在当前项目已关闭（fine-grained delegation is off for this project）。'
  + '请让用户在输入框左侧打开「精细委派」开关后重试；不要反复调用本工具。'

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task: {
      type: 'string',
      description: '原始任务目标。插件在提示词和汇总中按原文保留，不改写范围。',
    },
    context: {
      type: 'string',
      description: '可选的补充约束或背景，会同时提供给规划、执行和复核子代理。',
    },
    subtasks: {
      type: 'array',
      description: '可选：调用方已经拆好的子任务；提供后跳过规划子代理。每项都要有 title、instruction、deliverables、acceptance_criteria。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: {
            type: 'string',
            description: '简短但明确的子任务标题，与同级标题不重复。',
          },
          instruction: {
            type: 'string',
            description: '完整、可直接独立执行的说明（至少 20 个字符）。',
          },
          deliverables: {
            type: 'array',
            description: '非空交付要求字符串数组；每条写清位置、格式和最低内容要求。',
            items: { type: 'string' },
          },
          acceptance_criteria: {
            type: 'array',
            description: '非空验收标准字符串数组；每条是可运行或可核实的通过条件。',
            items: { type: 'string' },
          },
        },
        required: ['title', 'instruction', 'deliverables', 'acceptance_criteria'],
      },
    },
    max_subtasks: {
      type: 'integer',
      description: '可选的本次子任务数量上限，1 到插件 maxSubtasks；不传使用插件 maxSubtasks。',
    },
  },
  required: ['task'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    task: { type: 'string' },
    context: { type: 'string' },
    plan_source: { type: 'string' },
    plan_attempts: { type: 'integer' },
    plan_rework_triggered: { type: 'boolean' },
    plan_history: { type: 'array', items: { type: 'object', additionalProperties: true } },
    plan_coverage: { type: 'array', items: { type: 'string' } },
    complete: { type: 'boolean' },
    total_subtasks: { type: 'integer' },
    completed_subtasks: { type: 'integer' },
    unmet_subtasks: { type: 'integer' },
    attempts_per_subtask: { type: 'integer' },
    rework_triggered: { type: 'boolean' },
    subtasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
    merged: { type: 'object', additionalProperties: true },
    unresolved: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
  required: [
    'task',
    'context',
    'plan_source',
    'plan_attempts',
    'plan_rework_triggered',
    'plan_history',
    'plan_coverage',
    'complete',
    'total_subtasks',
    'completed_subtasks',
    'unmet_subtasks',
    'attempts_per_subtask',
    'rework_triggered',
    'subtasks',
    'merged',
    'unresolved',
  ],
}

/**
 * @param {any} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const warn = message => {
    try {
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(message)
      else console.warn(message)
    } catch {
      // Logging must not break tool registration or the toggle.
    }
  }

  const switches = new ProjectSwitchStore({
    defaultEnabled: config.defaultEnabled,
    logger: ctx.logger,
  })
  /** @type {Map<any, () => void>} live Agent -> restriction disposer */
  const masks = new Map()

  function enabledForAgent(agent) {
    const directory = projectPathForAgent(ctx, agent)
    return directory === null ? config.defaultEnabled : switches.isEnabled(directory)
  }

  function removeMask(agent) {
    const dispose = masks.get(agent)
    if (dispose === undefined) return
    masks.delete(agent)
    try {
      dispose()
    } catch (error) {
      warn(`fine-grained-delegation: could not lift project tool mask: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function syncAgentMask(agent) {
    if (!agent || typeof agent !== 'object') return
    if (enabledForAgent(agent)) {
      removeMask(agent)
      return
    }
    if (masks.has(agent)) return
    if (typeof agent.ctx?.tools?.restrict !== 'function') return
    try {
      const dispose = agent.ctx.tools.restrict({ deny: [config.toolName] })
      masks.set(agent, typeof dispose === 'function' ? dispose : () => dispose?.dispose?.())
    } catch (error) {
      warn(`fine-grained-delegation: could not hide tool for a disabled project: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function syncAllAgentMasks() {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (agents === undefined || typeof agents.list !== 'function') return
    for (const agent of agents.list()) syncAgentMask(agent)
  }

  // Per-agent masks hide the tool from the model when the current project's
  // switch is off. The guard additionally rejects an already-declared/stale
  // call (or one made during the toggle-off race).
  ctx.on('agent/created', ({ agent }) => { syncAgentMask(agent) }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => { removeMask(agent) }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'workspace-root/change') return
    const agent = typeof ctx.get === 'function' ? ctx.get('agents')?.get?.(session.id) : undefined
    if (agent !== undefined) syncAgentMask(agent)
  }, { global: true })
  ctx.effect(() => () => {
    for (const agent of [...masks.keys()]) removeMask(agent)
    masks.clear()
  }, 'fine-grained-delegation: project tool masks')
  ctx.effect(() => ctx.tools.guard(exec => {
    if (exec.name !== config.toolName) return undefined
    const agent = exec.agent
    if (agent === undefined || agent === null) return undefined
    return enabledForAgent(agent) ? undefined : PROJECT_DISABLED_MESSAGE
  }), 'fine-grained-delegation: disabled-project guard')

  // The Web carrier is optional (CLI/headless profiles have no webServer) and
  // may activate AFTER this plugin on a cold Desktop start. Treat it as an
  // optional injected dependency instead of reading ctx.get('webServer') once
  // at apply time — otherwise the switch route would stay unregistered until
  // the plugin is manually reloaded, leaving the composer button stuck on
  // "Retry (HTTP 404)".
  function registerSwitchRoutes(routeCtx, webServer) {
    if (webServer === undefined || typeof webServer.register !== 'function') return
    routeCtx.effect(
      () => registerGuiApi(routeCtx, {
        switches,
        onChanged: syncAllAgentMasks,
        logger: ctx.logger,
        webServer,
      }),
      'fine-grained-delegation: GUI project switch API',
    )
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], webCtx => {
      const webServer = webCtx.webServer
        ?? (typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined)
      registerSwitchRoutes(webCtx, webServer)
    })
  } else {
    registerSwitchRoutes(ctx, typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  }

  const tool = {
    name: config.toolName,
    host: 'independent',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderAggregate(value, config.maxOutputChars),
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined || exec.agent === null) {
        return orchestrate(ctx, config, args, exec)
      }
      if (!enabledForAgent(exec.agent)) throw new Error(PROJECT_DISABLED_MESSAGE)
      return orchestrate(ctx, config, args, exec)
    },
    presentCall(args) {
      if (args === null || typeof args !== 'object' || typeof args.task !== 'string') return undefined
      const task = args.task.replace(/\s+/gu, ' ').trim()
      const title = task.length > 72 ? `${task.slice(0, 71)}…` : task
      return {
        card: 'generic',
        title: `精细委派：${title}`,
      }
    },
  }

  ctx.tools.register(tool)
  syncAllAgentMasks()
}

export {
  DEFAULT_CONFIG,
  HARD_MAX_ATTEMPTS,
  HARD_MAX_OUTPUT_CHARS,
  HARD_MAX_SUBTASKS,
  HARD_MIN_OUTPUT_CHARS,
} from './lib/config.js'
