# Phase 4: Bounded Multi-Model Council Loop (`2 + 1` Light)

Crucible uses a **hub-and-spoke, verdict-based council** with **differentiated lenses** and a hard **`2 + 1` cap** (at most 2 full multi-model rounds, plus at most 1 light single-reviewer verification pass on fix hunks):
- The **coordinator** owns the branch, `<run-dir>/spec.md`, and all edits.
- **Council members** stay strictly **read-only** (never edit files, never run heavy commands).
- Communication across rounds happens through updated diffs plus `<run-dir>/rebuttals.md`.

## Before each round

1. **Latest base (before Round 1):** `git fetch origin`. If the branch is behind `contract.base` and `contract.pr.autoMergeCleanBase` is `true`, merge the base cleanly, re-run `crucible verify`, and record the E2E proof again. On non-trivial conflicts, `crucible pause` and escalate.
2. Ensure working tree is clean and `verifiedSha === HEAD`.
3. Resolve the configured `contract.council.members` via `orchestrator_capabilities` (already called once per thread). If a configured provider or model is unavailable, report it and pause instead of silently substituting.
4. **UI/UX & subtle-animation audit** (`contract.proofs.uiAudit` / `contract.council.renderCheck`): whenever the diff touches UI (or the run was signed with `--ui`), follow [verification.md](verification.md#3-candid-full-page-uiux--subtle-animation-audit-required-when-ui-is-touched) before launching council members.
5. **Proofs Digest:** read `crucible status <run-dir>` and prepare a concise **Proofs Digest** summarizing what is already machine-verified (TLA+ model & invariants checked, E2E flows verified, and full-page UI/UX audit results) so reviewers do not waste findings re-litigating proved invariants or rendered layouts.
6. **Hot spots:** if the previous `record-council` returned `nextAction: "redesign-hotspots"`, do not patch those areas again. Redesign them (simpler state model, different structure, or drop the fragile behavior if the spec allows) and write the reasoning to the `redesignNote` path it returned (`<run-dir>/council/redesign-<N>.md`) before the round. `record-council` refuses the next round until that note exists.

## Running Round N

1. Launch all configured council members **in parallel** using `delegate_task` (or native read-only subagent for the coordinator's own provider when options match).
2. Scope each round intentionally so Round 1 catches real issues across distinct lenses and Round 2 converges cleanly:
   - **Round 1 (differentiated full audit):**
     - Provide the full git diff against `contract.base` (and changed file paths to read in full), `<run-dir>/spec.md`, and the **Proofs Digest** (TLA+, E2E, UI/UX audit summaries).
     - Assign each member its configured **`lens`** from `contract.council.members` as its primary review angle (while still flagging any undeniable `blocker` spotted anywhere).
     - Instruct members: *"Focus on your assigned lens and surface every concrete `blocker` or `major` a real user or caller can hit—do not hold real issues back for later rounds, and do not invent theoretical nits just to avoid approving."*
   - **Round 2 (delta convergence review — only when Round 1 required substantive fixes):**
     - Provide `<run-dir>/spec.md`, `council/round-1.md`, `<run-dir>/rebuttals.md`, the updated **Proofs Digest**, and the incremental diff since Round 1's recorded SHA (`git diff <prevRoundSha>..HEAD`) as the primary review target (plus the full diff for context only).
     - Instruct members:
       - Verify prior accepted findings were fixed properly and check the fix hunks for regressions.
       - Inspect `rebuttals.md`: drop settled points, or explicitly push back with concrete evidence if a rebuttal is wrong.
       - **Convergence rule:** Do **not** raise new `minor`/nit findings on untouched code. On untouched code, only flag a genuine **`blocker` or `major`** correctness, security, or data-loss bug that was missed earlier (prefix `[missed-earlier]` with a concrete failure scenario).
       - Tag every finding `[fix-hunk]` when it sits inside the incremental diff, or `[untouched]` otherwise.
3. Include these shared review instructions in every round's prompt (plus the member's `lens` and optional `calibration` string verbatim if configured):
   - Read-only; do **not** run builds, linters, or tests.
   - Do **not** re-litigate invariants already proved by the TLA+ model, flows covered by the E2E suite, or layouts already verified in the live UI/UX audit unless you find a concrete gap or false assumption in those proofs.
   - Focus strictly on **real, reproducible defects** (broken acceptance criteria, bugs a user/caller can hit, security flaws, data loss, race conditions, architectural regressions). Ignore stylistic preferences and speculative scope creep.
   - Every finding must include: `severity` (`blocker` | `major` | `minor`), `file:line`, concrete failure scenario (`input/state → wrong result`), and suggested fix.
   - **Binary verdict rule** (end with `Verdict: APPROVE` or `Verdict: REQUEST_CHANGES`):
     - `APPROVE` — 0 `blocker`, 0 `major` (at most `minor`/polish notes that do not warrant blocking merge). **If every finding is `minor` or none exist, you MUST return `APPROVE`.**
     - `REQUEST_CHANGES` — ≥ 1 concrete `blocker` or `major` with a reproducible failure scenario.
4. Do not edit files while any council delegate is still reading the checkout. As results arrive, inspect findings against the actual code and `spec.md`.

## Judging findings & updating state

1. Evaluate every finding on merit (you are the judge, not a rubber stamp):
   - **Valid `blocker` / `major` / clean `minor`** → accept it; apply the minimal fix.
   - **False positive / contradicts `spec.md` / violates DRY or KISS / theoretical edge case / scope creep** → reject and append a concise, evidence-backed entry to `<run-dir>/rebuttals.md` (citing exact file/line, proof, or spec section).
   - **Severity inflation** → judge severity yourself: an unlikely multi-condition race or narrow pixel-math edge case is `minor` unless it loses data, opens a security hole, or breaks an acceptance criterion.
   - **Genuine product/spec ambiguity** → run `crucible pause <run-dir> --reason "..."` and escalate to the user.
2. Count what you **accepted** (rebutted findings do not count):
   - `--verdicts`: JSON mapping each member name to `"approve"` or `"request-changes"`.
   - `--blockers`: accepted blockers anywhere.
   - `--fix-majors`: accepted majors that sit entirely inside the hunks changed since the previous round (`git diff <prevRoundSha>..HEAD`). Always `0` on Round 1.
   - `--majors`: every other accepted major (on untouched code, or a prior finding still unfixed).
   - `--light-check` (optional Round 1 shortcut): pass when `blockers === 0`, only **1** lens returned `request-changes` with localized non-structural `major`s, and every other lens returned `approve`—jumps straight to the `+1` light fix-check instead of burning a full 3-model Round 2.
   - `--areas`: comma-separated files (or tight areas) that drew any accepted finding this round.
3. Archive the round's synthesized findings into `<run-dir>/council/round-<N>.md`, then record it:

```sh
crucible record-council <run-dir> \
  --round <N> \
  --verdicts '{"<Member A>":"approve","<Member B>":"request-changes","<Member C>":"approve"}' \
  --blockers 0 --majors 0 --fix-majors 1 \
  --areas "app/player.tsx,lib/queue.ts" \
  --notes "Fixed race in lock cleanup; rebutted speculative caching suggestion"
```

`record-council` already counts the round. Never also run `crucible budget <run-dir> council --consume`: it counts the round twice and ends the run early.

4. **Pass rule & early exit** (`contract.council.passRule`):
   - `verdict` (default):
     - **Immediate early exit (Round 1 or Round 2):** `0` accepted blockers and `0` accepted majors (`0` fix-majors) → `proceed-to-pr-open` immediately. No wasted extra rounds.
     - **`+1` light fix-check:** `0` accepted blockers and `0` untouched majors with `fixMajors > 0` (or Round 1 with `--light-check`) → `apply-followup-fixes`.
     - **Otherwise:** fix and run the next full round (up to `maxRounds`, default `2`), or escalate if budget is exhausted.
   - `convergence` / `scores` (legacy, kept for contracts signed under numeric score rules): pass `--scores <json>` as before.
5. **Check `record-council` output:**
   - `nextAction: "proceed-to-pr-open"` → `crucible gate <run-dir> pr-open`.
   - `nextAction: "apply-followup-fixes"` (**`+1` light fix-check**):
     1. Apply the follow-up fixes, commit, and re-run `crucible verify` (and re-check TLA+/E2E if affected).
     2. Launch **one single read-only reviewer** (`contract.roles.quickReviewer` if set, otherwise the member that raised the finding) on **only the fix hunks** (`git diff <prevRoundSha>..HEAD`) with strict instructions: verify the fix closes the finding with no regression; do **not** open new topics.
     3. Record the result:
        ```sh
        crucible record-council <run-dir> --followup --reviewer "<Member>" --verdict approve --notes "<what was fixed>"
        ```
        If the light fix-check returns `request-changes`, `record-council --followup` pauses and escalates to the user cleanly rather than looping further.
     4. Once approved, run `crucible gate <run-dir> pr-open`.
   - `nextAction: "fix-and-reverify"`:
     1. Apply all accepted fixes and commit them.
     2. If fixes introduced non-trivial structural edits, do a quick tidy check on the touched hunks.
     3. Re-run `crucible verify <run-dir>` so `verifiedSha === HEAD` (and re-check TLA+/E2E if affected).
     4. Start Round `N + 1` with fresh `delegate_task` calls (never `t3_thread_send` on old delegates).
   - `nextAction: "redesign-hotspots"` → follow **Before each round → Hot spots**, then continue as for `fix-and-reverify`.
   - `nextAction: "escalate-to-user"` (cap reached without passing) → stop and report the exact remaining blockers, majors, verdicts, and `rebuttals.md` summary to the user.

## Round caps & tiers

- `quick` (`crucible sign --tier quick`): 1 targeted review round with `contract.roles.quickReviewer` (or first member).
- `standard` (default) & `heavy` (`crucible sign --tier heavy`): up to **2** full multi-model rounds + at most **1** light single-reviewer fix-check (`2 + 1`). Clean code exits automatically after Round 1.

### Base merged after a passing round

When the base advances after the council passed and the only new commits are merges of `contract.base`, run one extra review: a single read-only reviewer (`contract.roles.quickReviewer`, or the first member) checks how the merged changes interact with the branch's own diff. Record it with a normal `crucible record-council`: the CLI recognizes the base merge and does not consume the round budget. Any other commit after the passing round uses the budget as usual.

## Council table for the PR description

Append this table to the PR body in Phase 5, using the exact member names and lenses from `contract.council.members`:

```markdown
## Council review

Rounds: 2 (+1 fix check)

| Member | Lens | Round 1 | Round 2 | Fix check |
| --- | --- | --- | --- | --- |
| <Member A> | Spec & UX | 1 major | APPROVE | — |
| <Member B> | State, Safety & Edge Cases | 2 majors | 1 fix-hunk major | APPROVE |
| <Member C> | Architecture & Regressions | APPROVE | APPROVE | — |
```

If Round 1 exited cleanly, omit the Round 2 / Fix check columns. If a `+1` light fix-check closed follow-up majors, add a one-line summary underneath: `Fix check after round <N>: <what was fixed>`.
