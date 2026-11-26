# DSH Agent Studio

一个 DeepSeekRuntime 插件，把三个东西放进同一个侧边栏条目：**Fusion 组合**（贵模型判断、便宜模型干活）、**Antigravity**（agy CLI 的模型线路）和 **ACP 代理线路**。

> 包名 `@sqdr2/dsh-agent-studio-fusion`，插件 id `dsh-agent-studio-fusion`。
> 需要 **Node 24 或更新版本** 与 **DeepSeekRuntime `>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0`**。
> 安装步骤见 [INSTALL.zh.md](INSTALL.zh.md)，改动记录见 [CHANGELOG.md](CHANGELOG.md)。

## 一句话说清 Fusion

一个 **Fusion 组合** = 你自己挑的两个模型：

- **Lead**：前沿模型。定方案、写任务说明、验收结果、和用户对话、做提交推送这类权威动作。
- **Sidekick**：便宜得多的模型。改文件、跑命令、跑测试，把报告交回来。

省下的钱来自两者价差，所以 Sidekick 要比 Lead 便宜得多；价差越小，省得越少。组合最多 **6 个**，每个在模型菜单里各占一项，同时开多个会话时可以各选各的。

**两个角色用同一套用户权限。** 插件不再把 Lead 钉成只读——它和普通会话一样能读、能搜、能跑命令、也能改文件。分工靠提示词约束：实现和验证默认交给 Sidekick，一两轮就能做完或者正确性上不能转手时才自己做，但不许留下改了一半的工作区。宿主只保证一件程序层面的事：**同一个工作区同时只有一个写者**。

## 装

```sh
dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion
```

装完重新打开一次 Web 服务（或 DSH Studio），刷新页面。模型菜单里就会出现你保存过的组合。完整的 npm / GitHub / 本地目录 / 桌面版几种安装方式、以及从 `dsh-fusion` 旧包迁移的步骤，都在 [INSTALL.zh.md](INSTALL.zh.md)。

## 配

侧边栏 **Fusion** → **Fusion 组合**：点「新增」，选 Lead、选 Sidekick、保存。可选地给这个组合配一个工长（见下一节）。

- **模型来源**：Lead 和 Sidekick 都可以选普通 provider 模型，也可以选 Antigravity / ACP 线路。
- **上下文与压缩**：每个角色有独立的上下文预算和压缩模型，可以在组合里调；不调就用默认。
- **价格**：面板会按记录的用量折算成钱。价格没配的模型按「未知」计，不会假装便宜。

## 一次任务怎么跑

```
用户请求
  │
  ├─ 需要先讨论的 skill（如 /grill-me）→ Lead 先和你讨论，讨论没完成不许定稿
  │
Lead 亲自读代码 / 跑命令形成判断 → 定稿计划
  │
  ├─► 工长审查（可选，独立上下文，读真实代码）
  │      ├─ 有意见 → Lead 改 → 再送审（同一次调用直接发起下一轮）
  │      └─ 无意见（且引用能对上真实文件）→ 放行
  │
  └─► 派给 Sidekick 执行 → 宿主在真实工作区跑验收 → Lead 验收
```

**宿主跑验收，不是 Sidekick 自己报。** 定稿时你写下 agent 要满足的要求原话和验收命令，Sidekick 交回后由 DSH 在真实工作区执行这些命令；报告和检查结果物理分离，「测试全绿」和「真的对」不是同一句话。Sidekick 改写了原有测试会被单独标出来，需要 Lead 确认。

**验收命令怎么写.** 测试用 `test` + 对应计数解析器（unittest、pytest、vitest、jest、mocha、tap、go 需 `go test -v`、cargo）；没有解析器的检查用 `static-check` + `exit-code`。几条互不共享状态的检查可以标 `independent` 并发跑；同一个测试框架的两条命令通常不独立（共享缓存目录）。对「本来就可能失败」的大回归套件用 `baseline: no-new-failures`。

