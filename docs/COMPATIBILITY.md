# DSH compatibility

Fusion supports **DeepSeek Harness 0.2.1-rc.5 and later releases through the 0.3 line**
(`>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0 || ^0.3.0-rc.4`) on **Node 24 or newer**
(`engines.node` is `>=24.0.0`).
It is an ordinary external plugin: it uses only DSH's public plugin APIs and
never patches, replaces or rebuilds DSH itself. `engines.dsh` declares the supported runtime, and every
`@deepseek-ai/dsh*` peer uses the same range. 0.2.1-rc.5 is the tested floor rather than a guess: this release is
developed and verified against that Host checkout on Node 24.13.0, and it publishes the `WebServer.getOrigin()`
origin accessor the ACP Sidekick bridge resolves its endpoint from (0.2.0-rc.2 did not).

The 0.3 line is verified against **0.3.0-rc.4**, whose tool runtime replaced scoped executors with root
tool registries. Fusion adapts through the same structural seam instead of a version check, so one build
serves both lines:

| Concern | 0.2.x | 0.3.0-rc.4 |
| --- | --- | --- |
| Role tool ceiling | `setExecutor()`, or `presentAs('native')` on 0.2.1 | `setRoot()` over a narrowed `NativeToolRegistry` |
| Model-facing table | the executor's `describe()`, else the `system-prompt/assemble` payload | the root's `getAll()`, else the same payload when a Host still carries it |
| Registration projection | `ctx.tools.schemas(scope)` | `ctx.tools.getAll(scope)` projected onto name/description/parameters |
| Programmatic dispatch | single input (0.2.1) or raw batch (0.2.2) | raw batch |
| Provider failure codes | any string on `LlmError` | `LlmError.fromFailure()`, because the constructor takes only built-in codes |
| Deployment model catalog | `sessionController.modelCatalog()` | `modelController.catalog()` |
| Continuable subagent provider | `prepareContinuable()` | `continuable: true` |

## What Fusion depends on

Public services always used (`ctx.*`): `agents`, `subagents`, `sessions`, `sessionQuery`, `sessionController`
(`selectModel`, `resolveAgent`), `modelController` (`catalog`, when the Host exposes it), `llm` (`stream` hooks,
`resolveModelInfo`, `registerAdapter`),
`tools` (`guard`, `execute`, per-agent catalog), `commands`, `webServer`, `agentDefaultModel`, `logger`.

Services Fusion looks up at runtime (`ctx.get`), with what happens when one is missing:

| Service | Used for | Without it |
| --- | --- | --- |
| `sandboxPolicy` | the Lead's read-only sandbox (enforced-v3) | every Lead shell command is refused; the Lead still reads with file and search tools |
| `jobs` | the Sidekick's background commands | background commands are refused |
| `tokenMeter` | measuring each request against the context window | Fusion requests stop with an error |
| `compaction`, `agentPresets` | compacting a long Fusion conversation | Fusion pauses when the context is full, keeping the full record |
| `approval` | routing Sidekick approvals through DSH's own approval policy | commands that need approval fail |
| `locale` (client) | Chinese / English UI, including the Antigravity console's dictionaries | the UI follows the browser language |

Packages imported: `cordis`, `schemastery`, `dsh-agent`, `dsh-llm`, `dsh-session`, `dsh-session-query`,
`dsh-subagent`, `dsh-tools`, `dsh-jobs`, `dsh-commands`, `dsh-host-webserver`, `dsh-api-session-controller`,
`dsh-agent-default-model`, `dsh-agent-preset-registry`, `dsh-compaction`, `dsh-token-meter`, `dsh-user-approval` and the
client packages `dsh-client-ui-*` and `dsh-client-store`. Only package entry points and their documented `/client` and
`/types` subpaths are imported.

Fusion writes only public session events (messages, tool calls and results, and `sandbox/mode` for the Lead's read-only
sandbox) and stores its own records in its plugin directory.

## The built-in Antigravity (agy) side

`Config.agy` installs the ported `dsh-agy-worker` capability inside this plugin (see
[`docs/ATTRIBUTION-AGY.md`](ATTRIBUTION-AGY.md)). It uses the same public services the rest of Fusion
does — `llm` (`registerAdapter`), `commands` (`register`), `webServer` (`register`), `tools`
(`get`/`register`), `agents`, `sessions`, `attachments`, `goals` — reached the same way:

- `llm`, `commands`, `tools` and `webServer` are read through `ctx` / `ctx.inject`, so a headless
  composition without a web server installs no routes and still loads.
