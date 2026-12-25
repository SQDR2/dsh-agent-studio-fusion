# Fusion 第三阶段交接：首批体验修复与后续计划

2026-12-24 · 按用户要求在首批本地回归通过后暂停。本文供下一位开发者接手，需求和完整验收标准见[第三阶段设计](FUSION-COLLABORATION-PHASE3.zh.md)。**这是源码交接，不是发布记录；没有安装、重启服务或试跑付费模型。**

## 1. 接手前先保护已有工作

- 工作区 `dsh-fusion`，开始时 HEAD 为 `1d5ebc6b4f3673cadcb3a61158d2fa4f1552f932`（1.9.3），已有 89 条状态记录，包含前两阶段源码、测试、文档和构建产物。开始时 `git diff | sha256sum` 为 `ab919b814765c6ee0230816e2038711b1fc2b6d379ee24b7615ce88c2364cef6`，仅用于识别起点，不是可恢复快照。**本轮改动也未提交。交接必须带上工作区和未跟踪文件，不能只拉 HEAD 或只传 git diff。** 先做本地快照，勿 reset、clean、整文件还原或直接覆盖 lib。
- 本机 Web profile 的插件目录是指向工作区的软链接。这里的源码与运行中的产物不是同一回事。构建先在独立副本执行，避免改变用户正在使用的 GUI。宿主为相邻 deepseek-harness 源码，CLI 0.2.2-rc.2；Node 24、pnpm 9。不要复制真实会话、凭据、业务代码或用户数据库做夹具。

## 2. 首批停止点：P0 两条用户主路径

| 路径 | 已实现并有本地证据 | 尚未证明 |
|---|---|---|
| #1163 同版计划重复显示 | [输入提示](../src/client/FusionHint.tsx)不再挂载完整状态控件；[插槽](../src/client/index.ts)使用会话右上角 `conversation.session.header.utilities`，不是输入浮层。聊天[计划卡](../src/client/FusionPlanCard.tsx)选出一个挂载节点，终态收起。无节点时从[右上角](../src/client/FusionOverlay.tsx)按需找回，延迟挂载让位给聊天原卡。 | 真实浏览器中虚拟列表、跨标签页、弹层定位、长计划及移动端；不同 DSH 版本是否都提供该插槽。 |
| #1162 已改文件后中断 | [模型控制](../src/host/native-model-control.ts)识别包装为 INVALID_REQUEST 的 HTTP 408 超时。已有 Worker 等待且满足条件时，文字重试登记为已投递操作，复用 `fusion_wait` 的单次续接，不另发聊天消息。[协调器](../src/host/coordinator.ts)检查确认之后所有人类消息，纯恢复不作需求变更。[结算通知](../src/host/native-worker-notices.ts)优先使用已记录的失败原因。 | 原生模拟为一次编辑后 408，脚本化 Lead 在第二轮调用 `fusion_wait`；并非原用户四文件、实际 AGY 或远程 Issue 重放。未证明任意模型都会选对工具，也未证明全部错误类型和并发边界。 |

新增的宿主回归 `resumes a Worker after an edit` 在修复前第二轮返回 `No active Worker handoff`，修复后同一 Worker 完成、仅一版计划、一次续接、一次验收。与只模拟 Lead 超时的 `recovers a wrapped HTTP 408` 是不同场景，请同时保留。

## 3. 后续执行顺序（不要把原型视为验收完成）

### A. 先补 P0 安全边界与真实入口验证

1. 检查 [native-model-control.ts](../src/host/native-model-control.ts) 的 `session/event`、`runContinue`、`leadRecover` 及协调器 `wait` / `rework`。聊天已在收件箱，不得再发一条合成消息。当前靠共同的 operation 和消费记录衔接，尚非完全统一的恢复服务。抽取共同准入与幂等逻辑，区分主动暂停、模型等待、无报告、账号限制、退避窗口与投递不明；保留原生新输入取消定时的行为。尤其检查普通输入清除 `NO_PROGRESS` / `WORKFLOW_INCOMPLETE` 的 Worker 分支，以及纯重试绕过 wait 直接走 rework 后的旧 operation 是否还会被消费。
2. 补测试：文字和按钮并发、重复继续、切换会话、先改范围再说继续、附件、待审批/过期/撤销、主动停止、未知效果、缺席子会话、恢复时仍有在跑作业。将 408 判断限定真实 HTTP 超时，保留脱敏后的原码与状态；验证 502/503、限流、真参数错误、硬停。对已有外部动作做实际对账，未知时停止，不把提示词当执行保证。
3. 用隔离浏览器环境复核同一计划仅有一个可操作视图；覆盖兜底提交途中聊天回放、隐藏与重新打开、断线重连、长于 165 秒、旧卡点击、重启和超时回执。检查 `popover` 不支持时的降级、键盘焦点、窄屏遮挡、跨会话卸载与恢复选项可达性。确认无障碍后再清理不再挂载的旧 [FusionStatus](../src/client/FusionStatus.tsx) 及相关入口，保留必要设置和历史能力。

