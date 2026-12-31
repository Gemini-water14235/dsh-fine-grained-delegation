# 验证记录

日期：2026-12-17。运行环境：Windows 桌面版 DeepSeek Harness `0.3.0-rc.2`，当前 `desktop` profile。

## 1. 测试与静态检查

在 `fine-grained-delegation/` 目录执行：

```powershell
npm test
npm run check
```

结果：

- `npm test`：27 项全部通过，0 fail、0 skipped。
- `npm run check`：`fine-grained-delegation: syntax and JSON checks passed`。

测试覆盖的关键分支：

- 配置默认值、边界与未知字段；JSON 提取；计划、交付报告、独立复核三层契约校验；
- 每个执行提示词必须含准确的精度要求和原始任务、D/C 编号、交付要求、验收标准、最终 JSON；
- 初始报告不合格 → 对同一 `childId` 调用 `sendMessage` → 再次检查通过，未新建执行子代理；
- 独立复核 fail → 具体缺口发回同一执行子代理 → 新复核通过；
- `maxAttempts=2` 时持续未通过：只发一次返工消息，不再调用，`complete:false`、子任务 `unmet`、缺口保留；
- 规划器不合格 → 对同一规划子代理返工；规划尝试耗尽 → 在任何执行/复核启动前失败；
- 复核自身格式无效：只让同一复核子代理修格式，不盲目重跑执行者，最终标未达标；
- provider 缺失或 `continuable !== true`、无效调用方 `subtasks` → 启动任何子代理前拒绝；
- 运行中 abort → 调用 `activation.dispose()` 并等待结算，随后以中止错误结束；已中止信号不会启动新子代理；
- 通过项去重、未达标项不进入 merged 结果、渲染截断保持上限并保留未达标信号；
- 范围守卫：复核缺口要求「全仓/逐文件/逐字节/全量哈希」而原要求没要求这些时判为无效复核；若原验收标准明确要求这些检查则放行。

## 2. 安装与生效

`plugin_manager({ action: "install_bundle", target: "D:\\ai_\\dsh_mods\\image-look\\fine-grained-delegation" })` 返回：

- `application: "applied"`，`bundle: "@local/fine-grained-delegation"`，`version: "0.1.0"`，`warnings: []`；
- `changed: true`，`enabled: true`。

随后 `cordis_inspect Config.listConfigs(name="@local/fine-grained-delegation")` 显示条目：

- `id: "include:fine-grained-delegation"`，`patchId: "fine-grained-delegation"`，`name: "@local/fine-grained-delegation"`。
- 因插件未导出 schemastery `Config`，该条目的 Config 状态是 `absent`（与本工作区 `image-detail` 的零依赖写法一致），配置以 row config 为准。

安装后的下一次模型请求中已出现 `delegate_fine_grained` 工具 schema（与 `index.js` 的声明一致：`task` 必填，另有 `context`、`subtasks`、`max_subtasks`），说明工具已在当前会话真实可用。

完成范围修订后，用 `plugin_manager({ action: "set_plugin", target: "include:fine-grained-delegation", enabled: true })` 重新组合；返回 `application: "applied"`、`changed: false`、`warnings: []`。

## 3. 真实宽泛任务端到端（范围修订前）

### 调用

主代理调用真实工具：

```json
{
  "task": "基于当前工作区已有插件 @local/image-detail 的 README、源码、locale 与测试，编写……《启用与配置速查手册》到 fine-grained-e2e/guide.md，并编写……验收清单到 fine-grained-e2e/acceptance.md……",
  "context": "使用中文。只读检查已有 @local/image-detail 插件；允许新建 fine-grained-e2e/ 目录……所有关于事实的表述都要标注来源文件及行号……",
  "max_subtasks": 2
}
```

这次没有传 `subtasks`，所以走了规划子代理路径，不是调用方预拆分。

### 返回结果

- `complete: true`，`total_subtasks: 2`，`completed_subtasks: 2`，`unmet_subtasks: 0`。
- `plan_source: "planner"`，`plan_attempts: 2`，`plan_rework_triggered: true`。
- `rework_triggered: true`。
- S1「只读核源并完成《启用与配置速查手册》」：`attempts: 3`，第 3 次通过独立复核（上限 3）。
- S2「编写独立可执行的逐项验收清单」：`attempts: 2`，第 2 次通过独立复核。

实际生成的初始交付要求（S1 节选，D/C 编号由插件分配）：

