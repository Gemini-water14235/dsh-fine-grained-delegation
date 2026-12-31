# 调研结论与变更计划

日期：2026-12-17。依据是本机运行中的 DeepSeek Harness（Desktop，`0.3.0-rc.2`）及其安装内源码，而不是记忆中的 API。调研先于编码；计划经用户确认后才开始实施。

## 1. 工作区与运行环境

- 最初的工作区是已有插件 `@local/image-detail` 的目录，当时没有 Git 仓库。
- 为避免覆盖或污染已有插件，新插件放在独立子目录 `fine-grained-delegation/`，原插件的源码、README、配置和测试均不修改。
- 运行版本：host `Runtime.getVersion` 返回 `0.3.0-rc.2`。
- 实时 Inspect 确认 Host 存在 `subagents`、`subagentModelSelection` 服务；工具列表中已有 `subagent`、`subagent_fork`、`send_message`、`workflow`、`list_agents`、`wait_agent`。因此无需另造子代理能力。
- 当前 desktop profile 的 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 以 `link:` 链接本地 bundle；`@local/image-detail` 已安装。E2E 前可用 `plugin_manager` 把新 bundle 安装进同一 profile，无需手动改 profile 文件。

## 2. 插件入口与注册契约

依据 `dsh-agent-preset/skills/dsh-doc/references/host-plugin.md` 与 `plugin-development.md`：

