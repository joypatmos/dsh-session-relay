# dsh-session-relay

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.15%20%7C%7C%20%3E%3D24-339933.svg)](package.json)

[中文](README.md) | **English**

A DeepSeek Harness (DSH) plugin. When the context pressure reaches a threshold it tells the model to hand the
session over to a fresh one, and it makes the scope, the three threshold lines and the reviewer candidates
configurable, with a sidebar panel that keeps the statistics and ledgers.

- **Guard**: injects one relay notice when the hard line is reached; a bootstrap session whose handoff, approval
  record and reviewer receipt bind by sha256 is granted full access, and so is a session whose path rule is listed in the
  host authorization file; a route failure fails over along A → B → C, a bounded number of times, and the session continues on the new route by itself.
- **Configurable**: the effective workspaces (absolute path prefix or the `project.yaml` project marker),
  the soft / hard / emergency lines, the reviewer candidates and the selection strategy. Saves apply without a restart.
- **On the record**: statistics by day, session, workspace and reviewer, an event ledger, a ledger of the handoff
  documents, and a backfill of the existing session logs (including multi-frame zstd logs).
- **Stays inside its lane**: reads local data only, records no conversation text and no secrets, makes no model
  inference call and modifies no file in a workspace.

## Contents

- [Features](#features)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Statistics](#statistics)
- [Security and privacy](#security-and-privacy)
- [Known limitations and backlog](#known-limitations-and-backlog)
- [Upgrading from 0.4.0](#upgrading-from-040)
- [Upgrading from 0.3.2](#upgrading-from-032)
- [Upgrading from 0.3.1](#upgrading-from-031)
- [Upgrading from 0.3.0](#upgrading-from-030)
- [Upgrading from before 0.4.2 (the package name gains a scope)](#upgrading-from-before-042-the-package-name-gains-a-scope)
- [Migrating from 0.1.0](#migrating-from-010)
- [Development](#development)
- [License](#license)

## Features

| Capability | What it does |
| --- | --- |
| Workspace rules | Two ways to match: an absolute path prefix, or the project marker in `project.yaml`. 0–20 rules, matched in order, effective as soon as they are saved; a path can be authorized for "Full access" in a read-only host file |
| Decision gate | Enabled by default for matched workspaces: injects a per-turn rule (independent `source.kind`) requiring `ask_user_question` with 2–4 options for decisions, and attempts at most one nudge on `agent/turn-stopping` (recording `decision_nudge` on success) when the turn's terminal text is not the normalized completion line `已完成，无需决策` |
| Three lines | Soft / hard / emergency, all adjustable (default 430k / 450k / 480k), validated on both the client and the host |
| Never compact | Sessions in matched workspaces are no longer compacted automatically by DSH (step-boundary pressure, model-switch pressure and overflow recovery are all turned away); the full context stays up to the relay lines and the session writes a handoff; every block is a `compaction_blocked` row; a manual `/compact` still works |
| Reviewer candidates | Enable, reorder and add your own provider/model entries; strategy "first available (probed)" or "fixed priority"; the "refuse off-chain reviewers" switch (on by default) binds the approval gate to the enabled candidates |
| Lead command chain | Four strategies (inherit / lock / availability / round-robin); the candidate order is also the failover order, each route carries its own reasoning effort, and a matched non-subagent session is auto-selected at most once (no retry after a failure) |
| Worker model | Enabled by default: `relay_due` gains a division-of-labour line suggesting a catalog-visible account; `relay_worker` is a read-only probe and never creates a subagent |
| Panel | Sidebar entry "Session Relay" with four tabs: Overview / Statistics / Settings / Ledger, in Chinese and English, following the light/dark theme |
| Update check | A read-only Settings button that asks GitHub for the latest release; it only displays, never downloads. The only on-demand network feature |
| Statistics | By day, session, workspace and reviewer; CSV / JSON export |
| History backfill | Reads the DSH session logs, multi-frame zstd included; automatic after start, or on demand |
| Agent tools | `relay_status`, `relay_route`, `relay_stats`, `relay_reviewers`, `relay_handoff_check`, `relay_lead`, `relay_worker` |

### Workspace rules

Whether a session takes part in the relay is decided by its working directory (cwd):

- **Path prefix** (`match: path`): the cwd lies under an absolute path, subdirectories included.
  The test is `path.relative`, so `<workspace-root>/foo` does not match a sibling named `<workspace-root>/foobar`.
- **Project marker** (`match: project-id`): the plugin walks up from the cwd looking for a `project.yaml` that contains
  a line of the form `id: <project-id>`; the directory that holds it becomes the project root. The project can live
  anywhere, so the configuration needs no absolute path.

**0.3.1 ships no workspace rule by default**: add a path or project-marker rule under Settings → Workspace rules
first, otherwise no session is monitored. 0.2.x and 0.3.0 shipped one project-marker example rule; users who relied on it must
add their own after upgrading (see [Upgrading from 0.3.0](#upgrading-from-030)).

```yaml
# <workspace-root>/project.yaml
project:
  id: my-project
```

Rules are tried in order: path rules first, then project markers. The nearest ancestor directory wins; at one
directory, rule order breaks ties. A session that matches no rule is left alone by the plugin and only shows up
in the "add from recent sessions" dropdown of the settings page.

#### "Full access" (host authorization file)

Full access is **not a configuration field**: `workspaces[].fullAccess` is never accepted from the panel or from
`POST /config` — a body that carries it is dropped as an unknown field, with a warning. A profile patch is kept by the
real schemastery, but the mounted plugin removes it in `sanitizeConfig` before any guard reads the config, so neither
path can authorize. The only source of authority is a read-only host file:

```json
// $DSH_HOME/session-relay/full-access.json     default ~/.dsh/session-relay/full-access.json
{
  "version": 1,
  "paths": ["/absolute/path/of/a/trusted/workspace"]
}
```

Create it on the host side, `chmod 600`, owned by the current user; the plugin only reads it, never creates or edits it.
When an **absolute path** in `paths` equals the `path` of a `match: path` rule exactly, a **non-subagent** session whose
cwd matches that rule is switched to `danger-full-access` **when its next step starts** — your standing authorisation
for a **trusted directory**. It needs no bootstrap prompt and does not go through the approval gate. The boundaries:

- Only `path` rules can be authorized; a `project-id` rule never is (the `project.yaml` that matches it is writable from
  inside the workspace).
- **Exact match**: the rule's own `path` is authorized, not its parent or a child directory.
- It applies to non-subagent sessions only (regardless of `excludeSubagents`); with `enabled` off the whole guard
  short-circuits, this path included.
- At most one lift per session and plugin mount; a session that already runs at `danger-full-access` is only marked,
  and no second row is written.
- **Nothing is rolled back**: removing the path only stops the grants still to come. A session that was lifted keeps
  its preset (lower it by hand in the host if you need to).
- It switches the permission preset and nothing else: no message is injected, and the session does not gain the
  route failover of a bootstrap session.
- A session whose working directory contains the authorization file is never lifted by it: it might be able to write it.
- A missing file means no authorization (the normal state). A non-regular file, a symlink, group/other access, a foreign
  owner, an oversized file, invalid JSON or invalid fields all fail closed: no path is authorized and the settings page
  shows the error code.
- The file is re-read on every step, so an edit takes effect at the next step without a remount. The settings page only
  displays the state and the instructions; it cannot modify the file.

> **This is a way to full access that bypasses the approval gate: enable it for trusted paths only.** From then on,
> every non-subagent session whose cwd lies in that path (subdirectories included) runs with full access; the plugin
> does not judge each one. See [Security and privacy](#security-and-privacy).

### Decision gate

Sessions matching a workspace rule enable a two-stage decision interaction gate by default (both `decision.enabled` and `decision.enforce` default to `true`, and can be toggled under Settings → Advanced):

1. **First-step rule injection (`agent/pre-step`)**: on the first observed step of each turn for a session (including a mid-turn mount where the first observed step has `step > 1`), the guard appends one `[DSH-RELAY-DECISION]` rule message instructing the model to use `ask_user_question` with 2–4 mutually exclusive, actionable options whenever user sign-off is needed, or to state "已完成，无需决策" at turn end if done or stopped by the user. When `compaction.block` is on the rule carries a fifth point, "never compact": sessions in this workspace are not compacted, only handed off at the relay line, and summary / subagent-remembering / history-trimming workarounds are ruled out too; with the guard off the point is absent, so the rule never claims a block that is not in place (while `compaction.block` is on but the engine is not yet wrapped it says the interceptor is re-attaching automatically, never blaming the host for lacking an engine).
2. **Turn-end terminal nudge (`agent/turn-stopping`)**: when `decision.enforce` is enabled and the turn is about to stop, the listener scans backward from `session.seq - 1` to `turn/start` or `0` (with a 20,000-event safety cap) and reads the newest `assistant/message` of the turn. Only when the whole normalized text is exactly `已完成，无需决策` is the turn exempt; any other text, a message carrying a tool call, or a turn with no assistant message gets at most one `agent.steer(...)` attempt, appending a `decision_nudge` ledger event (`key: decision_nudge#<sessionId>#<turn>`) on success.

Key boundaries:

- **Terminal state only; earlier asks no longer grant immunity**: an `ask_user_question` call earlier in the same turn does not exempt a later plain-text ending. Only the newest assistant text decides (which is exactly why the 0.4.0 incident shape now gets nudged).
- **Exact completion line**: the fixed constant `已完成，无需决策`, matched against the entire normalized text (all whitespace and trailing `。．.!！` ignored). Burying it in a longer summary, extra explanation or a prose list of options does not count; variants such as a half-width comma do not count either.
- **Always auto-open new sessions for relay/continuation**: use `schedule_create(target=new_once)` to automatically start the next session; never ask the user to manually create or open a session, and never list "manually open a new session" as an `ask_user_question` option. Steps 4 and 5 of the `relay_due` handoff notice enforce the same rule.
- **Independent `source.kind`**: both the rule and the nudge use `session-relay-decision` (`form: 'notice'`), never `session-relay`, so they never trigger `alreadyInjected()` and never suppress `relay_due`.
- **Fast in-mount dedupe + cross-remount/eviction idempotency**: within one mount, two per-session maps capped at 5,000 entries (oldest evicted first) skip duplicate work; across a remount or after eviction, the guard also checks the session surface (`surfaceMessages`) for an existing `decision_rule` / `decision_nudge` `relay-meta` for the same turn before injecting or steering.
- **At most one attempt per turn**: once the verdict is "needs a nudge" the turn is marked before attempting `agent.steer`; a missing or throwing `steer` logs a warning, does not retry in the same turn, and writes no ledger row.
- **Fail-safe scan cap (may under-nudge, never false-nudge)**: if `eventAt` throws, the scanned range has a hole, `session.seq` is unavailable, or the 20,000-event safety cap is reached before `turn/start`, the result is unknown — it logs a warning, skips the nudge (no steer, no ledger row) and does not consume the turn's attempt marker.
- **Plain Q&A turns also get at most one attempt**: with `decision.enforce` enabled, a plain Q&A turn that does not end with the exact completion line still gets at most one nudge attempt. The confirmation is therefore not guaranteed. Turn off `decision.enforce` to keep rule injection only, or turn off `decision.enabled` to disable both.
- **Still best-effort, not a hard gate**: `decision.enforce` is a prompt rule plus at most one `agent.steer` per turn; it cannot block `turn/end`, and the model may still answer with long prose or ignore the nudge.
- **Defensive and scope-aligned**: disabled plugin, unmatched workspaces, excluded subagents and aborted signals are skipped; any unexpected failure logs a warning without interrupting the step or turn.

### The three lines

| Line | Default | Effect |
| --- | --- | --- |
| Soft `softThresholdTokens` | 430,000 | Only feeds the `state` of `relay_status` (shown as `SOFT`); produces no event and no statistic |
| Hard `thresholdTokens` | 450,000 | Reaching it injects the relay notice and counts one "relay due" |
| Emergency `emergencyThresholdTokens` | 480,000 | Reaching it switches the notice to the urgent wording |

Rules: `soft < hard < emergency`, each a multiple of 1000. When you drag a slider in the settings page the neighbouring
lines move out of the way; typed numbers are checked by the inline hints and validated again by the host on save.
The "context window" field on the page is only used for the ratio display and the "hard line above 90% of the window"
warning; it is not saved.

### Never compact (the no-compaction guard)

DSH's own `dsh-compaction-basic` checks the pressure at every step boundary and, once its own threshold is reached,
condenses the history into a summary. That threshold is `min(contextWindow × thresholdRatio, contextWindow −
reserved output − headroomTokens)`, default `thresholdRatio 0.8` / `headroomTokens 65536`: with the glm-5.4 adapter's
`contextWindow: 512000` / `maxTokens: 65536` it is **380,928** — 49k *below* this plugin's 430k soft line. So a session
was compacted at ~381k, its pressure fell back to ~136k, the 450k hard line was never reached and `relay_due` was never
injected (the online `session-9db56b9c…` on 2026-12-22). "Never replace the relay with context compaction" was a rule
for the lead only; nothing enforced it at the machine level.

`compaction.block` (on by default) adds that layer: for a non-subagent session in a matched workspace every automatic
compaction path of DSH is turned away — step-boundary pressure (`compactIfNeeded('pressure')`), overflow recovery after
a provider rejection (`'context-overflow'`, including the tool-result pruning inside it), and `compactPressure`, which the
model-switch branch of `agent/pre-step` calls directly (a route failover A → B is such a switch). To DSH a turned-away
call reads as "no compaction needed": the step and the switch proceed, the session keeps its whole context, reaches the
relay line, gets `relay_due` and the lead writes the handoff. Sessions in other workspaces, excluded subagents, and every
session while `compaction.block` is `false` or the plugin is disabled behave exactly as before.

**The guard blocks only the compaction DSH was actually about to do**: DSH asks the pressure seam on *every* step and
`compactPressure` on every switch, and decides "is the pressure there?" *inside* the original. The wrapper reproduces the
backend's own threshold arithmetic (`engine.config`'s `thresholdRatio` / `headroomTokens`, with the per-route
`modelPolicies` override, defaults 0.8 / 65536; `resolveModelInfo`'s window and `defaultMaxTokens`; the header's
`maxTokens` → `floor(min(window × ratio, window − reserved output − headroom))`) and compares **the same quantity** the
backend does — `tokenMeter.measure(session, header).totalTokens` (the last request's usage plus the priced surface added
since, not the lagging prompt figure): below the backend's line the original runs and DSH's own `null` flows back, with no
ledger row; only at or above it does the guard answer `null` and record (with `meta.threshold` / `meta.measured`).
Overflow is a compaction by proof (the provider just refused the request) and is blocked and recorded whatever the
pressure says. When the model's capacity cannot be read the guard fails closed (blocks and records, `meta.threshold`
absent).

**The relay line is capped by the model's message budget**: with compaction blocked there is no overflow recovery behind
the hard line, and the default 450k hard line and 480k emergency line sit above glm-5.4's message budget of 446,464
(512k − 65,536 reserved output). A provider that rejects "prompt + max_tokens > window" (the premise DSH's own threshold
is built on) would refuse the session at ~446k, before `relay_due` is injected at 450k. With `compaction.block` on, the
guard reads the budget of the **target** model the same way (this step's `modelSelection`, else the durable route)
and `relay_due` fires at `min(hard line, budget − reserve)` — the reserve defaults to 65,536 (the backend's own
headroom; the effective line for glm-5.4 is 380,928), because `measure` prices the surface as it stood at the end of
the last step and does not contain this step's input or the notice itself: without a reserve the handoff request would
itself overflow (review K3.2 P1-1 / P1-2). The verdict is judged on the projected `measure`; the notice says it was
triggered early by the budget with a reserve and that overflow recovery is unavailable, so this step only hands off.
`relay_status.budget` / `/state.budget` report which lines exceed the budget. To keep the ledger's `thresholdTokens` equal
to the line that actually fires, move all three lines **below the capped line 380,928** (soft 320k / hard 350k / emergency 370k, say — the earlier "380k / 400k / 430k" advice no longer holds: a 400k hard line is still capped to 380,928, a mere 928 tokens above a 380k soft line), or lower that model's `maxTokens` to 32768 (budget 479,232, capped line 413,696). The reserve covers the notice itself (~1–2k tokens), the per-turn rule and a typical step's input; it does **not** cover a single step that adds more than ~65k tokens (a huge log paste, several large images) — that step can still overflow before `relay_due` fires; use a larger-window route then, or run `/compact` manually and hand off.

- **Per-preset engine resolution and per-instance wrapping**: in DSH's web-app composition the host-plane `compaction-basic` is disabled
  (`include:compaction-basic enabled:false`) and each agent preset group mounts its own compaction stack with `isolate: { compaction: true }`,
  so host `ctx.get('compaction')` is `undefined` and host `ctx.inject(['compaction'])` stays `pending`. On each prepended `agent/pre-step` and
  `agent/request-error` heal hook the guard resolves the engine via `resolveAgentEngine` in order (`agent.ctx` on real DSH is linked to its preset
  generation by dsh-scope parent keys via `bindScopeParent`, not by cordis isolate inheritance, so `agent.ctx.get('compaction')` is `undefined`):
  **(a)** `agentPresets.serviceFor(agent, 'compaction')` (`realm: 'preset'` — accepted when the provider fiber is ACTIVE (`state === 2`), LOADING (`state === 1`)
  or state is not a number, and it has at least one compaction method: a LOADING provider always proceeds to ACTIVE and its constructor has already registered engine hooks, so wrapping early covers the pre-ACTIVE window; `0`/`3`/`4`/`5` are still refused), **(b)** fallback `agent.ctx.get('compaction', false)` (`realm: 'agent'`), **(c)** fallback host
  `ctx.get('compaction', false)` (`realm: 'host'`). Host-plane `ctx.inject` and `internal/service` hooks remain for host-plane compositions. Each **live generation has its own engine instance**, shared by all agents bound to that generation (not one per agent); re-registration creates a new generation while the old generation stays undisposed as long as it still has users (`users > 0`), so **multiple generations of the same preset can coexist, each staying wrapped**, and only an in-realm compaction plugin reload inside a generation (`restart()`) swaps that generation's instance. Wrapping is tracked **per instance** (`WeakMap` `wrapped` + `liveInstances` / `liveWraps` sets):
  each distinct preset engine instance gets its own wrap without touching others, and rule item 5's `compactionEnforced` uses whether *this agent's* engine
  is wrapped (fallback to host). The wrap lands on the `cordis.original`-unwrapped instance and covers the two entry points plus `compactRegion`;
  a frozen instance refuses the wrap, warns once and reports `engine: false` honestly. `relay_status.compaction` and `/state`'s `compaction` report
  `{ block, engine, methods, engines, detail }`: `engine` is true once at least one instance is wrapped, `engines` counts wrapped engine instances,
  and `detail.inject` reflects only the host-plane inject hook (`pending` in isolated-realm compositions).
- **Self-healing guard**: cordis permanently marks an `ctx.inject` child fiber `FAILED` if its callback ever throws, while the plugin's own
  fiber keeps running — so the guard heals without depending on that child fiber: the inject callback never throws out (a throw is caught,
  recorded as `detail.inject: 'threw'` and warned about); an `internal/service` listener wraps the engine as soon as
  `compaction` is published or reloaded (`armed` with `trigger: 'internal/service'`) and marks loss `service-unset` when it is unregistered (`undefined`);
  and heal-only listeners are **prepended** (`ctx.on(name, fn, true)`) for both `agent/pre-step` and `agent/request-error` **ahead of the host's
  own listeners** — compaction-basic loads before this plugin and registers its `pre-step` and context-overflow `request-error` listeners first,
  so healing must run **before** them (transparently: never altering payload or decision, always calling `next()` once inside try/catch) to wrap the
  engine before the host calls `compactIfNeeded` on the very first step after a loss. The main listeners also keep an inline `healCompactionGuard`
  (a no-op while armed). `internal/service` still covers engine reloads. Heal wraps any unwrapped live instance immediately via `agentPresets.serviceFor(agent, 'compaction')` first, then `agent.ctx.get('compaction', false)` and host `ctx.get('compaction', false)`
  (`ensureCompactionWrap` dedupes per instance, no cordis effect of its own — all wraps are restored on `dispose()`, recorded as `lost` with reason `dispose`), and on every step while armed `healCompactionGuard` maintains instances by provider fiber state (`0` PENDING, `1` LOADING, `2` ACTIVE, `3` FAILED, `4` DISPOSED, `5` UNLOADING): first it **sweeps** wrapped instances with provider `state` **`0` / `3` / `4`** — post-unload inactive/terminal states where disposers have run — restoring, forgetting and recording `lost` with `reason: 'service-disposed'` (`meta.realm` from `record.realm`). It **never sweeps in `1` LOADING, `2` ACTIVE or `5` UNLOADING**: during `5` `_unload()` is still awaiting disposers and old listeners may still fire on the event chain, so the old instance must stay wrapped until unload completes (after which it lands in `0`/`3`/`4` and is swept). Then two `service-replaced` checks run (no per-preset or per-agent identity memory): (1) a **same-realm self-resolution probe** — for every wrapped instance `inst` whose fiber `state` is **`2` or non-numeric** (never during `1` or `5`), probe `unwrapTraceable(inst.ctx.get('compaction', false))` inside try/catch (skip on missing `ctx.get` or throw); if `current` is a non-null object and `!== inst`, `markLost('service-replaced', inst, record.realm)` restores and forgets the old instance. After an in-place `restart()` on one provider fiber, old O and new N share `inst.ctx` and the store slot now resolves N, so O retires and `engines` never accumulates (if N is frozen and cannot wrap, O is already retired so `engine` is `false` and `engines` `0`); coexisting generations in distinct `isolate('compaction')` realms each resolve to their own instance via `get` and are left untouched. (2) The **host-plane single-slot** check (`realm === 'host'`, `hostTarget` non-null, `!== instance`, still in `liveInstances` → `markLost('service-replaced', hostTarget, 'host')`, `hostTarget` updated on host wrap/keep branches); `markLost` is a no-op on an already forgotten instance so the two never double-write `lost`. Sweep and probe both run before resolution; if retiring empties `liveInstances` (`lossOpen` set), wrapping the next instance increments `healed` by 1 per the `lossOpen` definition (partial losses with other instances still wrapped do not). `ensureCompactionWrap` returns `{ ok, reason }` with that attempt's own failure reason; host-plane emptiness only sets `detail.host` and never overwrites a realm attempt's reason. Losses (`inject-cleanup` / `service-unset` / `dispose` / `inject-reload` / `service-replaced` / `service-disposed`) and re-arms are recorded as
  `compaction_guard` ledger rows (`state`: `lost` / `armed` / `failed`, with `meta.realm`: `preset` / `agent` / `host` — except `lost` rows written on plugin `dispose`: when all still-live records in `liveWraps` share one realm it writes that realm, and when they span multiple realms `meta.realm` is omitted to indicate a global teardown); `meta.error` is attached **only** to `failed` rows (same value as `meta.reason`, capped to the 200-char ledger scalar limit so `meta.reason` === `detail.lastError`). When healing fails for a protected matched session, at most one `failed`
  row is written per session × reason with one warning, and the next step retries. `detail.healed` increments by 1 only on the first successful fresh wrap after an engine-level outage (no wrapped instance left); a first attach, partial instance replacement or partial sweep leaves it unchanged. The overview
  shows `engine: true (engines: N)` or `engine: false — <lastError ?? lostReason ?? inject>`, and the ledger filters by "Compaction guard". `detail` fields:
  `inject` (`pending` / `called` / `threw` / `unavailable`), `attempts`, `lastAt`, `lastError` (set only by `reportHealFailed` when a guard-matched agent is NOT protected: `engine-unavailable` or per-method failure summary of that attempt; `null` while protected), `host` (host-plane outcome: `armed` when a host-plane instance is wrapped, `engine-unavailable` when the host plane has no engine, `inject-pending` while host inject has not fired and nothing is wrapped on the host plane; `null` initially), `realm` (the realm that armed this agent's engine: `preset` / `agent` / `host`, `null` when none),
  `level` (`instance` when instance-wrapped, cleared to `null` when no wrapped instance remains), `failed` (`{ name, message }` per method not replaced), `healed` (recoveries after the guard lost all wrapped instances; partial replacements/sweeps and first attach excluded), `lostAt`,
  `lostReason` (latest loss diagnostics, kept after recovery). `compactionGuardLost` is a global counter on `totals` only (`lost` rows are engine-level without a session), while `compactionGuardFailed`
  appears on session rows and `totals`.
- One `compaction_blocked` row per session × trigger (carrying the pressure, the backend threshold and the route at the
  first block); a hundred steps above the line still write one row. A ledger read or write failure warns once and never
  reaches DSH (the model-switch path turns any throw into `MODEL_SWITCH_COMPACTION_FAILED`). The panel's ledger filters by
  "Compaction blocked".
- **A manual `/compact` is not blocked**: it is the user's own command and stays as the escape hatch (the model has no
  compaction tool).
- A session that was already compacted does not get its shadowed context back; the guard applies to compaction requests
  made after the plugin is reloaded.

### Reviewer candidates

The candidates are an ordered list of `provider / model` entries (by default `k3.1-pro` under the `kimi-a`, `kimi-b`
and `kimi-c` routes — **they are only examples**; replace them with routes and model ids registered in your setup).

| Strategy | Behaviour |
| --- | --- |
| `first-available` (default; "first available (probed)" in the UI) | Takes the first enabled candidate whose model the provider's model catalog lists |
| `priority` ("fixed priority") | Takes the first enabled candidate without reading the catalog |

> **"Probed" means catalog visibility only.** `catalogAvailable: true` says that `llm.listModels(provider)` returned
> the model. It does **not** show that quota, credentials or the reasoning tier work — the plugin never makes a real
> call to find out, and `probed` is always `false` on every surface.
>
> Probe describes the **list the panel currently shows**, unsaved candidates included, so a candidate can be checked
> before saving. `relay_reviewers` / `relay_lead` still read the saved configuration only: an unsaved candidate does
> not enter the relay chain until it is saved.

The injected relay notice lists the effective reviewer chain in order and states that catalog visibility only means
the model is registered.

**The chain is a gate, not advice (`reviewers.enforce`, on by default).** `relay_reviewers`'s `pick` is only a helper:
the lead may skip it and start a review subagent on some other model — which is exactly what one relay did on
2026-12-23 (the config had `k3.2-flash` disabled as a reviewer and only `ollama/deepseek-v4.1-flash:1214` enabled,
yet the old session dispatched K3.2 Flash per the project's own policy and sealed the relay). The gate therefore
checks at the relay point: the `reviewer` of the approval record must be an **enabled** candidate of the current
chain, and when the receipt's terminal block carries a `reviewer:` line, that reviewer must also be on the enabled
chain and name the same reviewer as the record:

- **Name resolution order** (`provider` and `model` comparisons are case-insensitive; candidate `id` is exact):
  ① exact candidate `id` (custom ids such as `primary` work) → ② `provider/model` split at the first `/` →
  ③ the whole string as a bare model name (so slash-bearing bare model ids like `meta-llama/llama-3.3-70b` work directly).
  A bare model passes while any candidate matched by that spelling is enabled; a `provider/model` spelling matches only
  that provider's candidates.
- **Four chain refusal codes**: the record's spelling matches no chain candidate → `approval-reviewer-not-in-chain`;
  every candidate matched by that spelling is disabled (a provider-qualified disabled account is refused even if another
  account of the same model is enabled) → `approval-reviewer-disabled`; the reviewer named in the receipt's terminal block
  is off-chain or disabled → `review-reviewer-not-in-chain`; the receipt and the record do not name the same reviewer
  (`sameReviewer`: when both sides resolve to candidates they share a candidate `id`; otherwise a case-insensitive
  `{provider, model}` comparison where a bare model matches any provider) → `review-reviewer-mismatch`. Every one of these
  codes leaves the next session **without the auto-grant**.
- Chain-refusal messages end with `已启用候选：a、b`, so both `relay_handoff_check` (`next`) and the gate notice (which
  prints `reasons`) state the reason and list the enabled candidates; the pre-flight `next` also distinguishes
  "model not in chain", "candidate disabled" and "reviewer named in receipt not in the enabled chain". Reviewer strings
  echoed into messages are truncated to 120 characters plus `…`.
- Turning `enforce` off (`reviewers.enforce: false`) restores the byte-binding checks alone, and the gate notice then omits
  the chain hard requirement.

### Lead command chain and worker model

The **Lead command chain** decides how the session's main model is picked; the candidate order is also the failover
order, and each candidate carries its own reasoning effort:

| Strategy | Behaviour |
| --- | --- |
| `inherit` (default) | The plugin selects nothing; the session keeps its startup model (same behaviour as before) |
| `lock` | The first step is pinned to the first enabled candidate that is not known closed (none left: no selection); `relay_route` admits the first enabled candidate only and refuses the others, while failover still walks the whole chain |
| `availability` | Takes the first candidate the provider catalog lists whose declared efforts include the configured tier; otherwise keeps the current model and warns once |
| `round-robin` | An in-process cursor rotates the starting candidate across sessions, then walks forward to the first catalog-visible one; it resets when the process restarts |

- Auto-selection only happens on `agent/pre-step` of a matched **non-subagent** session, **at most once per session**:
  no catalog-visible candidate, no host `model.select`, a refused selection or a thrown error are never retried on a
  later step; a config hot-reload lets the next step try again.
- The `round-robin` cursor is consumed per **session**, not per step (failures and refusals do not consume an extra slot).
- `relay_route` only accepts candidates of the configured chain, and the effort must match the route's configured tier.
- **`relay_route` and the strategy**: `lock` allows the first enabled candidate only; under `inherit` / `availability` / `round-robin` any
  chain candidate can be selected at any time — including by the lead model **itself**, following a workspace account rule (for example a
  quota probe that prefers the account with the earliest reset). The tool description tells the model to make such a voluntary switch only
  on the user's instruction or a workspace rule; every applied switch and every refused call is one `route_switch` row (a call without an owning agent, a re-affirmation of the current route, a disabled plugin,
  an off-workspace cwd or an excluded subagent record nothing; see
  [Event kinds](#event-kinds)), while a failure-driven switch stays a `failover` row.
- **A remount does not move a running session** (0.7.5): after a config hot-reload, a plugin reinstall or a DSH restart the "once per session" mark
  is gone, and the next step of a running session (one past its first step) **keeps its current route** — the one the first step chose, a failover
  moved it to, or the user picked by hand — unless that route is no longer in the chain (removed or disabled) or is known closed in this mount.
  Only then is it moved, by strategy, recorded as `route_switch` (`meta.source: auto`; `meta.trigger` is `route-off-chain` / `route-closed` /
  `route-unknown`, and `meta.skipped` lists the closed routes left out). `lock` follows the same rule — a session a failover moved to B stays
  on B after a remount (`lock` still pins the first step only). To bring a session back to the head of the chain, use `relay_route` or switch by hand.
- **Routes known closed are skipped**: the first step and the moves above leave out candidates known closed in this mount (`lock` included; when
  every candidate is closed nothing is selected and a warning is logged once); the ledger's `meta.skipped` and `relay_lead.skipped` list them.
- With `availability` or `round-robin` selected, a checkbox **"Switch on quota exhaustion"** appears under the
  radio group (checked by default). It is the same switch as "Fail over on route errors" under Advanced (`autoFailover`;
  the two stay in sync): with it on, a bootstrap session whose route fails on quota, rate limit, auth, transport or 5xx
  takes the next available candidate in order (wrapping to the front of the chain at its end) and continues by itself (see [Route failover](#route-failover-agentrequest-error));
  with it off, no strategy switches. `inherit` and `lock` do not show the checkbox, but the setting is kept and still applies (`lock` only pins the `relay_route` candidate; failover still walks the whole chain); to change it under those two strategies, use the Advanced card.

The **worker model** is enabled by default (`worker.enabled: true`); its default candidates are `glm-5.4` under
`智谱-glm-a` and `智谱-glm-b`. When enabled, `relay_due` gains a "division of labour (lead command chain)" line
telling the lead to call `relay_worker(action=pick)` and then create the implementation subagent with an explicit
provider / model. Without those providers, change the candidates in Settings or turn the role off; `relay_worker`
only returns advice and **never** creates a subagent. Catalog visibility still does not prove quota, credentials or
the reasoning tier.

The **Lead command chain** and **Worker model** cards each have a "Probe" button (`POST /probe-routes`): like the
reviewer probe it only reads the model catalogs, makes no real call, and covers the **list the card currently shows**,
unsaved candidates included; `relay_lead` / `relay_worker` / `relay_route` still read the saved configuration only.

### Panel

Click "Session Relay" in the sidebar to open the panel. The header carries the version, the enabled switch, a manual
refresh and the auto-refresh interval (5 / 15 / 30 / 60 s / off). The chosen interval is saved as `ui.refreshMs`;
"off" lasts for the current page session only.

| Tab | Content |
| --- | --- |
| Overview | 4 KPIs (monitored sessions, relay due (hard line), handoffs, average active time), the latest 20 sessions, the latest 30 events, a backfill status strip with a "Backfill history" button |
| Statistics | Range switch (24 hours / 7 days / 30 days / all), a column chart by day (relay due / handoffs), tables by workspace, by reviewer and the session detail, CSV export (session detail) or JSON export (the whole statistics result) |
| Settings | General, thresholds, workspace rules, reviewer candidates (with the "refuse off-chain reviewers" switch), lead command chain, worker model, advanced options; a sticky save bar (Save / Discard changes / Reset to defaults). Each of the three candidate cards has its own "Probe" button and shows the catalog visibility per row |
| Ledger | The handoff document ledger (RELAY_STATUS, reviewer, verdict, sha256, approval time, old session; path and sha can be copied) and the event ledger (filter by kind, latest 100) |

### History backfill

DSH stores sessions under `$DSH_HOME/sessions/**/session.v*.jsonl[.zstd]`. A compressed log is a **concatenation of
zstd frames** (one frame per flush), and a single decompress call returns only the first frame. The plugin locates the
frame boundaries from the frame structure and decodes frame by frame (falling back to a "decode to the candidate cut
vs decode to the end of the file" byte comparison when the structure cannot be walked), and it tolerates a truncated
tail frame and a fake magic number inside a frame.

The backfill recovers from the logs: session active time, past relay notices and failovers (recorded with
`origin: backfill`), and `bootstrap_seen`. It is incremental and idempotent: unchanged files are skipped, only the new
tail is processed, and one notice is never counted twice by the live record and the backfill.

## Install

### Requirements

- DeepSeek Harness `>=0.2.2-rc.5`
- Node.js `^22.15.0 || >=24.0.0` (the multi-frame decode uses the built-in `zstdDecompressSync` of `node:zlib`)
- Zero runtime dependencies, no build step. `@deepseek-ai/schemastery` is an optional peer: when it resolves the plugin
  uses the native configuration, otherwise it falls back to a file (see [Configuration](#two-persistence-modes)).

### Install

**Option A: let the agent in DSH install it.** Give it the absolute path of this checkout in a session and ask it to run:

```
plugin_manager install_bundle <plugin-dir>
```

**Option B: from the UI.** Open **Plugins** > **Add plugin** and pick the directory of this checkout.

**Option C: from npm.** The package is published under the scoped name `@joypatmos/dsh-session-relay`. The bare name
`dsh-session-relay` is a different, unrelated plugin — do not install it. Ask the agent in DSH to run:

```
plugin_manager install_bundle @joypatmos/dsh-session-relay@0.7.9
```

Since 0.4.2 the npm name equals the `name` in this repository's `package.json`; before that, a local installation
carried the unscoped name `dsh-session-relay`. Both are the same plugin row (id `session-relay`); to switch, see
[Upgrading from before 0.4.2](#upgrading-from-before-042-the-package-name-gains-a-scope).

The `application` field of the installation result tells you whether the change is live: `applied` means it is;
`restart-required` means DSH has to be restarted. A new installation may become live through hot reloading (go by that
result); **replacing an already installed package of the same name (an upgrade) requires a restart of DSH** to load
the new code.

Once installed you find "Session Relay" in the sidebar. This confirms that the service is up (replace `<gui-url>` with
the address of the DSH web GUI):

```bash
curl -s "<gui-url>/api/dsh-session-relay/health"
```

### Disable, upgrade, uninstall

- **The "Enabled" switch in the panel** (the `enabled` setting): when off, the plugin injects no relay notice, grants
  nothing and fails over no route. The panel, the tools and the existing statistics stay available, but live activity
  is no longer recorded while it is off.
- **Turning the plugin off on the Plugins page**: the sidebar entry, the tools and the HTTP API go away until it is
  enabled again.
- **Upgrade**: install the new package over the old one, then restart DSH.
- **Uninstall**: ask the agent to run `plugin_manager remove_bundle`, or remove it on the Plugins page. Uninstalling
  does not delete the statistics under `$DSH_HOME/session-relay/`; remove that directory yourself when you want to.

## Quick start

1. Open "Session Relay" → **Settings → Workspace rules** and add a path rule (for example `<workspace-root>`) or a
   project-marker rule (together with a `project.yaml`), then press Save. No session is monitored until a rule matches.
2. Adjust the three lines if you need to. A line set too low triggers relays constantly; the minimum is 10,000.
3. Under **Reviewer candidates**, replace the example candidates with your own provider / model, choose the strategy
   and the effort; press "Probe" to see the catalog visibility (it covers the current list, unsaved edits included —
   save to put that list into the relay chain).
4. Under **Lead command chain** pick the strategy (the default `inherit` leaves the session model alone) and the
   per-route effort; under **Worker model** keep the defaults only if `智谱-glm-a` / `智谱-glm-b` exist in your setup.
5. Go back to **Overview** and press "Backfill history" to import the existing session logs. From then on the plugin
   backfills automatically 30 seconds after start, and incrementally on the rescan interval.

## How it works

The plugin lives in the host process and listens to `agent/pre-step`, `agent/turn-stopping` and `agent/request-error`. Whatever goes wrong only reaches the host log; a model step or turn is never broken.

### Guard (`agent/pre-step`)

For every session that enters a step, provided it is not an excluded subagent and its cwd matches a workspace rule:

1. It records one activity observation (active time, peak pressure, working directory).
2. When `autoFullAccess` is on and this is turn 1 / step 1: it looks for a bootstrap prompt delivered by the schedule
   among the messages of the step; if there is one the approval gate checks the handoff, the approval record and the
   reviewer receipt bind by sha256, and only then does it grant `danger-full-access` and record `bootstrap_grant`.
   A denial records `handoff_seen` (`meta.gate=deny`), appends a separate notice and **does not block execution**:
   the session keeps its default preset.
3. When this mount has not dealt with the session yet and the matched `path` rule is listed exactly in the host
   authorization file: it switches the preset to `danger-full-access` and records `workspace_grant`. A session that is
   already at `danger-full-access` (lifted by the bootstrap a moment ago, for example) is only marked, without a second
   row; an invalid file or a failed grant records nothing and is retried on the next step. This step adds no message.
4. When `injectOnThreshold` is on, the session surface holds no injected `relay_due` notice yet, and the context
   pressure is at or above the hard line: it appends one relay notice and records `relay_due`. At or above the
   emergency line the notice uses the urgent wording. Route failover, gate, and decision notices are never counted as
   an injected `relay_due`, so they never swallow a later relay notice.

A session in a matched workspace is also protected by the [never-compaction guard](#never-compact-the-no-compaction-guard):
DSH's automatic compaction is turned away at the engine's entry points, which is what lets step 4's hard line be reached
at all.

The relay notice is a `role: user` message. It states the measured pressure and the three lines, the path of the policy
document, the effective reviewer chain, the hint to call `relay_reviewers(action=pick)` first, and the rule that the
old session turns read-only once the handoff is done (with `reviewers.enforce` on it also says that a review on an
off-chain or disabled model earns no grant). When the workspace holds a `tools/session_relay.py`, the notice
suggests drafting and sealing with it; otherwise it says to draft following the project convention. A session normally
receives the notice once.

### Bootstrap full-access grant (approval gate)

The decision lives in `src/handoff-gate.js`. **All of the following must hold:**

- The prompt was delivered by the schedule (`source.kind` is `schedule`) and starts with `policy.bootstrapMarker`
  (default `[DSH-RELAY-BOOTSTRAP]`). With the default marker, the bracket-less spelling `【DSH RELAY BOOTSTRAP` of
  the same words is accepted too (how a lead tends to write a hand-composed bootstrap; `】`, `·`, whitespace or the
  end of the prompt must follow it). A custom marker matches only itself — inside a batch too, the bootstrap is picked with the configured marker;
- The prompt contains the two lines `handoff sha256: <64 hex digits>` and `交接文件: <path>`. When neither label is
  present, the prose binding `` `<path>.md`（sha256 `<64 hex digits>` …） `` is read instead (a backticked path followed
  by a bracket that mentions `sha256` and a backticked digest without another backtick in between, and exactly one such
  binding in the prompt). As soon as either label is present only the labelled form is read, and it must be complete.
  Both spellings relax the **format** only: the digest must still be exactly 64 hex digits, and the handoff file,
  approval record and reviewer receipt are verified item by item as before;
- The handoff file lies inside the project root (or the session cwd) and its actual sha256 equals the one in the prompt;
- A file `<handoff file name><approvalSuffix>` (default `.approval.json`) sits beside it whose `handoff_sha256` equals
  that sha, whose `verdict` is `READY` and whose `reviewer` is non-empty;
- The approval record carries `review_file` and a **complete** `review_sha256` binding a reviewer receipt inside the
  workspace;
- The receipt's actual sha256 equals `review_sha256`, and its text contains the full sha256 of the handoff it reviewed;
- The **last** fenced block of the receipt that carries a `verdict:` line is `verdict: READY`, `p0: 0` (one block per
  review round: an early `NEEDS_FIX` does not block, a later `NEEDS_FIX` wins).
- Unless `reviewers.enforce` is off, the `reviewer` of the approval record and the `reviewer:` line of the receipt's
  terminal block (when present) are both **enabled** candidates of the current reviewer chain (see
  [Reviewer candidates](#reviewer-candidates): resolved by candidate `id` → `provider/model` → whole string as bare model,
  with case-insensitive provider/model matching; an off-chain record spelling → `approval-reviewer-not-in-chain`,
  a spelling whose candidates are all disabled — including a provider-qualified disabled account even when another
  account of the same model is enabled — → `approval-reviewer-disabled`, an off-chain or disabled receipt reviewer →
  `review-reviewer-not-in-chain`), and the receipt's `reviewer:` line, when present, names the same reviewer as the
  record (otherwise `review-reviewer-mismatch`). Chain-refusal messages list `已启用候选：…` at the end.

Path resolution is threefold: lexical containment, realpath containment, and a refusal of a symbolic link as the final
component. The three files have independent size caps (handoff 5 MiB, approval 256 KiB, receipt 512 KiB) and are read
through `open → fstat → read → fstat`: the canonical path is opened with `O_NOFOLLOW`, `dev` / `ino` must match the
validated file, and a size or mtime change during the read is refused — so the bytes that were hashed are the bytes
that were checked. Only a complete 64-digit hex digest is accepted, never an abbreviated hash.

The approval record (for example `docs/relay/HANDOFF_….md.approval.json`):

```json
{
  "schema": "session-relay-approval/v2",
  "relay_id": "relay-202612111327-5d9d8ae0",
  "handoff": "docs/relay/HANDOFF_20261211_1322_5d9d8ae0.md",
  "handoff_sha256": "<64 hex digits>",
  "relay_status": "CONTINUE",
  "reviewer": "kimi-a/k3.1-pro",
  "verdict": "READY",
  "review_file": "docs/relay/HANDOFF_20261211_1322_5d9d8ae0_K3_REVIEW.md",
  "review_sha256": "<64 hex digits>",
  "approved_at": "2026-12-11 13:28:00",
  "approved_by": "session-5d9d8ae0"
}
```

The receipt ends with a machine-readable final block (```` ```yaml ````):

````markdown
```yaml
verdict: READY
p0: 0
```
````

A pasted marker, a tampered handoff, and a missing or mismatching approval record never escalate. The `reviewer`,
`verdict` and `relay_id` of the approval record are written into the `bootstrap_grant` event. On a denial the plugin
appends a `[DSH-RELAY-GATE]` notice (showing only the handoff base name) with the reasons and the recovery path, and
records `handoff_seen` (`meta.gate=deny`, `meta.code`) — **the auto-grant is denied, not the execution**.

> **Upgrading from 0.2.x**: an old approval has only `handoff_sha256` / `reviewer` / `verdict` and no receipt binding,
> so it is now refused with `approval-review-unbound`. Re-run the review and write an approval with `review_file` and
> `review_sha256`, or let the user grant access by hand. The plugin never relaxes the check to accept old data.

**What the gate proves is process consistency, not review quality**: the sealing session writes both the approval record
and the receipt, so it raises the cost of a missing or inconsistent review but cannot prove a review happened.
See [Security and privacy](#security-and-privacy).

#### Pre-flight before scheduling (`relay_handoff_check`)

The bootstrap approval gate runs only when the **next session starts (turn 1 / step 1)**. When the reviewer receipt lacks
its ` ```yaml ` verdict block, was edited after the approval, or the approval record is missing, scheduling anyway wastes a
scheduling round and leaves an abandoned session that was never elevated.

The recommended order before scheduling is therefore: `approve` → `relay_handoff_check` (optionally pass `rrule`; must return `ok: true`) →
copy `suggested_rrule` into `schedule_create(target=new_once)` (policy `+1min`, whose default implementation is `suggested_rrule` at `now+2min`).
`relay_handoff_check` is a read-only dry-run tool that reuses the path, bounded-read and binding checks of `src/handoff-gate.js` — the same rules
as the gate: it writes no file or ledger entry, grants nothing and never relaxes the gate — and on a gate denial names the fix for the first reason code.
The optional `rrule` parameter validates DTSTART and RRULE syntax against DSH's acceptance set (two lines, exact `RRULE:` prefix, 6-digit `HHMMSS`, TZID limited
to `UTC` or IANA `Area/Location` — abbreviations like `EST`/`GMT` fail in DSH; unique `SUPPORTED_PARTS` keys, no `SECONDLY`/`COUNT>1000`/`COUNT`+`UNTIL` combination,
`checkCost`/`BYSETPOS` after DSH `startDefaults` defaults) and checks year mismatch (in the DTSTART's own zone, with a symmetric <24h / year-diff-1 New-Year grace
window), past `COUNT=1` (`dtstart-in-past-count1`) and simple non-BY* `COUNT`/`UNTIL` exhaustion (`rrule-no-future-occurrence`) plus nonexistent spring-forward wall
times (`rrule-malformed`). **Occurrence counts and exhaustion for rules with BY* parts are decided by DSH, not by the precheck** (BY* rules never emit
`rrule-no-future-occurrence` or `dtstart-in-past-count1`; COUNT rules crossing a DST transition are likewise conservative). Past DTSTART with unverified future
occurrences yields a non-blocking `dtstart-in-past` (`ok` stays `true`), alongside non-blocking `dtstart-too-close` and `by-impossible-date` (e.g. Feb 30; warns that
`not_future` is possible). Results carry `gate_ok` (the approval gate result), `rrule_check`, and a ready-to-copy `suggested_rrule` from the host clock (local TZID,
falling back to UTC `Z` during DST folds or for non-IANA zones, with self-check), with `ok = gate_ok && rrule_check.ok`. **`ok: false` can coexist with `status: 'grant'` and `proof` — that means the approval gate passed (`gate_ok: true`) but the
rrule precheck failed, so do not schedule; use `gate_ok` to distinguish the gate and schedule only when `ok` is `true`.** Write DTSTART with
`date '+%Y%m%dT%H%M%S'` (seconds required). `not_future` only means no future occurrence (check the year); TZID is valid (all historical TZID tasks were delivered).

### Route failover (`agent/request-error`)

It applies to **verified bootstrap sessions only**: on a route failure (quota, authentication, rate limit, credentials,
transport, 5xx, …) the plugin takes the next registered route along the configured lead chain, switches to it and records
`failover`; as soon as the failed turn has closed, the next turn opens by itself so the model continues on the new route,
recorded as `failover_resume`. A session is switched at most `maxFailovers` times (default 2). A failure that is not a
route failure switches nothing. **The end of the chain is not a dead end**: when no available route follows the failed one,
the walk wraps to the front of the chain (never re-selecting the route that just failed; routes missing from the catalog are
skipped as before) and the ledger's `failover` event carries `meta.wrap: true` when the target lies before the failed route.
`maxFailovers` remains the total cap: two exhausted routes ping-pong at most until the cap, so nothing loops forever.
**A bootstrap session stays recognisable after a compaction or a remount** (0.7.5): DSH's compaction (compaction / checkpoint) shadows the replaced
range off the model-visible surface, so the bootstrap delivery leaves the surface while it stays in the append-only session log — and after a plugin reload or a DSH
restart the mount's in-memory grant is gone too. To decide "verified bootstrap session" the plugin therefore reads, besides its own live grant and the current surface,
the **first 256 events** of the session log (`BOOTSTRAP_LOG_SCAN_EVENTS`; `readEvents`, falling back to `snapshotEvents` and `eventAt`) for the scheduled delivery,
held to exactly the same proof as the surface path (a scheduled source, the configured marker, a handoff sha that matches the approval record and the reviewer receipt — the same byte-binding proof on both paths; **the reviewer chain is checked only when granting at turn 1 / step 1, never on recognition**).
The bound of 256 is a conservative upper bound taken from the delivery path in use today (the delivery is the entering batch of turn 1 / step 1, behind only a few
preamble events) — **not a host guarantee**: a delivery logged beyond it is not found on the log path, while the live grant and the surface path recognise it as before.
Recognising it from the log grants nothing — it only restores the recognition; `relay_status.bootstrapSession` recovers the same way
(`bootstrapSession` likewise checks the chain at grant time, not on recognition): sessions granted under 0.7.7 with an off-chain reviewer,
sessions denied by the chain without a grant, and sessions whose reviewer was later disabled or removed from the chain are all still recognised as
bootstrap sessions after a remount / restart as long as the delivery and byte binding are intact, keep automatic route failover, and never have
already-granted permissions rolled back — what an off-chain review cannot buy is a *new* turn-1 grant.

**Every candidate out of quota: wait for the earliest reopen** (0.7.3): a quota-class failure (`QUOTA` / `RATE_LIMIT` / 429 / 402, or a message
mentioning quota / 使用上限 / balance) marks the route *closed* in-process (shared by every session, since an account's quota is shared), and the
wrap skips it while the cooldown lasts. A stated reset is parsed (`retryAfter` seconds / HTTP date, a wall clock such as `2026-12-17 12:07:48`,
`try again in 20s`). When nothing is switchable and at least one route states when it reopens, the session is *scheduled* for the earliest reset + 30 s
(at most 8 h), recorded as `failover_scheduled`; when the timer fires the route is selected and the "quota restored" notice is handed to `whenIdle()`,
recorded as `failover_resume` with `meta.trigger: timer`. A later failure with an earlier reset moves the wait; at most `maxFailovers` scheduled resumes
per session and mount; a session the user moved off the chain is left alone; a plugin reload re-arms the waits the ledger still holds.

**Continuing after the switch**: DSH's loop latches a wake only for a driver in maintenance or already aborted; a live
driver "claims queued work itself" at its next turn boundary — which the failing turn never reaches (the listener answers
no `{ kind: 'retry' }`, the failure stays terminal and `turn/end` closes with an error). That is why the notice 0.7.0
queued with `followup()` from inside the failing turn just sat in the `next-turn` inbox and the session hung. `{ kind:
'retry' }` would not help either: a retry reuses the selection the step already fixed, i.e. the route that just failed.
Now the notice waits for `agent.whenIdle()`: once the driver is idle, the **same** notice is handed to `followup()`, which
wakes the driver, opens the next turn and runs on the new route (a host without `whenIdle()`, one whose `whenIdle()` throws
synchronously or answers something that is not a promise keeps the immediate queue). A turn the user stopped (an aborted
signal) resumes nothing; a mount released before the turn closes (plugin unload / upgrade) parks the notice the way 0.7.0
did and records no resume, so the next mount's sweep still finds it. The plugin also sweeps on mount and on
every `agent/created`: a session whose inbox still parks this plugin's `[DSH-RELAY-FAILOVER]` notice gets that notice
removed and re-queued (during creation DSH latches the wake and releases it afterwards; an idle driver opens the turn at
once); every other pending message is left alone. The sweep's `failover_resume` row names the route `agent.model.current()`
answers (the pending selection recorded by the switch) and falls back to the notice's own `relay-meta` only when that is
unreadable (in a 0.7.0 notice the ASCII `metaToken` cut the provider down to `-glm-b`).

**Known edges**: `failover_resume` means the notice was handed to `followup()`, not that it was claimed — when the mount
sweep meets a session whose driver is still running, the notice is only queued, and a user stop in that turn (which clears
the inbox) drops it. The resume notice queues behind any message the user already parked in `next-turn` (a turn claims one
prompt): if that turn ends on a non-route error or is stopped, the notice stays parked until the next input. The sweep's
remove-then-re-queue is two separate inbox writes; a crash between them loses the notice.

**Not to be confused with `route_switch`**: everything in this section is a switch a route **failure** triggered (`failover` /
`failover_scheduled` / `failover_resume`). A switch made by the lead strategy (the first-step selection, or the move of a running session whose route left the chain or is known closed)
or by a `relay_route` call is not covered here and is recorded as `route_switch` — when a session "changed accounts by itself",
read what those two kinds of rows say first.

The chain comes from Settings → Lead command chain (the defaults are exactly the three routes below; the order is
configurable). When one provider carries several models, the plugin locates the exact failing model returned by
`current()` and **never** reselects it; only when that model is unknowable does it fall back to the provider's first
candidate, recording `meta.fromModelKnown` / `meta.exactRoute` in the ledger.

| Priority | provider | model | effort |
| --- | --- | --- | --- |
| A | `ollama` | `deepseek-v4.1-flash:1017` | `high` |
| B | `ollama-b` | `deepseek-v4.1-flash:1017` | `high` (pending) |
| C | `deepseek-account` | `deepseek-flash` | `max` |

### Agent tools

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `relay_status` | none | Reads the relay state of this session: pressure and the three lines, `state` (`NORMAL` / `SOFT` / `RELAY_DUE` / `UNKNOWN`), whether the notice was injected, `bootstrapSession` (whether it is a bootstrap session: chain checked at grant, not at recognition), the permission preset, whether the current route is on the whitelist, the matched workspace, the reviewer catalog, a statistics summary, the persistence mode and the backfill status; with the no-compaction guard on it also reports `compaction: { block, engine, methods, engines, detail }` (`detail` carries the self-heal diagnostics `inject` / `attempts` / `lastError` / `host` / `realm` / `failed` / `healed` / `lostAt` / `lostReason` and more), the effective relay line `relayLineTokens` (the hard line capped by the model's message budget), `projectedTokens` (the backend's own `measure`, the size of the next request) and `budget` (the finding that the hard / emergency line exceeds the budget; `null` when none) |
| `relay_route` | `{provider, model, reasoningEffort?}` | Selects the lead route for the next model step. Accepts the configured lead chain only (the defaults are A / B / C above; `lock` allows only the first enabled candidate); `reasoningEffort` is omitted or equal to the route's effort; the provider must be registered; every applied switch and every refused call is one `route_switch` row (a call without an owning agent, a re-affirmation of the current route, a disabled plugin, an off-workspace cwd or an excluded subagent record nothing) |
| `relay_stats` | `{action: summary\|sessions\|ledger, range?, limit?}` | The aggregate (default `summary` + `all`), the session list or the latest events; `limit` is 1–500 |
| `relay_reviewers` | `{action: list\|pick}` | Lists the candidates with `catalogAvailable` (and the `enforce` flag); `pick` selects one by the strategy, records `reviewer_pick` on success and returns the hint for creating the read-only review subagent — with `enforce` on, the hint says the record's and the receipt's `reviewer` must name that candidate |
| `relay_handoff_check` | `{handoff, sha256?, approval_suffix?, rrule?}` | Read-only pre-flight before scheduling: reuses `src/handoff-gate.js` and the bootstrap gate's own rules to check that the handoff, approval record and reviewer receipt bind (reviewer chain included); grants nothing and writes no ledger row. With `rrule` it also prechecks DSH grammar, DTSTART year/past occurrence, COUNT/UNTIL exhaustion and DST gaps. Returns `gate_ok` (approval gate result), `rrule_check`, `suggested_rrule` (host `now+2min`, TZID or UTC `Z` fallback) and `ok = gate_ok && rrule_check.ok`; **`ok: false` can coexist with `status: 'grant'`/`proof`** (gate passed, rrule failed — check `gate_ok`; do not schedule). `proof` when the gate passes, or gate `reasons` (`review-verdict-block-missing`, `review-sha-mismatch`, `approval-missing`, `handoff-sha-mismatch`, `expected-sha-invalid`, `approval-reviewer-not-in-chain`, …) plus a `next` hint |
| `relay_lead` | `{probe?}` | Read-only view of the lead strategy, candidates (with catalog facts), the candidate it would pick now, whether the current session route is allowed, and the worker role; `probe: true` refreshes the catalog cache first |
| `relay_worker` | `{action: list\|pick}` | Read-only probe of the worker candidates; `pick` returns the first catalog-visible account whose effort is supported, and **never** creates a subagent |

The seven tools are not affected by the `enabled` switch.

## Configuration

Every field has a built-in default; day to day you change them on the Settings tab. The complete defaults:

```json
{
  "enabled": true,
  "workspaces": [],
  "thresholdTokens": 450000,
  "softThresholdTokens": 430000,
  "emergencyThresholdTokens": 480000,
  "injectOnThreshold": true,
  "autoFullAccess": true,
  "autoFailover": true,
  "maxFailovers": 2,
  "excludeSubagents": true,
  "reviewers": {
    "strategy": "first-available",
    "effort": "high",
    "enforce": true,
    "candidates": [
      { "id": "kimi-a/k3.1-pro", "provider": "kimi-a", "model": "k3.1-pro", "label": "Kimi A · K3.1 Pro", "enabled": true },
      { "id": "kimi-b/k3.1-pro", "provider": "kimi-b", "model": "k3.1-pro", "label": "Kimi B · K3.1 Pro", "enabled": true },
      { "id": "kimi-c/k3.1-pro", "provider": "kimi-c", "model": "k3.1-pro", "label": "Kimi C · K3.1 Pro", "enabled": true }
    ]
  },
  "lead": {
    "strategy": "inherit",
    "candidates": [
      { "id": "ollama/deepseek-v4.1-flash:1017", "provider": "ollama", "model": "deepseek-v4.1-flash:1017", "label": "A · Ollama · DeepSeek V4.1 Flash", "effort": "high", "enabled": true },
      { "id": "ollama-b/deepseek-v4.1-flash:1017", "provider": "ollama-b", "model": "deepseek-v4.1-flash:1017", "label": "B · Ollama B · DeepSeek V4.1 Flash", "effort": "high", "enabled": true },
      { "id": "deepseek-account/deepseek-flash", "provider": "deepseek-account", "model": "deepseek-flash", "label": "C · DeepSeek Account · Flash", "effort": "max", "enabled": true }
    ]
  },
  "worker": {
    "enabled": true,
    "effort": "high",
    "candidates": [
      { "id": "智谱-glm-a/glm-5.4", "provider": "智谱-glm-a", "model": "glm-5.4", "label": "智谱 GLM A · GLM-5.4", "enabled": true },
      { "id": "智谱-glm-b/glm-5.4", "provider": "智谱-glm-b", "model": "glm-5.4", "label": "智谱 GLM B · GLM-5.4", "enabled": true }
    ]
  },
  "policy": {
    "policyPath": "docs/SESSION_RELAY_POLICY_2b9998bd.md",
    "bootstrapMarker": "[DSH-RELAY-BOOTSTRAP]",
    "approvalSuffix": ".approval.json"
  },
  "decision": { "enabled": true, "enforce": true },
  "compaction": { "block": true },
  "stats": { "retentionDays": 180, "maxSessions": 2000, "rescanMinutes": 5, "autoBackfill": true },
  "ui": { "refreshMs": 15000 }
}
```

### Fields

| Field | Default | Range | Meaning |
| --- | --- | --- | --- |
| `enabled` | `true` | boolean | Master switch. `false` injects nothing, grants nothing, fails over nothing and records no live activity; the panel and the tools stay usable |
| `workspaces` | `[]` (none) | 0–20 rules | The workspace rules, matched in order; with none, no session is monitored |
| `workspaces[].match` | `path` | `path` \| `project-id` | How the rule matches |
| `workspaces[].path` | — | absolute path, ≤ 4096 characters, unique | The path prefix when `match` is `path` |
| `workspaces[].projectId` | — | `^[A-Za-z0-9._-]{1,64}$`, unique | The project marker when `match` is `project-id` |
| `workspaces[].id` | generated by the host when omitted (prefix `ws-`) | `^[A-Za-z0-9._-]{1,64}$`, unique | Rule id; sessions and statistics are attributed by it |
| `workspaces[].label` | last path segment or `projectId` | ≤ 80 characters | Display label |
| `softThresholdTokens` | `430000` | 10,000–1,000,000, multiple of 1000 | Soft line, status display only |
| `thresholdTokens` | `450000` | 10,000–1,000,000, multiple of 1000 | Hard line; reaching it injects the notice |
| `emergencyThresholdTokens` | `480000` | 10,000–1,048,576, multiple of 1000 | Emergency line; reaching it switches to the urgent wording |
| `injectOnThreshold` | `true` | boolean | Whether to inject at the hard line. With `false` the guard only records statistics |
| `autoFullAccess` | `true` | boolean | Whether a verified bootstrap is granted full access |
| `autoFailover` | `true` | boolean | Whether to switch routes on a route failure |
| `maxFailovers` | `2` | integer 0–5 | Maximum switches per session |
| `excludeSubagents` | `true` | boolean | Subagent sessions are neither injected, failed over nor counted; lead auto-selection also skips them |
| `lead.strategy` | `inherit` | `inherit` \| `lock` \| `availability` \| `round-robin` | The lead selection strategy; the candidate order is also the failover order; under `lock`, `relay_route` refuses the other candidates |
| `lead.candidates` | 3 default candidates (A/B/C) | 1–8 entries, at least 1 enabled | The ordered candidate list, each with its own `effort` |
| `lead.candidates[].effort` | per candidate (A/B `high`, C `max`) | `off` \| `low` \| `medium` \| `high` \| `max` | The route's reasoning tier; `relay_route` checks it matches |
| `lead.candidates[].provider` / `.model` | — | `^[\p{L}\p{N}._:/@+-]{1,80}$` (Unicode) | Provider route id and model id |
| `lead.candidates[].id` / `.label` / `.enabled` | `provider/model` / `provider / model` / `true` | as the reviewer candidates | Candidate id, display label and switch |
| `worker.enabled` | `true` | boolean | Whether the worker role is enabled; enabling it changes the `relay_due` copy |
| `worker.effort` | `high` | `off` \| `low` \| `medium` \| `high` \| `max` | The shared reasoning tier of the worker |
| `worker.candidates` | `glm-5.4` under `智谱-glm-a` / `智谱-glm-b` | 1–8 entries, at least 1 enabled | Takes the first catalog-visible account whose effort is supported |
| `reviewers.strategy` | `first-available` | `first-available` \| `priority` | The reviewer selection strategy |
| `reviewers.effort` | `high` | `off` \| `low` \| `medium` \| `high` \| `max` | The reasoning tier written into the relay notice and the `relay_reviewers` hint |
| `reviewers.enforce` | `true` | boolean | The approval gate accepts only an **enabled** candidate of the chain at the turn-1 grant (both record and receipt block pass the chain and must agree); recognition of an existing bootstrap never checks the chain; off restores the byte-binding checks alone |
| `reviewers.candidates` | 3 example candidates | 1–8 entries, at least 1 enabled | The ordered candidate list |
| `reviewers.candidates[].provider` / `.model` | — | `^[\p{L}\p{N}._:/@+-]{1,80}$` (Unicode; CJK provider ids allowed) | Provider route id and model id |
| `reviewers.candidates[].id` | `provider/model` | ≤ 160 characters, unique | Candidate id |
| `reviewers.candidates[].label` | `provider / model` | ≤ 80 characters | Display label |
| `reviewers.candidates[].enabled` | `true` | boolean | Whether the candidate takes part in the selection |
| `policy.policyPath` | `docs/SESSION_RELAY_POLICY_2b9998bd.md` | 1–500 characters | Path of the policy document quoted in the relay notice (relative to the workspace) |
| `policy.bootstrapMarker` | `[DSH-RELAY-BOOTSTRAP]` | 1–64 characters | The opening marker of a bootstrap prompt |
| `policy.approvalSuffix` | `.approval.json` | 1–32 characters, starting with `.` | File suffix of the approval record |
| `decision.enabled` | `true` | boolean | Whether the workspace decision gate is enabled (`false` skips both injection and nudging) |
| `decision.enforce` | `true` | boolean | Whether to nudge on `agent/turn-stopping` when the terminal text is not the exact completion line (`false` injects the rule only) |
| `compaction.block` | `true` | boolean | Sessions in matched workspaces are never compacted automatically by DSH (step-boundary pressure / model switch / overflow recovery) — hand off only; a manual `/compact` is untouched |
| `stats.retentionDays` | `180` | 7–3650 | Days to keep events; pruned at load |
| `stats.maxSessions` | `2000` | 100–10000 | Session index limit; beyond it the least recently active sessions are evicted |
| `stats.rescanMinutes` | `5` | 0–1440 | Automatic backfill interval in minutes. `0` means once after start only |
| `stats.autoBackfill` | `true` | boolean | Whether to backfill automatically (first run 30 seconds after start) |
| `ui.refreshMs` | `15000` | 5000–300000 | Auto-refresh interval of the panel in milliseconds |

Every field except `policy.*` can be edited in the panel; `policy.*` is set by hand or through `POST /config`.

### Validation

- The three lines must satisfy `soft < hard < emergency`.
- `enabled: false` only short-circuits the guard and the failover; the tools keep working.
- Unknown fields are dropped with a warning. An invalid `POST /config` is refused as a whole (400) and the stored
  configuration stays as it was.
- A hand-written configuration that does not validate still lets the plugin start: each offending group of fields
  falls back to its default, and the reason is listed in the `warnings` of `/state` and `/config`.

### Two persistence modes

| Mode | Where it is saved | How it applies |
| --- | --- | --- |
| `native` | The configuration of the active profile (through the DSH config editor) | Fields are volatile and update in place; the plugin does not restart |
| `file` (fallback) | `$DSH_HOME/session-relay/config.json` (directory `0700`, file `0600`, atomic replace) | Written to disk, then the in-memory configuration is swapped |

The decision — `native` only when **all four** hold, otherwise `file`:

1. The optional peer `@deepseek-ai/schemastery` resolves and the `Config` schema builds;
2. The row configuration handed over by the DSH Loader consists of volatile references (the row was loaded with the schema);
3. The host provides a `configEditor` service with an `edit` method;
4. The plugin is managed by the Loader (`ctx.fiber.entry` exists).

The active mode and its reason are in the `persistence` field of `GET /state` and `GET /config` (the panel header shows
it too). The `reason` values of `file` mode: `schemastery-not-resolvable`, `schemastery-load-failed`,
`schema-shape-unexpected`, `schema-build-failed`, `no-volatile-refs`, `config-editor-unavailable`, `no-loader-entry`.

### Hand-written configuration

To pin values in a file, add a same-id override to the `cordis.patch.yml` of your own profile:

```yaml
- id: session-relay
  config:
    enabled: true
    thresholdTokens: 450000        # hard line, a multiple of 1000
    emergencyThresholdTokens: 480000
```

Two things to know:

- A same-id override **replaces the whole `config`** of that row; it does not merge field by field.
- In `native` mode the Loader validates these values against the schema, and a save from the panel makes the config
  editor write that row again. In `file` mode the row configuration is the initial value, and **after the first save
  from the panel `config.json` wins**.

## HTTP API

The service runs inside the DSH host process; the port is whichever DSH uses. Prefix `/api/dsh-session-relay`.
Every response is JSON with `Cache-Control: no-store`.

| Method | Path | Purpose | Parameters / body |
| --- | --- | --- | --- |
| `GET` | `/health` | Liveness | Returns `{ok, version, active, uptimeMs}` |
| `GET` | `/version` | Name, version and repository | — |
| `GET` | `/state` | First-screen data of the panel | Configuration, persistence mode, lines, KPIs, the latest 20 sessions, the latest 30 events, the reviewer catalog, `workspace.seen`, backfill and ledger status, `compaction` (the guard) and `budget` (the budget finding of the latest matched step, `null` when none) |
| `GET` | `/stats` | Aggregate statistics | `range=24h\|7d\|30d\|all` (default `7d`), `limitSessions` (1–200) |
| `GET` | `/ledger` | Event ledger, newest first | `limit` (0–500, default 100), `kind` (comma-separated), `sessionId` |
| `GET` | `/handoffs` | Handoff document ledger, ≤ 200 rows | — |
| `GET` | `/update-check` | Read-only latest-release check (panel button only) | `force=1` bypasses the 10-minute cache; failures are 502 with a classed code |
| `GET` | `/config` | Current configuration | Also `warnings` and `persistence` |
| `POST` | `/config` | Save the configuration | A complete or **partial** configuration object; merged onto the stored one, then validated, persisted and applied. Returns `{ok, config, warnings, persistence}` |
| `POST` | `/config/reset` | Back to the defaults | Requires `{"confirm": true}` |
| `POST` | `/probe` | Refresh the catalog visibility of the candidates | `{"force": true}` skips the 60-second cache; an optional `reviewers` block describes the panel's current (unsaved) list and the answer's `source` is `draft` or `saved` |
| `POST` | `/probe-routes` | Refresh the catalog visibility of the lead / worker routes | `{"force": true}` skips the 60-second cache; optional `lead` / `worker` blocks describe the panel's current (unsaved) configuration (validated like a save; a bad block is 400 `invalid_routes`) and come back as `lead?` / `worker?` with their `candidates`' catalog facts, `source` being `draft` or `saved`; with neither, the saved blocks are described |
| `POST` | `/backfill` | Backfill now | `{"force": true}` ignores the watermark (keys still de-duplicate). While a pass is running it returns `started: false`, `reason: "already-running"` |
| `POST` | `/stats/reset` | Clears events, the session index and the backfill watermark (the configuration is untouched) | Requires `{"confirm": true}`. The next backfill imports the logs afresh |

Request rules: `sec-fetch-site: cross-site` is always refused; a request that carries `Origin` must match the server
origin exactly. A write (POST) needs one of two shapes: an `Origin` matching the server, or an arrival through the
server's own loopback address (`Host` = `127.0.0.1:<port>`, `localhost` or `[::1]:<port>`) — the Desktop app renders the panel
from `dsh-app://app` and its Electron shell deletes `Origin` and `Sec-Fetch-Site` when it forwards requests, keeping
only the loopback `Host`. Writes also use `Content-Type: application/json` and stay within a 64 KB body. Without an `Origin`, `Host` must be
exactly the server origin: `localhost`, `127.0.0.1` and `[::1]` are not interchangeable aliases. GET does not require
`Origin`, which keeps curl and scripts simple.

```bash
# read: no Origin needed
curl -s "<gui-url>/api/dsh-session-relay/state"

# write: a loopback curl already satisfies the guard through Host; with Origin it must equal the GUI address
curl -s -X POST -H 'content-type: application/json' -H "Origin: <gui-url>" \
  -d '{"force": false}' "<gui-url>/api/dsh-session-relay/backfill"
```

### Error codes

An error returns `{"error": {"code": "...", "message": "...", "details": {}}}`.

| HTTP | `code` | Trigger |
| --- | --- | --- |
| 404 | `not_found` | Unknown route |
| 403 | `cross_site` | `sec-fetch-site: cross-site` |
| 403 | `origin_required` | A write with no `Origin` that did not arrive through the server's own loopback address (a foreign or missing `Host`) |
| 403 | `origin_unavailable` | The request carries `Origin` but the server origin cannot be determined |
| 403 | `origin_mismatch` | `Origin` differs from the server origin |
| 405 | `method_not_allowed` | The route does not support the method (the response carries an `Allow` header) |
| 403 | `non_loop_back` | A write request while the web server is bound to a non-loopback address |
| 415 | `unsupported_media_type` | `Content-Type` is not `application/json` |
| 413 | `payload_too_large` | The body exceeds 64 KB |
| 400 | `invalid_json` | The body is not valid JSON |
| 400 | `invalid_range` | `range` is not one of the four values |
| 400 | `invalid_config` | The configuration failed validation; `details` names the fields |
| 400 | `invalid_routes` | A `lead` / `worker` block sent to `/probe-routes` failed the save validation; `message` is that block's first error |
| 400 | `confirmation_required` | An endpoint that needs confirmation got no `confirm: true` |
| 409 | `config_edit_failed` | The config editor refused the write (for example because a higher layer overrides it) |
| 502 | `update_check_*` | The Check-for-updates call failed: `timeout` / `network` / `rate_limited` / `refused` / `no_release` / `bad_response` / `failed` / `unavailable`; `message` is short and path-free |
| 500 | `internal_error` | Anything else; the details are in the host log only |

Order of the checks: route (404) → same-origin guard (403) → method (405) → loopback check (403) → body
(415 / 413 / 400) → handler.

## Statistics

### Data files

All under `$DSH_HOME/session-relay/` (directory `0700`, files `0600`):

| File | Content |
| --- | --- |
| `events.jsonl` | The event ledger, append-only. Rotated to `events.1.jsonl` and `events.2.jsonl` at 8 MB (2 generations are kept); pruned by `stats.retentionDays` at load |
| `sessions.json` | The session index (first seen, last seen, active time, peak pressure, activity per day); written atomically after a 5-second debounce |
| `backfill.json` | The backfill watermark: `{mtimeMs, size, lastSeq}` and the skip reason of every session log, plus the latest 20,000 de-duplication keys |
| `config.json` | Exists in `file` mode only |

### Event kinds

| `kind` | Meaning |
| --- | --- |
| `relay_due` | A relay notice was injected (`origin: live` or `backfill`) |
| `bootstrap_grant` | **Live only**: the handoff, approval record and reviewer receipt bound completely by sha256, and full access was granted |
| `workspace_grant` | **Live only**: the matched rule's path was listed in the host authorization file and the session was switched to `danger-full-access`. One row per session (key `workspace_grant#<sessionId>`; a re-grant after a remount is de-duplicated by the same key); `meta.ruleId` is the rule it was granted by. A session already at full access is only marked and gets no row |
| `bootstrap_seen` | **Backfill only**: the log contains a bootstrap prompt. A log cannot prove that a grant happened, so this only says "seen" |
| `failover` | One route switch (`meta.resume`: `deferred`, the continuation waits for the failed turn to close / `immediate`, no `whenIdle()` on the host, queued at once) |
| `failover_resume` | **Live only**: the continuation after a switch — recorded once when the notice is handed to `followup()`, not when it is claimed (key `failover_resume#<notice id>`; `provider` / `model` is the route the session continues on: the failover's target, or for the sweep the pending selection `agent.model.current()` answers, falling back to the notice's `relay-meta` only when unreadable; `meta.trigger` is `idle` once the failed turn closed / `created` when the session was reopened / `mount` when the plugin reloaded; `meta.code` is the failure that caused the switch). Not counted in the failover KPIs |
| `route_switch` | **Live only**, never de-duplicated: the plugin changed the session's route outside a failure. `meta.source: auto` is the lead strategy's selection (`meta.trigger`: `first-step`; `route-off-chain` / `route-closed` / `route-unknown` for the move of a running session whose route left the chain / is known closed / cannot be read; rows written before 0.7.5 carry no `trigger` and read as first-step; `meta.reason` is `<strategy>:<selection reason>`; `meta.skipped` comma-lists the known-closed routes left out), `meta.source: tool` a `relay_route` call. An applied switch carries `from` (the previous provider) / `to` / `meta.fromModel` / `meta.fromEffort` / `meta.effort` and counts towards the `routeSwitches` KPI; a refused call carries only `provider` / `model` (the route asked for) and `meta.refused` (`locked` / `not-in-chain` / `effort` / `unregistered`) and does not count. A `relay_route` to the route the session is already on is no switch and records nothing; a call without an owning agent records nothing; nothing is recorded while the plugin is disabled, off the workspace or — with `excludeSubagents` — for a subagent; `from` is read when the row is written, so concurrent calls each record the change they really made |
| `reviewer_pick` | One successful `relay_reviewers pick` |
| `handoff_seen` | **Live only**: the bootstrap approval gate denied the auto-grant (`meta.gate=deny`, `meta.code`, the `meta.reasons` count). Not counted in the handoff KPIs |
| `decision_nudge` | **Live only**: one successful turn-end decision nudge on `agent/turn-stopping` (`key: decision_nudge#<sessionId>#<turn>`, `meta.turn` holds the turn number) |
| `compaction_blocked` | **Live only**, deduplicated by key: the no-compaction guard turned away a compaction DSH was actually about to make (`key: compaction_blocked#<sessionId>#<trigger>`, one row per session × trigger; `meta.trigger` is `pressure` / `context-overflow` / `model-switch` / `region`, `meta.method` the entry point blocked (`compactIfNeeded` / `compactPressure` / `compactRegion`), `meta.threshold` the backend line the block was measured against (absent for overflow and unknown capacity), `meta.measured` the `measure` value the verdict rested on (absent when unmeasured), `meta.unverified: true` on a fail-closed block that rested on no measurement (always on sink rows); it carries the pressure and the route at the first block). Requests below the backend's line pass through untouched and record nothing. Counted as `compactionBlocked` in the session row and `totals` |
| `compaction_guard` | **Live only**: a lifecycle event of the no-compaction guard itself. `meta.state` is `lost` (wrap gone; `meta.reason`: `inject-cleanup` child-fiber cleanup / `service-unset` service unregistered / `dispose` plugin dispose / `inject-reload` inject re-wrap failed / `service-replaced` instance replaced in its realm (host-plane single-slot check, or same-realm self-resolution after e.g. an in-place fiber restart) / `service-disposed` wrapped instance swept because its provider fiber is inactive/terminal (0/3/4)), `armed` (wrapped again; `meta.trigger`: `inject` / `internal/service` / `pre-step` / `request-error`), or `failed` (self-heal could not arm; `meta.reason` / `meta.error` that attempt's own cause — `meta.error` appears on `failed` rows only, and a realm failure is never overwritten by host-plane `engine-unavailable`). `meta.realm` (`preset` / `agent` / `host`) is present on `lost` / `armed` / `failed` (for `lost`, the realm of the lost engine) except `lost{dispose}` on a teardown spanning multiple realms, where it is omitted. Carries scalar diagnostics `meta.inject` / `meta.attempts` / `meta.level`. `lost` and `armed` are never deduplicated (keys include time and a monotonic sequence number); `failed` is deduplicated by `compaction_guard#failed#<sessionId or global>#<reason>` (at most one per session × reason). Carries `sessionId` / `cwd` / `workspaceId` / route only when a guard-matched agent context applies, never fabricating session ownership for global transitions. `lost` (engine-level, without a session) counts only into `totals.compactionGuardLost`; `failed` (with a session) counts into `compactionGuardFailed` on session rows and `totals` |
| `relay_due` (budget-capped) | When the firing line was `min(hard line, model message budget − reserve)`, carries `budgetTokens` / `relayLineTokens` and `meta.budgetCapped: true` (see [Never compact](#never-compact-the-no-compaction-guard)) |

### Definitions

- **Monitored session**: a session whose cwd matched a workspace rule and that has an activity record. Sessions that
  matched no rule are not counted.
- **Active time `activeMs`**: the activity observations of a session are put in time order and **the gaps of at most
  5 minutes between consecutive observations are summed**. Only a forward observation adds time, so a late backfill
  never counts the same time twice. `wallMs` is the wall-clock time from first seen to last seen.
- **Relay due**: the number of `relay_due` events, i.e. the notices actually injected (not the number of times the
  line was crossed). Live and backfill share one identity, `relay_due#<injected message id>` (logs without an id fall
  back to `relay_due#<sessionId>#<seq>`), so a forced backfill never doubles a live record. `failover` works the same way.
- **Route switches `routeSwitches`**: the number of applied `route_switch` events (first-step strategy selections plus `relay_route`
  switches), counted separately from failovers (`failover`); `totals.routeSwitches` and the session row's `routeSwitches` use the same
  definition, and refused calls do not count.
- **Compactions blocked `compactionBlocked`**: the number of `compaction_blocked` rows (at most one per session × trigger),
  the same definition in `totals` and the session row; an older `sessions.json` without the field starts at 0, and `totals` always
  come from the ledger rows.
- **Guard lost / not armed**: `totals.compactionGuardLost` is the number of `compaction_guard` rows with `meta.state` `lost` (`totals` only,
  including service unregister and plugin dispose; there is no per-session `compactionGuardLost` field); `compactionGuardFailed` counts
  `meta.state === 'failed'` (deduplicated per session × reason) on session rows and `totals`, defaulting to 0 when an older `sessions.json` lacks it.
- **Handoffs**: **from the handoff document scan alone**, placed in the range by approval time (by file modification
  time when there is no approval record). `bootstrap_*` events are not counted, which avoids double counting.
- **By reviewer**: `picks` come from `reviewer_pick` events; `handoffs` come from the `reviewer` field of the approval
  record of a handoff document.
- **Aggregate limits**: at most 90 days by day (zero-filled inside the range), 20 rows by workspace, 16 rows by
  reviewer, 200 session rows; the aggregate is cached for 5 seconds.
- The **soft line** produces no event and appears in no KPI.

### Handoff document scan

The scan roots are the directories of every path rule plus the project roots recently matched by project-marker rules
(at most 5 per rule). Only files named `HANDOFF_*.md` below `<root>/docs` are read; the walk is bounded (depth ≤ 4,
directories ≤ 500, entries ≤ 20,000, rows ≤ 500) and **never follows symbolic links**. The first 64 KB of a file
yield `relay_status:` (the last occurrence) and the old-session id; the sha256 covers at most 512 KB (marked as a
partial hash beyond that). When `<file name><approvalSuffix>` exists beside the file, the reviewer, verdict,
`handoff_sha256`, `relay_id` and approval time are parsed from it. Identical documents are merged by sha into one row;
at most 200 rows are kept; the result is cached for 60 seconds.

## Security and privacy

- **Same origin, loopback**: the HTTP API sits on the web server that ships with DSH. Cross-site and foreign-origin
  requests get a 403, and a POST needs a same-origin `Origin` or must arrive through the server's own loopback address
  (the Desktop shell deletes `Origin` when it forwards the panel's requests). When the web server is bound to a
  non-loopback address every write is refused — this version has no authentication of its own. Keep the DSH web
  server on a loopback address.
- **The read API has no authentication**: GET does not require `Origin`, so any process that can reach the port can
  read. Successful responses of `/state`, `/stats`, `/ledger` and `/handoffs` contain the absolute working-directory
  paths of sessions, session ids, provider / model names, and the relative path and sha256 of handoff documents
  (the panel displays them). Do not paste that output into public places.
- **Sanitised errors**: a message that would name the data directory, the sessions directory, `$DSH_HOME`, the home
  directory, the process working directory or a path workspace gets a placeholder instead; anything shaped like an
  absolute path becomes `<path>`. An error that is not the plugin's own turns into the generic 500 sentence, and the
  raw text goes to the host log only.
- **Where it writes**: the plugin writes under `$DSH_HOME/session-relay/` only (in `native` mode the configuration is
  written into the profile by the DSH config editor). It modifies no file inside a workspace; the handoff scan and the
  session-log reads are read-only and do not follow symbolic links.
- **Metadata only**: events hold the cwd, times, token counts, model names, handoff paths and shas. No conversation
  text is recorded; field names shaped like `apiKey`, `token`, `secret`, `password` or `credential` are dropped, and
  free-form values have a length limit. The plugin does not read credentials.
- **The grant has a bar**: only a bootstrap session delivered by the schedule whose handoff, approval record and
  reviewer receipt bind completely by sha256 is granted full access; with `reviewers.enforce` on, the reviewers named in
  the approval record and the receipt's terminal block must also be enabled chain candidates at the turn-1 / step-1 grant
  (recognition of an already-delivered session never re-checks the chain and granted permissions are not rolled back).
  Paths pass a lexical and a realpath containment
  check and may not be a symbolic link; all three files have a size cap and the read verifies that size / mtime did not
  change. **The gate denies the auto-grant, never the execution**: the session keeps its default preset and only gains a
  notice explaining why, while the ledger records `handoff_seen`.
- **A second way to full access that you enable on the host side**: list the absolute path of a trusted directory in
  `$DSH_HOME/session-relay/full-access.json` (mode `0600`, owned by the current user; a root-run Host still requires the
  same owner, and owner-only `0400`/`0700` are accepted too), and a non-subagent session matching that
  path rule is switched to `danger-full-access` when its next step starts — **without the gate above**. It is a standing
  authorisation you wrote down, not a judgement the plugin makes for you. At most one lift per session and mount; a
  remount can set the preset again, but the ledger dedupes by session key, so **each session gets one** `workspace_grant`
  row. Removing the path **only stops the grants still to come; nothing is rolled back**, and with `enabled` off this path
  stops too.
- **The trust boundary of this path is "who can change that file".** The plugin never writes it, and the HTTP
  configuration does not accept `fullAccess`, so a restricted session cannot arm a lift the way it can edit other
  configuration. The file lives under `$DSH_HOME` (normally outside every workspace), so the sandbox of a restricted
  session cannot reach it; if a session's cwd does contain the file (a session opened at `$HOME`, for example), the
  implementation refuses to lift that session. `project-id` rules are never authorized, because the `project.yaml` that
  matches them is writable from inside the workspace. An invalid file fails closed: no path is authorized, and the
  settings page shows the error code. `/state` and `/config` return only authorized paths a configured `path` rule can
  use, plus the file's total count; other (unconfigured) paths in the file are never echoed back.
- **The write API still has no authentication of its own.** A local process that can send a write request to the loopback
  port can still change other configuration, but it can no longer switch full access on over HTTP; only the host file can
  authorize it. With the web server bound to a non-loopback address every write is refused.
- **Network**: the plugin makes no network request by default. Its only network feature is **Check for updates** on
the Settings tab: pressing it asks `api.github.com` for this repository's latest release (no credentials, cookies or
session data; no automatic retry; the answer is cached for 10 minutes; GitHub's anonymous limit of 60 requests per
hour applies). Nothing is sent unless the button is pressed. The other case is "Probe", which calls the host's
`llm.listModels()` / `llm.listProviders()`; whether that reaches the network depends on the provider's adapter. The
plugin never makes a model inference call.
- **What it adds to a session**: at the hard line the plugin appends one notice to the current step; after a failover it
  queues one follow-up message for the next turn and opens that turn by itself once the failed turn has closed. With `enabled`
  off, or the plugin uninstalled, neither message is added.

## Known limitations and backlog

### Known limitations (current behaviour)

- "Probe" of a reviewer or a lead/worker route is catalog visibility only; quota, credentials and the reasoning tier are unverified.
- The gate binds the reviewer the **record and receipt name**: it decides whether a review earns the next session's grant; it cannot stop a session from first running a review on an off-chain model and redoing it — that call's cost is the dispatching session's.
- The lead chain and its per-route efforts live under Settings → Lead command chain (the defaults are the same A / B / C); `lead.strategy` defaults to `inherit`, so the plugin never changes the session model on its own.
- The soft line is only displayed in the state of `relay_status`.
- **The no-compaction guard exposes a configuration fact that compaction used to hide**: with the glm-5.4 adapter's
  `contextWindow: 512000` / `maxTokens: 65536`, input plus the reserved output must fit in 512k, so the message budget is
  446,464 — the default 450k hard line and 480k emergency line sit above it. If the provider rejects "prompt + max_tokens >
  window", the session would be refused at ~446k before `relay_due` is injected at 450k. The plugin therefore caps the
  relay line at the budget less a reserve (`relay_due` fires at `min(hard line, budget − 65,536)`, 380,928 here) so
  the request that carries the notice fits too; `relay_status.budget` /
  `/state.budget` report which lines exceed the budget. To keep the ledger's `thresholdTokens` equal to the line that
  actually fires, move them below the capped line 380,928 (soft 320k / hard 350k / emergency 370k; the earlier "380k / 400k / 430k" no longer holds) or lower that model's `maxTokens` to 32768 (budget 479k, capped line 413,696); the reserve does not cover a single step adding more than ~65k tokens — use a larger-window route or run `/compact` manually and hand off. A manual `/compact` remains the escape hatch.
- The no-compaction guard reuses the plugin's existing "subagent" test (`isSubagentHeader`: `parentSession` or
  `origin: 'subagent'`), which also covers `side` / `rewind` sessions and historical forks that keep `parentSession`:
  with `excludeSubagents: true` (the default) those sessions are not blocked and are still compacted by DSH; turn
  `excludeSubagents` off to include them.
- With two copies of the plugin mounted on the same engine (not the normal setup), the one mounted **last** removes
  the wrap on the engine when it is unloaded first, silently disarming the still-running earlier mount (the earlier
  mount unloading first is harmless — its restore was consumed by the later mount); a single mount is unaffected.
- The failover applies to verified bootstrap sessions only; with several models under one provider it locates the actual failing model and falls back only when that is unknowable (recorded in the ledger). After a switch the next turn opens by itself and spends the new route's quota; a turn the user stopped is not resumed.
- **`worker.enabled` defaults to on**: after upgrading, `relay_due` gains a division-of-labour line; change the candidates or turn the role off when `智谱-glm-a` / `智谱-glm-b` are absent.
- Full access only honours **exact paths** in the host authorization file and only for `path` rules; the file must be
  maintained by the user, and the plugin offers no way to create or edit it. It bypasses the approval gate; see
  [Security and privacy](#security-and-privacy).
- **A weak 0.2.x approval no longer auto-grants**: an old approval without `review_file` / `review_sha256` is refused
  with `approval-review-unbound`. Re-run the review and write a bound approval, or let the user grant access by hand;
  the plugin never relaxes the check to accept old data.
- "Handoffs" depends on `HANDOFF_*.md` files that follow the naming convention (and their approval records) in the
  workspace; without them it is 0.
- The backfill can only recover what the logs hold: when an old log carries no notice injected by the plugin, there
  is no historical "relay due".
- Live activity is not recorded while `enabled` is off (a backfill still recovers what the logs hold).
- `policy.*` is set by hand or through HTTP; `POST /stats/reset` has no button in the panel.
- The injected relay notice and decision-gate prompts are fixed Chinese templates; with `decision.enforce` enabled, any turn that does not end with the exact completion line `已完成，无需决策` (including a turn that asked earlier but ended with plain prose) gets at most one turn-end nudge attempt (skipped when the scan is indeterminate or `steer` fails, so the confirmation is not guaranteed). The mechanism cannot block `turn/end`.
- Development and testing were done on macOS with Node 22; Windows and Linux are untested.
- **The UI has not been inspected in a real browser**: the development environment has no browser automation. Stub
  tests cover the sidebar and panel slot registration, the element tree of the four tabs, the locale key parity and the
  token-only styles, but the actual look of the icon, the light/dark themes and the narrow layout still needs a human
  check, and this documentation has no screenshots yet.

### Backlog (not implemented yet)

- A real probe of quota and credentials (it needs a real call).
- The `round-robin` reviewer strategy.
- Authentication and an explicit opt-in for non-loopback deployments.
- The `round-robin` reviewer strategy (the lead chain already has `round-robin`).
- A configurable review rubric (the semantic review stays with an external reviewer subagent); the read-only pre-flight
  tool `relay_handoff_check` shipped in 0.5.0.
- Presentation and filtering of `handoff_seen`; screenshots and further polish of the light/dark themes.

Not planned (non-goals): replacing the project script `session_relay.py`, creating review subagents automatically,
a file-system browser, multi-user / remote authentication, self-update.

## Upgrading from 0.5.0

- **New `lead` / `worker` config sections**: both have built-in defaults and need no migration; `lead.strategy`
  defaults to `inherit`, so the main model behaves exactly as in 0.5.0.
- **`worker.enabled` defaults to on**: after upgrading, `relay_due` for a matched workspace gains a
  "division of labour (lead command chain)" line telling the lead to call `relay_worker(action=pick)` before creating
  the implementation subagent. Without the default `智谱-glm-a` / `智谱-glm-b`, change the candidates under
  Settings → Worker model or turn the role off.
- **The provider / model pattern is now Unicode**: CJK provider ids such as `智谱-glm-a` can be saved; existing ASCII
  values are unaffected.
- **New read-only tools `relay_lead` / `relay_worker`** and two new Settings cards (Lead command chain / Worker
  model); the tool count is now 7.
- Upgrading from 0.4.5 or earlier also brings the 0.5.0 `relay_handoff_check`; a restart of DSH is still required.
- **More precise failover**: with several models under one provider the plugin no longer reselects the model that just
  failed, and records `meta.fromModel` / `meta.exactRoute` in the ledger.

## Upgrading from 0.4.0

- **Terminal-state fix; earlier asks no longer grant immunity**: 0.4.0 skipped the turn-end nudge whenever `ask_user_question` had been called anywhere in the turn. 0.4.1 instead reads the newest `assistant/message` of the turn: only the whole normalized text exactly `已完成，无需决策` is exempt (all whitespace and trailing `。．.!！` ignored); burying that line in a longer summary does not count.
- **You may see one extra nudge**: a turn that asked earlier, then did more work and ended with plain prose now gets one `decision_nudge` (the 0.4.0 incident shape). That is the intended fix; a one-line exact completion reply is exempt. The mechanism is still best-effort — at most one `agent.steer` per turn, unable to block `turn/end`, and the model may not comply.
- **relay_due closing step**: after a handoff, step 5 now requires calling `ask_user_question` with 2–4 options if the user still needs to decide the next step (start a new session now / review the handoff first / pause); only a user's explicit stop allows a plain read-only closing report of `RELAY-APPROVED`.
- **No configuration migration**: the `decision.enabled` / `decision.enforce` keys, defaults and scope are unchanged; the `decision_nudge` ledger semantics are unchanged.

## Upgrading from 0.3.2

- **Decision gate enabled by default (`decision: { enabled: true, enforce: true }`)**: after upgrading, sessions matching a configured workspace rule receive the `[DSH-RELAY-DECISION]` rule on the first step of each turn and at most one turn-end nudge attempt (0.4.0's condition was "no `ask_user_question` in this turn"; 0.4.1 switches to the terminal-state check — see [Upgrading from 0.4.0](#upgrading-from-040); plain Q&A turns also get at most one attempt, not a guaranteed confirmation). Disable "Turn-end decision nudge" (`decision.enforce`) under Settings → Advanced to keep rule injection only, or disable "Workspace decision gate" (`decision.enabled`) to turn both off.
- **New event kind `decision_nudge`**: produced only when a turn-end nudge succeeds. Should you roll back to 0.3.2, that version drops such rows from the ledger as an unknown kind without affecting other data.

## Upgrading from 0.3.1

- **New host authorization file `full-access.json`**: absent by default (= no authorization), so the behaviour after
  upgrading is exactly that of 0.3.1. To use it, create `~/.dsh/session-relay/full-access.json` (or
  `$DSH_HOME/session-relay/full-access.json`) with `{"version":1,"paths":["/absolute/trusted/path"]}` and `chmod 600`;
  the settings page only displays the state and the instructions. See
  ["Full access" (host authorization file)](#full-access-host-authorization-file) and
  [Security and privacy](#security-and-privacy).
- **`workspaces[].fullAccess` is not a configuration field**: `POST /config` drops a leftover field as unknown with a
  warning; a profile patch keeps it through the real schemastery but the mounted plugin removes it in `sanitizeConfig`.
  Neither produces authorization. Only the file above does.
- **New event kind `workspace_grant`**: produced only by a lift from the host authorization file. Should you ever roll back
  to 0.3.1, that version drops such rows from the ledger as an unknown kind; the access a session was already granted does
  not depend on the plugin version.

## Upgrading from 0.3.0

- **The default workspace rule is gone**: 0.3.0 and earlier shipped one project-marker example rule (its internal
  project id has been removed from the repository); from 0.3.1 on, `workspaces` defaults to empty. After upgrading,
  add a path-prefix or project-marker rule under Settings → Workspace rules and save if you relied on the default.
  Configurations that already saved explicit rules are unaffected.
- **New "Check for updates"**: a read-only button at the bottom of the Settings tab; see [Security and privacy](#security-and-privacy).

## Upgrading from before 0.4.2 (the package name gains a scope)

0.4.2 renames the npm package from `dsh-session-relay` to `@joypatmos/dsh-session-relay`, because the bare name belongs
to another plugin on npm. The repository URL, the HTTP prefix `/api/dsh-session-relay`, the data directory
`$DSH_HOME/session-relay/` and the plugin row id `session-relay` stay the same, and the `name` reported by `/version`
is still `dsh-session-relay`; only the package name changes.

**Before you start**: do not restart DSH or trigger a recomposition of the profile until the migration is complete.
Right now the old name resolves through the profile's `node_modules` while the scoped name does not
(`MODULE_NOT_FOUND`), and an override row whose name does not match is skipped as a whole.

1. Back up the profile's `cordis.patch.yml`, `package.json` and `pnpm-lock.yaml` (copies with a timestamp).
2. Remove the old package: `plugin_manager remove_bundle dsh-session-relay`. This does **not** delete an existing
   `- id: session-relay` / `name: dsh-session-relay` / `config: …` override row in the profile's `cordis.patch.yml`;
   that row usually stays where it is.
3. [Install](#install) the new package (options A/B from this checkout, option C from npm).
4. **Edit that override row explicitly**: keep `id: session-relay`, change `name:` to the double-quoted
   `"@joypatmos/dsh-session-relay"`, and leave `config` as it is. DSH asserts the name of an override row; when it differs
   from the row the bundle inserts, it logs a name mismatch and skips the row, so hand-written thresholds, workspace
   rules and reviewers would not apply. If the row really is gone, restore the whole `config` from the step 1 backup.
5. Make sure the profile's bundle list and dependencies hold `@joypatmos/dsh-session-relay` and no `dsh-session-relay`.
6. Restart DSH and check: exactly one `session-relay` row; `/version` reports `0.4.4`; `/config` returns the same
   thresholds, workspace rules and reviewers as before the migration.
7. The statistics under `$DSH_HOME/session-relay/` are not affected.

**Rollback**: after putting the backed-up patch / manifest / lock files back, you **must reinstall the dependencies**
so the old `node_modules` link is rebuilt — restoring the files alone is not enough; then restart DSH.

## Migrating from 0.1.0

0.1.0 was the previous plugin, maintained inside the project repository and installed through a profile `link:`.
0.2.0 is a standalone package with the same package name and plugin row id (`dsh-session-relay` / `session-relay`);
its defaults equal the old production configuration and the behaviour is unchanged.

1. Remove the old bundle (`plugin_manager remove_bundle`), then [install](#install) the new package.
2. Make sure the profile holds exactly one `dsh-session-relay`, then restart DSH.
3. Thresholds written by hand in the profile row (`thresholdTokens` and so on) still take effect; check the remaining
   settings in the panel. Old fields that the new configuration model does not have are ignored with a warning.

See [CHANGELOG](CHANGELOG.md) for the detailed changes.

## Development

```bash
npm run check   # syntax check + every test + packaging checks (what CI runs)
npm test        # tests only: node --test test/*.test.mjs
```

The tests run on `node:test` with fictional data only: temporary DSH homes, fake cordis contexts and multi-frame logs
generated at test time with `zstdCompressSync`; no real `$DSH_HOME` is touched. `native-schema.test.mjs` validates the
schema against the real `@deepseek-ai/schemastery` when it resolves and skips otherwise.

| File | Coverage |
| --- | --- |
| `test/config.test.mjs` | Defaults, per-field and cross-field validation, merging, the write and refusal paths of both persistence modes |
| `test/workspaces.test.mjs` | Path boundaries, project markers at any depth, subagent exclusion, cache invalidation |
| `test/full-access.test.mjs` | The host authorization file: format, path normalisation, mode / owner / symlink / size / count bounds, fail closed on invalid input |
| `test/guard.test.mjs` | Below and above the lines, injected once, the disabled short-circuit, urgent wording, no event from the soft line, and the host-file lift: once only, never rolled back, subagents and a cwd containing the file protected |
| `test/decision.test.mjs` | Per-turn decision rule injection & deduplication, mid-turn mount, cross-remount surface idempotency, independent `source.kind` not suppressing `relay_due`, turn-end terminal nudge (earlier ask no longer exempts / exact completion line exempts / completion line buried in prose does not / at most one attempt / no-assistant turn, 20,000 cap, holes and scan errors skip with a warning / 5,000-entry map cap), config & `relay_status` / native schema |
| `test/bootstrap.test.mjs` | Bound grant and its event, multi-round review, tampered / forged sha / mismatching / missing / oversized approval, receipt negatives, the legacy weak approval refusal, the reviewer chain (an off-chain K3.2 approval denied / on-chain granted in both bare and `provider/model` spellings / `enforce: false` grants without the chain sentence in the notice / disabling the reviewer after grant and remounting keeps `bootstrapSession` and failover while new turn-1 deliveries are refused), path escapes and symlinks for handoff / receipt / approval, the archive fallback, a denial not suppressing `relay_due` |
| `test/handoff-gate.test.mjs` | Final-block parsing (multi-round / last block wins / no fence / `reviewer:` line), complete-sha validation, unbound, several field-level reasons, the reviewer-chain check of `checkApproval` / `evaluateBootstrap` (bare record with off-chain/disabled receipt reviewer refused, enabled account allowed, custom id ↔ `provider/model`, slash-bearing bare model names, case-insensitivity, 120-char echo truncation) and the receipt reviewer agreement |
| `test/failover.test.mjs` | A → B → C, the switch limit, no switch on a non-route failure, the `relay_route` whitelist; the automatic continuation through `whenIdle()`, no resume after a user stop, the `agent/created` and mount sweeps that unstick a parked session, Unicode `relay-meta` |
| `test/stats.test.mjs` | Append / rotate / prune, aggregates and ranges, `activeMs`, live + forced backfill counted once |
| `test/zstd-frames.test.mjs` | Single frame / multi-frame / truncated tail / fake magic |
| `test/backfill.test.mjs` | Multi-frame log parsing, the watermark, repeated backfills, `bootstrap_seen`, a read-only sample of the real store (skipped when absent) |
| `test/handoffs.test.mjs` | Ledger scan, approval parsing, sha de-duplication, scan bounds |
| `test/reviewers.test.mjs` | Both strategies, the catalog cache, the `catalogAvailable` / `probed` semantics, `checkReviewerChain` / `parseReviewerName` (disabled / off-chain / bare name / exact custom-`id` branch / slash-bearing bare model names / case-insensitivity / `enabledChainLabel` / no chain), the `enforce` flag |
| `test/lead.test.mjs` | The four lead strategies, worker selection, both read-only tools, the `relay_due` division-of-labour line, one attempt per session (no retry), the round-robin cursor, config-driven failover |
| `test/api.test.mjs` | Status codes of every route, the same-origin guard, body rules, error sanitising, and the read-only `fullAccess` boundary (HTTP drops it, `/state` reports the host file) |
| `test/host-wiring.test.mjs` | Route registration and removal, config editor wiring, assembly in both persistence modes |
| `test/native-schema.test.mjs` | Defaults, volatile fields and bounds of the schema against the real schemastery |
| `test/client.test.mjs` | The client under stubs: slot registration, the four tabs, the draft kept on a failed save, export escaping, locale key parity, the read-only "Full access" state and how `workspace_grant` is shown |
| `test/helpers.mjs`, `test/fixtures/` | Shared fake contexts, temporary directories, session-log and handoff samples |

`node scripts/sample-backfill.mjs --limit 20` takes a read-only sample of the real session logs and prints what the
backfill would make of them. It writes nothing, and its output names no path, user name or session id.

### Layout

| Path | Role |
| --- | --- |
| `index.js` | Host entry: configuration, guard, bootstrap grant, lead selection, failover, the seven tools, HTTP routes |
| `client.js` | Client entry: sidebar entry, main panel, copy and styles |
| `src/config.js` | Defaults, semantic validation, schema, file fallback |
| `src/workspaces.js` | Workspace matching and cache |
| `src/protocol.js` | Markers, decoding and builders of the injected messages (the route chain is driven by the configuration) |
| `src/handoff-gate.js` | Bootstrap approval gate: threefold path checks, bounded reads, receipt binding, the reviewer-chain check (`reviewers.enforce`) |
| `src/stats.js` | Event ledger, session index, aggregates |
| `src/backfill.js` | Session-log listing and parsing |
| `src/zstd-frames.js` | Multi-frame zstd decoding |
| `src/handoffs.js` | Handoff document scan |
| `src/reviewers.js` | Reviewer candidates, catalog visibility, selection strategy, the `checkReviewerChain` binding |
| `src/lead.js` | Lead strategies (inherit / lock / availability / round-robin), the candidate directory and worker account selection |
| `src/http.js` | Same-origin guard, route table, shared JSON and error handling |
| `locale/{zh,en}.json` | Title and description shown in Plugin Manager |
| `docs/DETAIL.md` | Plugin detail page |
| `scripts/` | `check.mjs` (the check entry point), `sample-backfill.mjs` (read-only sample) |
| `test/` | Tests and samples |

## License

[MIT](LICENSE) © 2026 joypatmos

Third-party acknowledgements are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); how to report a security issue is in [SECURITY.md](SECURITY.md).