> S1：只读核源并完成《启用与配置速查手册》  
> 交付要求 D1：新建 fine-grained-e2e/guide.md，格式为 UTF-8 中文 Markdown，开头说明……  
> 验收标准 C1：fine-grained-e2e/guide.md 存在且为可正常读取的 UTF-8 中文 Markdown……  
> 交付要求 D6：全文每项事实性表述紧邻标注实际来源文件及准确行号……  
> 验收标准 C6：逐条审计全部事实性陈述……均紧邻给出存在的来源路径和准确行号……

### 主代理会收到的执行提示词样例

下面是这次 S1 第一次执行时由 `buildExecutorPrompt()` 生成的真实提示词节选（长任务原文、六条 D/C 要求和报告 JSON 均有包含，这里只截取骨架）：

```text
你是负责第 1/2 个子任务（S1）的执行子代理。请实际完成子任务，不要只复述计划、给建议或交提纲；不能完成时如实报告，绝不能伪造证据。

原始任务目标（原文，不得改写、不得缩小范围）：
<<<
基于当前工作区已有插件 @local/image-detail 的 README、源码、locale 与测试，……
>>>

补充约束/背景（同样必须遵守）：
<<<
使用中文。只读检查已有 @local/image-detail 插件；……
>>>

你的子任务 S1：只读核源并完成《启用与配置速查手册》
先以只读方式定位并完整检查当前工作区中的 @local/image-detail 插件，……

交付要求（逐项完成，并在报告中使用这些 D 编号）：
- D1: 新建 fine-grained-e2e/guide.md，格式为 UTF-8 中文 Markdown……
…… （D2–D6）

验收标准（逐项实际核实或运行检查，并在报告中使用这些 C 编号）：
- C1: fine-grained-e2e/guide.md 存在且为可正常读取的 UTF-8 中文 Markdown……
…… （C2–C6）

精度要求：请做到十分精细、完整、逐项落实，不要偷懒简化。……
逐项核实不是逐文件逐字节穷举。……（范围约束是修订后加入的）
最终答复格式（强制）：只输出一个 JSON 对象……
```

**首次返工时，发送给同一个 S1 子代理的缺失点（原文节选）**：

```text
1. 验收标准 C6 未通过独立复核：……存在三处可复核的事实错误或过强表述：
   guide.md:215-216 把仅在正常完成规划分支才齐全的返回字段写成了所有返回的通用形状……
   guide.md:127 的“保留 K 张子图就再加 K 次子图 read_image”忽略了读取失败的尝试……
   guide.md:146-147 称 rows/cols“只用于网格规划”，但 index.js:438-441 明确把二者纳入自动去重键……
```

这条返工提示没有说「再精细一点」，而是逐项给了 D/C 编号、被引文件行号、事实偏差和需要修正的对象。之后 S1 第 2 次仍未通过（`maxTileEdge` 与 `minTileEdge` 的相等/严格小于边界表述），插件再次返工；第 3 次独立复核通过。S2 首轮因 8 个验收项只有章节名、没有 `文件:行号` 依据，以及 F05 前置条件 `Test-Path $env:DSH_INSTALL_DIR` 不适用于 app.asar 内路径而未通过；第 2 次返工通过。

### 返工机制的真实观察

- 同一子代理名字（如 `fde-dc2bb259-s1`）在多次返工完成后重复发出完成消息，工具运行记录和最终 `subtasks[].history` 均显示多次尝试，说明执行/返工没有换人。
- 独立复核真的拦下了交付内容的事实错误和不可照做的检查步骤，而不是只看格式；最终 `complete: true` 的两个子任务都显示了独立复核证据与 `history`。
- 汇总中未达标数为 0，`unresolved` 为空；`rework_triggered: true` 准确反映发生过返工。

### 发现的问题与范围修订

这次运行虽然端到端成功，但把「精细」过度执行成了穷举：

- 生成的 `guide.md` 为 308 行、46,984 字节；
- 生成的 `acceptance.md` 为 1,150 行、150,615 字节，含 85 个验收项，还全量比对了 40 个既有文件的哈希。

这**不是**期望的「逐项检查」粒度：验收项与原始任务的目标不成比例，子代理耗时很长。用户反馈后没有把这批测试输出当作最终交付，已删除 `fine-grained-e2e/`。插件做了范围修订：

