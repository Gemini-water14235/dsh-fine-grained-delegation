# 精细委派与返工质检（fine-grained-delegation）

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

一个给 DeepSeek Harness（dsh）的 Host 插件：把一个宽泛任务拆成明确的子任务，为每个子任务构造带具体交付要求和验收标准的提示词，要求子代理「请做到十分精细、完整、逐项落实，不要偷懒简化」，再检查交付结果；未通过时把**具体缺失点**发回**同一个子代理**返工，达到次数上限后如实标注未达标部分，最后去重汇总给主代理。

这里的「精细」指**按交付要求和验收标准逐项落实、逐项核验**，不是把任务扩写成逐文件、逐字节、全仓哈希或超长清单。提示词和复核规则明确把检查范围限制在原任务真正要求的交付物与相关证据上。

- 插件包名：`@local/fine-grained-delegation`
- bundle / 插件行 id：`fine-grained-delegation`
- 主模型调用的工具：`delegate_fine_grained`（可在配置中改 `toolName`）
- 版本：`0.1.0`；`engines.dsh` 为 `^0.3.0-rc.2`（与实测运行版本一致）
- 不修改 DSH 核心、不替换内置 `subagent` / `workflow` / `send_message`，不新增任何 npm 依赖

## 启用方式

仓库地址：<https://github.com/Gemini-water14235/dsh-fine-grained-delegation>。克隆后本目录就是一个本地目录 bundle：

```powershell
git clone https://github.com/Gemini-water14235/dsh-fine-grained-delegation.git
```

1. 在 dsh 的 **Plugins → Add plugin** 选择克隆或下载后的本目录。
2. 或者用 `plugin_manager` 的 `install_bundle`，把本目录作为 `target`。
3. 安装后 profile 会以 `link:` 引用本目录，并添加 bundle；`cordis.patch.yml` 插入 id 为 `fine-grained-delegation` 的 Host 插件行。
4. 工具在下一个可组装的模型步骤生效。可在工具列表里确认 `delegate_fine_grained` 出现，或查看插件行是否 `active`。

依赖的 Host 服务是 `tools` 与 `subagents`。当前安装默认的 `spawn` 提供方满足「可继续」要求。若只有一次性外部提供方（如 ACP），调用会明确报错，不会假装能返工。

停用方式：在 Plugins 页面关闭这个插件，或把 profile 中对应插件行设为禁用。停用后不注册工具、不监听事件。

### 输入框左侧的「精细委派」开关

安装并加载新版后，对话输入框左侧控件行（权限控件的右边）会出现一个小开关：**精细委派 · 开/关**。

- **按项目生效**：状态按当前会话的工作目录（`workingDirectory.get(session)`，没有时回退到会话 header 的 `cwd`）保存。同一工作目录的多个会话共享同一个值；切换会话或工作目录时，开关读取对应目录的状态。
- **默认关闭**：`defaultEnabled` 默认为 `false`。未开启时 `delegate_fine_grained` 不会出现在模型工具列表里，另外还有一个守卫拒绝已经声明但开关刚被关掉的竞态调用；开启后模型在下一步才看到该工具。不是每个项目都要背这组重提示词。
- **持久化**：状态写入 `$DSH_HOME/fine-grained-delegation/state.json`（`DSH_HOME` 未设置时回落 `~/.dsh`），只保存各工作目录的 `enabled`、`updatedAt` 和路径，不包含对话内容。写入先落临时文件再重命名，写失败时界面显示「重试」，不谎报开启。
- **刷新**：切换后 Host 立即更新工具可见性；当前窗口切换会话、重新聚焦或页面重新可见时会重新读取状态。没有跨窗口推送。
- **默认开启**：如果希望所有还没设置过的项目默认开启，把 `defaultEnabled` 设为 `true`；已明确关掉的项目保持关闭。
- **没有 Web GUI 的 profile**（如纯 CLI / headless）不会注册 HTTP 开关路由，此时直接用 `defaultEnabled` 决定默认状态。

实现：`client.js` 通过 `conversation.input.left` 座位渲染开关，调用 `GET /fine-grained-delegation/api/state?sessionId=…` 与 `POST /fine-grained-delegation/api/toggle`；Host 的 `lib/gui-api.js` 只暴露该项目的布尔开关状态，沿用 `webServer` 的正常鉴权，并校验 `x-fine-grained-delegation: toggle` 同源头。开关文本通过 Client `locale` 服务，样式只用 `--dsw-alias-*` 主题 token。

