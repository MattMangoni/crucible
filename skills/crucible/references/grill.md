# Phase 1: Heavy Grill & Spec Council

The goal of Phase 1 is to eliminate ambiguity **before** autonomous execution begins so Phases 2–6 require zero routine questions.

## 1. Pre-flight & load context before asking questions

1. Fetch the target base ref (`git fetch origin <base>` when a remote exists) without touching dirty local work.
2. Read the repo's `AGENTS.md` / `CLAUDE.md` and `crucible config --repo <repo-dir>`.
3. **Ticket pre-flight (when starting from an issue/ticket in any tracker—Linear, GitHub Issues, Shortcut, etc.):**
   - Read the ticket description, **all comments**, and every linked issue (parent, sub-issues, blocking/blocked-by, related).
   - **Open and inspect every attached image, screenshot, and Figma link** before forming assumptions.
   - Check `origin/<base>` to verify the bug or feature is **not already resolved**.
   - Check open PRs, active branches, and related tickets for **duplicates** or **prerequisite work** that must land first.
   - Capture the tracker's **suggested branch name** when available.
4. Explore the relevant existing files so you never ask questions the codebase already answers.

## 2. Pressure-test & grill relentlessly

Walk every branch of the design tree with the user, one focused cluster of questions at a time, giving your recommended answer for each decision:

- **Problem & non-goals:** What exact problem does this solve, and what must stay strictly out of scope?
- **Behavior & edge cases:** Empty states, invalid inputs, auth/permissions, concurrency/races, backwards compatibility, migrations, rollback risk.
- **Architecture & reuse:** Which existing modules/helpers will be reused? Where does new code live? If the change fights the current structure, propose the clean refactor now rather than patching around it.
- **Verification & proofs:** Confirm the exact lint, typecheck, and unit/integration commands, plus the **mandatory TLA+ formal model** (stored in `<run-dir>/formal/` by default; only committed to the repo if the project already tracks TLA+ specs or requested here) and **complete E2E tests** (always required across every tier). If the task touches UI, confirm the pages and states for the full-page UI/UX & subtle-animation audit, and offer **2–3 quick visual prototypes** upfront whenever layout or interaction design has open choices.
- **CI cost:** when the task adds or changes CI, estimate billed minutes per push and per month against the account quota, and get the user's choice before GO.
- **Tier, roles, PR & autonomy settings:** Confirm the run tier (`quick` = single targeted reviewer, no Spec Council; `standard` = full convergence council; `heavy` = Spec Council + capped 3-round council), base branch, branch name (defaulting to the ticket's suggested branch), draft-then-ready behavior (`markReadyOnGreen`), reviewers (if any), and repo-specific hooks.

Challenge weak assumptions directly. If a simpler approach achieves the same goal, propose it.

## 3. Draft `spec.md` and run the Spec Council

Initialize the run if not already done:

```sh
crucible init <slug> --repo <repo-dir> --base <base> --branch <branch> [--ticket <url>]
```

Write the complete, concrete spec into `<run-dir>/spec.md` (every acceptance criterion as a verifiable `- [ ] ...` checklist item).

### Upfront Spec Council

Check `contract.council.specCouncil`:
- `"never"` → skip.
- `"auto"` → run for medium/large or architecturally sensitive tasks; skip for small, mechanical changes.
- `"always"` → always run.

When running the Spec Council:
1. Launch read-only delegates in parallel (one per model in `contract.council.members` via T3 Code `delegate_task`, after calling `orchestrator_capabilities` once).
2. Give each delegate `<run-dir>/spec.md` and the key file paths it touches. Ask for **only** concrete blind spots: missing edge cases, broken assumptions against the codebase, scope risks, or simpler designs. No fluff.
3. Synthesize only the substantive findings, present them to the user, resolve any open decisions, and fold the answers into `<run-dir>/spec.md` under `## Spec Council Notes`.

## 4. Sign-off ("GO")

Present a crisp recap:
- Run tier (`quick` | `standard` | `heavy`) and whether UI audit applies (`--ui`)
- Branch & base
- Scope summary + non-goals (plus chosen UI prototype, if any)
- Verification plan: lint/typecheck/tests + TLA+ model scope + complete E2E plan (+ UI pages/states to audit)
- Autonomy contract (including hard invariants: never merge, never force-push, budget caps)

Do **not** edit repo files or leave Phase 1 until the user explicitly confirms (**GO**). Then:

1. Sign the contract:
   ```sh
   crucible sign <run-dir> --base <base> --branch <branch> --tier <quick|standard|heavy> [--ui]
   ```
   (`--heavy` remains a shorthand alias for `--tier heavy`.)
2. If the run has a ticket and a tracker tool is available in the session, move the ticket to **In Progress** and assign it to the user (otherwise note that it needs a manual status update).

If `crucible sign` rejects `spec.md`, fill in the missing sections before proceeding.