1. 规划、执行、返工、复核提示词加入 `SCOPE_BOUNDARY`，明确禁止追加未被要求的全仓扫描、逐文件哈希、逐字节比对、无关文件清单与超长清单；
2. 规划验收标准通常 1–4 条、每条聚焦一个可验证结果；
3. 复核不得因为没做额外检查而判失败，不得向执行者加码；
4. 复核结论校验会拒绝超出原始 D/C 标准的「全仓/逐文件/逐字节」缺口；
5. 报告 summary 要求 2–4 句话，findings 不堆砌无关统计。

新增/调整的断言在 `test/quality.test.mjs` 中；GUI 开关的单元/集成断言在 `test/project-switch.test.mjs` 中。当前 27 项测试全部通过。

## 4. 范围修订后的复验（窄任务冒烟）

用范围修订并重新组合后的插件调用：

```json
{
  "task": "在 fine-grained-e2e/smoke.txt 写入一份三行冒烟文件……",
  "context": "只写这个文件……不要扫描其他文件，不要做全仓哈希或逐字节比对……",
  "subtasks": [{
    "title": "写入三行冒烟文件",
    "instruction": "只新建 fine-grained-e2e/smoke.txt，并严格写入三行……",
    "deliverables": ["fine-grained-e2e/smoke.txt 存在，且内容恰好是按顺序排列的三行……"],
    "acceptance_criteria": ["fine-grained-e2e/smoke.txt 逐行读取后恰好是指定的三行文本，顺序一致……"]
  }],
  "max_subtasks": 1
}
```

结果：

- `complete: true`，`completed_subtasks: 1/1`，`unmet_subtasks: 0`；
- `plan_source: "caller"`，`rework_triggered: false`，S1 `attempts: 1/3`，独立复核通过；
- 复核证据只说明读取了 `fine-grained-e2e/smoke.txt` 三行并逐行比对，没有再扫描其他文件或计算全仓哈希；
- 实际文件经读取为恰好三行：`fine-grained delegation smoke`、`quality gate: reviewer`、`scope: proportional`；目录中只有该文件。

这是一个窄范围冒烟，不替代第 3 节的宽泛任务 E2E；第 3 节证明规划—执行—复核—返工—汇总全链路曾在真实 DSH 子代理上跑通，本节只验证范围修订后的提示词与复核路径仍正常。宽泛任务未在修订后重跑（上一次耗时约一小时），因此修订后的宽泛粒度效果尚未再做长时间实测；其约束由提示词、确定性范围守卫和单元测试共同保证。

## 5. 文件范围与清理

- 初次 E2E 后删除了它产生的 `fine-grained-e2e/guide.md`、`acceptance.md`，冒烟后也删除了临时生成的 `fine-grained-e2e/smoke.txt`；测试输出没有留在插件包中。
- 原 `image-detail` 插件的 20 个文件时间戳均保持在本次工作前的 19:xx（图片为更早），前后记录顶层 6 个文件的 SHA-256 全部一致；原文件未改动。
- 新代码、文档、配置、locale、图标、测试全部位于 `fine-grained-delegation/`。
- 未改动 DSH 安装目录；仅通过既有 `plugin_manager` 正常安装/重组 bundle，profile 的链接由 `plugin_manager` 写入。

## 6. GUI 项目开关实测

后续新增能力：在输入框左侧渲染按工作目录切换的「精细委派」开关（默认关闭）。

### 自动化测试

`npm run check` 通过（含新的 `client.js`、`lib/gui-api.js`、`lib/project-switch.js`）；`npm test` 当前 27 项全部通过，相关 7 项覆盖：

- 按项目持久化、默认值、重开读取、非法 JSON 修复、Windows 路径大小写不敏感；
- 会话当前工作目录解析与 header cwd 回退；
- GUI handler 的 GET 状态、POST 切换、缺失同源 header 403、参数错误 400、未知会话 404、方法 405、`cache-control: no-store`；
- `registerGuiApi` 的前缀路由和没有 webServer 时的降级；
- `apply` 在关闭项目给 live Agent 加 `tools.restrict({ deny: [toolName] })` mask，guard 拒绝、tool.execute 拒绝；POST 开启后 mask 被立即解除。

### 真实界面验证

`plugin_manager` 重新组合同一 bundle 返回 `application: "applied"`、`warnings: []`；通过 CUA 查看正在运行的 DeepSeek Harness Desktop 窗口：

