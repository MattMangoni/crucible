# Crucible

An autonomous software factory for **T3 Code** (and multi-model coding agents): **heavy upfront grilling** to lock a concrete spec, followed by an **autonomous, gate-enforced pipeline** through implementation, DRY/KISS tidying, bounded multi-model council review, PR creation, CI fixing, marking ready, and ongoing PR comment watching—**everything except merging**.

Built to run on top of your existing subscriptions (Claude, Codex, Antigravity) through T3 Code's native harnesses—no custom LLM wrapper to maintain, zero runtime dependencies, and zero files committed into target repositories.

## How it works

```text
1. GRILL         Interactive deep-dive + optional 1-round Spec Council
                 → writes spec.md + signed contract.json
                 → user says "GO" (last planned human touch)
                       │
                       ▼
2. IMPLEMENT     Isolated worktree · build strictly to spec.md
                 → `crucible verify` (runs tests/lint under machine-wide lock)
                       │
                       ▼
3. TIDY          2-agent read-only DRY/KISS cleanup pass → apply → verify
                       │
                       ▼
4. COUNCIL       Bounded verdict-based multi-model review (2 + 1 light; 1 on quick)
                 → Round 1 receives the Proofs Digest (TLA+, E2E, full-page UI/UX audit)
                 → each member reviews through a distinct lens (Spec/UX, State/Safety, Architecture)
                 → binary APPROVE / REQUEST_CHANGES on concrete failures (exits after Round 1 if clean)
                 → coordinator judges findings against code + spec.md, logs rejections in rebuttals.md
                 → localized single-lens or fix-hunk majors close via +1 single-reviewer fix-check
                       │
                       ▼
5. PR & CI       `crucible gate pr-open` → draft PR + council score table
                 → auto-fix CI failures (capped) → mark PR Ready when green
                       │
                       ▼
6. PR WATCH      Watches PR for comments, reviews, CI failures, clean conflicts
                 → auto-fixes bugs, rebuts false positives, escalates design calls
                 → NEVER merges, NEVER force-pushes
```

## Key design choices

- **Deterministic guardrails in code (`crucible` CLI):** An LLM shouldn't self-certify that it ran tests or finished review. `crucible gate` checks actual git state (`HEAD` SHA, clean working tree, verified SHA, tidy record, passing council SHA, CI status) before advancing phases.
- **Machine-wide heavy-command lock (`crucible lock` / `crucible verify`):** Parallel worktree runs share an atomic lock (with stale-PID recovery) so concurrent test suites and builds never OOM your machine.
- **Bounded hub-and-spoke council (no agent-chat drift):** Reviewers stay read-only; one coordinator owns edits and writes `rebuttals.md` between rounds. Hard round and push budgets prevent infinite loops.
- **Zero repo pollution:** All run state lives under `~/.local/state/crucible/runs/<repo>/<slug>/`, never inside your repositories.
- **Org/repo agnostic with private hooks:** Keep company-specific workflows (custom worktree setup, staging merges, PR templates, commit language) in your private `~/.config/crucible/config.json` path profiles or repo-local `.crucible.json`.

## Quickstart

Requires **Node.js >= 20**.

```sh
git clone https://github.com/MattMangoni/crucible.git
cd crucible
sh install.sh
```

`install.sh` symlinks:
- `bin/crucible.mjs` → `~/.local/bin/crucible`
- `skills/crucible` → `~/.agents/skills/crucible`, `~/.claude/skills/crucible`, `~/.gemini/config/skills/crucible`, and `~/.codex/skills/crucible`

Run checks and tests:

```sh
npm run check
npm test
```

### Usage in T3 Code

- **Single task:** `"Run /crucible on <brief or issue URL>"`
- **Parallel batch:** `"Run /crucible batch on these 3 tickets: ..."` — grills all tasks up front, then fans out isolated worktree threads via `t3_thread_launch` while sharing the heavy-command lock.

## Configuration & org hooks

Create an optional `~/.config/crucible/config.json` (and/or `.crucible.json` inside any repo):