**权限：Lead 也会写，但同时只有一个写者。** 谁持有写租约谁写；Worker 持有租约期间 Lead 的写入会被拒绝（`FUSION_LEAD_WRITE_CONFLICT`），读和搜索照常。程序判定 Sidekick 确实做不完（返工 2 轮仍失败、步数耗尽、反复卡住）时解锁 Lead 接管：只能改任务允许的文件，必须过同一套验收。

**权威动作不归写租约管.** 提交、推送、打 tag、发版、开或更新 PR、触发 CI 都要在派活时用 `authority` 明确授权那一个动作，否则 Sidekick 执行会被拒绝（`FUSION_WORKER_AUTHORITY_DENIED`）。改动验收之后你才说「提交推送」也可以：Lead 不自己跑 git（Worker 还占着写租约），而是把那个动作补授给同一张工作单（只增不减，记为修订），再让同一个执行者去跑。

**取整取证默认由 Lead 亲自做。** 只有你执行 `/fusion allow-explore <范围>` 明确授权后，才允许一次限定范围的 Sidekick 只读调查；这种调查不送工长、不派工，关键证据仍由 Lead 核验。

## 工长审查（可选）

组合可以额外配第三个模型：**工长**（Foreman）。它不干活，只在 Lead 定稿之后、Sidekick 开始之前，用**独立上下文**对着**真实工作区**审这份计划。

**它读代码，不是读描述。** 工长可以用 `read` / `grep` / `glob` 打开文件，也可以用宿主的 shell 跑验收里写明的命令（测试、lint、构建），从而自己确认「这条要求真被覆盖了」「这个检查真会失败」。它拿到的权限就是你选的模式；「只审不改」是提示词条款：不改方案、不修代码、不跑会改工作区的命令，坏了就报告而不是顺手修。

**每条结论都挂在代码上。** `blocking-concern` 必须带 `path:startLine-endLine` 引用，判 `ready` 必须列出它读过的范围。宿主逐个核对：路径必须在这个工作区内、文件真的存在、行号真的在文件里；任何一条对不上，整份结论作废并按「不可用」处理。核对通过的引用会附上文件摘要，记录里因此能证明确切读过哪一版字节。

它盯的是「测试全绿却还是不对」：没被任何检查覆盖的硬要求、太弱的验收判据、会假绿的具体场景、没有依据的设计决定、反例、尚未解决的关键假设、会改变外部行为的歧义。

**有分歧会怎样.** 派发被挡住，Lead 必须逐条回应：

- **接受**：改计划（brief、路径、验收条件），改完这份新候选再送下一轮审查；
- **覆盖**：**只有 `warning` 可以覆盖**，写清理由，理由进持久记录；一边覆盖一边偷改计划会被拒；
- **`blocking-concern` 不能覆盖**：它的意思是「这份计划会做出错的东西」，作者不同意不算证据。只能改到它不再成立，或者问你。

**这个循环自己往下走.** 接受意见并提交修订后的候选时，**下一轮审查由那次 `fusion_delegate` 调用直接发起**——不需要额外命令，也不需要你介入。轮次上限（默认 6 轮）只在 Lead 反复改都过不了审时才会撞到；一个任务最多花 8 次审查，到顶就停下来告诉你审计仍在反对什么，由你决定缩小范围还是放行。

**审不了就不派工，但先自己重问.** 一次审查要拿到裁决，而不是一次调用。线路返回了不能用的东西——键放错位置、引用比文件多一行、流断掉、进程重启把审查漏了——Host 会用**同一轮、同一候选**自动重问一次（最多两次），因为这只是采样事故，不是对计划的结论。**方案、路径、额度、输出上限这类设定问题不重问**：同样的问法只会得到同样的答案，重问只是白等。真的产不出裁决时记成「不可用」并写明原因，**不会**有候选计划在没被审过的情况下派出去；这时你从 `/fusion` 里三选一：

```
/fusion foreman-retry                  同一份方案、同一条线路再试一次
/fusion foreman-model <provider/model> 换一条线路重审这份方案
/fusion foreman-skip <理由>            明确放行：审查不可用/轮次用尽/预算用尽时派同一份候选
```

决定只绑定当前失败的那一份候选和那一轮。跳过不是审查通过；宿主自己的结构、路径、权限校验仍然生效。记录之后 Lead 会调用 `fusion_resume_plan` 用**原样保存**的那份方案继续，不会另写一份新方案来绕过。