- The adapter speaks `GenerateOptions.messages`, which on this devkit is `RequestMessage[]` (a durable
  `Message` plus the identity-free user input a hand-built one-shot request may carry). The goal/plan
  helpers read `role` and `content` only, so they take `RequestMessage` and the protocol is unchanged.
- `ctx.emit('llm/adapters-updated')` is wrapped in `try/catch` because the event is payload-free and a
  Host without it should leave the model picker on its snapshot instead of failing the turn.
- Runtime packages stay external in the build (`packages: 'external'`), so `qrcode` (QR login) and
  `undici` (proxy-aware fetch for Google endpoints) are declared as **dependencies**, not bundled.
- Node 24 is required, as for the rest of the package; `agy` itself must be installed separately
  (`https://antigravity.google/docs/cli/install`).

`enabled` is resolved once, when this plugin installs the capability: `false` mounts no `antigravity`
provider and no background capability, while `/agy` and the `/plugins/agy-worker/*` management routes
stay mounted so a dormant capability can still be inspected. Re-enabling is a Host restart with a
changed block; it is not a runtime switch.

Running the standalone `@sqdr2/dsh-agy-worker` alongside this plugin is not supported: the duplicate
`/plugins/agy-worker/*` routes, `antigravity` provider, `/agy` command and `agy_tool`/`run_code` tool
views are all refused at load. See [`docs/MIGRATION-AGY.md`](MIGRATION-AGY.md).

## The built-in ACP routes

The ACP host implementation is the same public API surface as the rest of the plugin — `llm`
(`registerAdapter`, `registerModelDiscovery`), `tools` (`execute`), `webServer` (`register`,
`getOrigin`), `approval`, `sandboxPolicy`, `attachments`, `agents` and `sessions` — and it registers
nothing under a second plugin id.

- `acp.agents` is read through `src/host/acp/config.ts`. `command` is **required** but not required to be
  absolute: the route is spawned directly (no shell), so a command on `PATH` works; an absolute path is
  only *more reliable* because a GUI-launched Host often has a shorter `PATH`. `args` defaults to `[]`.
  `models` defaults to `[]`, and an empty list is meaningful rather than a mistake: it makes the route ask
  the agent through `discoverModels` (default `true`) and fall back to the `default` model id when nothing
  is advertised. An explicit `models` entry needs an `id`.
- The block is read **once when the Host starts**, so a change needs a restart. An absent `acp` block
  registers no routes and the plugin still loads; a malformed one is reported by the schema rather than
  guessed at.
- Learned facts are cached in `$DSH_HOME/cache/dsh-fusion/` (`prompt-capabilities.json`,
  `context-windows.json`), separate from any other package's cache.
- The **ACP routes** section of the Fusion page is a setup guide, not an editor: it explains the supported
  settings but offers no live status, model discovery or save control. See
  [`docs/ATTRIBUTION-ACP.md`](ATTRIBUTION-ACP.md).

Running the standalone `dsh-tauri-acp` alongside this plugin is not supported, and the verified reason is
narrow: when both configure the **same provider route name**, the second `llm.registerAdapter` is refused
with `DUPLICATE_ADAPTER` and the Host fails at load. No other conflict with that package is claimed here.
See [`docs/MIGRATION-ACP.md`](MIGRATION-ACP.md).

## Historical: changes from 0.2.0-rc.2 to 0.2.1-rc.2

The subagent seam was renamed and widened; the delegation composition knobs moved. Everything else Fusion imports
kept its shape — all 25 non-client `@deepseek-ai/*` symbols Fusion imports still exist with unchanged signatures.

| 0.2.0-rc.2 | 0.2.1-rc.2 | Fusion's handling |
| --- | --- | --- |
| `ctx.subagents.startContinuable(spec)` | `ctx.subagents.startActivation(spec)` | if `startActivation` exists, call it with `delivery: 'parent'` and no persona or toolFilter; otherwise call `startContinuable` exactly as on 0.2.0 |
| `ContinuableStartSpec`, `ContinuableStart` | `SubagentActivationSpec`, `SubagentActivation` | spec gained a required `delivery: 'parent' \| 'caller'`; the return gained `result`/`dispose()` and made `messageId` optional |
| `ctx.subagents.drainContinuableChildren(parent, childIds)` | `ctx.subagents.drainChildren(parent, childIds)` | call whichever function exists; `drainDescendants(parents)` is the broader form |
| `ctx.subagents.start(name, request)` | removed | the benchmark baseline uses `start` on 0.2.0 and `startActivation` with `delivery: 'caller'` on 0.2.1 |
| `SubagentRun.localAgent` | removed | 0.2.0 reads `localAgent`; 0.2.1 reads `ctx.agents.get(childId)` |
| `request.persona`, `request.toolFilter` | removed (DSH directs callers to an Agent Preset) | kept on the 0.2.0 start; see below for 0.2.1 |
| `TerminalBlockLabels` (client) | gained a required `commandLine` | always passed in `src/client/ActivityRows.tsx`; 0.2.0 ignores the extra field |

