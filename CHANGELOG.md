# Changelog

Release notes for `@sqdr2/dsh-agent-studio-fusion` (published as `@sqdr2/dsh-fusion` up to 0.3.9). Newest first.

## Origin

This package is a fork of [`aa2246740/dsh-model-fusion`](https://github.com/aa2246740/dsh-model-fusion). 0.3.0 is the
first release published under this fork, and it branches from upstream 0.2.9. Upstream 0.2.10 and 0.2.11 landed after
that point and are **not** included here.

**The name changed at 1.0.0.** Versions 0.3.0 through 0.3.9 were published as `@sqdr2/dsh-fusion`. From 1.0.0 the
package is `@sqdr2/dsh-agent-studio-fusion` and the plugin id is `dsh-agent-studio-fusion`. The 0.4.x line was never
published: it exists only in this repository's history, and 1.0.0 is its first release. Upgrading from a
`@sqdr2/dsh-fusion` install migrates the state directory automatically; see [`INSTALL.md`](INSTALL.md).

Earlier versions — `dsh-model-fusion` 0.2.0 through 0.2.11, and the pre-0.3.0 tags in this repository's history — were
not published as `@sqdr2/dsh-fusion`, so they are not listed here. Their notes live in the upstream repository, under its
own tags and releases.

Entry format: what changed, then what was actually validated. "Not claimed" lines mark what a release did *not* test —
read them before assuming a platform is covered.

## 1.14.0 — 2026-12-31

- Add inline delete controls with two-step confirmation for configured ACP routes in the Fusion settings ACP section (`AcpSettingsGuide`), submitting atomic `unset` operations against `acp.agents` via DSH `ConfigForm.mutate` and showing an explicit Host restart notice on success.
- Add `removeOpsOf` and `inheritedRoutesOf` helpers in `acp-import` so routes inherited from the composition base layer are tagged and protected from ineffective user-layer deletion, alongside read-only / unavailable guards.
- Validated with a local build, type checking and 842 unit tests (96 files). Authenticated browser rendering was not tested.

## 1.13.0 — 2026-12-31

- Add `auto`, `chat` and `card` plan approval modes. Lody ACP and headless Hosts can present plans in chat and resume the saved delegation or amendment on explicit confirmation. Web retains its plan cards. Set `DSH_FUSION_PLAN_APPROVAL=chat` to override detection for one Host process.
- Allow short handoffs for qualifying low-risk edits and record scope conflicts without expanding write permissions. Initial plan review no longer requires a Worker runtime record.
- Validated with a local build, type checking, 835 unit tests and 14 targeted native Host tests. Not tested end to end in Lody.

## 1.12.2 — 2026-12-30

- Keep implementation plans visible in chat when DSH folds completed work. The plan now sits outside the process disclosure, including when replaying a session.
- Keep approval controls in the conversation. The collaboration panel shows status and history without duplicating the plan or linking to a hidden row.
- Validated with type checking, unit tests and native DSH folding, replay and approval regressions. Authenticated browser rendering was not tested.

## 1.12.1 — 2026-12-30

- Fix duplicate approval requests for deferred bridge plans. Reply “开始执行” or “approve and run” in chat, or use the plan card. A repeated delegation uses the saved plan, not a replacement scope. Changed instructions and workspace drift still invalidate approval.
- Keep the collaboration panel open when the chat plan mounts. The header now opens the panel consistently and offers a separate link to the plan in chat.
- Validated with type checking, unit tests and native coordinator approval regressions. Authenticated browser rendering was not tested.

## 1.12.0 — 2026-12-30

- **Migration:** The `/fusion` command and the recovery panel have been removed. Send a message in the original chat or use the native Continue action to resume a settled pause. Select a regular model to leave the combo. Permission requests and uncertain operations still require separate checks.
- Recognize signal-terminated shell checks as stopped, not successful or unknown. Match historical signal records to the exact session and invocation. Keep unresolved effects blocked and avoid replaying interrupted deliveries.
- Shorten the Chinese and English quick starts, move technical details into advanced guides and add `llms.txt` for tool discovery.
- Validated with type checking, unit tests, native coordinator regressions and package-content checks. Authenticated browser rendering and a live out-of-memory workload were not tested.

## 1.11.0 — 2026-12-29

- Live and historical collaboration cards now show a timeline of Sidekick questions, automatic Host checks, Lead guidance, numbered reports, resumed work and acceptance. Auxiliary helpers appear separately.
- Preserve blocked handoffs on snapshot or scope conflicts, avoid repeated review attempts, and distinguish worker stops with a recorded report from provider failures. Clarify evidence offset errors.
- Validated with type checking, 828 unit tests, targeted native regressions and read-only replay of task #355. Eight full native-suite failures also reproduced on the unchanged baseline. Authenticated browser rendering was not verified.

## 1.10.0 — 2026-12-25

- Add on-demand collaboration, same-model helpers, review checkpoints and session history. Restore the Lead scope before follow-up turns.
- Preview delegation inputs with `dryRun`, record scope changes atomically and return historical evidence when a Worker becomes unavailable without marking unfinished work accepted.
- Remove the cache keepalive, pricing, usage and statistics panels.
- Validated with TypeScript, component tests and simulated DSH workflows. Live provider and browser trials were not performed.

## 1.9.3 — 2026-12-21

- Handle DSH 0.3.0 foreground check timeout promotion (`kind: 'promoted'`): pass explicit check `timeoutMs` budgets and wait on promoted jobs through `ctx.jobs` to collect full output and exit codes instead of misclassifying slow builds/tests as `effect/outcome-unknown` (`NEEDS_DECISION` / `RECOVERING`).
- Bound bridged acceptance checks with `BRIDGE_CHECK_CAP_MS` (160 s) via `#activeChecks` (`checks-running` wait slices + `agent/turn-stopping` parking) and slice automatic check-failure rework on bridge routes so long suites and auto-repairs do not hit the 3-minute MCP deadline.
- Clear stale `bridge:blocked` markers once a subsequent Lead control transition (`delegate`, `rework`, `wait`, `review`, `finish_direct`) succeeds, and handle already-submitted disposed Workers cleanly in `#stopBackground` and startup stale-recovery checks instead of pausing Lead as `WORKFLOW_INCOMPLETE` / `RECOVERING`.
- Key `#gatedEffect` by current turn (`turn/start` seq), include `effect/outcome-unknown` in `#gatedSince`, preserve claimed human messages when a Lead `agent/pre-step` is rejected, and re-announce the gate reason on fresh user turns so follow-up commands never silently disappear in 0 ms.
- Restore model catalog reasoning levels across DSH 0.2.x and fallback paths (`model-catalog.ts`).
- Coverage: typecheck, full unit suite (88 files, 767 cases), and native host suites against `0.3.0-rc.4` (`worker-wait.spec.ts` 10/10 and targeted `coordinator.spec.ts` 59/59 passed). No paid provider run claimed.

## 1.9.2 — 2026-12-21

- Bound bridged Lead review and wait calls to a single monotonic budget from the tool call's start (`BRIDGE_REVIEW_CAP_MS` = 165 s for implementation reviews, `BRIDGE_WAIT_CAP_MS` = 150 s for worker waits), so pending bridged reviews expire cleanly without dispatching a Worker and slow approvals use only the remaining bridge wait budget before collecting once.
- Render Lead implementation plans in `FusionPlanCard` as safe structured Markdown (headings, lists, fenced code, collapsible `Scope` lists, and expandable long file paths) while preserving a toggle to show the exact raw plan text.
- Render `FusionStatus` in `attentionOnly` mode as a compact recovery disclosure (`Action needed` / `View recovery`) showing the pause reason and `FusionRecovery` controls without the full telemetry bar.
- Coverage: typecheck, full unit suite (86 files, 760 cases), and native host suite against `0.2.2-rc.2` (12 files / 355 cases passed; Windows-only `windows-readonly.spec.ts` skipped on Linux). No paid provider run claimed.

## 1.9.0 — 2026-12-19

- Run on DeepSeek Harness 0.3.0-rc.4. 0.3.0 replaced the scoped tool executor with root tool registries, narrowed `LlmError` to its built-in codes, and moved the deployment model catalog off the Session controller; this release adapts each one through the existing structural seam, so the same build still runs the 0.2 line. `engines.dsh` and every `@deepseek-ai/dsh*` peer now accept `^0.3.0-rc.4` as well.
- A role's tool ceiling is installed with `setRoot()` over a narrowed `NativeToolRegistry`, and the model-facing table comes from that root's `getAll()`; the `ctx.tools.schemas()` call has no successor, so the projection reads the entries directly. Programmatic checks dispatch as the raw batch 0.3.0 accepts.
- Provider-owned failure codes (`AGY_ERROR`, `BUSY`, `MODEL_NOT_FOUND`, the Fusion context codes and the rest) go through `LlmError.fromFailure()`, because the 0.3.0 constructor takes only `BuiltinLlmFailureCode`.
- The model catalog is read from `modelController.catalog()` and its types from `@deepseek-ai/dsh-api-settings-controller/types`; a Host without that service keeps the LLM-registry fallback.
- A continuable subagent provider is recognized by either spelling: `continuable: true` on 0.3.0, `prepareContinuable()` on 0.2.x. A nested check still proves its enclosing call, now by reading `parent.token` out of the `ToolCallParent` wrapper.
- Client side: React 19 types, `mode` dropped from the ACP form snapshot, and the tool slots read `sessionId` from the Session standard props.
- Coverage: typecheck and the full suite (86 files, 753 cases) against 0.3.0-rc.4 declarations and React 19, plus new seam cases for the root-registry contract: detection, one-time root selection with a stacked ceiling, `getAll()` projection, and batch dispatch. No paid provider run claimed.

## 1.8.0 — 2026-12-18

- Require explicit user approval for every ordinary role-separated implementation plan before acquiring the writer lease, creating a Sidekick Goal or dispatching a bridge. Feedback creates a new revision; cancellation and stale clicks do not dispatch. Scope expansion and acceptance amendments require a fresh approval.
- Added an interactive plan card with approval, feedback and cancellation, preserving durable status across reloads. Normal execution no longer adds the redundant Fusion details bar; only attention states remain visible.
- Coverage: native host, bridge, cancellation, stale decision and client-card regression tests. No paid provider run claimed.

## 1.7.0 — 2026-12-18

- Publish a persistent Lead plan before ordinary enforced-v3 implementation dispatch. On Goal-capable hosts the Sidekick receives that same plan as its native Goal. Reports disarm it; feedback resumes it and acceptance completes it. Explicit Plan-mode approval remains separate and cannot authorize a child.
- Park the Lead during a live bridged handoff. Matching wait slices no longer count as repeated failures; cancellation and steering interrupt the wait. Show the waiting state in the composer.
- Coverage: mocked model runs with the native DSH host and client component tests. No paid provider run claimed.

## 1.6.1 — 2026-12-17

### Picking the pair's own route in the native menu drains Fusion again

- **A live model-menu choice equal to the frozen Lead or Sidekick route was read as a
  leftover pin.** After a user selected the pair's own physical route (for example
  `antigravity/…` as Sidekick) in the native menu, `isFrozenRoute` in
  `native-selection.ts` treated it as Fusion's own stale pin: the Fusion binding was not
  cleared, and the next turn was refused because the previous task was still unfinished
  (session sequence 1104 Fusion → 1105 explicit pair route → 1107 Fusion → 1108 new Lead,
  then turn 9 blocked by the previous order). The stale-pin fallback now applies only when
  no live selection was observed (`!desired.has(agent.id)`); Fusion's own appends are
  already filtered by `isNativeRoutePin`. A live user choice drains the task through the
  existing `coordinator.clear` path, and the next request goes to the chosen route without
  Fusion tools.