**花费单独记账.** 工长调用记在 `foreman` 用途下，历史里每个任务能看到审了几次、多少 token、约多少钱、几条意见、接受/覆盖各几条。审查轮次不算 Sidekick 的返工轮次。

**开关.** 每个组合各自一个开关，默认关闭。打开后应选择能通过 Fusion 请求查证工具的模型线路，而不是能自行运行工具的 Agent。可以调推理强度、输出上限（新建工长默认 16384，上限 128000）和超时（可留空，显式配置最多 15 分钟）。

**Antigravity 与 ACP 工长均做独立会话与工具隔离。** Antigravity 工长不启动 `agy`，Fusion 使用 Antigravity 账户直接请求所选模型，只把当前候选及审查证据发给模型，不复用 Lead / Sidekick 的 CLI 会话，也不启用 Antigravity 自带工具或 MCP。ACP Agent 工长在临时空目录中开启独立会话，不挂载 Host 工具桥、切入只读问答模式、拒绝一切原生工具权限并在检测到原生工具调用时立即中止，所有查证请求统一由 Fusion 执行并做引用校验。若鉴权、配额或模型不可用，Fusion 会报告原因且不派工。

**一次形状修补，然后要么裁决要么报错.** 工长的答案是要逐键校验的：未知键、错位的 section、缺字段都会让整份审计被判为不可用，而不是被猜着读。为了不让一个放错的键作废一整轮审查，Host 在解析失败时会用**同一个候选、同一条线路、同一个时间窗**再发一个**无工具**回合，只把 Host 的确切校验错误告诉它，要求同一份审计改正形状；它不能被用来改判，修补后的答案仍走同一解析器与引用校验，第二次仍不合规就直接报错不再追问。契约本身也随候选一起发出（`FOREMAN_ASSESSMENT_OUTLINE`），明确写出 `acceptanceAudit` 与 `decisionChallenges` 是兄弟节点。

**怎么看当前进程跑的是哪版流程.** 插件加载时会把这份循环的参数记进账本（`fusion:review-loop`），`/fusion status` 也会显示 `reviewLoop`：`rounds` / `reAsk` / `resumeAfterRestart` / `taskReviewBudget`。1.6.0 是 `6 / 2 / 2 / 12`。重启后如果这组数字还是旧的，说明加载的还是旧 bundle。

不用开会话也能查：

```bash
sqlite3 ~/.dsh/plugins/dsh-agent-studio-fusion/state.sqlite   "select json from documents where id='fusion:review-loop'"
# 期望：{"schemaVersion":1,"rounds":6,"reAsk":2,"resumeAfterRestart":2,"taskReviewBudget":12}
```

**进程重启不会让你重敲命令.** 审查进行中 Host 被停掉时，请求还在账本里、模型一个字都没答 —— 这份计划等于还没审过，不是审查失败。下一次 `fusion_delegate` 会自己把同一轮续上（账本里记成 `auto-resume:` 的 retry，和用户敲的命令区分开），用完两次仍被重启打断才停下问你；次数按账本统计，所以反复崩溃也不会无限续。

**走到头的那几种情况，都由你放行.** 审查产不出裁决、一份计划的轮次用尽、一个任务用尽审查预算——这三种「不能再自动往下走」的状态，`/fusion foreman-skip <理由>` 都能一次性放行**同一份已审过的候选**：记一条跳过记录（含理由、轮次、候选摘要）后直接派工，不再重审、也不丢审计结果。别的状态（还有下一轮可走）不放行，因为回答它比跳过它便宜。

**改设置什么时候生效.** 组合本身是冻结的：一条会话一旦选定组合，Lead、Sidekick 和提示词就固定下来，任务记录、检查点与会话用量都绑定这个摘要。工长不算这份身份——它不持有会话、每次审查都带明确线路——所以保存新工长后，这条会话的**下一个任务**就会用它；当前任务里等待决定的候选仍用 `/fusion foreman-model` 指定。

