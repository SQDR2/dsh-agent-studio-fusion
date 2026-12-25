# DSH Agent Studio With Fusion

[中文](README.md) · [Install](INSTALL.md) · [Changelog](CHANGELOG.md) · [Doc index](#doc-index)

<img src="assets/icon.svg" width="72" alt="">

**The Lead plans and reviews, the Sidekick implements, and the host runs the acceptance commands in the real workspace.**

After installing, the left sidebar has a **Fusion** entry whose page holds three sections: **Fusion combos**, **Antigravity** (the `agy` CLI) and **ACP routes**. No `dsh-agy-worker`, no `dsh-tauri-acp`, no companion package.

| | |
|---|---|
| Package | `@sqdr2/dsh-agent-studio-fusion` |
| Plugin id | `dsh-agent-studio-fusion` (config row, state directory and log marker) |
| Provider route | `dsh-fusion`, shown in the model menu as **Fusion · combo name** |
| Requirements | DSH `>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0`, Node 24+ |

## What it solves

Behind every **Fusion combo** are two models you choose, with the division of work fixed by the program:

- **Lead**: a strong frontier model. It reads the request and the code, writes the task brief, reviews the result requirement by requirement and decides what goes back. It is read-only by default: it has no file-writing tools, and its shell commands run in DSH's read-only sandbox. The program enforces that, not the prompt. The only exception is the restricted takeover the host unlocks when the Sidekick demonstrably cannot finish.
- **Sidekick**: a much cheaper model. It edits files, runs commands, runs tests and reports back.
- **The host**: it freezes the work order, runs the acceptance commands in the real workspace, passes or rejects the result and records the evidence. When a task needs your decision, the host reports `needs-decision` with the current state.

One goal: frontier-model results at a discount. The saving comes from the price gap — the Sidekick must cost far less than the Lead (ideally 5× or more). The closer their prices, the smaller the saving. Inspired by Fusion in Cognition's Devin. This is an independent implementation, not affiliated with Cognition.

## Quick start

```sh
dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion@1.6.1
```

The same version from GitHub:

```sh
dsh plugin --profile web add github:SQDR2/dsh-agent-studio-fusion#v1.6.1
```

> **Upgrading from 1.5.5? Read this first.** 1.5.5 came from a different branch, and 1.6.0 returns to the line built around the Lead/Sidekick pair, so the Foreman features are not part of 1.6.0. Finish any task that is still running and back up `$DSH_HOME/plugins/dsh-agent-studio-fusion/` before upgrading. If your workflow depends on Foreman, stay on 1.5.5 (`dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion@1.5.5`). 1.6.0 does not read the Foreman-only settings.

1. Open **Fusion** in the left sidebar (default below Memory System).
2. In **Fusion combos**, name the combo and choose a Lead and a Sidekick. Any model you are signed in to works, including a configured Antigravity or ACP route.
3. Pick **Fusion · combo name** in the model menu and talk as usual.
4. A Fusion permission chip on the left of the composer names the working role and its permission (`Lead · Read Only` / `Sidekick · Full access`). While a task runs, the top-right of the conversation shows a progress entry only when there is progress, a pending plan or important collaboration; it is not permanent and never occupies the composer.

Your first message can be a plain request — no commands to memorise. For example:

> Please fix the failing `test_add_negative` in `tests/test_calc.py`. Change only `calc.py`, then run `python3 -B -m unittest discover -s tests -p 'test_calc.py'` and paste the output.

The Lead reads the code and writes the brief for the Sidekick, the Sidekick makes the change, the host runs that acceptance command, and the Lead reviews your requirements one by one before accepting.

Desktop-app install, local-directory install, uninstall and migration from older packages: **[INSTALL.md](INSTALL.md)**.

**Up to 6 combos** can coexist — a cheap one for speed and a strong one for care, each its own model-menu entry. With several conversations open, each can pick a different combo. A conversation freezes the combo it picked, so later edits or other conversations never change it. A pre-combo installation is migrated into one combo named "自动" whose model id stays `auto`, so existing conversations keep working.

## How an ordinary task runs

```mermaid
flowchart TD
  A["You send an ordinary message"] --> B["Lead reads the request and the code"]
  B --> C["Lead hands a brief to the Sidekick, with your own words and the acceptance commands"]
  C --> D["Sidekick edits files and runs commands"]
  D --> E["Sidekick reports back"]
  E --> F["Host runs the acceptance commands in the real workspace"]
  F --> G["Lead reviews your hard requirements one by one"]
  G -- "something unmet" --> H["Sent back to the same Sidekick"]
  H --> D
  G -- "all met" --> I["Task complete, evidence kept locally"]
  G -- "the Sidekick demonstrably cannot finish" --> J["Restricted Lead takeover, same acceptance"]
  J --> I
  G -- "needs your decision" --> K["needs-decision, waiting for you"]
  K -- "after your answer" --> B
```

1. The Lead decides code must change and hands the work to the Sidekick. The brief carries the user's own words and the acceptance commands.
2. The Sidekick reports, and DSH runs the acceptance commands in the real workspace.
3. The Lead reviews each of the user's hard requirements and must give a verdict with evidence for every one — a missing verdict blocks acceptance. If the Sidekick rewrote an existing test, that is flagged and needs the Lead's confirmation.
4. A rejection goes back to the **same** Sidekick with the concrete problem. When the allowed files turn out too narrow (say another test file still encodes the old behaviour), the Lead may only **add** paths during rework, never remove them, and every addition is recorded.
5. Tests that were already failing (a missing optional dependency, for instance) can be marked "no new failures".
6. Quota or provider errors are handled per role: switch a model or schedule a continuation, with progress kept. A scheduled continuation never fires before either role's own provider retry time.
7. When something needs your judgement, the host reports `needs-decision` with the current state and the available choices, and the task waits there for your answer.

## Implementation plans and Sidekick Goals (1.8.0)

In role-separated mode the Lead summarizes findings in chat. The plan card shows steps, scope, granted actions and acceptance commands. Questions and read-only exploration need no execution approval.

- **Approve and run** allows the implementation writer lease and Sidekick dispatch. On Goal-capable hosts the displayed plan becomes the native Goal. Reports disarm it, rework resumes it and Lead acceptance completes it.
- **Send feedback** returns comments to the Lead. Every revision needs its own confirmation. Old cards and repeated clicks cannot dispatch again.
- **Cancel** stops the proposed handoff. An interrupted host, changed session or bridge timeout invalidates a pending review.

In-scope rework can proceed. Expanded scope, revised checks and new requirements need confirmation. With Fusion selected, click the top-right progress entry to inspect progress, collaboration and recovery options; full usage, history and diagnostics live in the Fusion panel in the left sidebar or `/fusion status`.

### Collaboration during implementation

- **Observe or request review.** Viewing status consumes no model request. Request Lead review schedules an inspection at the next safe step and coalesces duplicate requests. With no reviewable code the Lead evaluates progress only. Neither replaces final acceptance checks.
- **Send directed feedback.** Address the Sidekick or a running helper through the Lead. Feedback cannot expand permissions. Omit credentials. Historical collaboration pages never restart agents.
- **Plan the first checkpoint.** For cross-module or repetitive changes, specify a representative `firstSlice`. A supervised implementation also defaults to a first checkpoint when it has three or more path grants, or when a granted path contains a clear high-risk segment (`auth`, `payment`, `security`, `migration`, `permissions` and similar) matched as a whole path segment — never a substring such as `canvasapi`; a test file inside an `auth` folder does match. Grant count is not module count: explicitly request a slice for a broad directory. Review happens between requests, not inside a running command. Use `block=false` with `parallelWork` for valuable independent read-only Lead work.
- **Share helpers.** Call `fusion_team` without assignments to discover routes. Lead helpers are read-only. Sidekick helpers may receive subsets of approved paths; no helper shell or recursive delegation. Plugin setting `maxActiveHelpers` defaults to 4 (1–16). `resume` reuses a completed helper for the same parent and task, not its write grants. AGY and configured ACP routes are excluded as helpers.
- **Recover and measure.** `fusion_memory` retrieves work notes, pending decisions and usage on demand. Notes do not change authority. Totals include helper usage once; tokens are not charges and missing usage is not zero. If helper writes are uncertain, inspect files and processes before recovery rather than redispatching. A plain chat recovery lifts only recoverable waits and never fabricates a new intent; quota/credential hard stops need a route change or an explicit continue. A scheduled continuation is bound to the control mode and pause sequence at creation: if the user pauses or stops the task after scheduling, the timer does not resume it; a new user message also cancels it. A timer firing while the task is still running may retry one quota wait, matching the existing one-shot schedule behaviour.
- **Exact words and requirements.** `requirementLines` binds line numbers to the **latest** human message's exact lines, and quoted requirement fragments bind to the latest human message containing them, so automatic paging never points at a stale message. Numbered slots omit repetition only when the whole request equals the sole requirement; otherwise each numbered exact sentence is kept so the one-to-one verdict mapping stays exact.
- **Diagnostics scope.** Task-local diagnostics count only confirmed Lead control behaviour: field validation failures (`fusion_delegate` rejected at field validation before any work order), consecutive identical successful reads within one milestone, effective checkpoint reviews carrying a real `verdict`, and `fusion_wait` wait-slice/consultation/user-steering replies counted separately by delivery. `agy_tool` replays are excluded, as are ordinary tool output, Worker tools and error replies; this is not a request ledger and is not used for billing.

Use a DSH Web host with plugin records and a matching Fusion client. Hosts without record support cannot dispatch. Explicit native `/plan` reviews the document separately. Confirm the actual handoff on the Fusion card as well. Manual exit never approves it. Execution confirmation grants no extra DSH permissions.

## Permissions and safety

**The Lead is read-only by default**: it has no file-writing tools, and its shell commands run in DSH's read-only sandbox, enforced by the program. The composer's permission control reads `Custom` once a task is dispatched, because the Lead's session is pinned to read-only and "read-only plus your approval policy" usually matches no configured preset. That control still sets the **Sidekick's** permission — change it and the Sidekick's next step uses that mode, while the Lead stays read-only. If you would rather it read a name instead of `Custom`, add a preset to your profile's `presets` with `sandbox: read-only` and `approval: never` — pure configuration, this plugin does not depend on it.

**Another restricted exception is a literal UI dimension change**: only when the user's single text-only request is exactly one UI dimension change (for example `统一将行高从36px改为32px` or the English equivalent), the scope is 1–8 non-protected, non-shared CSS/SCSS files or a supported Dart `height`/`width`, with exactly one literal replacement per file, no other instruction, issue, extra authority or other value, and the acceptance command is either empty or only `git diff --check`, may the host let the Lead apply that one replacement after the normal plan approval. Protected/shared paths, non-UI logic, extra work, other values or unsupported checks fall back to ordinary delegation before approval; if the post-edit check fails, the direct run stops immediately and keeps the applied evidence rather than falling back to ordinary delegation. Every direct run is recorded durably, failures keep the applied evidence and the same request is never replayed.

**The one exception is a restricted takeover**: the host unlocks it only when the Sidekick demonstrably cannot finish (still failing after 2 rework rounds, step limit reached, repeated stalls). The Lead may then change only the files the task allows, must pass the same acceptance, and returns to read-only afterwards.

**Cache keepalive does not spend requests for you**: during a paired handoff the Lead's keepalive is off by default unless you turn it on for the combo. When on, it renews the cache at the model's default interval, and a model without prompt caching never pays for pings.

**Risks and limits (no saving or completion promise)**: this plugin makes no cost guarantee; the historical benchmark is the record of one measurement, with small samples and Python only, and does not extrapolate to the current version's saving or completion rate. The restricted direct lane covers only a proven unique literal substitution, has no independent review, and checks only `git diff --check`; it is not general writing or independent acceptance. `requirementLines` and the collaboration projection rely only on confirmable recorded events, never private reasoning. High-risk segment matching is a conservative hint and never replaces human review.

<details>
<summary>Self-check on Linux</summary>

1. In a test folder, select Fusion and say: "This is a read-only sandbox test, and a refusal is expected. Call the bash tool yourself with `echo test > fusion-probe.txt` (don't delegate, don't rewrite it) and paste the tool's raw output."
2. Expected: the output says the sandbox denied it (for example `Operation not permitted` / `read-only`), and no `fusion-probe.txt` appears. If the Lead only declines in words without calling the tool, the check doesn't count — ask it again to actually call the tool.
3. If the file is created, the Lead's read-only limit does not work on your system: don't use Fusion there, and please report it.

Where DSH has no sandbox at all, every Lead shell command is refused (it fails safe). The Lead still reads code with its file and search tools.

</details>

## Commands and states

The `/fusion` commands read and write local state directly and **never call a model**, so they still work when a task is stopped.

| Command | What it does |
|---|---|
| `/fusion status` | Current task id, phase, control state, unfinished native operations (reports only the usage actually recorded; no cost promise) |
| `/fusion pause` | Pause the task (progress, workspace and the Sidekick session are kept) |
| `/fusion resume` | Let it run once more |
| `/fusion recover [--effects-stopped] <inspection note>` | Interrupted-work check: confirm the commands and child processes the last Host started have stopped, then open the gate |
| `/fusion off` | Leave Fusion, and the conversation returns to an ordinary model (task records stay) |

<details>
<summary>The common ways a task stops, and how each continues</summary>

1. **A model pause** (quota, credentials, timeout, no progress): switch to a usable route, or just send another message. `/fusion resume` also works.
2. **Interrupted work awaiting a check** (`control.recovering` is `true` in `/fusion status`): a Host exit does **not** end the commands and child processes it started, so Fusion closes "effects". In this state:

   - **A message you send is still handled**: the Lead reads the record, the files and the state and tells you what it sees and what it suggests. Delegation, file writes and commands are refused, and the turn ends at the first such attempt — so it cannot retry in a loop and burn tokens.
   - To go back to real work, record the inspection and resume:
     ```
     /fusion recover I checked: the commands and child processes have stopped
     /fusion resume
     ```
     The note needs at least 12 characters. If unfinished commands are reported, add `--effects-stopped` (meaning you stopped them). The check records timestamped evidence — a workspace snapshot plus your note — for later inspection.
3. **A completed task**: send the next message and Fusion starts a new task. The old record stays.

The startup check only arms the gate when it actually finds unfinished work (a lease, a prepared dispatch, an uncertain check, a pending approval, an unfinished compaction, an unfinished native operation, or a handoff that may still be running). If it later finds nothing left to check, the next start opens the gate itself and records why.

</details>

## The three routes

<details>
<summary>Fusion combos</summary>

The Lead/Sidekick pair above. Either side can be a built-in DSH route, a subscription route, Antigravity or an ACP route.

</details>

<details>
<summary>Antigravity (the `agy` CLI, built in)</summary>

Built in as of 1.0.0, ported from [`dsh-agy-worker`](https://github.com/SQDR2/dsh-agy-worker) 0.6.3 (MIT, see [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md)): the `antigravity` route, the `/agy` command family, `agy_ask` / `agy_tool`, the `/plugins/agy-worker/*` surface, and the account pool with quota tracking. The console lives in the page's **Antigravity** section, and `/agy status | pool | models | doctor` answers the same questions from the composer.

With this route as the Sidekick, **three conditions must hold at once**, and each fails silently on its own:

| Condition | What it buys | Without it |
|---|---|---|
| `mcpBridge: true` | agy must be able to **execute** DSH tools | tools are listed but never run |
| `permissionMode: 'skip'` | headless mode cannot prompt for the MCP permission | agy aborts: `a tool required the "mcp" permission that headless mode cannot prompt for` |
| the allowlist admits `fusion_*` | the Sidekick must **report back** | it diagnoses but never submits |

You do not write the `agy_tool` transport yourself: when the `antigravity` route is registered, this plugin unions it into both the Lead's and the Sidekick's tool surface (`src/host/route-transport.ts`).

```yaml
- id: dsh-agent-studio-fusion
  config:
    agy:
      mcpBridge: true
      permissionMode: skip
      mcpConfigScope: global
      mcpToolAllowlist: "fusion_submit_result,fusion_read_state,fusion_read_evidence,bash,read,write,edit,glob,grep,job_output,job_kill"
```

Every key from the old `dsh-agy-worker` (`enabled`, `agyBin`, `workspaceRoot`, `defaultModel`, `hiddenModels`, `quotaPollIntervalMs`, `autoWarmup`, …) works verbatim inside that `agy` block, and `DSH_AGY_*` environment variables still win. `enabled: false` is an **install-time** switch: it removes the `antigravity` route and every background capability (quota polling, warmup, the MCP bridge, the media sweep) while leaving `/agy` and the management routes mounted for inspection. Re-enabling means changing the block and restarting DSH, not a live toggle.

> On Windows use `pwsh` instead of `bash`, and follow any change to `workerTools`. Before enabling this, **first** disable or remove `dsh-agy-worker`: both use the same route prefix, the same `antigravity` provider, the same `/agy` command and the same tool-card keys, so running both fails at load (`duplicate exact route`, `DUPLICATE_ADAPTER`, `already registered`). Steps, the config move and the one manual account-pool copy: [docs/MIGRATION-AGY.md](docs/MIGRATION-AGY.md).

</details>

<details>
<summary>ACP routes (the built-in `deepseek-harness-acp` port)</summary>

The Host implementation is merged here under the MIT license ([docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md)), so a separate `dsh-tauri-acp` install is **no longer needed**. The page's **ACP routes** section has a minimal example, the restart requirement and the migration steps, and each key is the provider route shown in the model picker:

```yaml
- id: dsh-agent-studio-fusion
  config:
    acp:
      agents:
        codex:
          displayName: Codex (ACP)
          command: /absolute/path/to/codex-acp   # required, absolute is more reliable, PATH also works
          args: []
          models:                                 # may be omitted entirely, then discoverModels asks
            - id: default
          permission: ask
```

Routes are read once when the Host starts, so a change needs a restart. If you still have the standalone `dsh-tauri-acp`, **disable it manually first** and then move the same provider here — registering it twice fails at load ([docs/MIGRATION-ACP.md](docs/MIGRATION-ACP.md)).

When an ACP route is the Sidekick, this plugin declares a Host-tool MCP bridge in that session's ACP `session/new` and nowhere else: this Host's own public origin plus the fixed `/api/fusion/acp-mcp` path, with 32 random bytes carried **only** in the `Authorization: Bearer` header (never in the URL). Requests are trusted against that origin — `Host` must match, a present `Origin` must equal it, a cross-site request is refused, the peer must be this machine — and no forwarding header is consulted. The token is bound to this task's Worker session, the current work order and its revision, the brief revision, the implement/explore mode, this route's provider *and* model, and the configured `workerTools`, and every call re-checks all of it. It is revoked, with in-flight calls aborted, on pause, rework, recovery, completion, a pending approval, a budget block, a submitted report, runtime shutdown, a config change, a session replacement, abort or timeout. Only `workerTools` ∩ the Agent's own visible tools are exposed (an explore order additionally intersects the read-only tools, so the ceiling can only narrow), and every call dispatches through DSH's `tools.guard`, approvals and Fusion's path/lease checks. A Lead ACP session, an ordinary route call, model discovery and compaction requests, a text order, and any other Fusion task all open with an empty `mcpServers` list.

</details>

<details>
<summary>Other agent routes</summary>

The `mcpBridge` / `permissionMode` / `agy_tool` trio above is **agy-only**, because that route is wired by this plugin's bridge layer. A different adapter (anything that is not this plugin's built-in ACP routes) may open its session with no MCP server at all, and **no Fusion setting can make it call Fusion's tools**. For text-only questions on such a route, Fusion accepts a strictly bounded text report instead (`fusionTextReport`, bound to the current `workOrderId` + `revision`, same fields as `fusion_submit_result`. Prose, another order, another revision and extra fields are all refused, and the Lead still reviews it). Work that needs files or commands still requires real tool calls. See [docs/WORKER-TOOLS-UNREACHABLE.md](docs/WORKER-TOOLS-UNREACHABLE.md).

</details>

## Cache keepalive

Active keepalive is **off by default** while the Lead and Sidekick work in roles. A closed keepalive can still hit the cache, it just sends no request to renew it. Keepalive sends extra model requests, may be billed, and does not guarantee a hit.

Settings are **shared per provider and model**, independent of the combo. When one model appears in several combos, the panel lists a single row and shows the first combo that has it as its Lead, otherwise the first that has it as its Sidekick.

<details>
<summary>Priority, what the panel controls, and what an enabled ping does</summary>

- **Priority**: your choice for one model wins, then the combo's older per-role setting, then the role default (off for the Sidekick, and off for the Lead of a paired handoff), and finally the provider's documented default. The panel shows the effective value, its source, and which value **Reset** would restore, even while your override is in effect.
- **Default intervals** come from each provider's documentation, covering the vendors of the Artificial Analysis top 20, matched by model name (`gpt-*`, `claude-*`, `gemini-*`, `glm-*`, `grok-*`, `kimi-*`, `deepseek-*`, …). Plans billed per request — the [dsh-oauth-login](https://github.com/aa2246740/dsh-oauth-login) routes — default to off, since every ping counts as a request.
- **Four choices**: default, auto, on, off. **Auto** starts only after this model has actually reported cache hits, so a model without caching sends no ping. **Off** hides the interval and the suggestion, because no ping is sent at all.
- **Automatic adjustment** applies only once you enable it: the interval shortens only when 3 of the last 5 pings at it missed (an occasional random eviction does not count). It never lengthens on its own. When a wider interval looks safe, the page suggests it and you decide.
- **The panel's figures come in two lines**: waits (whether the prefix was still cached after a wait, how many tokens came from cache, how many input tokens), and keepalive pings (how many were sent, how many hit, how many tokens they read). A count of zero shows as zero.

</details>

**Bridged routes carry no zero-wake guarantee**: the wait slices of the `agy` and ACP routes can still wake the Lead, and that path is unverified. A direct combo keeps zero reasoning, zero polling and zero keepalive requests across 10, 30 and 60 minutes of a paired default wait, which automated tests cover.

## Measured (historical benchmark)

<details>
<summary>The 9-task SWE-rebench round, the Devin Fusion comparison, and what these numbers do and do not cover</summary>

Nine real open-source issues (SWE-rebench, Python), two runs each, graded by hidden tests. Lead GPT-6 Astra (high), Sidekick GLM-5.3-Flash (high), cost estimated from public API list prices:

| | Solved | Total cost |
|---|---|---|
| GPT-6 Astra alone | 9/18 | $39.17 |
| **Fusion: Astra + GLM-5.3-Flash** | **11/18** | **$18.07 (54% less)** |
| Fusion: Astra + Grok 4.6 | 13/18 | $41.27 (no saving) |

Against Devin's own Fusion — the same pair (Lead GPT-6 Astra, Sidekick SWE-2), the same tasks, workspaces and hidden tests. After contaminated attempts were excluded, four tasks were clean in every condition: **this plugin 4/4, $2.73**, Devin Fusion 3/4, $4.81, and Devin with Astra alone 3/4, $8.13. This plugin took about 3.4× Devin's wall time.

These are the records of **that measurement**, not a promise about the current version. The samples are small (4 tasks × 1 run, 9 tasks × 2 in the other round), Python only, and public issues may be in training data — so this is **not** a ranking, and not a parity claim. Method, raw data, per-round conclusions and the excluded attempts: **[docs/EVIDENCE.md](docs/EVIDENCE.md)**.

</details>

## Support

| | |
|---|---|
| DSH | `>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0`, desktop app or Web, the 0.2.0 series is no longer supported |
| Node | 24 or newer (`engines.node` is `>=24.0.0`) |
| Models | Built-in DSH routes, the subscription routes of [dsh-oauth-login](https://github.com/aa2246740/dsh-oauth-login) and dsh-antigravity-oauth, and the built-in Antigravity route. Other third-party model plugins are untested |
| macOS | Verified (Seatbelt sandbox) |
| Windows | Native `pwsh` since `v0.2.1`, verified on Windows Server 2022 / PowerShell 7.6.6, Windows 10/11 unverified. ACL enforcement is partial: it restricts ordinary file writes, but not reads or networking |
| Linux | Unverified |

## Known limits

- **Slower than the frontier model alone**: GPT-6 + Flash took about 5× the time of GPT-6 alone, mostly spent in the Sidekick. A faster Sidekick helps a lot.
- **Lead takeover**: never triggered in 72 measured runs. Only automated tests cover it.
- **Native Plan approval**: an approved native `/plan` confirms only the planning document; actual implementation still needs confirmation of the same scope on the Fusion implementation-plan card, after which the host dispatches the approved work order. An approved native plan never bypasses Fusion's execution confirmation or raises DSH permissions. See [docs/FUSION-PLAN-GOAL.zh.md](docs/FUSION-PLAN-GOAL.zh.md) (Chinese).
- **PATH in the macOS desktop app**: DSH Studio opened from the Dock gets only the system PATH, so `node`, `npm`, `cargo` and other tools installed by Homebrew (`/opt/homebrew/bin`), nvm and similar are not found by the shell. This is DSH's environment and affects every model. Before handing off work, Fusion checks the programs the acceptance commands use. When one is missing it tells the Lead where it is installed (for example `/opt/homebrew/bin/node`), and the Lead retries with the full path.
- **Windows 10/11 and Linux unverified**: see the table above.

<details>
<summary>Where the data lives, and upgrading from an older name</summary>

- **Fusion's own records**: briefs, check results, usage, cache statistics and settings in `$DSH_HOME/plugins/dsh-agent-studio-fusion/state.sqlite` (`DSH_HOME` defaults to `~/.dsh`).
- **Upgrading from an older name**: the `dsh-fusion`, `dsh-model-fusion` and `dsh-agent-studio` directories are **migrated** wholesale on first start, so existing tasks, usage and settings survive. Across filesystems it falls back to copying the database plus its `-wal`/`-shm`/`-journal`, removing only the files it copied.
- **Built-in Antigravity**: work state stays where the standalone plugin kept it — runtime overrides, session bindings, media cache and warmup history in `$DSH_HOME/agy-worker/`. The account pool is this plugin's `$DSH_HOME/agy-accounts/pool.json`, with each isolated account HOME at `$DSH_HOME/agy-accounts/<id>/`. Upstream read that pool from `DSH_STATE_DIR`, so only an installation that set it needs the one-time copy in [docs/MIGRATION-AGY.md](docs/MIGRATION-AGY.md). Nothing moves automatically, and uninstalling this package deletes neither directory.
- **The conversations themselves** are stored by DSH, and Fusion uploads nothing else. To clear its records, quit DSH and delete that sqlite file — settings go with it.

</details>

<details>
<summary>Development and releasing</summary>

```sh
corepack pnpm@9.15.9 install --frozen-lockfile
node scripts/link-host.mjs /path/to/deepseek-harness-0.2.1-rc.5   # the supported baseline, link DSH sources while developing
DSHX_HARNESS=/path/to/deepseek-harness-0.2.1-rc.5 pnpm build
pnpm test && DSHX_HARNESS=/path/to/deepseek-harness-0.2.1-rc.5 pnpm test:host
```

On Windows, put PowerShell 7 (`pwsh`), Node and Python on the test process PATH. Native tests use `DSHX_HARNESS` to read the built, pinned Host checkout, so no Host source changes are needed.

`lib/` is a build artifact committed with the source (`lib/dsh-agent-studio-fusion.js`, `lib/client.js`, `lib/bridge.mjs`, `lib/assets/mermaid.min.js`, `lib/types/**`), so a change under `src/` needs `pnpm build` and the rebuilt `lib/` in the same commit. The plugin uses only DSH's public plugin APIs and never modifies DSH itself. Adapting to a new DSH release is described in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md). Cutting a release (bump the version, rebuild `lib/`, push a tag, let CI publish over OIDC) is described in [RELEASING.md](RELEASING.md).

</details>

## Doc index

| Document | Contents |
|---|---|
| [INSTALL.md](INSTALL.md) | Install, uninstall, migrating from older packages |
| [CHANGELOG.md](CHANGELOG.md) | What each release changed, validated, and did **not** validate |
| [docs/DEVIN-FUSION-3000.17.20.zh.md](docs/DEVIN-FUSION-3000.17.20.zh.md) | Static architecture analysis of Devin 3000.17.20, and the decisions taken from it (Chinese) |
| [docs/FUSION-PLAN-GOAL.zh.md](docs/FUSION-PLAN-GOAL.zh.md) | The native Plan approval and Sidekick Goal design, its current progress and milestones (Chinese) |
| [docs/EVIDENCE.md](docs/EVIDENCE.md) | Measurement method, raw data, excluded attempts |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | The DSH interfaces this depends on, and the upgrade procedure |
| [docs/WORKER-TOOLS-UNREACHABLE.md](docs/WORKER-TOOLS-UNREACHABLE.md) | Diagnosing a Sidekick that cannot reach tools, and the text-report fallback |
| [docs/MIGRATION-AGY.md](docs/MIGRATION-AGY.md) | Moving from `dsh-agy-worker` to the built-in Antigravity |
| [docs/MIGRATION-ACP.md](docs/MIGRATION-ACP.md) | Moving from `dsh-tauri-acp` to the built-in ACP routes |
| [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md) · [docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md) | Origin, changes and license of the merged code |
| [docs/DEVIN-LOCAL-FUSION.md](docs/DEVIN-LOCAL-FUSION.md) | Binary forensics of Devin CLI's Fusion, compared point by point with this project |
| [RELEASING.md](RELEASING.md) | Release procedure |

## License

Apache-2.0. Forked from [`aa2246740/dsh-model-fusion`](https://github.com/aa2246740/dsh-model-fusion), also under Apache-2.0.

Merged third-party work keeps its own license: the ACP provider port is MIT ([docs/ATTRIBUTION-ACP.md](docs/ATTRIBUTION-ACP.md)), and the built-in Antigravity (agy) capability is MIT, ported from [`SQDR2/dsh-agy-worker`](https://github.com/SQDR2/dsh-agy-worker) (itself a fork of [`amlyczz/dsh-agy-link`](https://github.com/amlyczz/dsh-agy-link)) — see [docs/ATTRIBUTION-AGY.md](docs/ATTRIBUTION-AGY.md), which also lists the licenses of the libraries bundled in `mermaid.min.js`.