Detection is the presence of the function, not a version string. If neither start exists, or neither drain exists,
Fusion throws and names 0.2.0-rc.2 and 0.2.1-rc.2 as the supported range. `delivery: 'parent'` preserves the 0.2.0
behaviour: the Worker's settlement reaches the Lead's inbox, which is what the Lead reconciles from the session log.

**On 0.2.1 the persona and tool-ceiling knobs have no start-time replacement.** 0.2.1 rejects them outright
(`tool-subagent: persona is no longer supported; configure persona and tool plugins in an Agent Preset and select it
with agentPreset`) and `SubagentStartRequest` no longer declares them. The sanctioned replacement is an Agent Preset,
but Fusion computes the Worker's persona and its tool set per work order at runtime, so a preset cannot express them —
and requiring a user-configured preset would silently change Fusion's contract. On that host both live inside the
native role scope Fusion already owns:

- the Worker's persona prompt was already redundant: `NativeFusionScopes` installs the `fusion-role` system-prompt
  section carrying `binding.prompts[role]` on the child's own context;
- the Worker's tool ceiling was **not** redundant. In `implement` mode `readOnlyTools` used to return `undefined` and
  the ceiling came from the start-time `toolFilter` alone. When `startActivation` exists, `readOnlyTools` returns
  `workerTools` for implement mode, so `NativeFusionScopes` narrows the inherited tool set. The scope is installed at
  `agent/created`, before the child's first request, and the existing deny-only guard remains the second gate.

That return value also selects native presentation for the role, so an implement-mode Worker on 0.2.1 is presented
natively, as the read-only modes already were. The advertised names stay `workerTools`. On 0.2.0 implement mode still
returns `undefined`, so the ceiling stays the start-time `toolFilter` and native presentation does not start applying
to those Workers. Text and explore modes already returned an allowlist on both hosts.

## Changes from 0.2.1 to 0.2.2

0.2.2 replaced the per-agent tool *presentation mode* with a per-scope *executor*. Nearly every difference Fusion has
to absorb lives in that one change, which is why they are listed together: getting one of them wrong is silent rather
than loud — a role keeps a wider table than its ceiling, or a native check reports a result that never ran.

| 0.2.1 | 0.2.2 | Fusion's handling |
| --- | --- | --- |
| `ctx.tools.presentAs('native' \| 'ptc')` | removed; the table comes from the selected executor's `describe()` | `installNativePresentation` selects the mode when `presentAs` exists, otherwise registers a `RestrictedExecutor` over `@deepseek-ai/dsh-tool-executor-native` whose `describe()` filters to the role ceiling |
| (no executor concept) | `ctx.tools.setExecutor(executor)` | registered **once per Agent** and never released early; a second call throws `Only one tool executor may be registered in each scope`, and disposing it leaves the selection *unavailable* rather than restoring the deployment's |
| `system-prompt/assemble` payload carried `tools` | the payload carries sections, contexts and variables only | the assemble listener returns early when `tools` is absent; the tool provider published from the composition builds the request table instead |
| `ctx.tools.execute(ToolExecutionInput)` | `ctx.tools.execute(ToolBatchInput)` → `ToolBatchResult` | `executeSingleTool` builds the one-call raw batch on 0.2.2 (arguments as the model's JSON string) and unwraps by `callId` |
| a nested call inherited `parent`/`rootCallId` from its enclosing call | no nested-dispatch concept: the call records itself as the root | `rootCallIdOf` answers the enclosing identity from the correlation Fusion records around dispatch, so approvals, effects and review receipts stay provable |
| `agent/request` accepted a re-written `provider`/`model` | throws unless the proposal keeps the route fixed during step preparation | the frozen physical route is pinned at the running reservation and re-pinned after the virtual selection is recorded; `restoreNativeIntent` gives the user's own choice back when the turn settles (the Agent's `idle` transition, which is where an append is still allowed) and on detach, so the model menu shows the combo again instead of the pair's Lead |
| `drainChildren` / `drainContinuableChildren` | both removed; `startActivation` returns a receipt with `dispose()` | the receipt is retained per child on the plugin context and cancelled-then-released; `drainDescendants` is never used, because it permanently records the Lead as a closing subagent-tree root |
| `SubagentActivationSpec` nested `request` | flattened to top-level fields | `requiresNestedActivationRequest` picks the shape from the contract, never from a version string |