**选型与验证。** 本机 `gz/gpt-6.2-sol` 已通过真实网关的最小工长验收；`gz/deepseek-v4.1-flash` 有实际审查成功记录，但最近的同类验收曾中止，优先用 GPT。需要复测时，可显式开启 [工长线路验收](native-tests/foreman-routes.spec.ts) 的 `FUSION_FOREMAN_LIVE=1`，并从受控环境提供 `FUSION_FOREMAN_GATEWAY_URL` 和 `GZ_API_KEY`。验收只发送合成候选与临时证据，不派工。`devin/*` 走 ACP 时也已就绪（本机实测通过），但每次审查都会开一个隔离的空目录会话并计入该账户用量。Antigravity 的 `gemini-4-hydrogen` 同样已本机实测通过：后端按推理强度发布实体（`gemini-4-hydrogen-high`），Fusion 会按目录里的 efforts 拼回该实体名，裸基础 id 不会被当作模型发送。

## 命令与工具

你在输入框里能用的：

| 命令 | 作用 |
|---|---|
| `/fusion status` | 任务阶段、控制状态、模型调用数、未收尾的操作、花费、工长审查状态（含原因） |
| `/fusion pause` / `resume` | 暂停 / 恢复当前任务 |
| `/fusion recover <检查记录>` | Host 重启后核对中断的工具操作；确认命令与子进程都已停止时加 `--effects-stopped` |
| `/fusion allow-explore <范围>` | 授权一次限定范围的只读调查（不送审、不派工） |
| `/fusion foreman-retry` | 重试失败的那次工长审查 |
| `/fusion foreman-model <provider/model>` | 换线路重审同一份方案 |
| `/fusion foreman-skip <理由>` | 放行一份不能再自动往下走的候选（不可用、轮次用尽、预算用尽） |
| `/fusion off` | 退出 Fusion，恢复成普通单模型会话 |

Lead 在会话里能调用的（Sidekick 只有其中一部分）：

| 工具 | 作用 |
|---|---|
| `fusion_plan_discussion` | 开启 / 结束一次需要和用户讨论的规划（`/grill-me` 会自动开启） |
| `fusion_delegate` / `fusion_delegate_text` | 把定稿方案交给 Sidekick（需要工作区 / 纯文本） |
| `fusion_rework` | 继续同一个 Sidekick，可以补授 `authority`、追加 `allowedPaths`、修正 `checks` |
| `fusion_explore` | 在你授权范围后发起一次只读调查 |
| `fusion_wait` | 读取已保存的报告和验收结果（不会把已结束的执行者再跑起来） |
| `fusion_review_result` | 记录验收结论（accept / rework / needs-decision） |
| `fusion_takeover` | 宿主解锁后接管修复 |
| `fusion_submit_result` | 交回结果（接管时由 Lead 用，平时是 Sidekick 用） |
| `fusion_read_state` / `fusion_read_evidence` | 读任务记录 / 读证据（diff、检查回执） |
| `fusion_resume_plan` | 用户记录恢复决定后，用原样保存的方案继续 |
| `fusion_finish_direct` | 结束整个直接任务（讨论或审查未完成时会拒绝） |
| `fusion_declare_runtime` | Sidekick 声明需要保留的后台进程 |

## 状态与数据

- **状态面板**：侧边栏 Fusion → 当前任务的阶段、验收、花费、工长审查（`审查中 / 就绪 / 有分歧 / 不可用` + 第几轮 + 接受/覆盖条数）。
- **数据位置**：默认 `$DSH_HOME/plugins/dsh-agent-studio-fusion/state.sqlite`（`DSH_HOME` 默认 `~/.dsh`）。用 `databasePath` 可以改。旧包 `dsh-fusion` / `dsh-model-fusion` 的数据在首次启动时自动迁移。
- **历史与花费**：历史里每个任务都能看到两个角色各自的 token、按价目折算的花费，以及相对「全用 Lead」的省下多少。

## 常见报错