- **The restarted-Host pin path still re-states the combo.** When no live choice exists
  and the newest recorded selection is the frozen pair route, the combo is written back as
  `model/selection` if it is not already the newest, so the model menu names the combo
  again.

### A failed bridged handoff pauses the Lead instead of being retried

- **An ambiguous bridged control call is sticky.** A bridged `fusion_delegate`,
  `fusion_delegate_text`, `fusion_rework` or `fusion_wait` call that fails with the MCP
  bridge timeout (`MCP tool call to server "…" timed out after 3m0s: context deadline
  exceeded`) is recorded as `timed-out` and pauses the Lead with `WORKFLOW_INCOMPLETE` —
  no repair instruction and no replay, even while a work order or `REWORK` phase is
  current.
- **`fusion_wait` with no active Worker handoff pauses the Lead.** The refusal
  `No active Worker handoff; send specific feedback before waiting again` is recorded as
  `worker-inactive` (matched on the result text, because the Host records it without the
  error flag) and pauses the Lead without repeated waits.
- **Only the exact unknown-wrapper rejection gets one Host repair.** The original
  `unknown tool: "call_mcp_tool"` rejection still allows a single Host repair instruction
  with its existing guards (no pending effect, approval, model wait, plan hold, or
  progress-only message); any other failed delegation is `ambiguous` and pauses. A later
  uncertain error upgrades an unresolved unknown-wrapper to ambiguous and never
  downgrades; a rejected handoff with no work order is never auto-completed.
- **A settled Worker report no longer sends the Lead back to `fusion_wait`.** The
  settlement notice now says the report is already persisted, points at
  `fusion_review_result` / `fusion_read_state`, and tells the Lead not to call
  `fusion_wait` for an ended Worker.
- **The Antigravity Lead prompt and preflight hint match.** The route note tells the Lead
  to discover the live Fusion tool, report a rejected wrapper and wait for the Host repair
  instruction, and never repeat a possibly accepted handoff; a live preflight hint names
  the bridge server only when the Host currently advertises `fusion_delegate` for that
  session, and stays silent otherwise.

Validated: `pnpm typecheck`; focused host suite for the bridge Lead guards (8 cases,
including the 3m0s timeout, rework timeout and `No active Worker handoff`); the new
parameterized native-menu regression for the pair Lead and Worker routes (red on the
previous source, green after the fix); `tests/route-pin.spec.ts` and
`tests/catalog-modalities.spec.ts` (13 passed); `tests/worker-terminal.spec.ts` and
`tests/agy-lead-forwarding.spec.ts` (28 passed); `pnpm build` after the selection fix.
Not claimed: any live provider call, a live agy bridge run, or an end-to-end replay of the
reported session.

## 1.6.0 — 2026-12-16

### The Lead/Sidekick line is the release again

- **1.6.0 continues `main`, not the Foreman branch.** 1.5.5 was published from `main-foreman`, which
  splits the work differently: a separately configured Foreman model audits plans. Those features
  are **not** in 1.6.0, and no Foreman-only setting is read here. Before upgrading, finish any task
  that is still running and back up
  `$DSH_HOME/plugins/dsh-agent-studio-fusion/`. If your workflow depends on Foreman, stay on 1.5.5
  (`dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion@1.5.5`). 1.6.0 does not read the
  Foreman-only settings.
- **A status cache written by a Foreman-era build is rebuilt.** That projection had one metric more
  (`foremanCalls`) than this build writes, and `CREATE TABLE IF NOT EXISTS` kept the wider shape, so
  every later status insert failed on the column count. A shape mismatch now drops and recreates the
  cache from the documents table and the usage ledger.

### Native Plan approval: the review, not the execution

- **A plan review is bound before the user sees it.** `exit_plan_mode` now binds the call id, the
  exact reviewed Markdown (stored as a SQLite artifact), the revision and a human-activity snapshot
  *before* the native review opens. Stale results, duplicate results, dismissed reviews and failed
  results never create an approval, and a native read that is missing or not yet queued is treated as
  stale rather than approved.
- **A human change invalidates an unconsumed approval.** A new human message or pending steering
  moves the bound snapshot and voids the approval. Only exact progress questions (`进度如何？`,
  `查看进度`, `status?`) are excluded, and a message carrying an attachment or any non-text block is
  never progress-only.
- **Exiting Plan manually is not an approval.** Without a receipt, text, exploration, rework,
  takeover, direct writes and scope expansion are refused, and `fusion_delegate` is refused too. Only
  read-only tools and `fusion_plan` remain. An approval that has not been dispatched also keeps
  `turn/end` from auto-completing the task.
- **Approved plans are not executed in 1.6.0.** Dispatch resolves the approval, then returns a
  structured `needs-decision` (`reasonCode: approved-plan-needs-goal-support`) before any preflight
  or write: the Host's Goal service can create a child goal, but it has no delegated plan-approval
  contract to bind this receipt, scope and budget to that child. No ordinary Worker fallback starts
  and the approval is retained. There is no automatic dispatch, no auto-resume and no replay path.
  `fusion_plan` stays registered so a plan can still be presented for review, and both its description
  and its result state that automatic Sidekick Goal execution is unavailable.
- **The Goal side is verified only in isolation.** A one-time receipt transfer inside the tests binds
  the approved text to the correct child in its first `agent/pre-step`, drives one real goal round,
  disarms on a simulated candidate, and completes the review round from the same child with no extra
  model request. Production makes no `ctx.goals.create` call.

### Waiting, retries and bridge routes

- **A scheduled continuation respects both roles' retry times.** `leadRecover` refuses to spend a
  recovery before the provider hint expires, `schedule` rejects a time earlier than either role's
  hint, the fire path cancels instead of running early, and a restored schedule is delayed to the
  later hint. An explicit user resume is unchanged.
- **A transient Worker provider stop no longer wedges the task.** `SERVER`, `TIMEOUT`, `TRANSPORT`,
  `RATE_LIMIT` and `EMPTY_RESPONSE` joined `LEAD_RECOVERABLE`, still bounded by the shared per-task
  recovery limit, so one nginx 502 no longer requires the user to find the panel.
- **A bridge wait is bounded under the bridge ceiling.** A Lead on a bridge transport now races the
  settle against 150 s instead of waiting unbounded, returns `worker-running` with a wait slice, and
  `fusion_wait` can poll while another control call is in flight. Direct routes keep the unbounded
  wait.
- **Paired handoffs no longer spend Lead cache pings by default.** In role-separated mode the Lead's
  keepalive stays off unless the combo explicitly turns it on. Direct routes keep zero reasoning, zero
  polling and zero keepalive requests across 10, 30 and 60 minutes of a paired wait, which the host
  suite covers. Bridged routes have no zero-wake guarantee and that path is unverified.
- **The settings page reports the same mode the Host enforces.** `CachePolicy.resolve` takes the
  pair's `workflowPolicy`, so the Lead of an enforced-v3 pair resolves to off by role instead of the
  family default, and the Coordinator passes the real profile through instead of substituting
  `false`. `resolve` also returns the `resetMode` a Reset restores, which stays visible while a user
  override is in effect. `cacheView` resolves a route against the combo that runs that exact provider
  and model, and emits one row per provider and model: a route several combos share is labelled as
  shared and shown with the first combo that runs it as its Lead, otherwise the first that runs it as
  its Sidekick, because the stored settings are per model. The panel states that keepalive is off by
  default while the roles work apart, that a closed keepalive can still hit the cache, that pings send
  extra requests which may be billed and do not guarantee a hit, hides the interval and the interval
  source while the mode is off, and prints waits and pings on separate lines without price wording.

### Antigravity and the Host API

- **The Lead's own prompt reaches agy.** The adapter used to drop the caller's system prompt unless
  the call was a review or a title, so a Fusion Lead request arrived with only agy's agent
  instructions and the Lead could work as an ordinary coding agent. A Lead request is now forwarded
  like a review call, with a route note stating that workspace work belongs to the Sidekick and that a
  missing `fusion_*` tool must be reported rather than worked around.
- **The shared Gemini pool is no longer read as Argon.** Quota classification keys on the group name
  and bucket ids, access is derived from the shared group's member list, and Argon models schedule as
  `google` when no account reports a dedicated Argon pool.
- **The API routes mount reactively.** `/api/fusion` and the ACP bridge went through a one-shot
  `webServer` read, so on a Host where that service activates after this plugin the panel reported
  `无法读取 Fusion 设置` with nothing in the terminal. Both now use `installExactRoutes`
  (`ctx.inject(['webServer'])`), and the settings error appends the Host's body or status.