Two consequences are worth stating plainly, because they are what a reader will look for:

- **On 0.2.2 Fusion must install its own executor.** `tools.restrict()` cannot stand in for the ceiling: a restriction
  never applies to the viewing scope's own registrations, and the tools a role ceiling narrows are exactly that
  (Fusion's own capabilities, plus a preset's `write`/`edit`). `describe()` is the only table-narrowing point.
- **The role ceiling is read live, per `describe`.** 0.2.2 describes the table *before* `agent/pre-step` runs, so a
  value cached at the refresh point would always lag one step behind a work-order or phase change made during the turn.

### Version declarations

`engines.dsh` and every `@deepseek-ai/dsh*` peer use one range:

```text
>=0.2.1-rc.5 <0.2.2-0 || >=0.2.2-rc.2 <0.3.0-0
```

Two consumers read it differently, and both accept exactly the supported set:

- DSH's plugin gate evaluates requirements with `includePrerelease: true`, where a prerelease sorts below its own
  release. The upper bound `<0.3.0-0` is what keeps `0.3.0-rc.*` out; a plain `<0.3.0` would admit it.
- `scripts/link-host.mjs` uses **plain** semver, where a prerelease only matches a comparator carrying a prerelease
  on the same major.minor.patch. That is why each branch names its floor explicitly (`0.2.1-rc.5`, `0.2.2-rc.2`):
  `>=0.2.1` would reject the prerelease devkit it exists to describe, and no single span covers both releases because
  a plain comparator cannot carry a prerelease from another minor.

| Version | plain `satisfies` | `{ includePrerelease: true }` |
| --- | --- | --- |
| `0.2.0-rc.2` | reject | reject |
| `0.2.1-rc.2` | reject | reject |
| `0.2.1-rc.4` | reject | reject |
| `0.2.1-rc.5` | accept | accept |
| `0.2.1-rc.6` | accept | accept |
| `0.2.1` | accept | accept |
| `0.2.2-rc.1` | **reject** | accept |
| `0.2.2-rc.2` | accept | accept |
| `0.2.2` | accept | accept |
| `0.2.3-0` | reject | reject |
| `0.2.3-rc.1` | reject | reject |
| `0.3.0-0` | reject | reject |
| `0.3.0-rc.1` | reject | reject |
| `0.3.0` | reject | reject |

Node is declared separately: `engines.node` is `>=24.0.0`, `scripts/build.mjs` bundles the Host module for the `node24`
target, and the Host suite is run on Node 24.

Dev dependencies and `pnpm-lock.yaml` still resolve the published 0.2.0-rc.2 packages (the CI devkit pins that tag), so
the lockfile carries no dependency churn for this baseline change. Every newer API Fusion needs — the 0.2.1 subagent
seam and `WebServer.getOrigin()` — is read through a local structural type, so neither typecheck nor the build needs
those packages installed.

### Historical: how the 0.2.x ranges behaved

This part is history, kept because it explains why the bounds look the way they do. It does not describe supported
versions.

The old `>=0.2.0-rc.1 <0.2.1` range was **not** what blocked 0.2.1. DSH evaluates plugin requirements with
`includePrerelease: true`, and `0.2.1-rc.2` sorts *below* `0.2.1`, so that range already satisfied the 0.2.1 gate.
What broke was the code (`startContinuable` is gone). `scripts/link-host.mjs` checks the same peers with plain semver,
where a prerelease only matches a comparator that has a prerelease on the same major.minor.patch, so
`>=0.2.0-rc.1 <0.2.1` rejected `0.2.1-rc.2`. The interim range
`>=0.2.0-rc.1 <0.2.1-0 || >=0.2.1-rc.2 <0.3.0-0` spanned both releases; 0.2.0-rc.2 is no longer supported, so that
alternative span is gone.

## Changes from 0.1.5 to 0.1.7 (an example of what an upgrade touches)

- Plugin message sources became `{ kind: 'plugin:<id>' }` (was `{ kind: 'plugin', plugin: '<id>' }`); Fusion declares its
  kind in `src/message-source.ts`.
- Jobs: `JobSnapshot`/`onJobDone` became `JobView`/`events.subscribe`, and job calls take the calling agent's id.
- `dsh-agent-presets` became `dsh-agent-preset-registry`.
- Tool results became `role: 'tool'` messages that carry `toolCallId` and `isError` themselves.
- Session logs are `session.v4.jsonl.zstd` (benchmark tooling reads v3 and v4).
- Plugins declare a bundle patch (`dsh.bundle.patch` → `cordis.patch.yml`).