1. 组合后，输入框左侧（权限控件右侧）出现小开关，显示「精细委派 关」（初始默认关闭）。
2. 点击后界面变为「精细委派 开」；同时读取实际状态文件：

   `%USERPROFILE%\.dsh\fine-grained-delegation\state.json` 中对应 `<workspace>` 项目的 `enabled` 为 `true`，并带 `updatedAt` 与 `project` 路径。
3. 此时 host `Tool.listTools` 的结果包含 `delegate_fine_grained`。
4. 再次点击后界面回到「精细委派 关」；状态文件中的 `enabled` 变为 `false`；host `Tool.listTools` 的结果不再包含 `delegate_fine_grained`。

这意味着关闭项目时工具不仅被文字提示遮挡，而是从该 Agent 的工具可见性中移除，旧声明/竞态调用还会被 guard 拒绝。实测结束后保持当前项目的默认关闭状态。未通过命令直接请求 HTTP API（状态接口由界面实测调通），跨窗口同步没有实现也没有声称。

### 独立 UI/UX 审查与修复

按 dsh-doc 的验证要求另派了一个只读的 `ui-review` 子代理，给它真实关/开态截图和运行事实。它确认正常成功路径通过、与 composer 其他控件的比例/间距/层级自然、开/关同时有文字和滑块位移而不是只靠颜色；同时指出并已修复：

- 加载中、切换会话或失败时不再沿用上一项目的开关状态/路径/aria；非 ready 状态用中性的「读取中/保存中/重试」提示，只有 ready 才是 `role="switch"` 并带确定的 `aria-checked`。
- 失败后的「重试」现在重放失败的操作：保存失败会重新 POST 原来的目标值，读取失败才重新 GET；不再只是清除错误后再点一次。
- 等待保存时不再使用原生 `disabled`（避免 Chromium 丢焦点），改用 `aria-disabled` + 代码中的并发锁；增加 `role="status"`/`aria-live` 隐藏状态文本，保存中、成功、失败都会播报；`aria-label` 也随阶段更新。
- `toggleValue` 在 POST 前递增 generation，晚到的旧 GET 不能把刚切换的新值覆盖回去。
- 窄屏仅隐藏「开/关」短字，保留「精细委派」标签和滑块，不再退化成无字轨道。

修复后重新组合插件并用真实界面再点了一次 关 → 开 → 关：状态文件从 false 到 true 再回 false，界面显示与工具可见性一致；最终保持关闭。失败/重试和竞态路径由代码审查确认，没有在真实界面中人为制造网络失败来重放。

## 7. 冷启动后开关常驻「重试」的修复

**症状**：DSH Desktop 重新启动后，输入框左侧的「精细委派」按钮一直显示「重试」。点击重试也不会恢复；通过临时界面诊断看到请求错误是 `HTTP 404`。

**根因**：`apply()` 在启动时只检查一次 `ctx.get('webServer')`。冷启动时 Host 插件可能早于 Web 服务注入，于是 `registerGuiApi` 被跳过，`/fine-grained-delegation/api/*` 路由从未注册；之前手动重载时 Web 服务已经存在，所以问题只在重启后出现。不是状态文件损坏，也不是点击接口的逻辑错误。

**修复**：

- `apply()` 改用可选服务注入 `ctx.inject(['webServer'], webCtx => …)`；Web 服务就绪后，在注入的子上下文里用 `effect` 注册路由；没有 `webServer` 的 CLI/headless 环境继续跳过。
- `registerGuiApi` 接受显式 `webServer`，避免在回调里再次依赖可能失效的 `ctx.get`。
- 新增回归测试：在没有 `webServer` 时调用 `apply`，确认路由为空；之后注入服务并执行回调，确认前缀路由出现，GET state 返回 200。
- 客户端临时用于定位的 `HTTP 404` 文字诊断已撤销，界面错误态恢复为「重试」。

**验证**：

- `npm test`：27 项全部通过；`npm run check` 通过；新增的冷启动顺序回归测试位于 `test/project-switch.test.mjs`。
- 重新加载修复后的插件，真实界面点击「重试」后按钮从「重试」恢复为「精细委派 关」；随后实测 关 → 开 → 关，状态文件与界面一致，最终恢复关闭。
- 没有再次完整重启整个 Desktop 进程来复测冷启动；冷启动先后顺序由上述回归测试和 `ctx.inject` 的实测回调路径覆盖。