- **Headless runtimes are supported.** A `multica`/stdio runtime without `webServer` or
  `sessionController` now loads and serves the tool surface instead of failing at boot.

Validated: `pnpm build` against a `0.2.2-rc.2` checkout; `pnpm typecheck`; `pnpm test`; `DSHX_HARNESS=…
pnpm test:host`; `npm pack --dry-run`. Not claimed: any live provider call, any paid benchmark, a
Foreman-to-Lead/Sidekick configuration migration, and an end-to-end approved plan executed through a
Sidekick Goal — none of those run in this release.

## 1.1.2 — 2026-11-16

### A combo switch no longer dies on the route it is leaving

- **The first step after a switch could still carry the virtual route, and the Host's switch
  compaction priced it.** Switching to "6.1 --> V4.1 Flash" mid-conversation ran one step with
  `dsh-fusion/pair-77828c13` as the step's selection — the drain that installs the new task's
  scope is asynchronous, so the running reservation had nothing to pin — and the Host's
  automatic compaction on a model switch then asked that virtual route for its window:
  `Cannot switch to dsh-fusion/pair-77828c13: context compaction failed: no context capacity …
  configure contextWindow on that adapter model` (session-7f326880, turn 2). Two changes:
  exact-route resolution now answers with the Lead's `context` and `defaultMaxTokens` — the
  window the pair's requests actually land in — and `agent/pre-step` re-pins the frozen route
  after the scope is ready, so the next step is back on the pair even when this one captured
  the virtual selection.
- **A pin a restarted Host no longer remembers was read as the user leaving Fusion.** The map
  that recognises Fusion's own appends lives in the Host process. After the restart, the newest
  recorded selection was still the pair's Lead, so the next turn was treated as a model switch
  — it drained the task and then refused every request with `先停止当前 Fusion 任务，
  再切换模型。` (session-7f326880, turn 3). A route that is exactly the frozen Lead or Sidekick
  route is now recognised as Fusion's own: the turn is allowed, and the combo is re-stated at
  the running reservation instead of draining.
- **The switch notice after a combo change stays.** `model changed: gpt-5.6-sol → gpt-6.1-sol`
  is truthful — those turns were another model's — and only the pseudo notice that compared the
  virtual menu route with the pinned one is suppressed.

Validated: unit suite 691 passed (4 new cases: two for a restarted Host's pin, two for the
catalog's capacity answer, both red on 1.1.1's source); host suite 303 passed / 1 skipped
against a `0.2.2-rc.2` checkout. Not claimed: the combo switch itself was not replayed against a
live provider in this release; the fixed paths are covered by the unit cases and by the existing
host workflow cases, which still pass unchanged.

## 1.1.1 — 2026-11-16

### The model menu keeps the combo, not the pair's Lead

- **A pinned turn never gave the user's selection back.** On a 0.2.2 Host, Fusion records the
  pair's Lead route as the step's `model/selection` before the loop fixes that step, because a
  proposal that differs from the captured route throws. That pin is also the newest recorded
  selection, and the composer reads `modelSelection.next` (`pending ?? lastUsed`), so a session
  opened on a Fusion combo displayed the Lead from its first turn on and never went back:
  session-7f326880 picked the combo "6.1 --> Gemini 3.8" and the composer showed
  `gz/gpt-5.6-sol` for the whole task. `restoreNativeIntent` existed for exactly this hand-back
  but nothing called it, and `consumeNativePin`/`consumedNativePin` were never read. The restore
  now runs on the Agent's `running` → `idle` transition, and the unused pair is gone.
- **The hand-back cannot run from `turn/end` itself.** A Session refuses to append while another
  append is being published (`session append cannot reenter while another append is being
  published`), so the restore waits for the status transition that ends the turn. A turn that is
  still running keeps showing the pair's Lead: the Host fixes a step's route before any listener
  can run, and every step of that turn dispatches with it.

Validated: unit suite 687 passed, including 3 new cases in `tests/route-pin.spec.ts` that are red
on 1.1.0's source; host suite 303 passed / 1 skipped against a `0.2.2-rc.2` checkout
(`DSHX_HARNESS=<checkout> pnpm test:host`), including the updated native-selection case that now
asserts the newest recorded selection names the combo once the turn settles. Not claimed: the
composer was not driven through a browser in this release; the projection's `next` was verified
from the recorded events it reads.

## 1.1.0 — 2026-11-15

### A stopped task no longer locks the conversation