### B. P1-A：打磨受限直做，再谈扩大范围

- 现有原型：[direct-dimensions.ts](../src/host/direct-dimensions.ts)、[local-adjustment.ts](../src/host/local-adjustment.ts)、协调器 `fusion_delegate.dimensions` / `#applyDimensions`、[历史](../src/host/history.ts) 与[展示](../src/client/FusionHistory.tsx)。仅原生受控 Lead、已确认、1–8 个同类 UI 尺寸唯一字面替换、无外部权限、无其他工作、无检查或仅 `git diff --check`。走宿主 edit、独占租约和差异核验，记录未独立审核。四个 CSS 文件成功路径单测已通过；不等于实际 Flutter 四文件场景已覆盖。
- 下一步优先评审直做资格证明：不要只信模型给出的字段或文件名；需求包含额外任务、混合 Issue 更新、受保护路径、共享逻辑或无法验证的后端都应保守退回。检查拒绝、取消、环境变化、中途部分成功及失败时的持久记录、写权回收、未完工防误结单和交接；禁止失败后重放。减少每个文件全树扫描的代价。同步更新 [Lead 提示](../prompts/model-lead.md) 和其他角色/工具说明，当前仍有“所有写入必须委派”的旧指令。不要放宽通用写工具。
- 轻量委派与关键巡检按风险区分，不能仅以文件数判断；验证高风险单文件、复杂审核、写权冲突、取消、升级、跨后端。保持传统模式与已冻结旧会话兼容。

### C. P1-B：减少无效往返并量化

- 已有 [dispatch-input.ts](../src/host/dispatch-input.ts) 及 `requirementLines` 原型：最新人类消息按行引用，常见测试命令推断解析器，合并部分错误。补原文来源绑定、空行/越界、重启后冻结、复杂命令与未知测试套件测试；不得把测试静默降级为退出码。扩充契约与提示词。
- 尚需审查真实等待切片和唤醒原因，保证空等不多发推理；压缩重复上下文，保留关键原文、反例和最终快照；增加派工校验失败、重复读取和有效巡检指标。不要把工具回放算成独立请求。

### D. P2：完善协作卡并做 UX 审查

- 已有按 `replyTo` 关联提问/答复、审核结论、普通通过合并、按需恢复的右上角弹层原型。补跨页关联、未答与已答、纠偏后修改与验证、仅有助手或多步骤无事件的进度、完成收起及历史回看。核实事件文本为公开脱敏内容，不显示内部 ID、推理或原始工具数据。补真实页面明暗主题和窄屏验证、独立 UX 审查，不能把组件测试当目视验收。

### E. 最终交付

- 更新中英文 README、提示词、契约、测试和阶段验收记录。跑全量单元、原生、兼容测试和隔离构建；记录跳过项及失败。真实浏览器、收费模型试用、安装、推送、发布和远端操作须由用户另行安排。
- 同一夹具比较 Lead 单模型、Sidekick 单模型、第二阶段、第三阶段；记录完成质量、耗时、人工干预、请求数、输入/缓存/输出及缺报。未做真实对照前不宣称节费或完成率提升。

## 4. 本次停止前复测命令

以下在仓库根目录运行。测试使用临时工作区和模拟模型，不需要真实账号。

```bash
pnpm run typecheck && git diff --check
pnpm exec vitest run tests/implementation-plan.spec.ts tests/user-continuation.spec.ts tests/worker-terminal.spec.ts tests/deferred-review.spec.ts tests/implementation-reviews.spec.ts tests/dispatch-input.spec.ts tests/local-adjustment.spec.ts --reporter=dot
DSHX_HARNESS=/home/zlw/github/deepseek-harness pnpm run test:host native-tests/coordinator.spec.ts -t 'resumes a Worker after an edit|wrapped HTTP 408|idle Worker through wait|progress pause|scheduled retry after new|P0-B recovery' --reporter=dot
```

结果：类型和差异检查通过；7 个单元测试文件共 69 项通过；原生宿主筛选 8 项通过、272 项未选。React 测试渲染器有弃用及 act 环境提示。此前单独验证了 `executes reviewed matching`、`freezes the referenced` 等原型用例，交接时未跑最终全量套件。`git diff --check` 不覆盖未跟踪文件。未改变运行实例，未做真实 UI 或计费验收。

## 5. 本地验收（2026-12-24，E 交付）

**范围**：仅在本地源码、隔离副本和模拟宿主/模拟模型上完成；未启动服务、未使用真实会话或账号、未安装、未提交、未改真实 `lib/`、未跑仓库 lint。

