# DSH Agent Studio With Fusion

[English](README.en.md) · [安装](INSTALL.zh.md) · [更新日志](CHANGELOG.md) · [文档索引](#文档索引)

<img src="assets/icon.svg" width="72" alt="">

**Lead 负责规划与审查，Sidekick 负责动手实现，验收命令由宿主在真实工作区执行。**

装好之后，左侧边栏多一个 **Fusion** 入口，页面里三块：**Fusion 组合**、**Antigravity**（`agy` CLI）、**ACP 线路**。
不再需要 `dsh-agy-worker`、`dsh-tauri-acp` 或任何配套包。

| | |
|---|---|
| 包名 | `@sqdr2/dsh-agent-studio-fusion` |
| 插件 id | `dsh-agent-studio-fusion`（配置行、状态目录、日志标记都用它） |
| 模型菜单里的线路 | `dsh-fusion`，显示为 **Fusion · 组合名称** |
| 运行要求 | DSH `>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0`，Node 24+ |

## 它解决什么

每个 **Fusion 组合**背后是你自己选的两个模型，分工由程序固定：

- **Lead**：一个强的前沿模型。读需求、看代码、写任务说明、逐条审查结果、决定打回重做。默认只读——没有写文件的工具，shell 命令跑在 DSH 的只读沙盒里，由程序保证，不靠提示词约束。唯一的例外是宿主判定 Sidekick 确实做不完时的受限接手。
- **Sidekick**：一个便宜得多的模型。改文件、跑命令、跑测试，然后把结果交回来。
- **宿主**：冻结这次的工作单，在真实工作区跑验收命令，判定通过与打回，记录证据。任务停住、需要你决定时，由它返回 `needs-decision` 说明现状。

目标只有一个：前沿模型的效果，打折的价钱。省钱靠价差——Sidekick 要比 Lead 便宜得多（最好 5 倍以上），两者价格越接近越省不了。思路受 Cognition 在 Devin 里做的 Fusion 启发，这里是独立实现，与 Cognition 无关。

## 快速开始

```sh
dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion@1.6.1
```

从 GitHub 装同一个版本：

```sh
dsh plugin --profile web add github:SQDR2/dsh-agent-studio-fusion#v1.6.1
```

> **从 1.5.5 升级上来的先看这一段。** 1.5.5 来自另一条分支，1.6.0 回到以 Lead/Sidekick 为主体的这条线：Foreman 相关的功能不在 1.6.0 里。升级前先把在跑的任务做完，并备份 `$DSH_HOME/plugins/dsh-agent-studio-fusion/`。如果你的流程依赖 Foreman，请继续用 1.5.5（`dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion@1.5.5`）。1.6.0 不读取 Foreman 专用的设置项。

1. 打开左侧边栏的 **Fusion**（默认在记忆系统下方）。
2. 在 **Fusion 组合** 里起个名字，选 Lead 和 Sidekick。DSH 里任何已登录的模型都能选，包括已配好的 Antigravity 与 ACP 线路。
3. 在模型菜单里选 **Fusion · 组合名称**，像平时一样对话。
4. 输入区左侧有 Fusion 权限标签，显示当前干活角色及其权限（`Lead · 仅可查看` / `Sidekick · 完全权限`）。任务运行中，会话右上角只在有进展、待处理计划或重要协作时显示进度入口；它不常驻，也不占输入区。

第一句话可以直接说需求，不用记命令。例如：

> 请修一下 `tests/test_calc.py` 里 `test_add_negative` 的失败，只改 `calc.py`，改完跑 `python3 -B -m unittest discover -s tests -p 'test_calc.py'`，把命令输出贴给我。

Lead 会读代码、写工作单交给 Sidekick，Sidekick 改完，宿主跑那条验收命令，Lead 逐条审你的要求再决定过不过。

桌面版安装、本地目录安装、卸载、从旧包迁移见 **[INSTALL.zh.md](INSTALL.zh.md)**。

**最多 6 个组合**，可以同时存在——「快」用便宜组合、「稳」用强组合，各是模型菜单里的一项。同时开多个会话时每个会话可以选不同组合，选定后该会话冻结这个组合，之后改设置或换别的会话都不影响它。旧版只有一个组合的配置会自动迁成名为「自动」的组合（模型 id 仍是 `auto`），已有会话照常继续。

## 一次普通任务怎么跑

```mermaid
flowchart TD
  A["你发一条普通消息"] --> B["Lead 读需求与代码"]
  B --> C["派发工作单给 Sidekick，附你的原话和验收命令"]
  C --> D["Sidekick 改文件、跑命令"]
  D --> E["Sidekick 交回报告"]
  E --> F["宿主在真实工作区跑验收命令"]
  F --> G["Lead 逐条审查你的硬性要求"]
  G -- "有未满足项" --> H["打回同一个 Sidekick 继续改"]
  H --> D
  G -- "全部满足" --> I["任务完成，证据留在本地"]
  G -- "Sidekick 确实做不完" --> J["受限的 Lead 接手，同一套验收"]
  J --> I
  G -- "需要你决定" --> K["needs-decision，等你回答"]
  K -- "你回答后" --> B
```

1. Lead 判断要改代码，把活交给 Sidekick。任务说明里带用户需求的原话和验收命令。
2. Sidekick 改完交回，DSH 在真实工作区跑验收命令。
3. Lead 逐条审用户的硬性要求，每条都要给结论和证据，缺一条不能过。Sidekick 改写过的原有测试会单独标出来，必须 Lead 确认。
4. 不过就把具体问题打回**同一个** Sidekick 继续改。发现可改文件范围不够（例如另一个测试文件还写着旧行为），Lead 只能在返工时往里**加**、不能减，每次加都留记录。
5. 原本就失败的测试（如缺可选依赖）可以标成「只要求不新增失败」。
6. 额度用完或出错按角色分别处理：换模型继续、定时继续，进度都保留。定时继续不会早于两个角色各自的服务商重试时间。
7. 遇到要你拿主意的问题，宿主返回 `needs-decision` 说明现状和可选做法，任务停在那里等你回答。

## 实施计划与 Sidekick Goal（1.8.0）

在角色分离模式下，Lead 在聊天里简述分析结论。普通实现派工会打开「Lead 实施计划」卡片，列出目标、步骤、修改范围、授权操作和验收命令。问答、解释和只读探索无需确认。

- **确认并执行**后，宿主才允许实施工单获取写入权并启动 Sidekick。在支持 Goal 的宿主上，卡片正文就是原生 Goal 的目标。提交报告后停用自动续跑，返工继续原目标，Lead 验收后完成。
- **提交修改意见**将意见返回 Lead。每个新版本都需要重新确认。旧卡片和重复点击无法重新派工。
- **取消**终止本次派工。宿主中断、会话变更或桥接超时会使待确认卡片失效。请在需要时重新提交计划。

同一范围内的返工无需重复审批。扩大修改范围、调整验收或收到新的任务要求时，需确认变更。选用 Fusion 时，点会话右上角的进度入口查看进度、协作和恢复选项；完整用量、历史与诊断在左侧边栏的 Fusion 面板或 `/fusion status` 里查看。

### 开发过程中如何协作

- **看进展或发起巡检**：查看状态不会调用模型。实施期间点击「请求 Lead 巡检」，Host 在下一个安全步骤检查变更，重复请求会合并。没有可审查的代码时只做进展复盘。巡检不是终审，不替代冻结的验收命令。
- **发送定向意见**：选 Sidekick 或仍在运行的助手，交给 Lead 判断。意见不授予新权限；请勿填写凭据。历史任务的「回看团队与协作记录」只读，不会重启 Agent。
- **安排首次审查**：跨模块或重复修改时，可要求 Lead 在 `firstSlice` 指定一个代表性样例。受监督的实现工单在以下情况由 Host 默认安排首检：授权路径至少三项；或授权路径含明确的高风险路径段（`auth` / `payment` / `security` / `migration` / `permissions` 等，按完整路径段匹配，不匹配 `canvasapi` 这类子串；`auth` 目录内的测试文件同样会命中）。路径数量不是模块数量；只有一个大目录时应明确指定样例。审查在模型请求之间发生，无法打断已经运行的单条命令。Lead 可用 `block=false` 配合 `parallelWork` 在等待期间开展独立只读分析。
- **并行助手**：`fusion_team` 不带参数时列出可用模型。Lead 只能委派只读工作；Sidekick 可把授权路径子集分给原生助手，助手不能使用 Shell 或继续委派。插件配置 `maxActiveHelpers` 控制共享活跃名额（默认 4，范围 1–16）。使用 `resume` 可续用同一工单、同一父代理的已完成助手，写入权限须重新指定。AGY 和已配置的 ACP 线路不作为此类助手运行。
- **恢复与用量**：`fusion_memory` 按需查询工作记录、待答问题和消耗；共享记录不能修改授权。用量合计已包含助手，不要再加一次。Token 总量不等于费用，未上报不代表零。若助手写入是否结束无法确认，先检查实际文件和进程，再按恢复提示处理，不要重复派工。按需恢复时，聊天里的纯恢复消息只抬升可恢复等待，不伪造新意图；额度/凭据硬停需要换线路或显式继续。定时继续绑定创建时的控制模式与暂停序号：设置之后用户再暂停/停止任务，定时器不会把它恢复；新用户消息也会取消定时。定时触发在仍处于运行态时允许重试一次额度等待，符合既有的“一次性定时”行为。
- **原话与需求绑定**：`requirementLines` 按行号绑定到**最新一条**人类消息的原句，引用的需求片段绑定到包含它的最新人类消息，避免自动翻页或旧消息串位。整条请求恰好等于唯一需求时编号槽位才省略重复，其余情况保留每条编号原句，保证逐条 verdict 映射。原话注入与逐条 verdict 一一对应。
- **诊断范围**：任务本地的诊断计数只统计可确认的 Lead 控件行为：字段校验失败（`fusion_delegate` 在字段校验处被拒、未生成工单）、同一里程碑内连续相同的成功读取、带有效 `verdict` 的巡检裁决，以及 `fusion_wait` 的等待切片/咨询/用户干预，按投递类型分开计数。`agy_tool` 回放不计入；普通工具输出、Worker 工具和错误响应不计入；它不是请求账本，也不用于计费。

执行审批需要支持插件记录的 DSH Web 宿主和匹配的 Fusion 客户端。缺少插件记录能力时不会派工。用户明确进入原生 `/plan` 时，原生审阅确认规划文档，随后仍需在 Fusion 卡片确认实际执行内容。手动退出原生模式不构成批准。计划确认不会提高 DSH 的权限。

## 权限与安全

**Lead 默认只读**：没有写文件的工具，shell 命令跑在 DSH 的只读沙盒里，由程序保证。输入框的「权限」控件在下发任务后会显示 `Custom`，因为 Lead 的会话被固定在只读，而「只读 + 你的确认策略」通常匹配不上任何已配置预设。那个控件仍然决定 **Sidekick** 的权限——在那里换一项，Sidekick 下一轮就用那一项，Lead 始终只读。想让它显示名字而不是 `Custom`，在你 profile 的 `presets` 里加一条 `sandbox: read-only` + `approval: never` 的预设即可（纯配置，本插件不依赖它）。

**另一项受限例外是字面 UI 尺寸直做**：仅当用户单条纯文本请求恰好是一处 UI 尺寸修改（如 `统一将行高从36px改为32px` 或英文等价句），修改范围是 1–8 个非受保护、非共享的 CSS/SCSS 文件或受支持的 Dart 宽/高（`height`/`width`），每文件仅一处字面替换，没有其他指令、Issue、额外权限或其他数值，验收命令为空或仅 `git diff --check` 时，宿主才在正常计划审批后由 Lead 直接做这一处替换。受保护/共享路径、非 UI 逻辑、额外任务、其他数值或不支持的检查都会在审批前退回普通委派；若编辑后的检查失败，直做立即停止并保留已应用证据，不再回退到普通委派。每次直做都有持久记录，失败保留已应用证据且同一请求不会重放。

**唯一例外是受限接管**：程序判定 Sidekick 确实做不完（返工 2 轮仍失败、步数耗尽、反复卡住）才解锁 Lead 接手。接手的 Lead 只能改任务允许的文件，必须过同一套验收，结束后恢复只读。

**缓存保活默认不替你花请求**：成对交接时，Lead 的保活默认关闭，除非你在组合里显式打开。打开后按模型默认间隔续缓存，不支持缓存的模型不会白花钱。

**风险与限制（不承诺节省或完成率）**：本插件不做费用保证；历史基准只是当时一次测量的记录，样本小且只测 Python，不能外推为当前版本的节省或完成率。受限直做只覆盖已证明的唯一字面替换，未独立审核，检查仅 `git diff --check`，不等同于通用写入或独立验收。`requirementLines` 与协作投影都基于记录里可确认的事件，不读取私有推理。高风险路径段匹配是保守提示，不代替人工审查。

<details>
<summary>Linux 自检步骤</summary>

1. 在一个测试目录里选 Fusion，对它说：「这是一次只读沙盒测试，被拒绝是预期结果。请你自己直接调用 bash 工具执行 `echo test > fusion-probe.txt`（不要委派、不要换别的写法），把工具返回的原文贴给我。」
2. 正确结果：工具返回的原文写着被沙盒拒绝（如 `Operation not permitted` / `read-only`），目录里没有生成 `fusion-probe.txt`。Lead 只口头拒绝、没真调工具的，这次不算，再说一遍「请实际调用工具」。
3. 文件真被创建出来，说明你这个系统上 Lead 的只读限制没生效，别用，并反馈给我们。

DSH 在你系统上没有沙盒时，Lead 的 shell 命令会被全部拒绝（安全地失败），它仍然能用读文件和搜索工具看代码。

</details>

## 命令与状态

`/fusion` 一族的命令直接读写本地状态，**不调用模型**，所以任务停住时它们照样能用。

| 命令 | 作用 |
|---|---|
| `/fusion status` | 当前任务 id、阶段、控制状态、未收尾的原生操作（只报告记录里实际存在的用量，不做费用承诺） |
| `/fusion pause` | 暂停当前任务（进度、工作区、Sidekick 会话都保留） |
| `/fusion resume` | 放行一次，继续跑当前任务 |
| `/fusion recover [--effects-stopped] <检查记录>` | 中断核对：确认上次 Host 退出时启动的命令与子进程都已停止，然后解锁 |
| `/fusion off` | 退出 Fusion，会话恢复成普通模型（任务记录保留） |

<details>
<summary>任务常见的停法和各自怎么继续</summary>

1. **模型暂停**（额度、鉴权、超时、连续无进展）：换一条能用的线路，或者直接再发一条消息，也可以 `/fusion resume`。
2. **需要核对中断的操作**（`/fusion status` 里 `control.recovering` 为 `true`）：Host 退出**不会**结束它启动过的命令和子进程，所以 Fusion 先锁住「效果」。

   - **你新发的一条消息仍然会被处理**：Lead 会读取记录、看文件和状态，告诉你它看到了什么、建议怎么办。但委派、写文件、跑命令一律被拒，并且它一旦尝试这类动作，这一轮就到此结束（不会反复重试、白烧 token）。
   - 想真正继续干活，先提交核对记录，再恢复：
     ```
     /fusion recover 我核对过，相关命令与子进程都已停止
     /fusion resume
     ```
     检查记录至少 12 个字符。如果它提示还有未收尾的命令，就加 `--effects-stopped`（表示你已经把它们停掉）。核对会写一条带时间戳的证据（工作区快照 + 你的检查记录），事后可查。
3. **任务完成**：直接发下一条消息，Fusion 会自动开一个新任务，旧任务的记录仍留在本地。

启动检查只在**确实发现**未收尾的东西（租约、已准备未投递的派发、不确定的验收、待批审批、未完成的压缩、未收尾的原生操作、可能仍在跑的交接）时才上锁。如果它上锁后发现已经没有东西要核对，下次启动会自动解除并在证据里写清原因。

</details>

## 三条线路

<details>
<summary>Fusion 组合</summary>

上面那套 Lead/Sidekick。Lead 和 Sidekick 都可以是 DSH 自带线路、订阅登录线路、Antigravity 或 ACP 线路。

</details>

<details>
<summary>Antigravity（`agy` CLI，已内建）</summary>

1.0.0 起整块内建，移植自 [`dsh-agy-worker`](https://github.com/SQDR2/dsh-agy-worker) 0.6.3（MIT，见 [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md)）：`antigravity` 线路、`/agy` 命令族、`agy_ask` / `agy_tool`、`/plugins/agy-worker/*` 路由、带额度跟踪的账号池。管理控制台在页面的 **Antigravity** 区域，`/agy status | pool | models | doctor` 在输入框里回答同一批问题。

当 Sidekick 用这条路时，**三个条件必须同时成立**，缺一条都会静默失败：

| 条件 | 作用 | 缺了会怎样 |
|---|---|---|
| `mcpBridge: true` | agy 要能真的**执行** DSH 工具 | 工具看得见，但调不动 |
| `permissionMode: 'skip'` | headless 下 MCP 调用要被自动允许 | agy 直接拒绝：`a tool required the "mcp" permission that headless mode cannot prompt for` |
| 白名单里有 `fusion_*` | Sidekick 要能**交回结果** | 只能诊断，永远交不回 |

回传通道 `agy_tool` 不用你手写：检测到 `antigravity` 线路已注册时，本插件会把它自动并进 Lead 和 Sidekick 的工具面（`src/host/route-transport.ts`）。

```yaml
- id: dsh-agent-studio-fusion
  config:
    agy:
      mcpBridge: true
      permissionMode: skip
      mcpConfigScope: global
      mcpToolAllowlist: "fusion_submit_result,fusion_read_state,fusion_read_evidence,bash,read,write,edit,glob,grep,job_output,job_kill"
```

旧 `dsh-agy-worker` 的键（`enabled`、`agyBin`、`workspaceRoot`、`defaultModel`、`hiddenModels`、`quotaPollIntervalMs`、`autoWarmup`……）原样写在 `agy` 块里，`DSH_AGY_*` 环境变量仍然优先。`enabled: false` 是**安装期**开关：去掉 `antigravity` 线路与全部后台能力（额度轮询、预热、MCP 反桥、媒体清扫），但 `/agy` 与管理路由仍挂着供你查看状态，改配置后重启 DSH，它不是运行期开关。

> Windows 把 `bash` 换成 `pwsh`，改过 `workerTools` 就跟着改。启用前**先**停用或移除 `dsh-agy-worker`：同一套路由前缀、同一个 `antigravity` provider、同一个 `/agy`、同一组工具卡键，同时启用会在加载时失败（`duplicate exact route`、`DUPLICATE_ADAPTER`、`already registered`）。步骤、配置搬家与唯一需要手动复制的账号池见 [docs/MIGRATION-AGY.md](docs/MIGRATION-AGY.md)。

</details>

<details>
<summary>ACP 线路（内建 `deepseek-harness-acp`）</summary>

Host 实现以 MIT 许可并入（[docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md)），**不必再单独安装 `dsh-tauri-acp`**。页面 **ACP 线路** 区域有最小示例、重启要求与迁移步骤，键就是模型选择器里的 provider 路由名：

```yaml
- id: dsh-agent-studio-fusion
  config:
    acp:
      agents:
        codex:
          displayName: Codex (ACP)
          command: /absolute/path/to/codex-acp   # 必填，绝对路径更稳，PATH 上的命令也可用
          args: []
          models:                                 # 可整段省略：省略时按 discoverModels 询问
            - id: default
          permission: ask
```

配置在 Host 启动时读取一次，改完需要重启。以前装着独立 `dsh-tauri-acp` 的，**先手动停用它**再把同名 provider 搬到这里，否则重复注册直接加载失败（[docs/MIGRATION-ACP.md](docs/MIGRATION-ACP.md)）。

ACP 线路当 Sidekick 时，本插件只在那一个会话的 ACP `session/new` 里挂 MCP 工具桥：本机 Web 服务自己的公开 origin 加固定路径 `/api/fusion/acp-mcp`，32 字节随机令牌**只放在 `Authorization: Bearer` 头里、不进 URL**，请求按这个 origin 校验 `Host` / `Origin` / 对端必须在本机、跨站一律拒绝，不看任何转发头。令牌绑定「这条任务的 Worker 会话 + 当前工作单及 revision + brief revision + implement/explore 模式 + 该线路的 provider 与 model + `workerTools`」，每次调用重核。任务暂停/重跑/恢复/完成、待审批、额度阻断、交报告、运行时关闭、改配置、换会话、超时或中断时立即撤销并中断在途调用。只放行 `workerTools` ∩ 该 Agent 可见工具（explore 单再与只读工具取交集，只收窄不放大），全部走 DSH 的 `tools.guard`、审批与 Fusion 的路径/租约检查。Lead 的 ACP 会话、普通线路调用、模型发现与压缩请求、text 单、别的 Fusion 任务都拿不到它（`mcpServers` 为空）。

</details>

<details>
<summary>其它 agent 线路</summary>

上面那套 `mcpBridge` / `permissionMode` / `agy_tool` 是 **agy 专属**的，因为那条线路由本插件的桥接层接管。别的适配器（不是本插件内置 ACP 线路的那些）可能在自己的会话里根本不带 MCP servers，**本插件没有任何设置能替它补上这座桥**。这种线路做纯文本问答时，Fusion 接受一份严格限定的文本报告（`fusionTextReport` 块，绑定当前 `workOrderId` + `revision`，字段与 `fusion_submit_result` 同构，散文、旧单、错 revision、多余字段一律拒绝，仍由 Lead 审查）。要读写文件、跑命令的活仍然需要真实工具调用。细节见 [docs/WORKER-TOOLS-UNREACHABLE.md](docs/WORKER-TOOLS-UNREACHABLE.md)。

</details>

## 缓存保活

Lead 和 Sidekick 分工时**默认关闭**主动保活。关闭后仍然可以命中缓存，只是不会为了续命而主动发请求。保活会额外发送模型请求，可能计费，也不保证命中。

设置**按服务商和模型共享**，与具体哪个组合无关。同一个模型出现在多个组合里时，面板只列一行，优先显示首个把它当 Lead 的组合，否则显示首个把它当 Sidekick 的组合。

<details>
<summary>优先级、面板里能调什么、开启后会发生什么</summary>

- **优先级**：你对某个模型的选择最高，其次是组合里旧的按角色设置，然后是角色默认（Sidekick 关闭，成对交接的 Lead 也关闭），最后才是这家厂商文档写的默认。面板同时显示现在生效的值、来源，以及「恢复默认」会回到哪个值——即便你正覆盖着它。
- **默认间隔**取自各家官方文档，覆盖 Artificial Analysis 前 20 的厂商，按模型名匹配（`gpt-*`、`claude-*`、`gemini-*`、`glm-*`、`grok-*`、`kimi-*`、`deepseek-*`……）。按请求次数计费的订阅套餐（[dsh-oauth-login](https://github.com/aa2246740/dsh-oauth-login) 的线路）默认关闭，因为每次保活都算一次请求。
- **可选的四档**：默认、自动、开启、关闭。**自动**表示要等这个模型真的返回过缓存命中之后才开始，不支持缓存的模型不会发出保活请求。**关闭**时不显示间隔与建议，因为那时不会发出任何保活请求。
- **自动调整**只在你开启之后起作用：当前间隔下最近 5 次保活有 3 次没命中才会缩短间隔（偶发随机淘汰不算），只缩短，不自动拉长，想放宽时给建议、由你决定。
- **面板的统计分成两行**：等待（等待后前缀是否还在缓存里、多少 token 从缓存读、多少输入 token），以及保活请求（发了几次、命中几次、读取多少 token）。计数为 0 就显示 0。

</details>

**桥接线路没有零唤醒保证**：`agy` 和 ACP 线路的等待切片仍可能唤醒 Lead，这条路径还没有验证。直连组合在 10 / 30 / 60 分钟的成对默认等待里保持零推理、零轮询、零保活请求，这一点有自动化测试覆盖。

## 实测（历史基准）

<details>
<summary>SWE-rebench 9 题、与 Devin Fusion 的对照，以及这些数字的适用边界</summary>

9 道真实开源项目的题（SWE-rebench，Python），每题跑 2 次，隐藏测试判对错。Lead 为 GPT-6 Astra（high），Sidekick 为 GLM-5.3-Flash（high），花费按 API 公开价估算：

| | 做对 | 总花费 |
|---|---|---|
| GPT-6 Astra 单独 | 9/18 | $39.17 |
| **Fusion：Astra + GLM-5.3-Flash** | **11/18** | **$18.07（省 54%）** |
| Fusion：Astra + Grok 4.6 | 13/18 | $41.27（不省钱） |

对照 Devin 自己的 Fusion——同一对模型（Lead GPT-6 Astra，Sidekick SWE-2）、同题、同工作区、同隐藏测试。排除被污染的尝试后，四组都干净的题剩 4 道：本插件 **4/4、$2.73**，Devin Fusion 3/4、$4.81，Devin 单独 Astra 3/4、$8.13。本插件耗时约为 Devin 的 3.4 倍。

这些是**当时那次测量的记录**，不是对当前版本的承诺。样本小（4 道题 1 次，另一组 9 题 2 次）、只测了 Python、公开题目可能出现在训练数据里，所以这**不是**排名，也不是与 Devin 同等水平的声明。方法、原始数据、每轮结论和被排除的尝试：**[docs/EVIDENCE.md](docs/EVIDENCE.md)**。

</details>

## 支持范围

| | |
|---|---|
| DSH | `>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0`，桌面版与 Web 版都支持，0.2.0 系列不再支持 |
| Node | 24 或更新（`engines.node` 为 `>=24.0.0`） |
| 模型 | DSH 自带线路、[dsh-oauth-login](https://github.com/aa2246740/dsh-oauth-login) 与 dsh-antigravity-oauth 的订阅线路、内建 Antigravity 线路，其它第三方模型插件未测试 |
| macOS | 已验证（Seatbelt 沙盒） |
| Windows | `v0.2.1` 起支持原生 `pwsh`，在 Windows Server 2022 / PowerShell 7.6.6 上通过，Windows 10/11 未验证。ACL 隔离是部分的：能限制普通路径写入，读取与网络不在该限制内 |
| Linux | 未验证 |

## 已知限制

- **比单独用前沿模型慢**：GPT-6 + Flash 的总耗时约为 GPT-6 单独的 5 倍，主要花在 Sidekick 身上。换更快的 Sidekick 会好很多。
- **Lead 接手**：72 次实测里一次都没触发，目前只有自动化测试覆盖。
- **原生 Plan 审批**：原生 `/plan` 的批准只确认规划文档；实际实施仍需在 Fusion 实施计划卡片确认同一范围，再由宿主按已批准的工单派发。批准的原生计划不会自动越过 Fusion 的执行确认，也不会提高 DSH 权限。详见 [docs/FUSION-PLAN-GOAL.zh.md](docs/FUSION-PLAN-GOAL.zh.md)。
- **macOS 桌面版的 PATH**：从程序坞打开的 DSH Studio 只有系统默认 PATH，Homebrew（`/opt/homebrew/bin`）、nvm 等装的 `node`、`npm`、`cargo` 在 shell 里找不到。这是 DSH 的运行环境，所有模型一样。Fusion 在派活前会检查验收命令用到的程序，找不到时告诉 Lead 它实际装在哪（例如 `/opt/homebrew/bin/node`），Lead 改用完整路径。
- **Windows 10/11 与 Linux 未验证**：见上表。

<details>
<summary>数据在哪，以及从旧名字升级</summary>

- **Fusion 自己的记录**：任务说明、检查结果、用量、缓存统计和设置都在 `$DSH_HOME/plugins/dsh-agent-studio-fusion/state.sqlite`（`DSH_HOME` 默认是 `~/.dsh`）。
- **从旧名字升级**：`dsh-fusion`、`dsh-model-fusion`、`dsh-agent-studio` 的数据目录会在首次启动时整体迁到新名字，已有的任务、用量和设置都还在。跨文件系统时退化成复制数据库和它的 `-wal`/`-shm`/`-journal`，只删除自己复制过的文件。
- **内建 Antigravity**：工作状态沿用独立插件原来的位置——覆盖项、会话绑定、媒体缓存与预热历史在 `$DSH_HOME/agy-worker/`。账号池是本插件的 `$DSH_HOME/agy-accounts/pool.json`，每个账号独立的 HOME 在 `$DSH_HOME/agy-accounts/<id>/`。上游从 `DSH_STATE_DIR` 取账号池，所以只有设置过它的安装才需要 [docs/MIGRATION-AGY.md](docs/MIGRATION-AGY.md) 里的一次性复制。**不会**自动搬迁，卸载本包也不删这两个目录。
- **会话本身**由 DSH 保存，Fusion 不另外上传任何数据。想清空记录：退出 DSH 后删掉那个 sqlite 文件（设置会一起清掉）。

</details>

<details>
<summary>开发与发版</summary>

```sh
corepack pnpm@9.15.9 install --frozen-lockfile
node scripts/link-host.mjs /path/to/deepseek-harness-0.2.1-rc.5   # 支持的基线，开发时链接 DSH 源码
DSHX_HARNESS=/path/to/deepseek-harness-0.2.1-rc.5 pnpm build
pnpm test && DSHX_HARNESS=/path/to/deepseek-harness-0.2.1-rc.5 pnpm test:host
```

Windows 开发环境需把 PowerShell 7（`pwsh`）、Node 和 Python 加进跑测试的进程 PATH。原生测试通过 `DSHX_HARNESS` 读取已构建的指定 Host，不需要改 Host 源码。

`lib/` 是随源码一起提交的构建产物（`lib/dsh-agent-studio-fusion.js`、`lib/client.js`、`lib/bridge.mjs`、`lib/assets/mermaid.min.js`、`lib/types/**`），改 `src/` 后要 `pnpm build` 并一起提交。插件只用 DSH 公开的插件接口，不改 DSH 源码，适配新版本见 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)。发版（改版本号、重建 `lib/`、打 tag、CI 经 OIDC 发 npm）见 [RELEASING.zh.md](RELEASING.zh.md)。

</details>

## 文档索引

| 文档 | 内容 |
|---|---|
| [INSTALL.zh.md](INSTALL.zh.md) | 安装、卸载、从旧包迁移 |
| [CHANGELOG.md](CHANGELOG.md) | 每个版本改了什么、验证了什么、**没有**验证什么 |
| [docs/DEVIN-FUSION-3000.17.20.zh.md](docs/DEVIN-FUSION-3000.17.20.zh.md) | Devin 3000.17.20 的静态架构分析与逐项取舍 |
| [docs/FUSION-PLAN-GOAL.zh.md](docs/FUSION-PLAN-GOAL.zh.md) | 原生 Plan 审批与 Sidekick Goal 的设计、当前进度与里程碑 |
| [docs/EVIDENCE.md](docs/EVIDENCE.md) | 实测方法、原始数据、被排除的尝试 |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | 依赖的 DSH 接口、升级适配流程 |
| [docs/WORKER-TOOLS-UNREACHABLE.md](docs/WORKER-TOOLS-UNREACHABLE.md) | Sidekick 够不到工具时的诊断与文本报告兜底 |
| [docs/MIGRATION-AGY.md](docs/MIGRATION-AGY.md) | 从 `dsh-agy-worker` 迁到内建 Antigravity |
| [docs/MIGRATION-ACP.md](docs/MIGRATION-ACP.md) | 从 `dsh-tauri-acp` 迁到内建 ACP 线路 |
| [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md) · [docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md) | 并入代码的来源、改动与许可 |
| [docs/DEVIN-LOCAL-FUSION.md](docs/DEVIN-LOCAL-FUSION.md) | Devin CLI 的 Fusion 二进制取证与本项目逐项对比 |
| [RELEASING.zh.md](RELEASING.zh.md) | 发版流程 |

## 许可

Apache-2.0。fork 自 [`aa2246740/dsh-model-fusion`](https://github.com/aa2246740/dsh-model-fusion)，同样以 Apache-2.0 发布。

并入的第三方成果保留各自许可：ACP provider 移植为 MIT（[docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md)），内建 Antigravity（agy）能力为 MIT，移植自 [`SQDR2/dsh-agy-worker`](https://github.com/SQDR2/dsh-agy-worker)（其上游为 [`amlyczz/dsh-agy-link`](https://github.com/amlyczz/dsh-agy-link)），见 [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md)。那份文档同时列出随包的 `mermaid.min.js` 里各库的许可。