```json
{
  "defaults": {
    "council": {
      "members": [
        { "name": "Claude Opus 5.6", "provider": "claudeAgent", "model": "claude-opus-5-6", "options": { "effort": "high" }, "lens": "Spec compliance, user flows, edge-case UX, copy, and acceptance criteria completeness." },
        { "name": "GPT 6.3 Astra", "provider": "codex", "model": "gpt-6.3-astra", "options": { "reasoningEffort": "high" }, "lens": "State transitions, concurrency, security, data integrity, error handling, and failure modes." },
        { "name": "Gemini 4 Neon", "provider": "antigravity", "model": "gemini-4-neon", "options": { "thought_level": "high" }, "lens": "Architecture, cross-file contracts, external callers, DRY/KISS, and silent regressions." }
      ],
      "maxRounds": 2,
      "quickMaxRounds": 1,
      "heavyMaxRounds": 2,
      "passRule": "verdict",
      "hotspotRounds": 2,
      "renderCheck": "auto",
      "specCouncil": "auto"
    },
    "roles": {
      "quickReviewer": { "name": "GPT 6.3 Astra", "provider": "codex", "model": "gpt-6.3-astra", "options": { "reasoningEffort": "high" } },
      "uiImplementer": { "name": "Claude Opus 5.6", "provider": "claudeAgent", "model": "claude-opus-5-6", "options": { "effort": "high" } }
    },
    "proofs": {
      "tla": true,
      "e2e": true,
      "uiAudit": "auto"
    },
    "budgets": {
      "councilRounds": 2,
      "ciFixPushes": 3,
      "prWatchPushes": 5
    },
    "pr": {
      "markReadyOnGreen": true,
      "autoMergeCleanBase": true,
      "resolveHumanThreads": false
    }
  },
  "profiles": [
    {
      "match": "~/Code/Acme/*",
      "hooks": {
        "postWorktreeSetup": "~/.local/bin/acme-worktree-setup",
        "workflowSkill": "acme-workflow",
        "prePrOpenSkill": "acme-pr-open",
        "commentVoiceSkill": "acme-pr-voice"
      },
      "pr": {
        "language": "en"
      }
    }
  ]
}
```

Inspect the resolved config for any repo:

```sh
crucible config --repo /path/to/repo
```

Each entry in `council.members` also accepts two optional calibration fields:
- `minScore` (number, `1–10`) — overrides `council.minScore` for that member only.
- `calibration` (string) — extra review guidance appended verbatim to that member's council prompt. The default GPT member ships with one that keeps unlikely multi-condition races and narrow pixel-math edge cases at `minor`. Replacing `members` in your config replaces that default, so copy it over if you want it.

Run tiers, roles & proofs:
- `quick` (`crucible sign --tier quick`) — skips Spec Council and runs a single targeted review round (`quickMaxRounds`, default `1`) with `roles.quickReviewer` (falling back to the first member).
- `standard` (default) — `specCouncil: "auto"`, `2 + 1` verdict council (up to 2 full multi-model rounds + 1 optional single-reviewer fix-check; exits immediately after Round 1 if clean).
- `heavy` (`crucible sign --tier heavy` or `--heavy`) — forces `specCouncil: "always"` alongside the `2 + 1` verdict council.
- `roles` (optional) — `quickReviewer` sets the single reviewer for `quick` runs and `+1` light fix-checks; `uiImplementer` names a model to delegate UI implementation to.
- `proofs` — `tla: true` and `e2e: true` are mandatory on all tiers (`crucible record-proof --kind tla|e2e`, with `.tla` models stored under `<run-dir>/formal/` by default; the E2E command goes after `--` and Crucible runs it itself). Sign UI changes with `--ui` to also gate on a candid full-page UI/UX & subtle-animation audit (`--kind ui-audit`).

Council loop settings:
- `passRule` — `verdict` (default): binary `APPROVE` / `REQUEST_CHANGES` + `0` accepted blockers & majors; exits immediately after Round 1 when clean, supports single-lens `--light-check` and fix-hunk majors via `+1` single-reviewer `record-council --followup`. Legacy `convergence` and `scores` rules remain supported.
- `members[].lens` — primary review angle per member so reviewers cover distinct axes (Spec/UX, State/Safety, Architecture/Regressions) instead of overlapping.
- `hotspotRounds` (default `2`) — consecutive failing rounds with accepted findings in the same `--areas` entry before the next round requires `<run-dir>/council/redesign-<N>.md`.
- `renderCheck` — `auto` (default, UI diffs only), `always`, or `never`: drive affected pages across desktop, phone, and 320px before each council round.