Host 用可选服务注入 `ctx.inject(['webServer'], …)` 在 Web 服务可用时注册开关路由，而不是在 `apply()` 里只检查一次。这样首次冷启动时即使 `webServer` 晚于本插件激活，路由也会补上；按钮不会常驻「重试」。没有 `webServer` 的 CLI/headless profile 不受影响。

## 主代理如何触发

先把当前项目的 GUI 开关打开；主代理在认为任务较宽、需要拆解并逐项落实时，调用工具：

```json
{
  "task": "为本项目编写一份完整、可照做的发布检查手册，并逐项验证其中的命令",
  "context": "只允许修改 docs/ 下的文件；所有事实都要引用源码或文档位置。",
  "max_subtasks": 3
}
```

插件会：

1. 启动一个规划子代理把任务拆成 2–3 个明确子任务（如果给了 `subtasks`，则直接使用调用方的计划）；
2. 逐个启动执行子代理，并为每个子任务构造提示词；
3. 对执行子代理的最终答复做两层质量检查；
4. 不通过时把缺失点发回同一执行子代理，次数用尽后停止；
5. 返回保留原始任务目标的去重汇总。

### 工具参数

| 参数 | 必填 | 说明 |
|---|---:|---|
| `task` | 是 | 原始任务目标；提示词和汇总都按原文保留，不改写范围。最多 12000 字符。 |
| `context` | 否 | 补充约束或背景，同时提供给规划、执行和复核。最多 8000 字符。 |
| `subtasks` | 否 | 已由调用方拆好的子任务数组；提供后跳过规划子代理。每项包含 `title`、`instruction`、`deliverables`、`acceptance_criteria`。 |
| `max_subtasks` | 否 | 本次子任务数量上限，1–配置的 `maxSubtasks`。用于限制规划子代理；也限制自定义 `subtasks` 数量。不传使用配置值。 |

自定义 `subtasks` 的每一项：

- `title`：标题至少 4 个字符，同批不重复；
- `instruction`：至少 20 个字符，可直接独立执行；
- `deliverables`：非空字符串数组，每条至少 8 个字符，写清位置、格式、最低内容要求；
- `acceptance_criteria`：非空字符串数组，每条至少 12 个字符，写清可运行或可核实的通过条件。

约束会在调用前检查；无效计划不会启动任何子代理。

## 一个子任务实际收到的提示词

每个执行提示词都包含原始任务、补充约束、本子任务的交付要求（编号 D1…）、验收标准（编号 C1…）、强制 JSON 报告格式，以及这句话：

> 请做到十分精细、完整、逐项落实，不要偷懒简化。

示意（实际提示词还包含完整任务原文、验收标准与报告 JSON 要求）：

```text
你是负责第 1/2 个子任务（S1）的执行子代理。请实际完成子任务，不要只复述计划、给建议或交提纲；不能完成时如实报告，绝不能伪造证据。

原始任务目标（原文，不得改写、不得缩小范围）：
<<<
……
>>>

你的子任务 S1：整理发布前检查项
……

交付要求（逐项完成，并在报告中使用这些 D 编号）：
- D1: 在 out/checklist.md 生成发布前检查表，逐项包含命令、预期结果和出处（至少 5 项）。

验收标准（逐项实际核实或运行检查，并在报告中使用这些 C 编号）：
- C1: out/checklist.md 中每个发布检查项都包含可直接执行的命令和明确的预期结果。

精度要求：请做到十分精细、完整、逐项落实，不要偷懒简化。……

最终答复格式（强制）：只输出一个 JSON 对象……
```

执行子代理必须返回：

```json
{
  "status": "complete",
  "summary": "……",
  "deliverables": [
    { "id": "D1", "location": "文件位置或答复锚点", "evidence": "可核对的事实" }
  ],
  "criteria": [
    { "id": "C1", "passed": true, "evidence": "实际结果", "verification": "执行的检查" }
  ],
  "findings": ["可独立引用、尽量不重复的结果"],
  "gaps": []
}
```

## 质量检查与返工

### 范围边界：逐项核实 ≠ 逐文件逐字节审计

规划、执行、返工和独立复核提示词都带有同一段范围约束：

- 只核对与本子任务交付要求和验收标准直接相关的交付物与样本；
- 不追加原始任务未要求的全仓扫描、逐文件哈希、逐字节比对、无关文件清单、额外交付物或超长验收清单；
- 复核结论不能因为「没有做未被要求的额外检查」而判失败，也不能在缺口里要求执行者去加码；
- 证据要具体但简洁，够证明对应验收标准通过即可。