- **A gate that had nothing behind it opened itself.** The start-up check armed "interrupted work"
  for any trace it found and then never let go. Two of those traces were bookkeeping, not work:
  `runtime.background` (which only says the last handoff did not block the Lead's turn) and an
  `accepted` outbox row (which stays forever after the Worker's turn ends). A session whose Sidekick
  had stopped on a provider error was therefore gated on the next start, and from then on **every**
  message ended in four milliseconds with nothing in it — `turn/end blocked`, the model never called
  (session-6fdb5c73). Both traces now count only while the task could still have work, and a start
  that finds nothing unfinished records what it checked and opens the gate itself. A real
  interruption still sets it: a live lease, a prepared dispatch, an uncertain check, a pending
  approval, an unfinished compaction, a recorded native effect, or a handoff the Host did not see
  end. A pause the Host recorded *while* a handoff was live never opens by itself.
- **An inspecting Lead answers instead of going dark.** While a task waits on human inspection,
  a turn the user starts afterwards now runs in read-only mode: the Lead reads the ledger, the
  files and a confined shell, and says what it sees. Delegation, writes, submission and commands
  stay refused, and the **first** such refusal ends the turn, so a model cannot turn the refusal
  into a retry loop (measured: seven requests where the turn used to send none). A deliberate pause
  keeps its old contract — the Fusion panel and `/fusion resume` are the way forward, and a turn
  that was already running when the gate armed still stops.
- **The blocked-turn notice names the command that works.** It used to recommend the recovery
  panel's "Continue once", which that panel disables in exactly this state, and "send another
  message", which hits the same gate. It now names `/fusion recover <inspection note>` (with
  `--effects-stopped` when commands are unfinished) and `/fusion resume`, and says plainly which
  actions do nothing until then.
- **`README` gained a "Commands and states" section** (both languages): the `/fusion` command table,
  and the three ways a task stops — model pause, interrupted work awaiting a check, completed — with
  what continues each one. Last release documented installation and the task loop but never the
  commands, so a stopped task looked like a broken one.

Validated: unit suite 683 passed / 1 skipped; host suite 286 passed / 9 skipped / 9 failed against the
pinned `0.2.1-rc.2` checkout, where the nine are the PowerShell-7-dependent cases that fail
identically on the unmodified source (this machine has only Windows PowerShell 5.1). The new native
test drives a recovering task: the read executes and its content reaches the transcript, the
delegation is refused naming `/fusion recover`, the gate stays closed, and the turn stops after
exactly two requests. Two further host-suite cases that were already failing on `main` are fixed
here: the start-up check opening a gate the Host had set mid-handoff, and `gates replacement during a
background rework`. Not claimed: the read-only turn was not exercised against a live Antigravity
route.

## 1.0.2 — 2026-11-13

### DeepSeek Assistant 0.2.2
- **Fusion runs on DSH 0.2.2 again, and still on 0.2.1.** Upgrading the Host from 0.2.1-rc.5 to 0.2.2 aborted every
  Fusion turn with `scope.tools.presentAs is not a function` (117 of 301 host-suite cases failed). 0.2.2 replaced the
  per-agent *presentation mode* with a per-scope *executor*, and six further API changes followed from it. Each is now
  absorbed behind a runtime contract probe rather than a version string:
  - `presentAs()` → `setExecutor()`: Fusion registers a `RestrictedExecutor` over
    `@deepseek-ai/dsh-tool-executor-native` whose `describe()` filters the table to the role ceiling. This is the only
    point that can narrow a table on 0.2.2 — `tools.restrict()` never applies to the viewing scope's own
    registrations, and the tools a role ceiling narrows are exactly that (Fusion's capabilities, a preset's
    `write`/`edit`). The registration is **one per Agent and never released early**: a second `setExecutor` throws, and
    disposing it leaves the selection *unavailable* rather than restoring the deployment's.
  - `system-prompt/assemble` no longer carries `tools`, so the tool-table projection that 0.2.1 relied on is skipped
    and the request table comes from the executor.
  - `tools.execute()` takes a raw batch on 0.2.2; `executeSingleTool` builds the one-call batch and re-attaches the
    batch-level deferred context, which a single-call caller would otherwise silently lose.
  - A batch has no nested-dispatch concept, so a Fusion-dispatched acceptance check records itself as its own root.
    `rootCallIdOf` answers the enclosing identity from a correlation Fusion keeps around dispatch, which is what
    approvals, effects and review receipts key on.
  - `agent/request` now rejects a proposal that changes the route fixed during step preparation. The frozen physical
    route is pinned at the running reservation (and re-pinned after the virtual selection is recorded), and the user's
    own choice is restored on detach rather than on every turn end.
  - `drainChildren`/`drainContinuableChildren` are gone and `startActivation` returns a receipt. The receipt is retained
    per child on the plugin context — not on one transport instance, so a coordinator replacement can still release its
    predecessor's child — and released by cancelling first and awaiting quiescence. `drainDescendants` is never used: it
    permanently records the Lead as a closing subagent-tree root, which would refuse every later delegation.
- **The supported range is now a union, `>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0`.** The previous
  `>=0.2.1-rc.5 <0.3.0-0` passed DSH's own gate (which uses `includePrerelease`) but failed `scripts/link-host.mjs` and
  the peer checks, because plain semver rejects a prerelease unless a comparator carries a prerelease on the same
  major.minor.patch. A single span cannot cover two minor lines of prereleases.
- Validated against both checkouts: the host suite is **300 passed / 1 skipped** on `0.2.2-rc.2` (was 42 passed / 258
  failed before this release) and unchanged on `0.2.1-rc.5`, and the unit suite is 558 passed. Both branches of the new
  seam are covered by `tests/tool-seam.spec.ts`, which pins the 0.2.1 shape, the 0.2.2 shape, the batch argument
  encoding, the deferred-context re-attachment and the `rootCallIdOf` correlation.
- Not claimed: `0.2.2-rc.1` is untested and deliberately outside the range — it is the only release where the receipt
  contract exists without the flattened activation spec, and nothing here was validated against it.

## 1.0.1 — 2026-11-13

### ACP
- **A configured ACP route is no longer replaced by a phantom provider named `get`, and its model list is no longer
  empty.** `acp.agents` is declared volatile so the Host publishes a live-editable settings form, which makes a parsed
  Config carry a `{ get() }` reference at that key instead of the profile map. `agentsOf()` read it with
  `Object.entries`, so the reference's only own key — the `get` method — became the route id: the adapter registered a
  provider literally named `get` whose profile was `undefined`, and the configured route never reached the catalog.
  The failure surfaced in the model picker as `get failed to load: Cannot read properties of undefined (reading
  'length')` (from `profile.models.length` in `listModels`) with the real route missing entirely — every ACP agent,
  Devin included, therefore offered no models. `agentsOf()` now unwraps the reference before reading, and still accepts
  a plain map for callers that pass raw settings. `AcpConfig` documents the trap so the declared type is not mistaken
  for the runtime value.
- Validated against the real agent: a Devin route (`devin acp`) configured only through `acp.agents` now lists
  `SWE-2 Flash Medium` and `SWE-1.6 Slow` plus the `default` fallback, and `resolveModel` returns context window and
  reasoning metadata for them. Regression tests in `tests/acp-import.spec.ts` fail on the previous code and pass on
  this one; the full suite is 648 passed, the host suite 300 passed / 1 skipped.
- Not claimed: that fix covers reading the route map only. Any other consumer that reads `config.acp.agents` with
  `Object.entries` would hit the same reference; `lib/types` is rebuilt to ship this one already unwrapped.

## 1.0.0 — 2026-11-13

### Naming and upgrade
- **The package is now `@sqdr2/dsh-agent-studio-fusion`, plugin id `dsh-agent-studio-fusion`.** 1.0.0 is the first
  release of that name and the first release after 0.3.9; the 0.4.x and 0.5.x numbers existed only in this
  repository. `@sqdr2/dsh-fusion` stays on npm at 0.3.9 and is not updated again.
- What the rename does **not** touch: the `dsh-fusion` provider route, the `auto`/`pair-*` model ids, the `/api/fusion`
  path and the `Fusion · <name>` model-menu label. An existing conversation keeps its combo.
- What moves: the state directory becomes `$DSH_HOME/plugins/dsh-agent-studio-fusion/`. `dsh-fusion`,
  `dsh-model-fusion` and `dsh-agent-studio` directories are adopted on first start
  (`src/dsh-agent-studio-fusion.ts`), along with the whole ledger inside them.
- Message sources are now written as `plugin:dsh-agent-studio-fusion`. The three older kinds stay readable through
  `isFusionSourceKind`, so context restored into a session started under an older name is still matched.
- `docs/MIGRATION-AGY.md` and `docs/MIGRATION-ACP.md` now use the current row id in their copy-paste blocks; they had
  still named `- id: dsh-fusion` / `name: '@sqdr2/dsh-fusion'`, which the loader no longer matches.
- **Publishing the new name needs staging.** A bypass-2FA granular token cannot create a name that does not exist yet: it
  answers `E404 Not Found - PUT` (not 401), on npm 11 and 12 alike. The first release of a name is uploaded with
  `npm stage publish` and approved in the browser with 2FA (`RELEASING.md`, `RELEASING.zh.md`). CI's `publish.yml` then
  finds the version already on npm and exits successfully without publishing, so the tag run is a build-and-test gate,
  not the publisher, until a trusted publisher is added for this name.

### Client
- **The Fusion panel becomes the combined studio page**, titled `DSH Agent Studio With Fusion` (one constant,
  `src/client/studio-brand.ts`). The sidebar row keeps its short label `Fusion` and the panel id stays `fusion`; the
  provider route and model ids are unchanged (see the Naming section above for what did move), and no Harness-wide
  branding slot is claimed — `sidebar.brand.mark` / `sidebar.brand.name` are deliberately left to the official brand
  plugin.
- The page has three labelled section buttons — **Fusion combos** (default), **Antigravity**, **ACP routes** — as a
  `<nav>` of plain buttons with `aria-pressed` and `aria-controls`, not `role="tab"`: no roving tabindex or arrow-key
  focus management is implemented, so the page does not claim tab semantics. All three regions are always in the
  document (so every `aria-controls` resolves) and are toggled with `hidden`; only their contents mount on demand.
- **Section state preservation is deliberate and asymmetric.** The Fusion region is hidden, never unmounted, so unsaved
  combo edits and the selected row survive a round trip through another section. The Antigravity console *is* mounted
  only while selected, because it starts a 3s status poll and reads the account pool on mount. Regression coverage:
  `tests/fusion-brand.spec.ts`.
- The pairing explanation moved out of the page header into the Fusion section, and the header now describes the
  combined workspace in one bilingual sentence.
- **New ACP section** (`src/client/AcpSettingsGuide.tsx`): an honest setup guide. It shows a minimal valid plugin entry
  (`id`/`name` plus `acp.agents`), and states the real field rules: `command` is required and an absolute path is only
  *more reliable* (a PATH command works — the route is spawned directly), `args` may be empty, and `models` may be
  omitted entirely, in which case `discoverModels` asks the agent and the `default` model is the fallback. It also notes
  the restart requirement, that configured routes then appear in the native and Fusion model selectors, and that an
  existing `dsh-tauri-acp` must be disabled first. It offers **no** route list, model discovery, live status or save
  control — the upstream configuration editor is still not ported, and
  [`docs/ATTRIBUTION-ACP.md`](docs/ATTRIBUTION-ACP.md) now says so explicitly.
- `assets/icon.svg` is shipped (relative, in-package, under the 256 KiB cap) and declared as `icon` plus a `./icon`
  export, so the Plugins page shows the Fusion convergence mark instead of default artwork.
- The package description now leads with the product name: `DSH Agent Studio With Fusion: one plugin for DeepSeek
  Assistant, …`. No version bump.

### Docs
- [`docs/MIGRATION-ACP.md`](docs/MIGRATION-ACP.md) (Chinese + English): manual disable/remove of `dsh-tauri-acp`, the
  move into `acp.agents`, the restart requirement, and what is and is not preserved. It claims no release history (this
  ACP integration is still unreleased) and states exactly one **verified** conflict — one provider route name registered
  twice is refused with `DUPLICATE_ADAPTER`. Fusion's own `/api/fusion/acp-mcp` bridge is described as Fusion-specific
  hardening, not as something inherited from upstream.
- [`docs/MIGRATION-AGY.md`](docs/MIGRATION-AGY.md): console location updated to the new **Antigravity** section, and the
  account-pool row now says the copy is needed when the two resolved roots differ — whichever of `DSH_HOME` /
  `DSH_STATE_DIR` was relocated.
- `README.md`, `README.en.md`, `INSTALL.md`, `INSTALL.zh.md`: new titles and openings describing one integrated plugin,
  and no remaining claim that `dsh-agy-worker` or `dsh-tauri-acp` has to be installed separately.

### Validation
- `pnpm typecheck` clean on Node 24.13.0.
- `pnpm test` 646 passed in 75 files, including `tests/fusion-brand.spec.ts` (page structure, draft preservation, lazy mounting, plus a
  package-icon/metadata check and a client-`apply` check that exactly one `main`/`sidebar.panellist` entry is registered,
  labelled `Fusion`, with no `sidebar.brand.*` claim) and the adapted `tests/fusion-settings-agy.spec.ts`.
- `DSHX_HARNESS=… pnpm test:host` 300 passed, 1 skipped, including `native-tests/agy-process.spec.ts`. The literal
  `plugin:dsh-fusion` source-kind assertions in `native-tests/coordinator.spec.ts` and `native-tests/context.spec.ts`
  were still pinning the pre-rename kind, so 15 of those cases failed against the renamed producer; they now use
  `isFusionSourceKind`, the same guard the runtime reads with.
- `pnpm build` regenerates `lib/`.
- **Offline only.** `native-tests/agy-process.spec.ts` drives the real adapter against the fixture child at
  `native-tests/fixtures/fake-agy.mjs` and replays the recorded step through the production `agy_tool` mirror — with
  every home, state dir and conversations dir redirected into a temp tree, no network, no Google login and no paid
  model call. It is **not** a Fusion-worker end-to-end test: no Lead, no work order, no coordinator. No live install,
  Host restart, profile edit or real `agy` run happened in this stage either, and the GUI on this machine still serves
  the previously published artifacts, so nothing here claims a live deployment or a screenshot.

## 0.4.0 — 2026-11-12

### Runtime
- **The complete Antigravity (agy CLI) capability is now built in**, ported from
  [`SQDR2/dsh-agy-worker`](https://github.com/SQDR2/dsh-agy-worker) 0.6.3 (`ab49704`) under its MIT license
  ([`docs/ATTRIBUTION-AGY.md`](docs/ATTRIBUTION-AGY.md)). One plugin identity: `installAgy(ctx, config.agy)` replaces the
  upstream entry `apply()` and returns the disposer that unwinds every effect, so a disabled `agy` block (or an unloaded
  plugin) rolls the whole capability back. `cordis.patch.yml` still inserts only `dsh-fusion`.
- Kept verbatim from upstream: the `antigravity` provider route, the `/agy` command family, `agy_ask` and the `agy_tool`
  mirror (with its `tools/pre-execute` bypass), the full `/plugins/agy-worker/*` HTTP surface (status, auth, pool,
  config, qr, media, assets, mermaid), the account pool and per-account credential isolation, quota polling and weekly
  warmup, media staging and TTL sweep, the doctor report, and the reverse MCP bridge (`src/host/agy/bridge.mjs`, shipped
  as `lib/bridge.mjs`). `src/host/route-transport.ts` is untouched: it already maps `antigravity` → `agy_tool`.
- Config moved into a `agy` subconfig on this plugin's entry; the layering is unchanged (`DSH_AGY_*` env > runtime
  overrides file > the `agy` block > defaults). `qrcode` and `undici` became runtime dependencies because the build keeps
  bare specifiers external, and `@types/qrcode` joined the dev dependencies.
- `enabled` is an **install-time** switch, exactly as upstream had it: `enabled: false` mounts no `antigravity` route and
  no background capability (quota polling, warmup, MCP bridge, media sweep), while `/agy` and the
  `/plugins/agy-worker/*` management routes stay mounted for inspection. Neither `/agy` nor `POST /config` accepts
  `enabled` as a settable key, so re-enabling means changing the block and restarting the Host.
- The `installAgy` disposer now also tears down the two reactive sub-fibers (`tools`, `webServer`) it creates, so
  one call removes the `agy_tool` registration and every `/plugins/agy-worker/*` route — a regression this release's
  native test pins.
- State: the **work-state path is unchanged** (`$DSH_HOME/agy-worker/` for overrides, session bindings, media cache and
  warmup history), while the **account pool moved** to `$DSH_HOME/agy-accounts/pool.json` (upstream resolved it from
  `DSH_STATE_DIR`, falling back to `~/.dsh`). Nothing migrates user state automatically, edits a profile or uninstalls the
  old package; the one manual copy — needed only when `DSH_STATE_DIR` and `DSH_HOME` name different roots — is in
  [`docs/MIGRATION-AGY.md`](docs/MIGRATION-AGY.md).

### Client
- **FusionSettings is still the only primary panel and the only sidebar entry.** The Antigravity console is a collapsible
  section at the bottom of that page (`isModal: false`); the standalone plugin's own `main`, `sidebar.panellist`,
  `plugins.bundle.config`, `plugins.row.config` and session-header registrations, its settings-nav icon injector and its
  page-wide mermaid / reasoning / images / decisions / scroll scanners were deliberately not ported.
- Exactly two keyed `tool.call.toolview` views are registered, as upstream had them: `agy_tool` and `run_code`. The
  `run_code` view recognizes the generated mirror wrapper through `mirrorStepInvocation` — the same strict two-line parser
  Fusion's own activity projection uses — and renders every other Code Mode program as the ordinary code card, so
  `constraints` on plain code rendering hold. Fusion's own activity cards are unchanged.
- The console's custom properties are declared on `.agy-console` instead of `:root`/`body` (and its overlay marker is
  `agy-console-modal-open`), so the Antigravity palette cannot repaint Fusion's pages.