**已交付与证据**
- **P0 恢复与计划**：`native-model-control.ts` 统一准入（显式/自动意图、硬停、退避窗口、投递不明、待审批、恢复门）；聊天恢复先过 Lead 硬停与重试窗口再决定是否登记 Worker 投递意图；408 仅识别真实 HTTP 超时并保留脱敏原码/状态；定时继续绑定创建时的控制模式与暂停序号，设置后再暂停/停止不会恢复，新用户消息取消定时，运行态一次性额度重试保留。
- **受限直做**：`direct-dimensions.ts` 仅接受单条纯文本、恰好一处 UI 尺寸修改（中英文）、1–8 个非受保护/非共享样式文件、无其他指令/Issue/权限/数值；Dart 严格模式只认已知 Flutter 组件命名实参且锚定原文匹配 `property: from(.0)?`，CSS 只在去注释文本匹配唯一具体声明；`#applyDimensions` 持久 `started/progress/failed/applied` 记录、逐目标校验、失败保留部分证据且不重放、租约回收。
- **首检与风险**：普通 v3 工单对精确高风险路径段（`auth/payment/security/migration/permissions` 等）默认强制 `firstSlice`；自适应通道保留受保护/共享路径与 `authority` 触发；不匹配 `canvasapi`、测试路径或普通仅 `authority` 工单。
- **需求绑定**：`requirementLines` 绑定最新人类消息的精确行；显式引用绑定到包含它的最新人类消息；仅整条请求等于唯一需求时编号槽位才省略重复。
- **诊断**：`workflow-diagnostics:<taskId>` 仅计字段校验失败、同里程碑连续相同成功读取（Lead）、带真实 `verdict` 的巡检裁决、`fusion_wait` 等待切片/咨询/用户干预；排除 `agy_tool` 回放与普通工具/Worker/错误响应；非请求账本。
- **协作与计划卡**：`collaboration-view.ts` 按真实 `replyTo` 跨页配对、脱敏预览、合并连续通过、仅以真实证据标 `modified`、`verification`/`terminal`；`FusionOverlay` 支持无 Popover 降级（`hidden`+`role=dialog`+`tabIndex`）、Escape/外部点击、焦点移入与回焦、视口夹取、`checkpoint.due`/`progress.due` 标签；`FusionPlanCard` 按完整身份（含 digest）共享 in-flight 决策，POST 不因卸载中止，失败不自动重发仅 GET 对账。

**此前全量回归（在最终定向改动之前，同工作区）**：单元 99 文件 / 867 通过（`/tmp/dsh-fusion-e-unit.log`）；原生 405 通过 / 1 跳过（14 文件，`/tmp/dsh-fusion-e-native.log`）；隔离构建 exit 0。最终定向改动之后未再重跑全量。

**本轮实际运行的检查与结果**
- `pnpm run typecheck` 通过
- `git diff --check` 通过
- 单元（最终定向，最后一次编辑后）：`vitest run tests/user-continuation.spec.ts tests/direct-dimensions.spec.ts tests/implementation-plan.spec.ts tests/local-adjustment.spec.ts tests/prompts.spec.ts` → **5 文件 / 70 通过**
- 原生（本轮相关筛选）：`DSHX_HARNESS=/home/zlw/github/deepseek-harness pnpm run test:host native-tests/coordinator.spec.ts -t 'cancels a scheduled retry after new user input|fires a recovered scheduled continuation only once|honours a .* ms provider retry hint|rejects a schedule earlier|requires a first slice for an ordinary v3 high-risk|adds a first-slice checkpoint for a high-risk'` → **8 通过 / 285 跳过**
- 兼容（sidebar 单独，使用临时 host-alias Vitest 配置）：`compat-tests/acp-sidekick-bridge.spec.ts` + `compat-tests/sidebar-entry.spec.ts` → **2 文件 / 9 通过**。`sidebar-entry.spec.ts` 已断言客户端插件名 `dsh-agent-studio-fusion/client`，并在 `uiConversation` 可用时断言 `conversation.session.header.utilities` 注册（`id: fusion-collaboration-overlay`、`order: 80`、`inject` 返回会话属性）。
- **隔离构建**：在 `/tmp/dsh-fusion-e2-build` 副本运行 `node scripts/build.mjs` → exit 0（真实仓库 `lib/` 未改）。
- **隔离浏览器截图**（已有，非本轮重拍）：`/tmp/dsh-fusion-e-shot/light-wide.png`、`dark-wide.png`、`light-narrow.png`，真实 `FusionOverlay`+`FusionPlanCard` 源码在隔离 mock 页（临时 `--user-data-dir` headless Chrome、mock fetch、无外部请求）渲染，仅目视确认布局与主题变量，**不是真实 DSH Web 会话/profile**。

**未验证与限制**
- 兼容全量 `compat-tests/session-routing.spec.ts` 需要外部 `DSHX_COMPACT_SAVIOUR` 源码，本环境缺失，无法运行；未用替代品。
- 未做真实浏览器/真实 Web profile 验收、真实 AGY 回放、真实模型对照；未证明节省或完成率提升。
- 旧 `FusionStatus` 组件仍未删除（未挂载），待真实 DSH UX 验收后再清理。
- `native-tests/coordinator.spec.ts` 已接近 6000 行 lint 阈值（现约 5993 行）；仓库无 lint 脚本，仅跑 typecheck。