除提示词约束外，复核结果的确定性校验也会拒绝「未做全仓/逐文件/逐字节检查」这类加码缺口（当原交付要求和验收标准并未要求它时）；如果原任务明确要求全量哈希或逐文件审计，对应字样出现在原要求里，则不会被误拦。

例如：验收标准是「README 的默认值必须与配置实现一致」，就核对对应字段和来源行；不需要为此计算仓库每个文件的哈希或逐字节比对所有文档。若用户**明确**要求逐文件清单或全量审计，那它才是交付要求的一部分。

### 第一层：确定性检查

在调用独立复核之前，插件先检查报告的格式与覆盖：

- 最终答复中能解析出完整 JSON 对象；
- `status` 为 `complete`，`summary`、`findings` 非空且具体；
- `deliverables` 恰好覆盖本子任务的每个 D 编号，`location`、`evidence` 非空且达到最小长度；
- `criteria` 恰好覆盖每个 C 编号，`passed` 为 `true`，`evidence`、`verification` 非空且达到最小长度；
- `gaps` 为空，且没有自报未解决缺口。

不足会生成带编号和字段名的具体缺口，例如「缺少交付物 D1 的报告项」「验收标准 C1 的 verification 为空或过短」。**不会**只返回「再精细一点」。

### 第二层：独立复核

确定性检查通过后，插件启动另一个**全新**的复核子代理（默认 `spawn`，不继承执行上下文）。它必须实际读取交付物、运行可行检查，并返回结构化结论：

```json
{
  "verdict": "pass",
  "deliverables": [
    { "id": "D1", "exists": true, "evidence": "实际读到的内容" }
  ],
  "criteria": [
    { "id": "C1", "passed": true, "evidence": "逐项核对的事实", "verification": "实际运行的验证" }
  ],
  "gaps": []
}
```

复核结果也要通过确定性校验：D/C 编号必须全部覆盖，`verdict` 不能与逐项结论矛盾，`gaps` 不能只有空泛措辞。复核结论无效时，最多同一复核子代理修复格式 2 次；仍无效就把子任务标为未达标（质检失败），**不会**盲目再让执行者重跑。

### 返工与上限

- 执行子代理首次不通过后，插件用 `ctx.subagents.sendMessage` 把具体缺口发回**该子任务的同一个 `childId`**；不新建执行子代理。同一个子代理保留自己已完成的工作和上下文来补齐。
- 返工提示词仍带原始任务、全部 D/C 要求、缺失点清单和「请做到十分精细…」要求。
- `maxAttempts` 是每个执行子任务的**总尝试次数（含首次）**，默认 3；可用配置设为 1–5。规划子代理也使用同一个上限。
- 达到上限后立即停止：不再发送消息，不再启动复核；结果标为 `status: "unmet"`，顶层 `complete: false`，列出最后仍存在的具体缺口，未达标报告不算完成。
- 取消（`exec.signal` 中止）时会调用 `activation.dispose()` 或 `ctx.subagents.interrupt(...)` 停止子代理，并在清理收敛后以中止错误结束，不生成假的完成汇总。

### 两个回报路径说明

首次执行和首次复核使用 `delivery: "caller"`，不会向主代理塞入初始完成通知，而是由插件直接等待并检查。

现有 DSH 的 `sendMessage` 冷恢复新的一次 activation 时，运行时按 `parent` 投递该次运行的结算通知。因此**发生返工后**，主代理可能额外收到该子代理的完成消息；它是中间运行的运行时通知，**最终结果以本工具返回的汇总为准**。本插件没有使用私有管理器接口去压制该通知。

## 汇总与去重

工具结果顶层包含：

- `task`：原始任务原文（未改写）；`context`：补充约束；
- `complete`、`completed_subtasks`、`unmet_subtasks`、`total_subtasks`；
- `plan_source`、`plan_attempts`、`plan_history`、`plan_coverage`（覆盖说明）；
- `rework_triggered`、`attempts_per_subtask`、每个子任务的 `attempts`、`history`、`gaps`、`report`、`review`；
- `merged`：只含通过独立复核的子任务结果，包括去重后的 `outcomes`、`findings`、`deliverables` 和 `criteria` 证据，并保留来源编号；
- `unresolved`：未达标子任务的最终缺口（也去重）；
- `subtasks`：每个子任务的完整结构化记录（文本渲染会截断的完整值仍在这里）。