### Docs
- [`docs/ATTRIBUTION-AGY.md`](docs/ATTRIBUTION-AGY.md) carries the upstream MIT text, the
  `dsh-agy-link → dsh-agy-worker → this package` chain, what was ported, what changed, and the bundled
  `mermaid.min.js` licenses. [`docs/MIGRATION-AGY.md`](docs/MIGRATION-AGY.md) documents the mandatory manual
  disable/remove of the old package (duplicate route / provider / command / toolview hard-fail) and the manual account
  copy, in Chinese and English. `INSTALL.md`, `INSTALL.zh.md`, `README.md`, `README.en.md` and
  [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) are updated.

### Validation
- `pnpm typecheck` clean on Node 24.13.0.
- `pnpm test` 605 passed in 72 files, including new `tests/agy-host-config.spec.ts`, `tests/agy-state-paths.spec.ts`,
  `tests/agy-toolview.spec.ts`, `tests/agy-routes.spec.ts` and `tests/fusion-settings-agy.spec.ts`. The AGY cases run on a
  throwaway `$DSH_HOME`, so no case can create or rewrite a user's real `agy-worker` state.
- `DSHX_HARNESS=… pnpm test:host` 293 passed, 1 skipped, including the new `native-tests/agy-routes.spec.ts` (5 cases:
  provider/command/route registration against the real registries, the `/status` payload over real HTTP, the `agy_tool`
  mirror in the real tool runtime, full disposer teardown, and the `enabled: false` behaviour).
