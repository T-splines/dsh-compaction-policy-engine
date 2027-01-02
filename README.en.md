# dsh-compaction-policy-engine

**English** | [简体中文](https://github.com/T-splines/dsh-compaction-policy-engine/blob/main/README.md)

**Per-model context compaction policy for DeepSeek Harness — three-layer thresholds, live reload and summarization-model selection, on top of the official compaction engine.**

The official `@deepseek-ai/dsh-compaction-basic` already supports a threshold, a
summarization model, and exact per-`(provider, model)` overrides through `modelPolicies`.
This plugin subclasses that engine and adds the layer above it:

- **provider-level layers** — one rule for every model behind a provider, instead of
  enumerating each model id;
- **field-by-field inheritance** — a model can override `threshold` while inheriting
  `retain`, `maxTokens` and the summarizer from its provider or the global layer;
- **ratio or absolute-token units**, converted against the route's declared window;
- **live reload plus a settings panel and session badge**;
- **a summarization fallback chain** and a context-policy prompt.

Region selection, tool-pairing balance, summary framing and the durable compaction
transaction remain the official implementation. If you only need a few exact
`(provider, model)` overrides, the official `modelPolicies` already covers you; this plugin
is for layered policy across many routes.

- [Why this exists](#why-this-exists)
- [What makes it different](#what-makes-it-different)
- [Install and mount](#install-and-mount)
- [Configuration](#configuration)
- [How policy is resolved](#how-policy-is-resolved)
- [Settings panel](#settings-panel)
- [Behavior guarantees](#behavior-guarantees)
- [Tests](#tests)
- [Compatibility and migration](#compatibility-and-migration)

## Why this exists

The official engine's `modelPolicies` are exact `(provider, model)` pairs. When one gateway
exposes many model ids, or when several routes share the same policy, enumerating every pair
is brittle: a newly added model silently falls back to the global threshold until someone
adds it. This plugin lets one provider-level row cover every model behind that provider, and
resolves `models[] → providers{} → default` field by field.

```
models[]  →  providers{}  →  default
```

A model can override `threshold` while still inheriting `retain`, `maxTokens`,
`headroomTokens` and the summarization route from the provider or global layer.

## What makes it different

- **Three-layer policy, per-field.** `models[]` → `providers{}` → `default`. Changing one
  field does not require copying the whole layer, and one provider row covers every model
  behind that provider.
- **Ratio or absolute tokens.** `threshold` / `retain` are ratios of the route's declared
  window; `thresholdTokens` / `retainTokens` are absolute budgets. The plugin converts
  exactly back into the parent engine's ratio (`(tokens + 0.5) / window`) and **refuses to
  guess** when a route declares no window, naming the route in the error.
- **Live reload (configuration, not code).** The engine reads the companion row's
  (`compaction-control-settings`) live config: the host resolves that row's `config:` into
  volatile cells, a panel save updates the cells in place, and a **policy edit** applies to
  the next compaction without a restart — no file, no path to derive. Polling
  `settings.yaml` and the patch file is only the fallback for a profile without the
  companion row. This covers configuration only: **upgrading the plugin
  itself always requires a restart**, because loaded modules are never replaced
  (see [Live reload scope](#live-reload-scope)).
  The panel writes the same document. The engine mount row's own `config:` is read at load
  (see [Install and mount](#install-and-mount)).
- **Partial settings document.** The `compaction-control:` section in `settings.yaml` is
  merged **per field** with the mount config (maps recurse, arrays replace wholesale), so a
  panel save cannot silently erase a `models[]` layer written in the profile.
- **Settings panel.** Edit the global layer or a provider layer, switch units without
  leaving both keys behind, see warnings for an un-compactable gap, and see the session
  badge's current trigger point and the route that actually wrote the last summary.
- **Summarization fallback chain.** `summarizationFallback` lists routes to try when the
  primary summarizer fails, so one broken summarizer route does not disable compaction.
- **Context-policy prompt.** The companion registers a prompt section telling the model that
  context management is automatic and that it cannot measure its own usage — preventing the
  "I think my context is nearly full" refusal loop observed in long sessions.
- **Manual `/compact` is durable.** A client disconnect or reconnect does not kill a 20–40 s
  compaction transaction; the command reports the real reason when it cannot start.
- **Full DSH `0.4.0` compaction engine support.** Native `<recent-messages>` quote mode
  (`retainTail: false`, with `quoteRatio` / `quoteTokens` / `quoteBeforeSummary` /
  `includeFailedToolCalls`) alongside classic verbatim tail retention (`retainTail: true`);
  first-class `summarizationModel: auxiliary` routing to DSH's official auxiliary model;
  and a collapsible Advanced (DSH 0.4.0) drawer exposing `minSummaryTokens`,
  `maxSummaryOmissions`, `maxPressureFailures`, and `summaryToolResultLimits`.
- **Tested.** 262 `node --test` cases across 16 files, including real-bundle client
  evaluation, DSH 0.4.0 quote mode & auxiliary routing, policy resolution, unit conversion,
  patch-file parsing, and manual-compaction retention.

## Install and mount

Requirements: DSH `0.4.0` (`>=0.4.0-0 <0.4.1-0`), Node.js 20+.

### From npm

```bash
dsh plugin --profile web add @magic6/dsh-compaction-policy-engine
```

> ⚠️ **Restart DSH after installing or upgrading.**
>
> `dsh plugin add` only writes the package to disk; a running process does not reload modules
> (`dsh-app-boot`: *"Package contents and loaded modules are not reloaded."*). Until you
> restart, the settings panel already reports the new version while the old code is still
> executing — **the version string does not prove the plugin is live**. Upgrading from
> `< 0.5.10` is the worst case: that bundle shipped its engine `disabled: true`, so without a
> restart there is no compaction at all and the trigger stays at the official 80% default.
>
> Verify after restarting: with `DSH_COMPACT_DEBUG=1` the log should show `[compact-debug]`
> lines, and a successful compaction logs `[compaction] FIRED`.

The npm package includes `examples/standard-with-policy` for reference; the preset override
rules below still apply. The `$PWD` commands in the web section assume a source checkout.

### From source

```bash
git clone https://github.com/T-splines/dsh-compaction-policy-engine.git
cd dsh-compaction-policy-engine
dsh plugin --profile web add "$PWD"
```

The package is a bundle. It mounts:

- an **engine row** (`compaction-control`), **disabled by default**, and
- an **always-enabled companion row** (`compaction-control-settings`) that serves the
  settings card and the context-policy prompt. It deliberately does **not** claim
  `ctx.compaction`.

### Choose the realm first

`ctx.compaction` is a **per-realm single-slot seam**, and `/compact` (`command-compact`) resolves
it inside the agent's realm. dsh-web-app's four built-in presets (`cordis`, `minimal`, `ptc`,
`standard`) each run the stock `compaction-basic` inside an isolated `compaction` group and
disable the host plane's `command-compact` and `tool-result-pruner`. With the engine on the host
plane only, a preset session got the policy for *automatic* compaction (the `agent/pre-step`
event bubbles past the isolation) while `/compact` ran the stock engine at 0.16 / 65536 with no
fallback chain, and tool-result pruning was skipped.

| profile | where the agent's engine lives | how to mount |
|:--|:--|:--|
| `headless` | the host plane (no agent preset) | nothing; the bundle takes over |
| `web` / `desktop` | the **preset realm** | nothing; the bundle's `compaction-control-presets` row takes every preset over at each start (below) |

#### Headless (host plane)

The bundle already inserts `compaction-control` (disabled). Override that row; do **not**
`insert` a second one:

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml
- id: compaction-basic
  disabled: true

- id: compaction-control
  disabled: false
  config:
    default:
      threshold: 0.8
      retain: 0.16
```

The loader key is **`disabled`**, not `disable`; the typo is silently dropped by the static
config and looks like "I disabled it, but it is still enabled".

#### Web / desktop (preset realm): taken over at start

The bundle's `compaction-control-presets` row (`lib/presets.js`) waits for the host tree to
settle, walks every `@deepseek-ai/dsh-agent-preset` row in the loader, finds the group with
`isolate.compaction: true`, and replaces the row named `@deepseek-ai/dsh-compaction-basic` with
`compaction-control` (this package's `./engine`, told its preset through `config.preset`). The
rewrite goes through the loader entry's own `update()`, so `AgentPreset` re-registers the
preset with a normal lifecycle and the registry, the mounted tree and the config editor agree
on one definition.

- **Nothing persisted, no snapshot.** Every start derives from the *installed* presets, so a dsh
  upgrade that changes them is picked up next time. One log line per preset:
  `presets: preset-standard taken-over (compaction-basic → compaction-control)`.
- **A composition re-sync cannot undo it.** Every settings save makes the include row re-apply
  bundles + patch file, which used to hand every preset its stock options again (measured
  2026-12-01: dismissing the welcome notice put all four presets back on the stock engine, and
  the next `/compact` in a new standard session ran it). The row hooks the loader's
  `loader/patch-context` waterfall and re-makes the swap before the preset row restarts; if the
  host-plane engine ever meets a preset realm on the stock engine anyway, it re-runs the
  takeover and warns.
- **One engine acts per step.** The host-plane copy still hears the preset's `agent/pre-step`
  (events bubble past isolation); it stands down when the agent's realm already runs a policy
  engine, so nothing is measured twice and the overflow retry budget is not doubled.
- **Visible.** The settings card and the badge popover carry a "Preset takeover: standard,
  minimal, …" line ("no agent presets" on headless), and every `/compact` logs
  `manual request … preset=standard`, naming the engine that took it.
- **Opt out** with `- id: compaction-control-presets / disabled: true` in the profile patch.
- Your own presets are covered too, as long as their compaction group isolates `compaction`
  and runs the stock engine; a `config` on the stock row is not carried over (the policy
  document governs) and is named in the log. To take a preset over by hand, or with another
  engine, override its declaration — [`examples/standard-with-policy`](examples/standard-with-policy/cordis.patch.yml)
  shows that form; the takeover row skips a preset that already runs `compaction-control`.

Two silent failure modes are easy to create:

- engine on the host plane **and** the stock `compaction-basic` still enabled in the preset
  → two engines, lower threshold wins;
- stock engine disabled **without** mounting a replacement → the seam is unclaimed and the
  session silently stops compacting until the provider rejects it.

Disable the old engine and enable the new one in the **same composition**, reviewed together.

### Live reload scope

The settings panel writes the `compaction-control-settings` row's `config:` (the profile's
`cordis.patch.yml`). The engine injects the `compactionControlPolicy` service the companion
row provides and reads the very config the host resolved (volatile cells, updated in place on
a panel save), so panel edits apply to the next compaction without a restart. Without the
companion row, the engine polls `settings.yaml` and the patch file every second as a
fallback. The settings card and the session badge both show the **policy the engine reports
applying** (value and source) and say so when it disagrees with the saved document or never
arrives. The **engine mount row** (`compaction-control`) is
read at plugin load; editing its `config:` requires a restart.

**Where those files are looked up**: the engine resolves the DSH home in the host's own
order — the home the running host reports (`profileContext.home`, provided before any
profile row mounts), then a non-blank `$DSH_HOME` (`~` expanded), then `os.homedir()/.dsh`,
matching `@deepseek-ai/dsh-home-paths`; it never reads `HOME`. Before 0.5.15 the Windows
desktop host had neither variable set (Windows has no `HOME`, and the desktop app does not
export `DSH_HOME`), so the path collapsed to a relative `.dsh/…`, the policy file was never
read, and the engine silently ran on its built-in 0.8 baseline while the settings card —
fed by the loader — still showed 42%. When no candidate file exists at all, the engine now
prints one `[compaction] WARNING … no profile patch layer found (tried …)`.

### Threshold semantics

The official engine's trigger is

```
floor(min(W × threshold, W − O − headroomTokens))
```

where `W` is the route's declared window, `O` the output reservation, and `headroomTokens`
defaults to 65,536. `measured` **includes the fixed system prompt and tool catalogue**. On a
deployment with a large tool set, a threshold of 0.5 can mean "compact after roughly 23K
tokens of conversation", not "compact when the conversation is half full".

The plugin's `threshold` / `retain` map to the official `thresholdRatio` / `retainRatio`;
`headroomTokens` and `maxTokens` are per-layer fields. The default is 0.8, the official
engine's default, so the plugin never triggers earlier than the stock engine unless a
headroom cap does. The session badge shows `window × threshold` as a quick preview; because
`W − O − headroomTokens` can be lower, treat that number as an **upper bound** on when
compaction fires.

## Configuration

The policy lives in the `compaction-control-settings` row's `config:` (what the panel
edits); an older profile's `$DSH_HOME/settings.yaml` `compaction-control:` section is still
read, in this format.

```yaml
compaction-control:
  # global layer
  default:
    threshold: 0.42           # factory patch default 0.42 (DSH 0.4.0 baseline: 0.9)
    retainTail: false         # false = DSH 0.4.0 <recent-messages> quote mode; true = classic verbatim tail
    quoteRatio: 0.16          # quote mode: fraction of window for recent-message quotes
    quoteTokens: 32768        # quote mode: absolute token cap for recent-message quotes
    summarizationModel: auto  # auto = current route | auxiliary = official auxiliary model | "provider/model"
    summarizationFallback: [] # ordered "provider/model" routes to try after the primary
    headroomTokens: 32768     # keep this much free below the threshold (DSH 0.4.0 default)
    maxTokens: 65536          # summary length cap (DSH 0.4.0 default)
    minSummaryTokens: 16384   # minimum summary budget (must be <= maxTokens)
    maxSummaryOmissions: 3    # retries for omitted summary sections
    maxPressureFailures: 3    # extra attempts when pressure remains (legacy alias: compactionRetries)
    maxOverflowRetries: 1

  # per-provider override (provider names come from the llm config)
  providers:
    some-provider:
      threshold: 0.5

  # exact (provider, model) override; highest priority
  models:
    - provider: local
      model: model-262k
      threshold: 0.9

  # false = disable automatic compaction (manual /compact still works)
  auto: true
```

### Two retention modes (DSH 0.4.0)

- **Recent-messages quote mode (`retainTail: false`, default in 0.6.0)**: follows DSH 0.4.0's new engine by attaching `<recent-messages>` excerpts to the summary, controlled by `quoteRatio` (`0.16`), `quoteTokens` (`32768`), `quoteBeforeSummary`, and `includeFailedToolCalls`.
- **Classic verbatim tail mode (`retainTail: true`)**: keeps verbatim tail messages controlled by `retain` / `retainTokens`. Legacy configs that set `retain` or `retainTokens` without an explicit `retainTail` automatically infer `retainTail: true`.

### Two units per budget field

Each budget field has a ratio form and an absolute-token form. Use **one form per layer**:

| ratio (of the window) | absolute tokens | meaning |
|:--|:--|:--|
| `threshold` | `thresholdTokens` | compact when reached |
| `retain` | `retainTokens` | keep this much recent content (classic tail mode) |

If both forms appear in the same layer, the token form wins and a `[compaction] WARNING`
names the shadowed key. The whole section is not rejected, because the panel naturally
stores a token value next to a ratio baseline and silently ignoring it would be worse.

### Other policy fields

Every field below is valid in `default`, a `providers{}` layer, or a `models[]` layer:

| field | default | meaning |
|:--|:--|:--|
| `summarizationModel` | `auto` | `auto` reuses the session's routed model; `auxiliary` uses DSH 0.4.0's official auxiliary model; or an explicit `provider/model` |
| `summarizationFallback` | `[]` | ordered `provider/model` routes tried when the primary summarizer fails |
| `headroomTokens` | `32768` (0.4.0 default) | tokens kept free below the threshold so the summary has room to be smaller |
| `maxTokens` | `65536` (0.4.0 default) | cap on the generated summary length |
| `minSummaryTokens` | `16384` | minimum summary token budget (must be `<= maxTokens`) |
| `maxSummaryOmissions` | `3` | retry budget for omitted summary sections |
| `maxPressureFailures` | `3` | extra summarization attempts when pressure remains (legacy alias `compactionRetries`) |
| `maxOverflowRetries` | `1` | retries after a confirmed context-window overflow; `0` disables recovery |
| `summaryToolResultLimits` | official default | truncation limits for tool results fed to summarization (`headChars + 39 + tailChars <= thresholdChars`) |

`auto` is a root-level switch, not a layer field: `false` disables automatic compaction while
manual `/compact` still works.

**The gap must be large enough.** The summary is a structured summary with a practical lower
bound (about 3.2K tokens). When `threshold − retain < 8192`, the summary cannot be smaller
than the content it replaces and the parent engine rejects it. The panel shows this as
"compactable space" with a warning; small windows may make a small gap unavoidable, so it is
a warning, not a load failure.

## How policy is resolved

- `models[]` → `providers{}` → `default`, **per field**, resolved by
  `(provider, model, window)` and cached. A session that switches models picks up the new
  policy on the next threshold check.
- The engine reads the route **at the time of the check**, not at session start.
- A route that declares no context window cannot honor an absolute token budget: the field
  is deferred and the error names the route when the policy is actually needed.
- Configuration errors (out-of-range ratio, `retain >= threshold`, unknown field, duplicate
  `models[]` target, malformed `summarizationModel`) fail at plugin load with a message
  pointing at the field.

## Settings panel

Models page footer → **Compaction policy** card:

- choose the layer: global default or a provider route;
- switch between **Recent-messages quote mode** and **Classic verbatim tail mode**, showing `quoteRatio` / `quoteTokens` or `retain` / `retainTokens` accordingly;
- pick `auto` (current route), `auxiliary` (DSH 0.4.0 official auxiliary model), or an explicit `provider/model` for summarization;
- expand the collapsible **Advanced (DSH 0.4.0)** drawer to tune `minSummaryTokens`, `maxSummaryOmissions`, `maxPressureFailures`, `quoteBeforeSummary`, and `includeFailedToolCalls`;
- edit each budget field; the number's shape is the unit (`0.2` ratio, `200000` tokens); mixed/invalid values are marked and saving is disabled;
- switch units without leaving both keys in the document (the replaced key is `unset` in the same operation);
- add/remove a provider override; removal unsets every field in the user layer, including fields the card does not render;
- the session header badge shows the current trigger point (`ratio · tokens`), quote/tail budget, the layer that supplied it (`models[]` / `providers{}` / `default` / engine default), and the route that wrote the last summary.

`models[]` remains hand-edited in `settings.yaml`: the settings writer treats arrays as
whole-value replacements, so a list editor would rewrite the whole table on every keystroke.
The badge still reports when a session hit a `models[]` entry.

Non-loopback browsers get DSH's memory-state view (`status: 'unavailable'`,
`writable: false`); the card says so instead of rendering plugin defaults as if they were
the deployed policy.

## Behavior guarantees

- **Configuration errors fail at startup, not at the first compaction.** The exception is a
  policy that needs the route's window; that fails at the step that actually needs it and
  names the route.
- **`retain >= threshold` after an override is an error**, not a silent shrink of `retain`.
- **No semantic hijack.** Region selection, tool pairing and the durable transaction are
  untouched from the official engine.
- **Manual compaction is persistent work.** `/compact` is not cancelled by a client
  disconnect; only the agent's own maintenance signal can cancel it. Stop still works.
- **Failures are not misreported.** A busy gate is retried once with a bounded wait; if it
  never releases, the message says the previous activity is still finishing, rather than
  claiming a lock is held.
- **Context policy.** The companion says: context management is automatic; you cannot
  measure your own usage; never stop or shorten work because you believe context is nearly
  full. The rule is registered only when the profile has a `systemPrompt` service.

## Tests

```bash
npm test
```

262 cases across 16 files, including:

- `v04.test.js` — DSH `0.4.0` quote mode, smart `retainTail` inference, `auxiliary` model
  selection & fallback deduplication, advanced parameter validation, and isolated `DSH_HOME` checks;
- `manual-compaction.test.js` — gate retry, UI signal abort, real failures, honest messages,
  and a contract assertion against the installed official package;
- `context-policy.test.js` — prompt registration and absence without a `systemPrompt` service;
- `policy.test.js` — three-layer resolution, per-field merge, both units, conversion,
  warnings, overlay document rules;
- `engine.test.js` — seam registration, `inject` inheritance, `Config` ownership, per-target
  switching, window conversion, no-window refusal, profile `models[]` surviving a
  `settings.yaml` section;
- `settings-file.test.js` — patch/settings parsing and immediate edits;
- `fallback.test.js`, `patch-file.test.js`, `settings.test.js`, `summary-prefix.test.js`,
  `unstated-threshold.test.js` — summarizer fallback, patch entry shapes, settings merge,
  summary framing and the unstated-threshold warning;
- `client-policy.test.js` / `client.test.js` — panel calculations, dual retention modes, advanced drawer, unit switching, provider
  layers, session badge, illegal value blocking, inline bundle consistency, the engine
  report line (tokens first when both units exist), the preset-takeover line;
- `presets.test.js` — the takeover as a pure transform, `!!js` nodes, already ours, non-isolated group, stock row with config, a fake loader
  updated once and idempotently, a tree that never settles, the `loader/patch-context`
  hook re-making the swap on re-sync, `reapply()`;
- `realm-deferral.test.js` — the host-plane engine standing down for a realm policy engine
  (without measuring), not standing down for a stock engine / itself / no context, the
  brand across module copies, runtime `preset`/`presets`, re-publish on the takeover
  event, one `reapply` for a stock realm.

## Tested platforms

The suite is run, and passes, on every platform listed here — this is measured, not
assumed:

| Platform | Version | Result | How |
|:--|:--|:--|:--|
| macOS | arm64 | ✅ 262/262 + 6/6 E2E | full `npm test` & isolated DSH `0.4.0-rc.2` E2E with V4 cold-read gate (0.6.0) |
| Windows | 11 22631 x64 | ✅ 239/239 | full run on real hardware, desktop runtime node 24.21 + pnpm (0.5.18) |
| Linux | ubuntu-latest x64 | ✅ CI | GitHub Actions (Node 20 / 22) |

The Windows row was added on 2026-11-25, when CI ran `ubuntu-latest` only and most
users were on Windows. The first real Windows run found two Windows-only failures (POSIX path assertions,
then a `TMPDIR` fallback), which is exactly why the job is there.

> Only platforms the suite has actually run on are listed. Absence here does not
> mean "unsupported" — it means nobody has verified it yet. If you ran the suite
> somewhere else, a PR adding the row is welcome.

## End-to-end self-check

The unit suite exercises the policy resolver with a fake engine and a fake meter; it
cannot tell you whether a real host ever receives the policy. A second layer does:

```bash
npm run test:e2e      # same as e2e/run.sh
```

It starts an isolated `DSH_HOME`, builds a temporary profile, installs this package, and
points a fake provider at `127.0.0.1` with a deliberately huge `contextWindow` and an
**absolute** token threshold — so a handful of short turns crosses the gate without
spending 12k real tokens. It then waits for `gate=wait` to become `gate=FIRE`.

Assertions do not stop at "compaction fired": they also check **which layer `source=`
names**, whether `thresholdTokens` equals the configured value, and whether `measured`
actually falls back below the threshold afterwards. See [e2e/README.md](e2e/README.md).

> This layer found three bugs in 0.5.9 that the unit suite could not — two of them were
> diagnostics lying about their own provenance. The acceptance rule for a new scenario is
> in that README: **it must go red on the old version.**

## Compatibility and migration

- DSH `0.4.0` (`engines.dsh`: `>=0.4.0-0 <0.4.1-0`), Node.js 20+. For DSH `0.2.x` / `0.3.x`, use `0.5.25`.
- **Renamed from `dsh-compaction-control` in 0.5.0.** Entry ids are unchanged:
  `compaction-control` (engine), `compaction-control-settings` (companion), and the
  `compaction-control:` settings namespace. Update the `name:` fields in your profile/preset
  to `@magic6/dsh-compaction-policy-engine` (and `.../engine` for the engine row).
- The engine is still a subclass of the official `BasicCompactionEngine`; no `node_modules`
  patch is required.

## Feedback & Support

If this plugin helps your workflow, a ⭐ Star on [GitHub](https://github.com/T-splines/dsh-compaction-policy-engine) is always appreciated! Found a bug or have a suggestion? Open an issue — no need to work out first whether it is your configuration:

- 🐞 **[Bug report](https://github.com/T-splines/dsh-compaction-policy-engine/issues/new?template=bug_report.yml)**
  — wrong behaviour, a crash, a chain that should have fallen back and did not, or unexpected compaction triggers.
- ❓ **[Config question](https://github.com/T-splines/dsh-compaction-policy-engine/issues/new?template=config_question.yml)**
  — it runs, but does not do what you configured.

Four details usually decide the case, so include them if you can:

1. plugin version and DSH version;
2. operating system (temporary directories and path joining differ per platform);
3. the exact `code` and `message` — not a paraphrase;
4. the effective values the settings panel shows, and whether they came from
   `settings.yaml` or the profile patch.

Security issues: please do not open a public issue — use [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