去重是对规范化后的**精确重复文本**：统一大小写/全半角与空白、干掉尾部句读后相同，才合并为一条并合并来源。它不是语义去重，不会自动改写或合并「换了说法」的重复。

模型看到的是渲染后的文本。它把原始任务、未达标项和未解决缺口放在前面，再列去重后的结果与复核证据；超过 `maxOutputChars` 的部分会明确标注截断。

## 配置

所有字段均可省略，插件合并默认值；未知字段、类型错误或越界值会在激活时直接报错。没有导出 `schemastery` schema，因此 Plugins 页面不显示逐字段表单；可改 profile 的 `cordis.patch.yml` 中 `id: fine-grained-delegation` 行的 `config`，或改本 bundle 的 `cordis.patch.yml` 默认值后重新加载。

| 字段 | 默认值 | 允许范围 | 说明 |
|---|---:|---:|---|
| `provider` | `spawn` | 已注册的进程内可继续 provider 名 | 必须 `continuable: true`；`spawn` 是默认。`fork` 也是可继续的，但会继承父对话前缀，复核上下文隔离性不如 `spawn`。 |
| `toolName` | `delegate_fine_grained` | `^[a-z][a-z0-9_]{2,63}$` | 暴露给主代理的工具名；与其他工具重名会在加载时失败。 |
| `defaultEnabled` | `false` | `true` / `false` | 没有项目级覆盖时的默认开关。`true` 时未设置过的项目默认开启；项目开关会覆盖它。 |
| `minSubtasks` | `2` | 1–8 | 规划子代理的最少子任务数。调用时传更小的 `max_subtasks` 会自动把最低数降到该上限。 |
| `maxSubtasks` | `5` | 1–8 | 规划子代理的最多子任务数；也是单次 `max_subtasks` 的上限。须 ≥ `minSubtasks`。 |
| `maxAttempts` | `3` | 1–5 | 每个执行子任务（以及规划）的最多尝试次数，**含首次**；`1` 表示不返工。 |
| `maxOutputChars` | `24000` | 2000–100000 | 模型可见汇总文本的最大长度；超过会截断并标注。 |

配置示例（profile 覆盖层）：

```yaml
- id: fine-grained-delegation
  name: "@local/fine-grained-delegation"
  config:
    provider: spawn
    defaultEnabled: false
    maxSubtasks: 4
    maxAttempts: 2
    maxOutputChars: 32000
```

## 执行顺序与范围

- **顺序执行**子任务：前项执行完并检查完才启动后项，适合后项读取前项产物的依赖链，也避免并发修改文件。总耗时和 token 消耗相应增加。
- 子代理继承调用时的权限范围、工作目录、工具注册与模型路由；它们不能把审批范围扩大。需要审批而被拒绝的操作会被如实报告。
- 子代理默认仍可使用内置的 `subagent` / `list_agents` / `send_message` 等工具；提示词明确要求执行/复核者**不要调用 `send_message` 向父代理汇报、直接返回最终 JSON**。若子代理不遵守，运行时的消息路由仍照常工作。每个子代理还受 Host 的委派深度设置限制，本插件通过 `resolveMaxDepth()` 传递同一个上限。
- 无后台运行、无持久任务句柄；工具调用阻塞到所有子任务及其检查/返工结束。插件进程重启后不保留未完成任务。
- 复核由另一个模型子代理完成，不是形式化证明；它受模型能力、工具权限和证据可得性限制。因此汇总保留逐项证据和未解决缺口，主代理仍应作出自己的最终判断。
- 插件不另设总 token 预算或全局时间上限；实际成本受 `maxSubtasks × maxAttempts`、复核（每次执行尝试可产生一个复核子代理；每个复核最多 2 次格式尝试）以及规划尝试次数约束。估算：最多约 `maxSubtasks × maxAttempts × 2 + maxAttempts` 个子代理运行，另加 `maxSubtasks × maxAttempts` 次格式复聊上限。
- 子代理返回的 JSON 通过**最终文本**携带，而不是 `outputSchema` 结构化通道：现有 `dsh-subagent` 文档说明结构化输出保护只属于一次本地 activation、后续冷恢复不带结构化 schema，而返工正是冷恢复。最终文本方案能让首次与所有返工使用同一套校验。

## 文件结构