- `pnpm build` emits `lib/dsh-fusion.js`, `lib/client.js`, `lib/bridge.mjs` and `lib/assets/mermaid.min.js`.
  The vendored `assets/mermaid.min.js` is byte-identical to upstream (`cmp`-verified) and keeps its own bundled-license
  banner; the 3.4 MiB size tradeoff and how it is packaged are recorded in
  [`docs/ATTRIBUTION-AGY.md`](docs/ATTRIBUTION-AGY.md#size-tradeoff-accepted-decision).
- **Not claimed:** no live `agy` binary run, no real Google login, no real Worker turn on the `antigravity` route — the
  port is verified structurally (registration/unwinding, config layering, path resolution, tool-card projection) and by
  the existing suites. Windows and macOS were not exercised for this release.

## 0.3.9 — 2026-11-11

### Runtime
- **A Worker can report while a background process it declared is still running**, instead of stopping it first, and
  the next handoff of the same work order is told what was running. `WorkOrder.preserveRuntime` (opt-in per delegation)
  plus the Worker-only `fusion_declare_runtime` tool record the job's purpose, working directory, a digest of its
  command (never the command text, which can carry a token) and a deadline; `NativeEffects.retain` moves the effect
  row from `dispatch-started` to `retained`, so it no longer blocks `fusion_submit_result` while keeping the
  `processId`/`startedAt` identity that forbids adoption. An undeclared running job still blocks the report, and the
  refusal now names the tool.
- **This does not keep a server alive across handoffs, and the Host cannot make it so from here.** A Worker's jobs are
  owned by its Agent scope (`tool-bash` registers `owner: exec.agent.id`), and `jobs-local` cancels every job of an
  owner when that scope is disposed (`disposeOwned`), which is what a settled handoff does. Measured on the real Host:
  the declared job settled `killed`, `detail: "signal: SIGTERM"`, within the same handoff; the Worker Agent was already
  gone (`ctx.agents.get(acceptedChild) === undefined`) when the Lead reworked; and `ctx.jobs.get` later threw
  `unknown job`. Real retention needs either job-ownership transfer in `@deepseek-ai/dsh-jobs` or a Host-owned
  launcher, and a launcher would open a second process path that bypasses `tool-bash` approval and the per-session
  sandbox mode — the plugin never widens a sandbox mode, so that half is deliberately not built. Evidence:
  `docs/DEVIN-LOCAL-FUSION.md` §9.
- **Recovery never adopts a process it did not start.** A `retained` row written by a previous Host process is
  reported by `NativeEffects.strandedRetained` (process id and start time are the only identity), appears as
  `recovery/needed` at install, and `assertInspection` refuses to continue until that process is gone. Completion
  (`accept`), pause, takeover, the deadline and Host shutdown all stop declared runtimes through the existing
  `#stopJobs`.
- The Lead's fixed tool catalog is unchanged: `fusion_declare_runtime` is offered only inside the Worker's
  implementation order, so the Lead's cached prompt prefix does not move.
- Tests: `native-tests/coordinator.spec.ts` "retained runtime across handoffs" — a declared job lets the report land
  (journal `retained.purpose`/`deadlineAt`, a `runtime-handle` with a 64-hex `commandDigest` and final state `ended`,
  the next Worker request carrying "Processes the previous handoff declared"), and an undeclared job is refused with a
  message naming the declaration.

### Safety
- **The Sidekick can no longer commit, push, tag, publish, release, open a pull request or trigger CI unless the work
  order grants that exact action.** The write lease bounds *files* (`allowedPaths`); it never bounded what leaves the
  workspace, so a delegated task could `git commit` / `git push` and the Lead's review happened afterwards. Devin draws
  the same line for its sidekick ("does not own commits, pushes, pull requests or CI"); this is the Host-side half.
  `src/host/authority.ts` reads a shell command's text — through `sudo`/`env`/`xargs`/`time`/…, `VAR=value` prefixes,
  `git -C <dir>`-style value-taking globals, `bash -c "…"` and `$(…)` — and names the action; quoted literal data
  (`grep -r 'git push' docs`) is not a command and is left alone. `src/host/coordinator.ts` refuses an ungranted one
  with `FUSION_WORKER_AUTHORITY_DENIED` and tells the Worker to report it as pending, so the task still finishes.
  A new optional `authority: AuthorityAction[]` on the frozen `WorkOrder` (`contracts/fusion.ts`, `src/contracts.ts`)
  is how the Lead grants one — only for what the user actually asked for — and `fusion_rework` cannot widen it.
  Deliberately a command-text guard, not a sandbox: a command assembled at runtime (`python -c`) or run through
  `run_code` stays outside it, which is why the Worker prompt states the rule too.
- Tests: `tests/authority.spec.ts` (7 cases) covers read-only commands staying allowed, the seven action families,
  launchers/assignments/segments/nested shells/command substitution, quoted data not being mistaken for a command, and
  a grant allowing exactly the granted action. `native-tests/coordinator.spec.ts` "Sidekick authority boundary" (2
  cases) drives a real Worker: an ungranted `git commit` and `git push` are refused while the work order still
  completes and verifies, and an action granted in the work order runs.

### Prompts
- **Measured, and the brief-shape rule was narrowed because of the measurement.** A pilot
  (`benchmark/rebench/results-p5/REPORT.md`) ran the same committed code and the same Fusion pair over four tasks, varying
  only `prompts/`: arm A the pre-change prompts, arm B the rules below. Arm B was clearly faster — wall time 1559 s → 869 s
  median (−44%), worker tool calls 84 → 54.5 (−35%) — and resolved **less**: 3/4 → 2/4, losing
  `ucfopen__canvasapi-716` on one FAIL_TO_PASS test with all 60 PASS_TO_PASS still passing (an incomplete fix, not a
  regression). Cost did not move (−1%) and rework rounds rose (1 → 2), so under the plan's own admission thresholds
  (`docs/DEVIN-LOCAL-FUSION.md` §7.4) the change cannot merge unchanged. The rule the data implicates is now narrower in
  both Lead variants: a fenced snippet is advice about one settled spot, explicitly *not* the boundary of the change, and
  the Worker still reads the surrounding code and covers the cases next to it. `tests/prompts.spec.ts` pins that scope.
  Check damping, consolidated rework and mid-handoff steering stay: nothing in the pilot points at them, and the next
  round (arm C) tests them without the wide snippet rule.
- **Delegation economy, aligned with the Devin rules that explain its 3.4× wall-time advantage** (measured on the same
  model pair in `benchmark/rebench/results-devin-r1`: 4/4 resolved at $2.73 in 20.1 min vs 3/4 at $4.81 in 6.0 min).
  `prompts/lead.md` / `prompts/model-lead.md` say to hand over the *shape* once an edit is settled — exact file,
  location and a fenced snippet — instead of only stating "what must be true", with the explicit reason Devin gives:
  never leave alternatives for a model to pick, because it guesses and a wrong guess costs a rework round. Open design
  questions are settled before an implementation brief. Review is batched: finish the whole review, then send every
  defect, gap and edge case as one consolidated rework brief. A user message that arrives mid-handoff is acted on
  immediately with `fusion_rework` rather than waited out.
- `prompts/lead.md` / `prompts/model-lead.md` also gain the non-delegable authoring rule: the exact text of a query
  against a shared or production data system (read-only included — the risk is a wrong number delivered as fact),
  prompt/rubric/grader/eval-harness text, and scoring/threshold/sampling/pipeline configuration are the Lead's to
  write. Tests do not catch a plausible wrong number.
- `prompts/worker.md` / `prompts/model-worker.md` gain check damping: while planned edits remain, do not stop between
  them to run `git status`, `git diff`, lint, typecheck or tests; after the last edit run one consolidated pass with the
  narrowest command, never re-run a command whose inputs did not change, and after a fix re-run only what it could
  affect. They also state the publish boundary and the "report it as pending" resolution.
- Tests: `tests/prompts.spec.ts` (7 cases) pins these rules — authority boundary, non-delegable authoring, fenced
  snippet with no alternatives, consolidated rework, mid-handoff user message, check damping — in both the Chinese and
  the English variant, so an edit to one variant cannot silently drop a rule from the other.

### Documentation
- `docs/DEVIN-LOCAL-FUSION.md` records the Devin Fusion evidence (binary offsets, static prompt text, `sessions.db`
  records), the dsh-fusion comparison, the efficiency evidence that motivates the prompt changes, and the fixed A/B
  protocol (metrics, repetitions, admission thresholds) that a later round must use before any speed claim is made.

### Fixes
- **A skill the user invokes can now actually reach the Lead.** The Host publishes the session skill catalog and
  injects a `/<name>` invocation's body as instructions, but `skill` was missing from the Lead's read-tool ceiling, so
  the body arrived as an instruction to call a tool the Lead did not have. `/grill-me` reached the Lead as "Call the
  Skill tool with 'grilling'" and stopped there: `grilling`'s rules — in particular that finding repository facts is
  the Lead's job — never loaded, so the Lead interrogated the user from the task text alone instead of the code
  (session-2a7a61bd-fb83-4697-ae44-86934c0e4556). That session's recorded Lead request advertises exactly 13 tools —
  `bash`, the `fusion_*` family, `glob`, `grep`, `job_output`, `read` — and no `skill`. `skill` is now a read tool in
  `src/host/read-tools.ts`, next to
  `read`/`grep`/`glob`: loading one returns instructions and never writes, so it is offered in every
  enforced-workflow Lead catalog and stays callable while a Worker holds the write lease. Both Lead prompts
  (`prompts/lead.md`, `prompts/model-lead.md`) now also say to load a matching or user-invoked skill before acting —
  including when a loaded skill names another one to load — and to find repository facts before putting a question to
  the user.
- Tests: `tests/read-tools.spec.ts` covers the ceiling membership, the `str_replace_editor view` carve-out and the
  Lead-table projection. The host regression in `native-tests/coordinator.spec.ts` registers the Host's global
  `skill` loader, turns a `/grill-me`-shaped message into a `skill {name: 'grilling'}` call, and asserts that every
  Lead request advertises `skill` and that the call returns the skill body without an error. Both ceilings covered by
  that case — `enforced-v3` and the legacy one — fail before this change (the request lists `bash`,
  `fusion_delegate`, … and no `skill`) and pass after it.

### Not claimed
- `session-2a7a61bd-fb83-4697-ae44-86934c0e4556` was not replayed end to end. The evidence is the unit test plus the
  host integration suite, which exercises the Host's real request assembly, tool registration and ceiling projection.
- The authority guard was not measured on a real delegation, and it is a command-text guard, not a sandbox: a command
  assembled at runtime (`python -c`, a script piped on stdin) or run through `run_code` is outside it. It also does not
  ask the user whether they wanted the action; the grant is the Lead's judgement, recorded in the work order.
- The prompt changes **were** A/B measured once (see the measurement entry above), and that measurement is n=1 per cell over
  four public tasks: it cannot rank the two arms statistically and is reported as an observation. The narrowed snippet
  rule has **not** been re-measured; the next round (arm C) is what would show whether the loss is gone.
  `deepseek-v4.1-flash` has no list price in `plan-phase5.json`, so every cost figure is a lead-only lower bound.
- Preserving a Worker's background processes **across handoffs** is not achievable from the plugin: the Host cancels a
  job when its owner Agent's scope is disposed, which is exactly what a settled handoff does. The shipped
  `preserveRuntime` covers one handoff (report lands while the job runs, the next brief is told what it was) and never
  claims more. See `docs/DEVIN-LOCAL-FUSION.md` §9 for the measurement and the two Host-side options.
- The declared runtime's `strandedRetained` recovery path is covered by unit-level reasoning and the existing
  inspection gate, not by a host test that restarts the Host process with a live retained job.

### Validation
- `pnpm test`: 504 tests in 66 files pass (15 of them new: 7 in `tests/authority.spec.ts`, 8 in
  `tests/prompts.spec.ts`). `pnpm typecheck` is clean, and `pnpm build` regenerates `lib/` with the expected
  `lib/dsh-fusion.js` change plus the new `lib/types/host/authority.d.ts` and the `lib/types/host/read-tools.d.ts`
  from the previous entry.
- `pnpm test:host` against the pinned Harness via `DSHX_HARNESS`: 282 of 283 pass. The one skip is the Windows ACL
  confinement suite, which only runs on Windows; the platform-neutral coordinator suite is 239 of 239 — the two new
  "Sidekick authority boundary" cases and the two new "retained runtime across handoffs" cases.

## 0.3.8 — 2026-11-09

### Fixes
- **Acceptance check receipts now carry their real closing snapshot.** `runNativeChecks` recorded only
  `inputSnapshot`, so `src/evidence/receipts.ts` rejected every completed check as `CHECK_SNAPSHOT_MISMATCH`: no task
  with an acceptance command could reach `verified`, and the Lead could never accept it. The producer now takes the
  batch's closing snapshot after every command in it finished, confirms the source did not change, and writes it into
  each completed receipt; `runBaselineChecks` does the same per command. Covered by a host regression that asserts the
  persisted pair, which is the only place this defect was observable.
- `WORKER_TOOLS_UNREACHABLE` is now route-aware. Only the antigravity/agy bridge route, which Fusion actually wires,
  is told to check `mcpBridge` / `permissionMode` / the `agy_tool` allowlist. Every other route (an ACP agent such as
  `dsh-tauri-acp`, whose `session/new` carries no MCP servers) is told the adapter itself must forward Host tools, that
  no Fusion setting can do it, and that workspace work needs a direct-call route. Zero tool calls stays a
  route/adapter mismatch — never a provider outage, quota limit or model capability.
- The verdict now carries the Worker's own bounded last words as `workerSaid` (`text` ≤ 2000 characters, `truncated`,
  and an explicit unverified-prose note), persisted with the order mode so `fusion_wait` re-reports identical evidence
  instead of the Lead telling the user the Sidekick never replied (session-6113b527).
- Per-order evidence: the tool-call count and the quoted message are now scoped to the current work order via its
  `worker-request:<childId>:<turn>:<step>` rows, so a persistent Worker's earlier tool calls can no longer mask a
  current order that dispatched none.