## Adapting to a new DSH release (for example 0.1.8)

1. Check out the new Harness release and point `DSHX_HARNESS` at it.
2. Update the version check in `scripts/build.mjs`, `engines.dsh` and the `@deepseek-ai/*` `peerDependencies`; relink
   with `node scripts/link-host.mjs <harness>`. Pick the range carefully: DSH's gate uses `includePrerelease`, where a
   prerelease sorts below its own release, so a stale upper bound like `<0.3.0` still admits `0.3.0-rc.1` and silently
   passes — while `scripts/link-host.mjs` uses plain semver and rejects a prerelease unless a comparator carries one on
   the same major.minor.patch. One plain span cannot cover two minor lines of prereleases, which is why the current
   range is a union of per-branch floors. Verify both consumers;
   `node -e` with `semver.satisfies(v, range, { includePrerelease: true })` is enough.
3. Read the release notes and run `dshx check` for compatibility rules; fix type errors (`pnpm typecheck`). Renames in
   the subagent seam are not caught by type checking when the old name is simply gone — grep `ctx.subagents` calls by
   hand, and check the client packages too (`TerminalBlockLabels` gained a required field this time).
4. Run `pnpm test` and `pnpm test:host` against the new Harness; the Host suite exercises the real Agent, session,
   tool, job, sandbox and subagent services.
5. Cold-boot the plugin alone in a temporary home: `dshx verify-boot <plugin dir>`.
6. Install into a real DSH and run a short task with a Fusion pair; check the Lead read-only probe from the README.
7. Update the supported version in `README.md`, `README.en.md`, `INSTALL*.md` and this file.

## Other plugins that rewrite the tool table

Fusion registers `fusion_*` tools on the agent and then filters `system-prompt/assemble` down to the role allowlist.
That filter only removes tools. A plugin that **replaces** `assembled.tools` inside the same hook — `dsh-tool-search` does
this, keeping an eager set such as `bash`, `glob`, `grep`, `read` and moving everything else, including `fusion_*` and
often `job_output`, out of the request — used to leave the Lead with no delegation tool. The task could then end
`COMPLETED` without any Fusion work.

Fusion now rebuilds the request table as **allowlist ∪ its own registry** after `next()` returns. Names the role is
allowed to see are copied back from `tools.schemas(agent)` when another plugin dropped them. If a required `fusion_*`
tool is not in that registry either, assembly throws `FUSION_TOOL_TABLE_INCOMPLETE` instead of sending the request.
Putting those names in `dsh-tool-search`'s `core` list is unnecessary once this build is installed; it remains harmless.

## Host behaviour Fusion does not own

These show up next to Fusion's own gates. Fusion does not patch the host to remove them.

- **Sandbox read-only denial.** `[sandbox: file access denied under read-only mode]` is the DSH sandbox backend.
  enforced-v3 keeps the Lead's session read-only on purpose. The Sidekick is given the mode the user chose for the
  conversation. Fusion applies that mode when the user appends `sandbox/mode`, including onto a resident Sidekick, and
  again on the Sidekick's next model request. It never widens the Lead, and it cannot grant a mode the user did not set.
  A Sidekick that has already been disposed has no session left to update; the next delegation seeds a new one.
- **Reload recovery after a quota stop.** A Worker that stops on provider quota often leaves its `native-worker` outbox
  row `accepted` because no report was acknowledged. The next host start treats that row like any other unacknowledged
  dispatch and sets `recovering`. Continue and role switch both run only after `settled()`, which requires
  `recovering` to be clear, and the route is not written if that check fails. That inspection stays: Fusion cannot see
  host file or process effects that were not in its own journal. Use `/fusion recover <inspection note>`, then continue
  or switch the Sidekick from the recovery panel. Saving a new pair in Settings changes the default for new
  conversations only.
- **Natural Worker disposal.** On the supported 0.2.1 releases the settlement flushes the child log and then closes the
  persistence handle, so `fusion_wait` reads the persisted task when that handle is already gone. It asks for recovery
  only when a native effect is still pending or the outcome is unknown. An ended Worker with no report is
  `WORKFLOW_INCOMPLETE`, not a quota or provider outage. A later `stop` that sees `SessionHandleClosedError` treats
  that log as already durable, kills any recorded job, and releases the writer. Host unload while
  `runtime.background` is set records `recovery/needed` before that settlement can clear the flag. (Historically
  0.2.0-rc.2 disposed the child in `finishDisposal` and only then sent `subagent-settled`; that release is no longer
  supported.)