| 报错 | 意思与处理 |
|---|---|
| `FUSION_LEAD_WRITE_CONFLICT` | 另一个角色正持有写租约。这是并发保护，不是权限缺失：读和搜索照常，等它交回或走 `fusion_takeover` |
| `FUSION_LEAD_TAKEOVER_LOCKED` | 接管还没解锁：需要返工轮次 + 检查仍失败、步数耗尽或反复卡住 |
| `FUSION_LEAD_DELEGATE_FIRST` | 这个工作流要求把执行交给 Sidekick；先 `fusion_delegate` |
| `FUSION_SIDEKICK_PROTOCOL` | Lead 试图伪造「交报告 / 直接结束任务」这类只有 Sidekick 该发的动作 |
| `FUSION_WORKER_AUTHORITY_DENIED` | 提交/推送/发布这类动作没有被工作单授权。用 `fusion_rework` 的 `authority` 补授 |
| `FUSION_TAKEOVER_REQUIRES_REWORK` | 接管前需要先有一份实现报告和一条 rework 审查结论 |
| 工长审查「不可用」 | 见上一节的三个 `/fusion` 命令；不会派工 |

## 限制（写清楚，别猜）

- **Lead 和 Sidekick 同时改同一个文件的窗口仍然存在。** 程序只挡住「另一个角色持租约时的写入」；两者都空闲时，靠提示词。
- **Code Mode 下 `run_code` 不受写租约约束。** Code Mode 把所有工具调用都包进 `run_code`，租约看不到程序内部，所以只能靠提示词约束。
- **Lead 与 Sidekick 的线路不会中途更换。** 它们属于这条会话的身份（Lead 是你选的模型、Sidekick 绑定着一个持久的 Worker 会话），换它们等于给已经跑过的任务重新贴标签，所以只在重新选择 Fusion 时生效。**工长可以中途换**：组合保存后，会话的下一个新任务会自动采用新工长，旧任务保留它当时冻结的配置与摘要；仍在那份候选上等待决定的审查，用 `/fusion foreman-model <provider/model>` 单独指定。
- **工长跑命令可能有副作用**（例如测试写缓存或快照）。它被要求不修改工作区；宿主在审查结束后会比对工作区快照，快照变了就拒绝派工（`The workspace changed during plan review`），但不会逐文件报告漂移。
- **验收命令由宿主执行，失败重试策略有限**：同一份检查连续失败会被退回一次，之后交给 Lead 判断。

## 开发

```sh
pnpm install
pnpm typecheck                            # tsc --noEmit
pnpm exec vitest run                      # 单元测试
DSHX_HARNESS=<dsh 源码 checkout> pnpm test:host   # 用真实 Host 包跑的 native 测试
DSHX_HARNESS=<dsh 源码 checkout> pnpm build        # 重建 lib/（Host 模块 + Web 客户端包）
```

`lib/` 是随仓库一起发布的构建产物；改了 `src/` 之后要重建它，否则运行中的 Host 加载的还是旧代码。发布流程见 [RELEASING.zh.md](RELEASING.zh.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [INSTALL.zh.md](INSTALL.zh.md) | 安装、迁移、桌面版 |
| [CHANGELOG.md](CHANGELOG.md) | 每个版本改了什么、验证了什么、没验证什么 |
| [RELEASING.zh.md](RELEASING.zh.md) | 发版步骤 |
| [docs/PLAN-LEAD-FOREMAN-V2.md](docs/PLAN-LEAD-FOREMAN-V2.md) | Lead / 工长流程改造的计划与阶段状态 |
| [docs/FOREMAN-WORKFLOW-PLAN.md](docs/FOREMAN-WORKFLOW-PLAN.md) | 工长工作流的历史设计提案（现行规则以本文为准） |
| [docs/FOREMAN-BACKGROUND-REVIEW.zh.md](docs/FOREMAN-BACKGROUND-REVIEW.zh.md) | 工长改为后台子会话审查的实施计划（评审稿） |
| [docs/DEVIN-LOCAL-FUSION.md](docs/DEVIN-LOCAL-FUSION.md) | Devin CLI 的 Fusion 二进制取证与本仓库逐项对比 |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | 支持的 Host 版本与兼容性说明 |
| [docs/EVIDENCE.md](docs/EVIDENCE.md) | 证据链说明 |

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。Antigravity 与 ACP 的归属说明见 [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md)、[docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md)。