### Added
- A strictly bounded text-report protocol for `mode: 'text'` assignments whose route cannot call Host tools at all:
  one ```` ```json ```` block with `fusionTextReport: 1`, the frozen `workOrderId` / `revision`, the current
  `briefRevision` (and `operationId` when present), `status`, `summary` and `unresolved`. Another order, another
  revision or brief, extra fields, several blocks, an unclosed block, non-JSON or plain prose are refused with a
  recorded reason, and only the captured request's complete message of the current brief may ever be adopted (rework
  keeps the frozen order revision, so a stale block cannot answer again; an older step's valid block is never a
  fallback, and an interrupted captured request adopts nothing). An accepted report goes through the
  existing validation, review ticket and Lead acceptance path, and the review reply marks it
  `submittedVia: 'text-report'` so it is never presented as a tool-verified submission. Native
  `fusion_submit_result` stays preferred, and `implement` / `explore` orders still require real Host tool calls.
- The protocol is discoverable in the text-order brief, in the single repair instruction and in `prompts/worker.md` +
  `prompts/model-worker.md`; a valid pending text report also skips the turn-stopping repair generation.
- `docs/WORKER-TOOLS-UNREACHABLE.md` gained the ACP half of the story: the `dsh-tauri-acp` `mcpServers: []` root cause,
  what the protocol does and does not allow, and the difference between route metadata (`provider`/`model`) and a
  Worker's own claim about the model it runs.
- Tests: `tests/text-report.spec.ts` (protocol parsing, binding, caps, discovery text), route-aware wording and bounded
  quoting in `tests/worker-terminal.spec.ts`, and host-level cases in `native-tests/coordinator.spec.ts` (bound text
  report accepted without a repair generation, prose-only route quoting + `fusion_wait` consistency, wrong-revision
  rejection, per-order evidence, rework refusing the previous brief's report, a fresh report under the new brief,
  a stale `briefRevision` named in the refusal, an interrupted captured request not falling back to an older step's
  report, workspace order refusing a bound text block, and the check-receipt
  snapshot regression).

### Not claimed
- This is not ACP Sidekick support. An ACP route still cannot read, run or edit anything through Fusion; the missing
  MCP bridge observed in `dsh-tauri-acp` lives outside this repository. Fusion does not assume every ACP adapter is
  built that way.
- End-to-end verification against a live ACP route was not reproduced here; the coverage is unit tests plus the host
  integration suite, which now runs green (see below).

### Validation
- `pnpm test`: 487 tests in 63 files pass (the earlier Node 24 dangling-symlink `EEXIST` cases are fixed in the tests
  with `unlinkSync`; their assertions are unchanged). `pnpm typecheck` is clean, and `pnpm build` regenerates `lib/`.
- `native-tests/coordinator.spec.ts` against the pinned Harness (`DSHX_HARNESS`): 233 of 233 tests pass, including the
  new bound-text-report cases, the interrupted-request case (an older step's valid block is never adopted), the
  per-order evidence case and the check-receipt snapshot regression. The whole file is green on this machine once the
  pinned Harness is supplied via `DSHX_HARNESS`.

## 0.3.7 — 2026-11-09

### Changes

- **An agy Sidekick now shows its steps inside the parent conversation.** A bridge route (antigravity) reports every
  completed agy step as a real `tool/call` on its own transport, `agy_tool`, but the inline projection only listed the
  Host's built-in tools. Both the live collector and the historical replay therefore dropped those events, so a session
  whose Sidekick ran on an agy model looked idle — the operations were only visible in a separate task panel that
  required `dsh-composer-plus` or `dsh-better-sidebar`. The projection now accepts the registered route transports
  (and the exact Code Mode `run_code` mirror wrapper, parsed from the recorded code and never evaluated), so the same
  `fusion_explore` / `fusion_delegate` card lists the real steps with no extra plugin installed.
  Each row names the operation the route actually ran — `run_command` with its `CommandLine`/`Command` and `Cwd`,
  `view_file`, `write_to_file`, `replace_file_content`, MCP shapes — and shows its recorded output and failure state.
  An unknown inner tool falls back to its readable name and raw arguments; malformed arguments stay readable instead
  of crashing the card. Exit codes are read only in the producing tool's own format, so a `view_file` result that
  merely quotes an exit line is not marked failed. Write and edit steps show their real path and output but never a
  diff synthesized from tool input.
- **A Worker delivered before this fix still replays.** Such a task kept its durable activity link while storing no
  activity rows at all, and the historical reader treated any link as "already cached", so cold history stayed blank
  forever. It now falls back to the accepted message ids when the store really holds no rows, keeping the parent/child
  ownership check, writing nothing and activating nothing; a genuine cache hit, including an exhausted cursor, is
  unchanged.

### Validation

- `tests/agy-activity.spec.ts`: 17 tests over the projection predicate, the wrapper parser, argument unwrapping and
  the rendered rows (shell command/cwd/exit code, file path and output with no fabricated diff, unknown tool,
  malformed arguments, `pwsh` and `bash` cards unchanged).
- `native-tests/coordinator.spec.ts -t agy`: 3 tests — live collection with deduplication and no re-run, historical
  replay, and recovery of a legacy link-only task.
- `pnpm test`: 462 tests in 61 files pass; the only failures are the two pre-existing symlink `EEXIST` cases in
  `tests/change-evidence.spec.ts` and `tests/native-boundaries.spec.ts`, which also fail on the untouched branch.
  `pnpm typecheck` and `pnpm build` are clean.
- Not claimed: the cards appear when the adapter closes a step, so a running step is not shown live; and no browser or
  live-provider check was run — the results above are unit, host-fixture and build evidence.

## 0.3.6 — 2026-11-09

### Changes

- **A timed-out Lead no longer strands its conversation.** When a Lead request failed, `NativeModelControl` recorded a
  durable `waits.lead` pause (`TIMEOUT` in session-8ead78f7). Every later turn was then rejected before any request, so
  the loop ended it as `blocked` with nothing in the conversation — pressing "continue" looked like the session
  instantly ending, and the only apparent way forward was a new session. A human message is now the local continuation
  control: an ordinary user message, and an empty "continue", lift the Lead's pause so the same conversation runs again.
  Only quota and credential stops (`QUOTA`, `ACCOUNT_QUOTA`, `INVALID_CREDENTIAL`) keep the pause, because a retry
  cannot fix them; a Sidekick pause stays behind the bounded `leadRecover` path so a delegation cannot silently retry.
  Synthetic wakes are unaffected: a Sidekick settlement or a goal round still carries content and never lifts a pause.
- **A gated step now says why.** A gate that rejects the pre-step (a paused role, a closing runtime, an unfinished
  recovery, a missing scope install) never reaches the model, so the turn ended with no trace in the conversation. The
  Host now writes one durable bilingual notice into the Lead's session per gate state, naming the paused role, the
  reason, and the controls that lift it ("继续一次" / "Continue once", or simply another message). Repeated attempts on
  the same state stay silent; a new gate state speaks once. A gated Sidekick transcript is untouched: the Lead already
  learns about it from the delegation result.

### Validation

- `pnpm typecheck` and `pnpm test`: 455 tests in 61 files pass locally (Node 22.23.2), including the new
  `tests/user-continuation.spec.ts`, which drives the real `NativeModelControl` listener over a SQLite ledger and the
  real `NativeFusionScopes` pre-step gate.
- Not claimed: the fix was not exercised against a live provider against a real timeout in a running Host; the gate and
  the pause lift are covered at the unit/integration level with the durable ledger.

## 0.3.5 — 2026-11-08

### Changes

- Every message that sent the user to **Settings → Fusion** now points at the sidebar panel, which is where that entry
  has lived since 0.3.0. Thirteen strings were affected: the "configure Fusion first" refusal, the model-menu
  description, the quota and budget notices (with their English copies), the unreachable-route explanation, and the
  composer hint's three states. The old wording named a page that no longer exists, so the one instruction a blocked
  user got was unfollowable.
- `contracts/fusion.ts` — the published `./contracts` subpath — is level with `src/contracts.ts` again. It had fallen
  behind by `WorkOrder.mode` (the field that decides whether a task may write at all), `PairProfile.interactionMode`
  and `workflowPolicy`, the `'auto'` cache-keepalive mode, twelve exported types (`ExplorationReport`, `ReviewResultV2`,
  `OutboxRow` and others) and 22 of the 30 `FusionEvent` kinds. Nothing imports this file, which is why the drift went
  unnoticed; a new parity test reads both files as text and fails on any future divergence.
- Cost is no longer a hard-coded `null`. `usage/pricing.ts` already held a ledger pricer that nothing called; the status
  panel, the history view and `/fusion status` now report what a task cost, what the same tokens would have cost on the
  Lead, and the difference. A model with no rate is reported as **unpriced** rather than priced at zero, and the number
  of requests the figure covers travels with it. `actualBilledUsd` stays `null` on purpose: DSH exposes no per-request
  billed amount, and subscription routes are not billed per token, so the panel says "estimate" and "unknown" instead of
  presenting a conversion as a charge. Rates are seeded from the list prices this project's own benchmark published and
  can be corrected per model from the panel.
- Acceptance commands can now overlap. A check the Lead marks `independent` runs beside one other check instead of
  after it, which shortens the wait after every delivery. The default stays serial: the Host cannot see whether two
  commands share a cache directory, and two runs of the same test framework that share one produce a failure that is not
  about the code. The single-writer lease and the Lead-orchestration lock are deliberately unchanged — the change
  manifest attributes every diff to one work order, so a second concurrent writer would make the scope and
  per-requirement evidence unverifiable. The per-command before/after snapshot moved to batch granularity, because under
  concurrency a sibling's cache write would otherwise fail an innocent command.
- `probeMissingPrograms` no longer assumes PowerShell 7. It spawned `pwsh` by name, so a Windows machine with only
  Windows PowerShell 5.1 (present on every Windows since 7) got `ENOENT`, the probe returned "inconclusive", and the
  pre-delegation check that names a missing interpreter silently stopped running. It now tries `pwsh` and then
  `powershell`; the probe script was already written to the 5.1 subset, so both answer identically.

### Validation

- `pnpm test` (60 files, 447 tests: 446 passed, 1 skipped, 0 failed) and `tsc -p tsconfig.json --noEmit`. The suite's
  previous baseline was 399 passed / 1 skipped / 1 failed, the failure being `tests/check-programs.spec.ts` — that is
  the case this release fixes, and it now passes on a host without PowerShell 7.
- New tests: `public-contracts.spec.ts` (parity of the published contract file, confirmed to fail when a field is
  removed from it), `probe-shells.spec.ts` (the shell fallback and the probe environment filter), `cost.spec.ts` and
  `cost-projection.spec.ts` (pricing arithmetic, unpriced handling, the saving, and the money reaching both read models,
  including a page total that must be the clean string `0.45`), and `check-batches.spec.ts` with
  `check-batches-timing.spec.ts` (the serial default, the bounded overlap, and a measured wall-time difference proving
  the batches really run concurrently).
- `tests/native-boundaries.spec.ts` asserted the old `设置` wording; it now asserts that the refusal names the Fusion
  panel.
- **Not claimed:** the native Host suite was not run. It needs `DSHX_HARNESS` pointing at a pinned Harness checkout,
  which this machine does not have.
- **Not claimed:** `lib/` was not rebuilt in this repository. Building on Windows rewrites every committed `.d.ts` from
  LF to CRLF, so the artifacts are left to CI, which builds from this tag before publishing.

## 0.3.4 — 2026-11-07

### Changes

- A combo that names a model the catalog no longer offers now says **which** route and **which** combo went stale.
  Reading a saved combo deliberately tolerates a retired route so the row stays visible and editable, but saving the
  list rejects it — and the refusal read only `lead 模型已不可用，请刷新后重选`, naming neither the route nor which combo
  of several. After a provider is renamed the model itself usually still exists under the new provider id, so the
  message left nothing to act on; and when the user had just edited the other role, it read like a complaint about the
  role they had just changed. The Host now names the route (`lead 模型已不可用：aihub-openai/gpt-6.1-sol。请为该角色重新
  选择模型`), `validatePairs` passes the combo name through so a multi-row save says which row failed, and the page
  checks the same condition before sending: the save names the combo, the role and the route, the combo list marks the
  affected row, and the role's picker keeps the dropped model listed and disabled (`已不可用：provider/model`) instead
  of silently falling back to the `选择已连接的模型` placeholder.

### Validation

- `pnpm test` (54 files, 401 tests: 399 passed, 1 skipped, 1 failed) and `tsc -p tsconfig.json --noEmit`. The one
  failing case is `tests/check-programs.spec.ts`, whose probe returns `undefined` on this Windows host before and after
  the change, so it is not counted as a regression. The native Host suite was not re-run: it needs a harness checkout
  (`DSHX_HARNESS`), which this machine does not have.
- New `tests/settings-stale-route.spec.ts` covers the route naming, the combo naming through `validatePairs`, and
  `missingRoutes` ordering; a new `tests/fusion-combos.spec.ts` case covers the row marker and the save refusal. Both
  were confirmed to fail against the previous source.
- Rebuilt `lib/` from the merged source and loaded both artifacts in Node: the Host module still exports
  `apply`/`Config`/`name`, and the client bundle registers under `@sqdr2/dsh-fusion` and still exports
  `apply`/`inject`/`name`/`FUSION_PANEL_ID`/`FusionPanelIcon`. The client bundle inlines only `missingRoutes`; it pulls
  in no `node:` module.

## 0.3.3 — 2026-11-07

### Changes

- The combo list selects from the whole row, and no longer paints a black pill inside it. Only the name and route text
  was a button, so the row's padding and the empty space beside the text ignored clicks; and the generic
  `.fusion-settings button` fill (`--dsw-alias-button-primary-fill`, which is `#0f1115` in the light theme) outranked the
  row's `background:none`, so the one clickable strip rendered as a black capsule. The row is now `padding:0` with the
  button spanning its full width up to the Delete button (89% of the row in a headless-Chrome measurement), the button
  keeps `background:none`, and Delete keeps its own hit area and stops its click from selecting. A radio-style marker,
  a hover surface and a brand-tinted selected state carry the selection instead of the fill.