## CLI reference

| Command | Purpose |
| --- | --- |
| `crucible config [--repo <dir>]` | Print merged defaults + matching profiles + `.crucible.json` |
| `crucible init <slug> [opts]` | Create run directory (`spec.md`, `contract.json`, `state.json`, `rebuttals.md`, `formal/`); supports `--depends-on` and `--group` |
| `crucible sign <run-dir> [--tier quick\|standard\|heavy] [--ui]` | Validate `spec.md`, lock `contract.json`, apply tier, stack/group, & UI audit requirements, advance `grill` → `implement` |
| `crucible lock -- <cmd...>` | Run any heavy command under the machine-wide mutex |
| `crucible verify <run-dir> [-- <cmd...>]` | Run verification (explicit command or `contract.verify`) under the lock and stamp `verifiedSha` on `HEAD` |
| `crucible record-proof <run-dir> --kind <tla\|e2e\|ui-audit> --summary <text> [-- <cmd...>]` | Record mandatory TLA+, E2E, or UI/UX & motion audit proof required before `pr-open`. With a command (mandatory for `e2e`), run it under the lock and record only if it passes |
| `crucible record-tidy <run-dir>` | Record completed tidy pass on clean `HEAD` |
| `crucible record-council <run-dir> --verdicts <json> --blockers <n> --majors <n> [--fix-majors <n>] [--light-check] [--areas <a,b>]` | Record a council round, evaluate pass/early-exit, flag hot spots, enforce round cap (`--scores` still supported for legacy rules). A review after merging only the base does not consume the cap |
| `crucible record-council <run-dir> --followup [--reviewer <name>] [--verdict <approve\|request-changes>]` | Record the `+1` light fix-check for follow-up majors |
| `crucible record-pr <run-dir> --url <url>` | Record opened PR URL |
| `crucible record-ci <run-dir> --status <green\|failed\|pending-parent>` | Record CI outcome for `HEAD` (`pending-parent` allowed only on stacked runs with `dependsOn`) |
| `crucible budget <run-dir> <council\|ci\|watch> [--consume]` | Check or consume loop budget; pauses run and exits non-zero when exhausted |
| `crucible gate <run-dir> <phase>` | Enforce deterministic phase invariants before advancing |
| `crucible pause <run-dir> --reason <text>` | Pause run for human decision |
| `crucible archive <run-dir> [--force]` | Hide a finished run from default `status --all` and `merge-order` views |
| `crucible status [<run-dir>] [--all] [--group <name>] [--include-archived]` | Inspect one run or list active runs across repos |
| `crucible merge-order [--group <name>]` | Compute topological merge waves for parallel, stacked, and multi-repo runs |
| `crucible retro <run-dir>` | Read-only friction report pointing to artifacts for post-run `retro` proposals |
| `crucible attention` | Read-only triage of open GitHub PRs waiting on you (requires `gh` + `jq`) |

## Built-in PR playbooks

Crucible bundles standalone, repo-agnostic PR handling playbooks under `skills/crucible/references/` (all overridable via `hooks` in `~/.config/crucible/config.json`):

- **`pr-open.md`** — Pre-flight gates, matching repository title/language style, draft PR format with council review table, CI auto-fix loop, and marking ready on green.
- **`pr-comments.md`** — Collecting open comments and unresolved GraphQL review threads, judging every finding against current code, fixing or rebutting with evidence, and watching via `watch_pull_request`.
- **`comment-voice.md`** — Direct, warm, evidence-first PR comment voice with author/reviewer role checks, disclosure box for substantive agent-augmented reviews, and pre-post secret checks.
- **`pr-attention.md`** (+ `crucible attention`) — Read-only GitHub PR inbox grouped by urgency (`Review requested`, `Your PRs`, `Assigned`, `Mentions`, `Re-review`), ignoring drafts.

## Hard invariants

No config, profile, or contract can override these:
- `pr.neverMerge = true` — Crucible never merges pull requests.
- `pr.neverForcePush = true` — Crucible never force-pushes or rewrites published history.

## License

MIT
