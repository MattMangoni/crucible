# Post-Run Micro-Retro (Read-Only, Friction-Triggered)

Run this when a Crucible run finishes (`crucible gate <run-dir> done`) to turn real run friction into permanent environment improvements—without adding noise to smooth runs or touching any files without approval.

## 1. Check for friction first

```sh
crucible retro <run-dir>
```

- If `hasFriction` is `false` → **stop silently.** Smooth runs have little to teach; do not invent generic advice.
- If `hasFriction` is `true` → continue below.

## 2. Inspect only the run's actual artifacts

Read the artifacts named in the command output (`council/round-*.md`, `council/redesign-*.md`, `rebuttals.md`, plus `spec.md` and CI/watch notes from the thread). Every candidate you propose must trace directly to a concrete moment in this run.

## 3. Propose at most 3 concrete candidates (ordered by impact)

Classify each repeated or costly mistake before choosing where it belongs:

- **Mechanical violation** (banned API, import shape, file-size limit, missing boundary test, CI failure a local check would have caught) → propose a **deterministic automated check** (linter rule, test, pre-commit hook, or CI job). Default to building a check over writing prose.
- **Genuine judgement call** (cross-file consistency, subtle design trap the council or reviewer caught) → propose a crisp rule for `CODING_STANDARDS.md` (read by reviewers, not `AGENTS.md`).
- **Discovery friction** (the run struggled to locate a file, contract, or constraint) → propose a one-line **navigation pointer** in the doc the agent already reads.

## 4. Strict proposal-only guardrail

Present the candidates concisely and wait for the user's explicit selection. **Never** edit repo files, hooks, linters, or steering docs automatically at the end of a run.