- The composer names the permission of the model working now. Fusion pins the conversation (Lead) session to
  `read-only`, and that pair matches no configured preset, so the native permission control read `Custom` for the whole
  task. A Fusion chip in the composer tool row shows `Lead · Read Only` / `Sidekick · Full access` and follows the role
  that is running; `FusionStatus.task.permissions` carries the per-role modes (`lead`, `worker`) and `active` role, read
  from the recorded role intent, the in-flight request and the phase. The native control keeps its slot, its selection
  state and its meaning: it still sets the Sidekick's mode.
- Fusion is no longer limited to one saved pair. The sidebar panel now manages a list of combos (add, rename, delete),
  and **each combo is its own entry in the native model menu** (`Fusion · <name>`), so several conversations can run
  different Lead/Sidekick pairs at the same time.
- Each combo advertises its own Lead's input modalities and freezes its own profile, so a conversation keeps the pair it
  selected even after the list is edited, reordered or a combo is deleted. Picking another combo inside a conversation
  drains the current task and starts a new one, exactly like leaving Fusion.
- Up to 6 combos. The first combo keeps the historical model id `auto`, and a pre-combo `settings:profile` is migrated
  into it (named "自动") on read, so durable selections, frozen bindings and deploy-time profile files keep working. The
  first combo is still mirrored into `settings:profile` for an older tab or a downgrade.
- An existing tab running the previous bundle can still save: it sends one pair and edits the first combo, leaving the
  others alone.
- The switch-notice filter now recognizes every combo id, including the bare `auto → pair-xxxxxxxx` form the native menu
  emits when two combos of this provider replace each other.

### Build

- `pnpm build` no longer requires a harness checkout with `tools/dshx`. It still uses that harness-owned builder when
  `DSHX_HARNESS` provides it, and otherwise emits the same two artifacts with a local `esbuild` pass (now a
  devDependency): `lib/dsh-fusion.js` as plain ESM with every package external, `lib/client.js` as the CommonJS body the
  Harness module loader expects.

### Validation

- `pnpm test` (53 files, 397 tests: 395 passed, 1 skipped, 1 failed), `tsc -p tsconfig.json --noEmit`. The native Host
  suite was last run at 263 passed / 1 skipped and was not re-run for this change: nothing outside the client bundle
  moved. The one failing case is `tests/check-programs.spec.ts`, whose probe returns `undefined` on this Windows host
  both before and after the change, so it is not counted as a regression.
- Rebuilt `lib/` and loaded both artifacts in Node: the Host module exports `apply`/`Config`/`name`, and the client
  bundle registers under `@sqdr2/dsh-fusion` and still exports `apply`/`inject`/`name`/`FUSION_PANEL_ID`/`FusionPanelIcon`.
- New `tests/pairs.spec.ts` (migration, id assignment, name/limit validation, compare-and-swap, per-combo profile
  identity) and `tests/fusion-combos.spec.ts` (list/rename/add/delete and whole-list save payload).
- The combo row hit area: a new `tests/fusion-combos.spec.ts` case asserts the row carries no padding, the selection
  button owns it (`flex:1 1 auto`, `padding:11px 12px`, `background:none`), the row switches selection from the row body,
  and Delete removes its own row without changing which combo is selected. The same markup and CSS were rendered in
  headless Chrome and hit-tested with `elementFromPoint`: the left edge, the marker, the text and the empty space right
  of it all resolve to the selection button, the right edge resolves to Delete, and the selection button covers 89% of
  the row width.
- The permission chip: new `tests/status.spec.ts` cases (role modes, the takeover exception and the released
  conversation) and `tests/fusion-permission.spec.ts` (both roles, the Custom explanation, silence outside a
  role-separated task, the fast poll, and the additive registration that never takes the native permission slot).

## 0.3.2 — 2026-11-05

Verification release. No runtime behaviour changed from 0.3.0, and the package is identical to it apart from the version
field.

0.3.1 was meant to be this release, but its CI run failed before publishing: `tests/status-index.spec.ts` timed out at
5000ms while finishing in a fraction of a second locally. The fixture built 600 rows with one autocommit each, which a
CI runner's disk cannot absorb inside a limit meant for unit tests. Those fixtures now use a single transaction, and the
two tests that migrate and backfill a real database declare a 60s budget.

## 0.3.1 — 2026-11-05

Verification release. No runtime behaviour changed from 0.3.0, and the package is byte-identical to it apart from the
version field.

0.3.0 was published by hand with a granular token, before this repository could publish from CI: Actions are disabled by
default on forks, and a trusted publisher can only be added to a package that already exists. Both are now in place, so
0.3.1 exists to prove the OIDC path end to end — the tag-push workflow builds, tests and publishes without any stored
token, and the result carries a provenance attestation naming the commit it was built from.

## 0.3.0 — 2026-11-05

First release under the name `@sqdr2/dsh-fusion`, branching from upstream `dsh-model-fusion` 0.2.9. Everything 0.2.9
does is still here; the changes below are the fork's.

The package was renamed, so install `@sqdr2/dsh-fusion` once — an installed `dsh-model-fusion` is not upgraded in place.
The plugin id stays `dsh-fusion`, so the rename moves code only, not data.

### Changes

- The Fusion entry moved from **Settings → Fusion** to its own left-sidebar panel, and the panel body scrolls inside the
  main slot instead of clipping the form and history table on a short window.
- A role on a bridge route (`antigravity`, i.e. `dsh-agy-worker` / `dsh-agy-link`) can now reach the Host tools. That
  route may only report a step as `agy_tool`, which the role ceiling never carried, so a delegation degraded to prose and
  the Host reported `WORKER_TOOLS_UNREACHABLE`. The transport is unioned into the ceiling when this Host registers it,
  for the Lead as well as the Sidekick. Full diagnosis: [docs/WORKER-TOOLS-UNREACHABLE.md](docs/WORKER-TOOLS-UNREACHABLE.md).
- A bridged Sidekick can now bind its brief and report back. Such a route runs the call in its own loop under a
  bridge-local id, so `fusion_submit_result` was refused as "Worker tool requires a complete native model request" and
  the task stalled. A bridged call is accepted for the message that emitted the transport; the native path is unchanged
  and still preferred.
- A task whose Sidekick route cannot reach the tools at all has an exit: the verdict is recorded on the runtime record,
  `fusion_wait` re-reports it, and `fusion_delegate` may replace the dead order instead of leaving the task in
  `WORKER_RUNNING` with no way out.
- A frozen scope no longer deadlocks a task. A glob such as `allowedPaths: ['lib/types/**']` matched nothing, widening
  was refused because the files it wanted to record already differed, and the scope could not be cleared. Globs match,
  widening is compared against the delegation base, and the scope can be cleared explicitly.
- History records can be deleted again. Deletion now asks the coordinator, which is the only authority that sees live
  Agents, tool calls, jobs and write leases, so a replaced process no longer leaves an undeletable `running` task and a
  live task is no longer deleted out from under itself. A 409 names the resource that held it.
- Usage, the task list, cache keepalive and history are each a collapsible box, collapsed by default, so the model pair
  stays above the fold.

### Compatibility after the rename

- Message source kinds are read under both spellings (`plugin:dsh-fusion`, `plugin:dsh-model-fusion`) and written only
  under the new one. Recorded history is never rewritten.
- A session that selected Fusion before the rename stored `dsh-model-fusion/auto`; it is rewritten to `dsh-fusion/auto`
  when the plugin installs its selection, so the next turn dispatches under a registered provider.
- `$DSH_HOME/plugins/dsh-model-fusion/` is migrated to `$DSH_HOME/plugins/dsh-fusion/` on first start, with a copy
  fallback across filesystems that removes only the files it copied.
- Durable write leases are adopted the same way, and a lock written under the old name still blocks a new writer rather
  than being taken over.
- The panel's HTTP routes are now `/api/fusion`; `/api/model-fusion` stays registered for a browser tab still holding the
  previous client bundle.

### Validation

Type checking passes, all 379 unit tests pass, and `lib/` was rebuilt from the tagged source. The native Host suite passes
263 tests with one Windows-only test skipped, on the pinned Host checkout. No model calls were made for this release, and
the plugin is not installed or activated in a running Host by this preparation.

Install with `dsh plugin --profile web add @sqdr2/dsh-fusion`, or `github:SQDR2/dsh-fusion` from the repository, which
ships the built `lib/`. See [INSTALL.md](INSTALL.md) / [INSTALL.zh.md](INSTALL.zh.md).