- Host-only bundle 由 `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，通过 `insert` 插入插件行。
- 入口导出 `name`、可选 `inject`、`apply(ctx, config)`；无需 Client 模块，也无需新增依赖。
- 清单导出 `./locale/*.json` 与 `./icon`，提供 `locale/zh.json`、`locale/en.json`、`icon.svg`、README 和 docs；`files` 收录全部运行时与文档文件。
- 运行中版本是 `0.3.0-rc.2`，所以 `engines.dsh` 使用 `^0.3.0-rc.2`（含 prerelease 的 SemVer 范围，规则见 `dsh-version.md`）。

原工作区中已验证的插件写法（原插件的 `index.js` 第 355–410 行）：

- 用普通对象声明 `name`、`description`、`parameters`、`output: { schema, render }`、`execute`；
- 用 `ctx.tools.register(tool)` 注册，由 `ctx` 的 effect 作用域管理卸载；
- `output.render` 返回 `ContentBlock[]`，由 `execute` 返回符合 `output.schema` 的 JSON 值；
- 配置在插件入口用纯 JS 合并默认值并校验，不引入 schemastery 等新依赖。

`dsh-tools` 源码确认：`ToolDefinition` 要求 `output` 和 `execute`（`src/contracts.ts:56–70`）；`ToolRunContext` 提供 `exec.agent`、`exec.signal` 等调用身份（`src/contracts.ts:249–280, 350–357`）；`register` 的效果在调用作用域释放时清理（`src/index.ts:156–198`）。

## 3. 子代理与服务 API

### 3.1 采用的最小公开接口

| 用途 | API | 依据 |
|---|---|---|
| provider 存在/能力 | `ctx.subagents.getProvider(name)`，要求 `continuable === true` | `dsh-subagent/src/index.ts` 提供 provider registry；`spawn` 在 `dsh-subagent-spawn-in-process/src/index.ts:34–50` 声明 `continuable = true` |
| 委派深度 | `ctx.subagents.resolveMaxDepth()` | 与内置 `dsh-tool-subagent/src/index.ts:341` 相同的 Host 策略解析；实际启动仍由服务的 `assertSubagentMaxDepth` 再次校验 |
| 启动新子代理 | `ctx.subagents.startActivation({ provider, label, name, prompt, parent, signal, delivery, maxDepth })` | `dsh-subagent/src/index.ts:255–299`；返回含 `childId`、`name`、`result`、`dispose` 的 activation（`src/types.ts:37–74`） |
| 等待首要结果 | `await activation.result` | `src/types.ts:66–72`；`SubagentResult` 含 `output`、`stopReason`、`diagnostic`（`src/types.ts:229–259`） |
| 同一子代理返工 | `ctx.subagents.sendMessage(parent, childId, textBlocks, { signal })` | `dsh-subagent/src/index.ts:384–390`；只返回 `messageId`，目标须在调用者树中且可继续（`src/manager.ts:582–598`） |
| 等待返工结果 | 监听 `ctx.on('subagent/end', info => …)`，按 `info.id` 过滤 | 事件在 `src/index.ts:151–170` 声明；`src/manager.ts:1300–1318` 在清理后先发 end，再结算 `result`；`SubagentRunEndInfo` 含 `lastAssistantMessage`、`stopReason`（`src/types.ts:119–132`） |
| 取消 | 初次：`activation.dispose()`；返工：`ctx.subagents.interrupt(childId, { kind: 'ancestor', agent: parent })` | `dsh-subagent/src/index.ts:215–254, 408–410`；`types.ts` 的 `dispose` 契约 |

说明：

- 内置 `subagent` 工具只返回启动名称，不返回结果；`startActivation` 是文档明确说明给“需要等待结果的程序调用方”的接口（`dsh-tool-subagent/README.zh.md` 第 103 行附近，以及源码 `src/index.ts:350–357`）。本插件因此直接用服务，而不嵌套调用内置工具。
- `workflow` 工具虽然也扇出子代理，但其脚本只有 `agent()` 等 hooks，且每次调用不能把“同子代理返工”作为公共 API 表达；本插件不需要写脚本和隔离解释器，直接在 Host JS 中编排更小、更可控。
- 初始执行/复核使用 `delivery: "caller"`，不向主代理发初始完成通知；由本插件等待 `activation.result`。返工经 `sendMessage` 冷恢复时，现有管理器按 `parent` 投递结算通知；没有找到不修改核心、又能覆盖该 delivery 的公开接口，因此文档如实说明这一行为，最终以本工具汇总为准。
- 质量检查的“结构化报告”不采用 `outputSchema` 结构化工具：现有 `dsh-subagent/README.zh.md` 第 135 行说明该保护只属于一次 activation、后续冷恢复不带 schema，而返工会冷恢复。因此统一要求子代理在**最终文本**返回 JSON，首次与所有返工用同一校验器。

### 3.2 为什么还需要确定性校验

`subagent/end` 只报告停止原因与最后助手文本，服务不替本插件判断内容质量。插件的质量门因此由两层构成：

1. **确定性闸门**：JSON 可解析、`status=complete`、D/C 编号完整覆盖、证据/验证字段具体非空、无自报缺口；
2. **独立复核子代理**：新的子代理实际读取交付物并运行可行检查，返回 D/C 逐项 verdict；复核输出也经确定性校验，不把空泛或矛盾的结论当成通过。

执行不合格时，`validate*` 函数返回带字段/编号/缺口描述的具体列表，进入返工提示词并 `sendMessage` 给同一 `childId`。`maxAttempts` 包含首次，达上限停止并标 `unmet`；不把失败报告并入完成结果。

## 4. 设计与变更计划

### 4.1 路径与默认配置

- 新目录：`fine-grained-delegation/`
- 工具名：`delegate_fine_grained`；插件行：`fine-grained-delegation`。
- 默认配置：`provider: spawn`, `minSubtasks: 2`, `maxSubtasks: 5`, `maxAttempts: 3`, `maxOutputChars: 24000`。
- 参数：`task`（必填）、`context`（可选）、`subtasks`（可选，跳过规划器）、`max_subtasks`（可选）。

### 4.2 文件

| 文件 | 作用 |
|---|---|
| `package.json`、`cordis.patch.yml`、`index.js` | 包清单、bundle 插入行、`apply` 与工具 schema/render |
| `lib/config.js`、`lib/json.js` | 严格配置校验；JSON/内容块辅助 |
| `lib/quality.js`、`lib/prompts.js` | 计划/交付/复核契约与具体缺口；规划、执行、返工、复核提示词 |
| `lib/subagents.js`、`lib/orchestrator.js` | 子代理服务适配与完整编排 |
| `lib/aggregate.js` | 通过项去重聚合、未达标保留、模型可见渲染与截断 |
| `locale/*.json`、`icon.svg`、`README.md`、`docs/*` | 插件显示、启用、触发、参数、限制与验证记录 |
| `test/*.test.mjs`、`test/fixtures.mjs`、`scripts/*.mjs` | 零依赖单元/假服务集成测试与检查入口 |

### 4.3 流程

1. 校验参数；无 `subtasks` 时启动规划子代理。规划 JSON 要求 `coverage` + 有序 `subtasks`，每项含 `title/instruction/deliverables/acceptance_criteria`。不合格缺口经 `sendMessage` 发回同一规划子代理，同样受 `maxAttempts` 限制。
2. 对每个子任务按顺序执行：
   - 构造提示词，包含原始任务、补充约束、D/C 编号要求、强制 JSON 报告契约和「请做到十分精细、完整、逐项落实，不要偷懒简化」；
   - `startActivation`（`delivery: caller`），最多等待其自然结算；
   - 确定性交付报告校验；不通过则返工；
   - 通过后启动独立复核子代理（`delivery: caller`），复核实际交付物；复核格式最多修复 2 次（复用同一复核子代理）；复核判定失败则要把缺口返工给同一执行子代理。
3. 返工 `sendMessage` 之前注册 `subagent/end` 等待器（过滤 `id`）；不通过则继续，达到上限停止并把 `unmet`、最终缺口、`complete:false` 写入汇总。`rework_triggered` 与每个子任务的 `history` 明示是否触发过返工。
4. 通过项按规范化精确文本去重（`outcomes`、`findings`、`deliverables`、复核 `criteria` 证据，保留来源编号）；未通过项的缺口进入 `unresolved`，不混入通过结果。
5. 渲染文本把原始目标、未达标子任务置于前部；`maxOutputChars` 截断时明确标记。完整结构化值在 canonical tool result 中。

### 4.4 边界与失败策略

- 没有 `subagents` 服务、provider 未注册或 `continuable !== true`：启动任何工作前报错。
- `startActivation` 或 `sendMessage` 失败：抓住错误并给出缺口，不重试到超限；不伪造完成。
- 取消：初次用 `activation.dispose()`，返工期间用 `interrupt`；等待清理收敛后抛出中止错误。
- 复核无法给出有效结论（格式修复 2 次仍失败）：标 `unmet`，不再盲目重跑执行子代理。
- 子任务默认顺序执行；无并行、无持久后台任务、无内置总 token 预算。
- 去重只是规范化精确匹配，不做语义合并。

## 5. 验证计划

1. `npm test` 与 `npm run check`（新目录，无新依赖）：配置、JSON 提取、三层契约校验、提示词、去重/截断，以及假 `ctx.subagents` 的集成流程：
   - 初次报告不合格 → 同一 childId `sendMessage` → 通过；
   - 独立复核失败 → 具体缺口发回同一执行者 → 通过；
   - 持续失败 → 达上限后无更多调用，`complete:false` 且缺口保留；
   - 规划器重试、规划耗尽、复核格式无效、provider 能力不符、前置校验失败、取消清理。
2. 通过 `plugin_manager` 将新 bundle 安装到当前 desktop profile，确认 `application: applied`、插件行与工具实际可见。
3. 用一条真正宽泛的任务做真实 E2E：调用 `delegate_fine_grained`，记录规划子任务、执行提示词样例、交付报告、确定性检查/复核结果、是否触发返工与最终汇总。若首轮自然通过，仍如实说明，并由受控集成测试覆盖返工路径。
4. 记录到 `docs/VALIDATION.md`，核对原 `image-detail` 文件未被改动。

## 6. 真实 E2E 后的范围修订

第一次真实宽泛任务跑通了规划、两层质量门、同一子代理返工与最终汇总，也实际触发了规划、执行子任务两轮返工。但运行暴露出一个过度执行问题：子代理把「精细、逐项」理解成穷举式审计，产出 1,150 行、85 项的验收清单并做了全量文件哈希；这不是用户要的「逐项检查」，耗时也失控。

因此在不削弱「精确、完整、有证据、有返工上限」的前提下，追加以下修订：

- 新增共享 `SCOPE_BOUNDARY` 并写入规划、执行、返工、复核提示词：只核对与本子任务交付要求和验收标准直接相关的交付物与样本；不追加全仓扫描、逐文件哈希、逐字节比对、无关文件清单、额外交付物或超长验收清单。
- 规划提示词要求验收标准聚焦原始任务真正要求的结果（通常每子任务 1–4 条），不要把多个无关检查塞进一条。
- 复核提示词明确禁止把「未做未被要求的额外检查」判为失败，也不得在缺口里向执行者加码。
- `validateReviewReportData` 对复核缺口做确定性范围守卫：若缺口要求「全仓 / 所有文件 / 逐文件 / 逐字节 / 全量哈希」等，而子任务自身的交付要求与验收标准并没有这些字样，就把该复核判为无效格式并要求复核子代理修正；若原任务明确要求这些检查则允许。
- 执行报告要求 summary 简洁、findings 按需，不堆叠无关统计。
- 单元测试新增对这些提示词边界的断言；端到端记录保留修订前后的区分。

## 7. 后续追加：按项目 GUI 开关

用户追加要求：「加一个 GUI 界面上的开关，毕竟不是每个项目都需要精细的实现」。实现范围为每个工作目录一个持久化布尔开关，而不是改动全局插件启用状态：

- `conversation.input.left` Client slot 注册 `client.js` 的紧凑开关（`role="switch"`，`aria-checked`）；文本走 `locale`，样式只用 `--dsw-alias-*` token。模板和座位依据来自安装内 `dsh-doc` 的 `ui-plugin.md`、decoration 模板以及实时 `Slots.listSubTree`。
- Host 通过 `ctx.webServer.register({ kind: 'prefix', path: '/fine-grained-delegation/api', handler })` 暴露 GET state / POST toggle；状态写 `$DSH_HOME/fine-grained-delegation/state.json`，按当前会话的工作目录归一化。HTTP handler 校验 `x-fine-grained-delegation: toggle` 头，沿用 WebServer 默认认证（必需 peer）。
- `config.defaultEnabled` 默认 `false`；在关闭的项目中，`agent/created` 时对 `agent.ctx` 使用 `ctx.tools.restrict({ deny: [toolName] })` 隐藏工具，并用 `ctx.tools.guard` 与 tool execute 前置判断防竞态；切换开关后同步所有在线 Agent 的 mask。Agent 释放或插件卸载时清理。
- 新增 `lib/project-switch.js`、`lib/gui-api.js`、`client.js` 与 `test/project-switch.test.mjs`；`package.json` 增加 `dsh.client` 与 `./client` 导出，`cordis.patch.yml`/README/配置表同步。原 `image-detail` 文件不受影响。
- 真实界面验证之后又做了一次独立只读 UI/UX 审查，并修复了加载/切会话的状态误示、保存失败「重试」没有重发 POST、原生 disabled 丢焦点、旧 GET 覆盖 toggle、窄屏标签被隐藏等问题；见 VALIDATION 第 6 节。
- 冷启动 bug 修复：`apply()` 里一次性 `ctx.get('webServer')` 在 Desktop 重启后可能拿到 `undefined`，导致开关 API 的 404 一直持续。改用 `ctx.inject(['webServer'], webCtx => …)` 在可选服务出现时注册，并增加冷启动顺序回归测试；见 VALIDATION 第 7 节。