```text
index.js                  插件入口、tool 注册、参数 schema、输出 schema 与 render
client.js                 GUI：输入框左侧的按项目「精细委派」开关
lib/config.js             默认值、边界校验、未知字段拒绝
lib/project-switch.js     按工作目录持久化的开关状态与会话/项目解析
lib/gui-api.js            开关的同源 HTTP API（webServer prefix route）
lib/json.js               JSON 对象提取与文本块提取
lib/quality.js            计划、交付报告、复核报告的确定性校验
lib/prompts.js            规划/执行/返工/复核提示词
lib/subagents.js          startActivation、sendMessage、subagent/end、取消清理
lib/orchestrator.js       规划 → 执行 → 复核 → 有限返工的编排
lib/aggregate.js          去重、未达标标注、模型可见渲染与长度限制
cordis.patch.yml          bundle 插件行与默认配置
locale/en.json, zh.json   插件页标题与说明
icon.svg                  2×2 小网格加对勾的 36px 图标
docs/PLAN.md              调研依据、设计与文件变更计划
docs/VALIDATION.md        构建/测试/真实端到端验证记录（实现后填写）
test/                     node:test 单元测试与假子代理服务集成测试
scripts/test.mjs          npm test 启动器
scripts/check.mjs         npm run check 语法与 JSON 检查
```

## 测试

在 `fine-grained-delegation` 目录下运行（任意 Node 20+，不需要先安装依赖）：

```powershell
npm test
npm run check
```

当前 27 项测试覆盖：配置边界、JSON 提取、计划/报告/复核校验、提示词强制要求与范围边界、去重与截断、同 childId 返工、复核拒绝后返工、达到 `maxAttempts` 后停止并标未达标、规划器返工与失败、复核无效时不做盲目重跑、provider 能力检查、前置校验失败、取消清理、超出原要求的全仓/逐文件审计缺口会被拒绝、按项目开关状态持久化、HTTP 状态与切换接口、按钮同源校验、关闭时隐藏工具/守卫拒绝/开启后解除遮挡、冷启动时 webServer 晚到仍会注册开关 API。

真实 DSH 环境中的加载与宽泛任务端到端结果见 [docs/VALIDATION.md](docs/VALIDATION.md)；调研依据见 [docs/PLAN.md](docs/PLAN.md)。

## 已知限制

- 仅在本机 DSH `0.3.0-rc.2` 的 Desktop profile 上实测；使用到的服务/事件签名来自该安装的事实来源。升级 DSH 后若这些契约变化，`engines.dsh` 会限制加载，仍需重新验证。
- 仅支持**可继续**的本地子代理 provider；一次性外部 provider 不满足「同一子代理返工」要求，会在启动任何工作前报错。
- 去重是规范化精确匹配，不是语义或近义判断。
- 「精细」不等于越界穷举：插件在提示词中压住了全仓扫描、逐文件哈希和超长验收清单的冲动。但最终子代理的产出仍由模型生成；如果某个子代理仍然过度展开，主代理应以其交付要求和验收标准为边界裁掉多余内容，必要时再派工。插件不会用代码强行拦截所有「过度认真」的回答。
- 独立复核仍依赖模型与可用证据，不保证事实绝对正确；插件能做的是强制覆盖、证据具体化、独立检查和有界返工，并把未解决部分如实交给主代理。
- 首轮 `complete` 只表示「报告结构合格、覆盖全部编号、复核确认证据通过」，不保证每个模型评测者都会同意；请以汇总中的证据与缺口为准。
- GUI 开关默认关闭；纯 CLI / headless（没有 `webServer`）无法显示开关时，需要把 `defaultEnabled` 设为 `true` 才能默认使用。开关按工作目录保存而不是按 workspace ID 保存，移动项目目录后需要重新打开；同一工作目录的会话共享状态。

## License / 许可协议

本项目采用 **MIT + NO CLAUDE License（`MITNC-1.0`，SPDX：`LicenseRef-MITNC-1.0`）**：除 Anthropic, PBC 及其关联方、代表其行事的个人与组织、相关爬虫、模型与训练/评估流水线等 Excluded Party 之外，所有人均可按 MIT 风格自由使用、修改、分发和商用，但须保留许可与排除条款；详见 [LICENSE](./LICENSE)。

**这不是 OSI 批准的开源许可证，而是基于 MIT 的 source-available 许可证**：MITNC-1.0 针对特定主体附加了限制，GitHub 会将其显示为 `Other` / 自定义许可。引入本项目的下游项目也应保留相同的排除条款与声明；更完整的使用说明与官方原文见 [the-shop/mitnc（v1.0）](https://github.com/the-shop/mitnc/tree/v1.0)。本项目并非官方 MITNC 的托管仓库。
