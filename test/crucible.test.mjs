import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, resolveConfig } from "../lib/config.mjs";
import { acquireLock, releaseLock } from "../lib/lock.mjs";
import { repoKey } from "../lib/paths.mjs";
import {
  archiveRun,
  checkBudget,
  gatePhase,
  getMergeOrder,
  getRetroReport,
  getStatus,
  initRun,
  listRuns,
  recordCi,
  recordCouncil,
  recordCouncilFollowup,
  recordPr,
  recordProof,
  recordTidy,
  recordVerify,
  signRun,
} from "../lib/state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "..", "bin", "crucible.mjs");

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeTempRepo(root, name = "demo-repo") {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Test User"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  git(["add", "README.md"], dir);
  git(["commit", "-m", "chore: initial commit"], dir);
  return dir;
}

function fillValidSpec(specPath) {
  const content = `# Spec: add-widget

- **Run ID:** add-widget
- **Repository:** /tmp/demo
- **Base ref:** origin/main
- **Branch:** feat/add-widget
- **Ticket:** none
- **Signed off:** pending

## Problem & Goal

Add a widget endpoint that returns paginated widget items with deterministic ordering.

## Non-Goals

- No UI changes.

## Acceptance Criteria

- [ ] GET /widgets returns sorted items with cursor pagination.
- [ ] Invalid cursor returns HTTP 400.

## Verification Plan

- npm test
`;
  fs.writeFileSync(specPath, content, "utf8");
}

describe("crucible", () => {
  let tmp;
  let origEnv;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "crucible-test-")));
    origEnv = {
      CRUCIBLE_CONFIG: process.env.CRUCIBLE_CONFIG,
      CRUCIBLE_STATE_DIR: process.env.CRUCIBLE_STATE_DIR,
      CRUCIBLE_LOCK_DIR: process.env.CRUCIBLE_LOCK_DIR,
    };
    process.env.CRUCIBLE_CONFIG = path.join(tmp, "config.json");
    process.env.CRUCIBLE_STATE_DIR = path.join(tmp, "state");
    process.env.CRUCIBLE_LOCK_DIR = path.join(tmp, "heavy.lock");
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("merges defaults, matching profiles, and repo config while keeping hard invariants", () => {
    const acmeDir = makeTempRepo(path.join(tmp, "work", "Acme"), "api");
    fs.writeFileSync(
      process.env.CRUCIBLE_CONFIG,
      JSON.stringify({
        defaults: {
          council: { minScore: 8 },
          pr: { neverMerge: false, neverForcePush: false },
        },
        profiles: [
          {
            match: `${path.join(tmp, "work", "Acme")}/*`,
            hooks: { postWorktreeSetup: "/usr/local/bin/setup" },
            pr: { language: "it" },
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(acmeDir, ".crucible.json"),
      JSON.stringify({
        verify: ["pnpm lint", "pnpm test"],
        council: { minScore: 9 },
        pr: { neverMerge: false },
      }),
      "utf8"
    );

    const resolved = resolveConfig(acmeDir);
    assert.equal(resolved.config.council.minScore, 9);
    assert.equal(resolved.config.council.maxRounds, 2);
    assert.equal(resolved.config.budgets.councilRounds, 2);
    assert.equal(resolved.config.council.passRule, "verdict");
    assert.equal(resolved.config.hooks.postWorktreeSetup, "/usr/local/bin/setup");
    assert.equal(resolved.config.pr.language, "it");
    assert.deepEqual(resolved.config.verify, ["pnpm lint", "pnpm test"]);
    assert.equal(resolved.config.pr.neverMerge, true);
    assert.equal(resolved.config.pr.neverForcePush, true);
  });

  it("resolves path profiles, repo config, and state dir via the main repo root inside a linked worktree", () => {
    const acmeDir = makeTempRepo(path.join(tmp, "work", "Acme"), "api");
    const wtDir = path.join(tmp, "t3-worktrees", "api", "t3-deadbeef");
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    git(["worktree", "add", "-b", "feat/wt-check", wtDir], acmeDir);

    fs.writeFileSync(
      process.env.CRUCIBLE_CONFIG,
      JSON.stringify({
        profiles: [
          {
            match: `${path.join(tmp, "work", "Acme")}/*`,
            hooks: { postWorktreeSetup: "/usr/local/bin/bb-setup", workflowSkill: "acme-flow" },
            pr: { language: "it" },
          },
        ],
      }),
      "utf8"
    );
    // Untracked local .crucible.json in the main repo should still be picked up by the worktree.
    fs.writeFileSync(path.join(acmeDir, ".crucible.json"), JSON.stringify({ verify: ["npm test"] }), "utf8");

    const resolved = resolveConfig(wtDir);
    assert.equal(resolved.repoRoot, wtDir);
    assert.equal(resolved.canonicalRepoRoot, acmeDir);
    assert.equal(resolved.config.hooks.postWorktreeSetup, "/usr/local/bin/bb-setup");
    assert.equal(resolved.config.hooks.workflowSkill, "acme-flow");
    assert.equal(resolved.config.pr.language, "it");
    assert.deepEqual(resolved.config.verify, ["npm test"]);

    const run = initRun({ slug: "wt-run", repoDir: wtDir });
    assert.equal(path.basename(path.dirname(run.runDir)), repoKey(acmeDir));
    assert.equal(run.contract.repo, wtDir);
    assert.equal(run.contract.canonicalRepo, acmeDir);
  });

  it("enforces heavy-command lock mutual exclusion and reclaims dead-PID locks", async () => {
    const lockDir = process.env.CRUCIBLE_LOCK_DIR;
    const h1 = await acquireLock({ lockDir, timeoutMs: 2000, pollMs: 20, command: "cmd1" });

    let acquiredSecond = false;
    const p2 = acquireLock({ lockDir, timeoutMs: 2000, pollMs: 20, command: "cmd2" }).then((h) => {
      acquiredSecond = true;
      return h;
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(acquiredSecond, false);

    releaseLock(h1);
    const h2 = await p2;
    assert.equal(acquiredSecond, true);
    releaseLock(h2);

    // Simulate a crashed process leaving a stale lock behind.
    fs.mkdirSync(lockDir);
    fs.writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ pid: 999999, hostname: os.hostname(), token: "dead", command: "crashed" }),
      "utf8"
    );
    const h3 = await acquireLock({ lockDir, timeoutMs: 1000, pollMs: 20, command: "cmd3" });
    releaseLock(h3);
    assert.equal(fs.existsSync(lockDir), false);
  });

  it("runs the full happy path and rejects skipped gates or stale SHAs", () => {
    const repo = makeTempRepo(tmp);
    const run = initRun({ slug: "add-widget", repoDir: repo, base: "main", branch: "feat/add-widget" });

    // Cannot sign with unfilled template spec.
    const badSign = signRun(run.runDir);
    assert.equal(badSign.ok, false);

    // Fill spec and sign.
    fillValidSpec(run.specPath);
    const signed = signRun(run.runDir);
    assert.equal(signed.ok, true);
    assert.equal(signed.phase, "implement");

    // Cannot enter tidy before clean verify.
    assert.equal(gatePhase(run.runDir, "tidy", { repoDir: repo }).ok, false);

    // Implement and commit, then verify.
    fs.writeFileSync(path.join(repo, "widget.js"), "export const widget = 1;\n", "utf8");
    git(["add", "widget.js"], repo);
    git(["commit", "-m", "feat: add widget"], repo);

    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);
    assert.equal(gatePhase(run.runDir, "tidy", { repoDir: repo }).ok, true);

    // Tidy recorded, enter council.
    assert.equal(recordTidy(run.runDir, { repoDir: repo, summary: "clean" }).ok, true);
    assert.equal(gatePhase(run.runDir, "council", { repoDir: repo }).ok, true);

    // Round 1 fails (1 blocker) -> pr-open blocked.
    const r1 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 1,
      verdicts: { "Claude Opus 5.6": "request-changes", "GPT 6.3 Astra": "approve", "Gemini 4 Neon": "approve" },
      blockers: 1,
      majors: 0,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.passed, false);
    assert.equal(gatePhase(run.runDir, "pr-open", { repoDir: repo }).ok, false);

    // Apply fix, verify, Round 2 passes.
    fs.writeFileSync(path.join(repo, "widget.js"), "export const widget = 2;\n", "utf8");
    git(["add", "widget.js"], repo);
    git(["commit", "-m", "fix: address council round 1"], repo);
    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);

    const r2 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 2,
      verdicts: { "Claude Opus 5.6": "approve", "GPT 6.3 Astra": "approve", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 0,
    });
    assert.equal(r2.passed, true);

    // Missing mandatory TLA+ and E2E proofs must still block pr-open.
    const missingProofsGate = gatePhase(run.runDir, "pr-open", { repoDir: repo });
    assert.equal(missingProofsGate.ok, false);
    assert.match(missingProofsGate.errors.join("\n"), /TLA\+/);
    assert.match(missingProofsGate.errors.join("\n"), /End-to-end/);

    fs.writeFileSync(path.join(run.formalDir, "widget.tla"), "---- MODULE widget ----\n====\n", "utf8");
    assert.equal(recordProof(run.runDir, { repoDir: repo, kind: "tla", summary: "TLC: 0 violations" }).ok, true);
    assert.equal(recordProof(run.runDir, { repoDir: repo, kind: "e2e", summary: "GET /widgets E2E green", command: "npm run e2e", exitCode: 0 }).ok, true);

    // Sneaky unreviewed commit after council must fail pr-open gate.
    fs.writeFileSync(path.join(repo, "widget.js"), "export const widget = 3;\n", "utf8");
    git(["add", "widget.js"], repo);
    git(["commit", "-m", "chore: unreviewed tweak"], repo);
    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);
    const staleCouncilGate = gatePhase(run.runDir, "pr-open", { repoDir: repo });
    assert.equal(staleCouncilGate.ok, false);
    assert.match(staleCouncilGate.errors.join("\n"), /Re-run council on HEAD/);

    // Reset back to the council-verified commit -> pr-open succeeds.
    git(["reset", "--hard", "HEAD~1"], repo);
    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);
    assert.equal(gatePhase(run.runDir, "pr-open", { repoDir: repo }).ok, true);

    // pr-ready requires PR URL and green CI on HEAD.
    assert.equal(gatePhase(run.runDir, "pr-ready", { repoDir: repo }).ok, false);
    recordPr(run.runDir, { url: "https://github.com/org/repo/pull/42" });
    assert.equal(gatePhase(run.runDir, "pr-ready", { repoDir: repo }).ok, false);
    recordCi(run.runDir, { repoDir: repo, status: "green" });

    const readyGate = gatePhase(run.runDir, "pr-ready", { repoDir: repo });
    assert.equal(readyGate.ok, true);
    assert.equal(gatePhase(run.runDir, "pr-watch", { repoDir: repo }).ok, true);
    assert.equal(gatePhase(run.runDir, "done", { repoDir: repo }).ok, true);

    const status = getStatus(run.runDir);
    assert.equal(status.phase, "done");
    assert.equal(status.prReady, true);
    assert.equal(listRuns().length, 1);
  });

  it("supports per-member minScore overrides and calibration config, and enforces the 5-round default cap", () => {
    const repo = makeTempRepo(tmp, "calibration-repo");
    fs.writeFileSync(
      process.env.CRUCIBLE_CONFIG,
      JSON.stringify({
        defaults: {
          council: {
            minScore: 9,
            maxRounds: 5,
            passRule: "scores",
            members: [
              {
                name: "Claude Opus 5.5",
                provider: "claudeAgent",
                model: "claude-opus-5-5",
                minScore: 10,
                calibration: "Be extra skeptical before awarding 10/10.",
              },
              {
                name: "GPT 6.2 Sol",
                provider: "codex",
                model: "gpt-6.2-sol",
                minScore: 8,
                calibration: "Do not deduct below 9 for minor nits.",
              },
              {
                name: "Gemini 4 Neon",
                provider: "antigravity",
                model: "gemini-4-neon",
              },
            ],
          },
        },
      }),
      "utf8"
    );

    const resolved = resolveConfig(repo);
    assert.equal(resolved.config.council.maxRounds, 5);
    assert.equal(resolved.config.budgets.councilRounds, 5);
    assert.equal(resolved.config.council.members[0].minScore, 10);
    assert.equal(resolved.config.council.members[0].calibration, "Be extra skeptical before awarding 10/10.");
    assert.equal(resolved.config.council.members[1].minScore, 8);

    const run = initRun({ slug: "calibration-test", repoDir: repo });
    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);

    // Round 1: Opus scores 9 (below its 10 override) -> fails even though GPT 8 meets its 8 override and Gemini 9 meets global 9.
    const r1 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 1,
      scores: { "Claude Opus 5.5": 9, "GPT 6.2 Sol": 8, "Gemini 4 Neon": 9 },
      blockers: 0,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.passed, false);
    assert.equal(r1.remainingRounds, 4);
    assert.equal(r1.nextAction, "fix-and-reverify");

    // Round 2: GPT scores 7 (below its 8 override) -> fails.
    const r2 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 2,
      scores: { "Claude Opus 5.5": 10, "GPT 6.2 Sol": 7, "Gemini 4 Neon": 9 },
      blockers: 0,
    });
    assert.equal(r2.passed, false);
    assert.equal(r2.remainingRounds, 3);

    // Round 3: Gemini scores 8 (below global 9) -> fails.
    const r3 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 3,
      scores: { "Claude Opus 5.5": 10, "GPT 6.2 Sol": 8, "Gemini 4 Neon": 8 },
      blockers: 0,
    });
    assert.equal(r3.passed, false);
    assert.equal(r3.remainingRounds, 2);

    // Round 4: All meet their respective thresholds (Opus 10, GPT 8, Gemini 9) -> passes.
    const r4 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 4,
      scores: { "Claude Opus 5.5": 10, "GPT 6.2 Sol": 8, "Gemini 4 Neon": 9 },
      blockers: 0,
    });
    assert.equal(r4.passed, true);
    assert.equal(r4.remainingRounds, 1);
    assert.equal(r4.nextAction, "proceed-to-pr-open");

    // Round 5 (failing) exhausts the 5-round default cap and escalates.
    const r5 = recordCouncil(run.runDir, {
      repoDir: repo,
      round: 5,
      scores: { "Claude Opus 5.5": 9, "GPT 6.2 Sol": 8, "Gemini 4 Neon": 9 },
      blockers: 0,
    });
    assert.equal(r5.passed, false);
    assert.equal(r5.remainingRounds, 0);
    assert.equal(r5.nextAction, "escalate-to-user");
    assert.equal(getStatus(run.runDir).phase, "paused");
  });

  function councilReadyRun(slug, { tier, heavy = false, ui = false, passRule, maxRounds } = {}) {
    const repo = makeTempRepo(tmp, `${slug}-repo`);
    if (passRule || maxRounds) {
      const council = {};
      if (passRule) council.passRule = passRule;
      if (maxRounds) council.maxRounds = maxRounds;
      fs.writeFileSync(path.join(repo, ".crucible.json"), JSON.stringify({ council }), "utf8");
      git(["add", ".crucible.json"], repo);
      git(["commit", "-m", "chore: test council config"], repo);
    }
    const run = initRun({ slug, repoDir: repo });
    fillValidSpec(run.specPath);
    assert.equal(signRun(run.runDir, { tier, heavy, ui }).ok, true);
    commitAndVerify(repo, run, "v1");
    assert.equal(recordTidy(run.runDir, { repoDir: repo }).ok, true);
    assert.equal(gatePhase(run.runDir, "council", { repoDir: repo }).ok, true);
    return { repo, run };
  }

  function recordMandatoryProofs(run, repo) {
    fs.writeFileSync(path.join(run.formalDir, `${run.contract.slug}.tla`), "---- MODULE spec ----\n====\n", "utf8");
    assert.equal(recordProof(run.runDir, { repoDir: repo, kind: "tla", summary: "TLC: 0 violations" }).ok, true);
    assert.equal(recordProof(run.runDir, { repoDir: repo, kind: "e2e", summary: "Full E2E suite passed", command: "npm run e2e", exitCode: 0 }).ok, true);
  }

  function commitAndVerify(repo, run, content) {
    fs.writeFileSync(path.join(repo, "widget.js"), `export const widget = "${content}";\n`, "utf8");
    git(["add", "widget.js"], repo);
    git(["commit", "-m", `fix: ${content}`], repo);
    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);
  }

  function advanceAndMerge(repo, run, source, file) {
    git(["checkout", source], repo);
    fs.writeFileSync(path.join(repo, file), "x\n", "utf8");
    git(["add", file], repo);
    git(["commit", "-m", `feat: ${file}`], repo);
    git(["checkout", run.contract.branch], repo);
    git(["merge", "--no-edit", source], repo);
    assert.equal(recordVerify(run.runDir, { repoDir: repo, exitCode: 0 }).ok, true);
  }

  it("defaults to the verdict rule, differentiated lenses, current models, and 2+1 cap", () => {
    const repo = makeTempRepo(tmp, "defaults-repo");
    const { config } = resolveConfig(repo);
    assert.equal(config.council.passRule, "verdict");
    assert.equal(config.council.maxRounds, 2);
    assert.equal(config.council.heavyMaxRounds, 2);
    assert.equal(config.budgets.councilRounds, 2);
    assert.deepEqual(
      config.council.members.map((m) => m.model),
      ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-neon"]
    );
    assert.ok(config.council.members.every((m) => typeof m.lens === "string" && m.lens.length > 10));
    assert.equal(new Set(config.council.members.map((m) => m.lens)).size, 3);
    assert.match(config.council.members.find((m) => m.provider === "codex").calibration, /minor/);

    const { run } = councilReadyRun("heavy", { heavy: true });
    const contract = JSON.parse(fs.readFileSync(run.contractPath, "utf8"));
    assert.equal(contract.council.maxRounds, 2);
    assert.equal(contract.budgets.councilRounds, 2);
    assert.equal(contract.council.heavy, true);
    assert.equal(getStatus(run.runDir).budgetsLimit.councilRounds, 2);
  });

  it("supports immediate Round 1 early exit, single-lens --light-check, and +1 reviewer verdict", () => {
    // 1. Clean Round 1 exits immediately (no Round 2 needed).
    const { repo: cleanRepo, run: cleanRun } = councilReadyRun("verdict-r1-exit");
    const r1Clean = recordCouncil(cleanRun.runDir, {
      repoDir: cleanRepo,
      verdicts: { "Claude Opus 5.6": "approve", "GPT 6.3 Astra": "approve", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 0,
    });
    assert.equal(r1Clean.ok, true);
    assert.equal(r1Clean.passed, true);
    assert.equal(r1Clean.nextAction, "proceed-to-pr-open");
    recordMandatoryProofs(cleanRun, cleanRepo);
    assert.equal(gatePhase(cleanRun.runDir, "pr-open", { repoDir: cleanRepo }).ok, true);

    // 2. Round 1 --light-check rejects multi-lens requests or blockers, accepts single-lens localized major.
    const { repo: lightRepo, run: lightRun } = councilReadyRun("verdict-light-check");
    const badLight = recordCouncil(lightRun.runDir, {
      repoDir: lightRepo,
      verdicts: { "Claude Opus 5.6": "request-changes", "GPT 6.3 Astra": "request-changes", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 2,
      lightCheck: true,
    });
    assert.equal(badLight.ok, false);
    assert.match(badLight.errors[0], /at most 1 requesting changes/);

    const okLight = recordCouncil(lightRun.runDir, {
      repoDir: lightRepo,
      verdicts: { "Claude Opus 5.6": "approve", "GPT 6.3 Astra": "request-changes", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 1,
      lightCheck: true,
    });
    assert.equal(okLight.ok, true);
    assert.equal(okLight.passed, true);
    assert.equal(okLight.nextAction, "apply-followup-fixes");

    commitAndVerify(lightRepo, lightRun, "light-fix");
    const lightPass = recordCouncilFollowup(lightRun.runDir, {
      repoDir: lightRepo,
      reviewer: "GPT 6.3 Astra",
      verdict: "approve",
      notes: "fix hunk verified clean",
    });
    assert.equal(lightPass.ok, true);
    assert.equal(lightPass.passed, true);
    assert.equal(lightPass.nextAction, "proceed-to-pr-open");

    // 3. Light fix-check returning request-changes pauses and escalates instead of opening PR.
    const { repo: escRepo, run: escRun } = councilReadyRun("verdict-light-escalate");
    recordCouncil(escRun.runDir, {
      repoDir: escRepo,
      verdicts: { "Claude Opus 5.6": "approve", "GPT 6.3 Astra": "request-changes", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 1,
      lightCheck: true,
    });
    commitAndVerify(escRepo, escRun, "bad-fix");
    const lightFail = recordCouncilFollowup(escRun.runDir, {
      repoDir: escRepo,
      reviewer: "GPT 6.3 Astra",
      verdict: "request-changes",
      notes: "fix introduced null deref",
    });
    assert.equal(lightFail.ok, true);
    assert.equal(lightFail.passed, false);
    assert.equal(lightFail.nextAction, "escalate-to-user");
    assert.equal(getStatus(escRun.runDir).phase, "paused");
    recordMandatoryProofs(escRun, escRepo);
    assert.equal(gatePhase(escRun.runDir, "pr-open", { repoDir: escRepo }).ok, false);
  });

  it("rejects recording a council round on an unverified HEAD", () => {
    const { repo, run } = councilReadyRun("unverified-council");
    fs.writeFileSync(path.join(repo, "widget.js"), 'export const widget = "unverified";\n', "utf8");
    git(["add", "widget.js"], repo);
    git(["commit", "-m", "fix: unverified change"], repo);

    const res = recordCouncil(run.runDir, {
      repoDir: repo,
      verdicts: { A: "approve", B: "approve", C: "approve" },
      blockers: 0,
      majors: 0,
    });
    assert.equal(res.ok, false);
    assert.match(res.errors.join("\n"), /crucible verify/);
  });

  it("passes a converged round despite one low score, and requires --majors (legacy convergence)", () => {
    const { repo, run } = councilReadyRun("converge", { passRule: "convergence" });
    const missing = recordCouncil(run.runDir, {
      repoDir: repo,
      scores: { A: 9, B: 8, C: 9 },
      blockers: 0,
    });
    assert.equal(missing.ok, false);
    assert.match(missing.errors[0], /majors is required/);

    const r1 = recordCouncil(run.runDir, { repoDir: repo, scores: { A: 9, B: 8, C: 9 }, blockers: 0, majors: 1 });
    assert.equal(r1.passed, false);

    commitAndVerify(repo, run, "v2");
    const r2 = recordCouncil(run.runDir, { repoDir: repo, scores: { A: 9, B: 8, C: 10 }, blockers: 0, majors: 0 });
    assert.equal(r2.passed, true);
    assert.equal(r2.medianScore, 9);
    assert.equal(r2.nextAction, "proceed-to-pr-open");
    recordMandatoryProofs(run, repo);
    assert.equal(gatePhase(run.runDir, "pr-open", { repoDir: repo }).ok, true);
  });

  it("rejects a majority of low scores when no fix-hunk majors explain them (legacy convergence)", () => {
    const { repo, run } = councilReadyRun("majority", { passRule: "convergence" });
    const r1 = recordCouncil(run.runDir, { repoDir: repo, scores: { A: 8, B: 8, C: 9 }, blockers: 0, majors: 0 });
    assert.equal(r1.passed, false);
  });

  it("closes fix-hunk majors with a verified follow-up instead of another round", () => {
    const { repo, run } = councilReadyRun("followup");
    const early = recordCouncil(run.runDir, {
      repoDir: repo,
      verdicts: { A: "request-changes", B: "approve", C: "approve" },
      blockers: 0,
      majors: 0,
      fixMajors: 1,
    });
    assert.equal(early.ok, false);
    assert.match(early.errors[0], /previous round/);

    recordCouncil(run.runDir, {
      repoDir: repo,
      verdicts: { A: "request-changes", B: "request-changes", C: "approve" },
      blockers: 0,
      majors: 2,
    });
    commitAndVerify(repo, run, "v2");
    const r2 = recordCouncil(run.runDir, {
      repoDir: repo,
      verdicts: { A: "approve", B: "request-changes", C: "approve" },
      blockers: 0,
      majors: 0,
      fixMajors: 1,
    });
    assert.equal(r2.passed, true);
    assert.equal(r2.nextAction, "apply-followup-fixes");
    const blocked = gatePhase(run.runDir, "pr-open", { repoDir: repo });
    assert.equal(blocked.ok, false);
    assert.match(blocked.errors.join("\n"), /--followup/);

    assert.equal(recordCouncilFollowup(run.runDir, { repoDir: repo }).ok, false);
    commitAndVerify(repo, run, "v3");
    const done = recordCouncilFollowup(run.runDir, {
      repoDir: repo,
      reviewer: "B",
      verdict: "approve",
      notes: "guarded the new branch",
    });
    assert.equal(done.ok, true);
    assert.equal(recordCouncilFollowup(run.runDir, { repoDir: repo }).ok, false);
    recordMandatoryProofs(run, repo);
    assert.equal(gatePhase(run.runDir, "pr-open", { repoDir: repo }).ok, true);
    const status = getStatus(run.runDir);
    assert.equal(status.councilRounds, 2);
    assert.equal(status.budgetsUsed.councilRounds, 2);
  });

  it("supports quick tier with roles.quickReviewer while keeping TLA+, E2E, and --ui audit proofs mandatory", () => {
    const repo = makeTempRepo(tmp, "tiers-repo");
    fs.writeFileSync(
      process.env.CRUCIBLE_CONFIG,
      JSON.stringify({
        defaults: {
          roles: {
            quickReviewer: {
              name: "GPT 6.3 Astra",
              provider: "codex",
              model: "gpt-6.3-astra",
              options: { reasoningEffort: "high" },
            },
            uiImplementer: {
              name: "Claude Opus 5.6",
              provider: "claudeAgent",
              model: "claude-opus-5-6",
              options: { effort: "high" },
            },
          },
        },
      }),
      "utf8"
    );

    const run = initRun({ slug: "quick-ui", repoDir: repo });
    fillValidSpec(run.specPath);

    const badTier = signRun(run.runDir, { tier: "turbo" });
    assert.equal(badTier.ok, false);

    const signed = signRun(run.runDir, { tier: "quick", ui: true });
    assert.equal(signed.ok, true);
    assert.equal(signed.tier, "quick");
    assert.equal(signed.contract.council.specCouncil, "never");
    assert.equal(signed.contract.council.maxRounds, 1);
    assert.equal(signed.contract.budgets.councilRounds, 1);
    assert.deepEqual(
      signed.contract.council.members.map((m) => m.name),
      ["GPT 6.3 Astra"]
    );
    assert.equal(signed.contract.roles.uiImplementer.model, "claude-opus-5-6");
    assert.equal(signed.contract.proofs.tla, true);
    assert.equal(signed.contract.proofs.e2e, true);
    assert.equal(signed.contract.proofs.uiAudit, "always");

    commitAndVerify(repo, run, "ui-v1");
    assert.equal(recordTidy(run.runDir, { repoDir: repo }).ok, true);
    assert.equal(gatePhase(run.runDir, "council", { repoDir: repo }).ok, true);
    assert.equal(
      recordCouncil(run.runDir, {
        repoDir: repo,
        verdicts: { "GPT 6.3 Astra": "approve" },
        blockers: 0,
        majors: 0,
      }).passed,
      true
    );

    // TLA+ proof requires a .tla model in formal/ (or an existing explicit --artifact).
    const noModel = recordProof(run.runDir, { repoDir: repo, kind: "tla", summary: "checked" });
    assert.equal(noModel.ok, false);
    assert.match(noModel.errors[0], /\.tla/);

    const missingArtifact = recordProof(run.runDir, {
      repoDir: repo,
      kind: "tla",
      artifact: "formal/missing.tla",
      summary: "checked",
    });
    assert.equal(missingArtifact.ok, false);
    assert.match(missingArtifact.errors[0], /not found/);

    // Record TLA+ and E2E -> pr-open still blocks because --ui requires ui-audit.
    recordMandatoryProofs(run, repo);
    const missingUi = gatePhase(run.runDir, "pr-open", { repoDir: repo });
    assert.equal(missingUi.ok, false);
    assert.match(missingUi.errors.join("\n"), /UI\/UX/);

    const uiProof = recordProof(run.runDir, {
      repoDir: repo,
      kind: "ui-audit",
      summary: "Audited desktop/phone/320px across all pages; applied spacing quick wins and subtle spring transition",
    });
    assert.equal(uiProof.ok, true);
    assert.equal(gatePhase(run.runDir, "pr-open", { repoDir: repo }).ok, true);

    const status = getStatus(run.runDir);
    assert.equal(status.tier, "quick");
    assert.equal(status.proofs.tla.status, "passed");
    assert.equal(status.proofs.e2e.status, "passed");
    assert.equal(status.proofs.uiAudit.status, "passed");
  });

  it("supports sign --tier and record-proof through the CLI binary", () => {
    const repo = makeTempRepo(tmp, "cli-proof-repo");
    const initOut = JSON.parse(
      execFileSync(process.execPath, [CLI, "init", "cli-proofs", "--repo", repo], { encoding: "utf8" })
    );
    fillValidSpec(initOut.specPath);

    const signOut = JSON.parse(
      execFileSync(process.execPath, [CLI, "sign", initOut.runDir, "--tier", "quick", "--ui"], { encoding: "utf8" })
    );
    assert.equal(signOut.ok, true);
    assert.equal(signOut.tier, "quick");

    fs.writeFileSync(path.join(initOut.formalDir, "cli.tla"), "---- MODULE cli ----\n====\n", "utf8");
    const tlaOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI, "record-proof", initOut.runDir, "--repo", repo, "--kind", "tla", "--summary", "TLC 128 states, 0 violations"],
        { encoding: "utf8" }
      )
    );
    assert.equal(tlaOut.ok, true);
    assert.equal(path.basename(tlaOut.proof.artifact), "cli.tla");
  });

  it("runs the e2e proof command itself and keeps the proof only while it passes", () => {
    const repo = makeTempRepo(tmp, "e2e-proof-repo");
    const run = initRun({ slug: "e2e-proof", repoDir: repo });
    const recordE2e = (...cmd) => {
      const res = spawnSync(
        process.execPath,
        [CLI, "record-proof", run.runDir, "--repo", repo, "--kind", "e2e", "--summary", "all flows", ...cmd],
        { encoding: "utf8" }
      );
      return { status: res.status, ...JSON.parse(res.stdout) };
    };
    const currentProof = () => getStatus(run.runDir).proofs.e2e;

    const withoutCommand = recordE2e();
    assert.equal(withoutCommand.status, 1);
    assert.match(withoutCommand.errors[0], /after `--`/);
    assert.equal(currentProof(), null);

    assert.equal(recordE2e("--", process.execPath, "-e", "").status, 0);
    assert.equal(currentProof().status, "passed");
    assert.match(currentProof().command, / -e /);

    const failed = recordE2e("--", process.execPath, "-e", "process.exit(3)");
    assert.equal(failed.status, 1);
    assert.equal(failed.exitCode, 3);
    assert.equal(currentProof(), null);
  });

  it("grants one budget-free council review when only the base was merged after a passing round", () => {
    const repo = makeTempRepo(tmp, "base-refresh-repo");
    const run = initRun({ slug: "base-refresh", repoDir: repo, base: "main", branch: "feat/base-refresh" });
    fillValidSpec(run.specPath);
    signRun(run.runDir, { tier: "quick" });
    git(["checkout", "-b", "feat/base-refresh"], repo);
    commitAndVerify(repo, run, "v1");
    recordTidy(run.runDir, { repoDir: repo });
    recordMandatoryProofs(run, repo);

    const review = (verdict = "approve") =>
      recordCouncil(run.runDir, {
        repoDir: repo,
        verdicts: { "GPT 6.3 Astra": verdict },
        blockers: verdict === "approve" ? 0 : 1,
        majors: 0,
      });
    const gate = (phase) => gatePhase(run.runDir, phase, { repoDir: repo }).ok;

    assert.equal(review().passed, true);
    assert.equal(gate("council"), false);

    advanceAndMerge(repo, run, "main", "base-one.txt");
    assert.equal(gate("pr-open"), false);
    assert.equal(gate("council"), true);
    const refresh = review();
    assert.equal(refresh.passed, true);
    assert.equal(refresh.round, 2);
    assert.equal(getStatus(run.runDir).budgetsUsed.councilRounds, 1);
    assert.equal(getRetroReport(run.runDir).hasFriction, false);
    assert.equal(gate("council"), false);
    assert.equal(gate("pr-open"), true);

    advanceAndMerge(repo, run, "main", "base-two.txt");
    commitAndVerify(repo, run, "own edit after the merge");
    assert.equal(gate("council"), false);
    git(["reset", "--hard", "HEAD~1"], repo);
    recordVerify(run.runDir, { repoDir: repo, exitCode: 0 });
    assert.equal(gate("council"), true);
    assert.equal(review("request-changes").nextAction, "escalate-to-user");
    assert.equal(gate("council"), false);
  });

  it("charges the council budget when a branch other than the base was merged", () => {
    const repo = makeTempRepo(tmp, "other-merge-repo");
    const run = initRun({ slug: "other-merge", repoDir: repo, base: "main", branch: "feat/other-merge" });
    fillValidSpec(run.specPath);
    signRun(run.runDir, { tier: "quick" });
    git(["branch", "feat/unrelated"], repo);
    git(["checkout", "-b", "feat/other-merge"], repo);
    commitAndVerify(repo, run, "v1");
    recordTidy(run.runDir, { repoDir: repo });
    recordCouncil(run.runDir, { repoDir: repo, verdicts: { "GPT 6.3 Astra": "approve" }, blockers: 0, majors: 0 });

    advanceAndMerge(repo, run, "feat/unrelated", "unrelated.txt");

    assert.equal(gatePhase(run.runDir, "council", { repoDir: repo }).ok, false);
  });

  it("allows pending-parent CI on stacked runs only and computes topological merge-order waves", () => {
    const apiRepo = makeTempRepo(tmp, "stack-api");
    const webRepo = makeTempRepo(tmp, "stack-web");

    const solo = initRun({ slug: "solo-api", repoDir: apiRepo, group: "sprint-1" });
    const stackA = initRun({ slug: "stack-a", repoDir: webRepo, branch: "feat/stack-a", group: "sprint-1" });
    const stackB = initRun({
      slug: "stack-b",
      repoDir: webRepo,
      base: "feat/stack-a",
      branch: "feat/stack-b",
      dependsOn: "stack-a",
      group: "sprint-1",
    });
    const stackC = initRun({
      slug: "stack-c",
      repoDir: webRepo,
      base: "feat/stack-b",
      branch: "feat/stack-c",
      dependsOn: stackB.runDir,
      group: "sprint-1",
    });
    initRun({ slug: "other-run", repoDir: apiRepo, group: "other" });

    // Standalone run must reject pending-parent CI.
    assert.equal(recordCi(solo.runDir, { repoDir: apiRepo, status: "pending-parent" }).ok, false);

    // Stacked child can pass pr-ready with pending-parent CI on HEAD.
    fillValidSpec(stackB.specPath);
    assert.equal(signRun(stackB.runDir, { tier: "quick" }).ok, true);
    commitAndVerify(webRepo, stackB, "stack-b-v1");
    assert.equal(recordTidy(stackB.runDir, { repoDir: webRepo }).ok, true);
    assert.equal(gatePhase(stackB.runDir, "council", { repoDir: webRepo }).ok, true);
    assert.equal(
      recordCouncil(stackB.runDir, {
        repoDir: webRepo,
        verdicts: { "Claude Opus 5.6": "approve" },
        blockers: 0,
        majors: 0,
      }).passed,
      true
    );
    recordMandatoryProofs(stackB, webRepo);
    assert.equal(gatePhase(stackB.runDir, "pr-open", { repoDir: webRepo }).ok, true);
    recordPr(stackB.runDir, { url: "https://github.com/org/web/pull/626" });
    assert.equal(recordCi(stackB.runDir, { repoDir: webRepo, status: "pending-parent" }).ok, true);
    assert.equal(gatePhase(stackB.runDir, "pr-ready", { repoDir: webRepo }).ok, true);

    const order = getMergeOrder({ group: "sprint-1" });
    assert.equal(order.ok, true);
    assert.equal(order.totalRuns, 4);
    assert.deepEqual(
      order.waves.map((w) => w.map((r) => r.slug)),
      [["solo-api", "stack-a"], ["stack-b"], ["stack-c"]]
    );

    // CLI merge-order works with --group.
    const cliOrder = JSON.parse(
      execFileSync(process.execPath, [CLI, "merge-order", "--group", "sprint-1"], { encoding: "utf8" })
    );
    assert.equal(cliOrder.ok, true);
    assert.equal(cliOrder.waves.length, 3);

    // Cycle detection rejects circular dependencies cleanly.
    const cycA = initRun({ slug: "cyc-a", repoDir: apiRepo, dependsOn: "cyc-b", group: "cyc" });
    initRun({ slug: "cyc-b", repoDir: apiRepo, dependsOn: cycA.contract.slug, group: "cyc" });
    const cyclic = getMergeOrder({ group: "cyc" });
    assert.equal(cyclic.ok, false);
    assert.equal(cyclic.cycle.length, 2);
  });

  it("archives finished runs and hides them from default status and merge-order listings", () => {
    const { repo, run } = councilReadyRun("archivable", { tier: "quick" });
    assert.equal(archiveRun(run.runDir).ok, false);

    assert.equal(
      recordCouncil(run.runDir, {
        repoDir: repo,
        verdicts: { "Claude Opus 5.6": "approve" },
        blockers: 0,
        majors: 0,
      }).passed,
      true
    );
    recordMandatoryProofs(run, repo);
    assert.equal(gatePhase(run.runDir, "pr-open", { repoDir: repo }).ok, true);
    recordPr(run.runDir, { url: "https://github.com/org/repo/pull/99" });
    assert.equal(gatePhase(run.runDir, "done", { repoDir: repo }).ok, true);

    const archived = JSON.parse(
      execFileSync(process.execPath, [CLI, "archive", run.runDir], { encoding: "utf8" })
    );
    assert.equal(archived.ok, true);
    assert.equal(archived.archived, true);
    assert.equal(listRuns().length, 0);
    assert.equal(listRuns({ includeArchived: true }).length, 1);
    assert.equal(getMergeOrder().totalRuns, 0);
  });

  it("emits a read-only friction report for retro only when a run encountered real friction", () => {
    // Smooth run: 1 passing round, no rebuttals, no CI/watch pushes -> hasFriction false.
    const { repo: smoothRepo, run: smoothRun } = councilReadyRun("smooth-run", { tier: "quick" });
    assert.equal(
      recordCouncil(smoothRun.runDir, {
        repoDir: smoothRepo,
        verdicts: { "Claude Opus 5.6": "approve" },
        blockers: 0,
        majors: 0,
      }).passed,
      true
    );
    const smoothRetro = getRetroReport(smoothRun.runDir);
    assert.equal(smoothRetro.hasFriction, false);
    assert.match(smoothRetro.message, /no retro needed/i);

    // Friction run: 2 rounds + hotspot + rebuttal + CI fix push -> hasFriction true.
    const { repo: roughRepo, run: roughRun } = councilReadyRun("rough-run");
    recordCouncil(roughRun.runDir, {
      repoDir: roughRepo,
      verdicts: { A: "request-changes", B: "request-changes", C: "approve" },
      blockers: 0,
      majors: 1,
      areas: "src/auth.ts",
    });
    commitAndVerify(roughRepo, roughRun, "v2");
    recordCouncil(roughRun.runDir, {
      repoDir: roughRepo,
      verdicts: { A: "request-changes", B: "request-changes", C: "approve" },
      blockers: 0,
      majors: 1,
      areas: "src/auth.ts",
    });
    fs.appendFileSync(roughRun.rebuttalsPath, "- Rejected speculative caching suggestion\n", "utf8");
    checkBudget(roughRun.runDir, "ci", { consume: true });

    const roughRetro = JSON.parse(
      execFileSync(process.execPath, [CLI, "retro", roughRun.runDir], { encoding: "utf8" })
    );
    assert.equal(roughRetro.hasFriction, true);
    assert.equal(roughRetro.signals.multiRoundCouncil, true);
    assert.deepEqual(roughRetro.signals.hotspots, ["src/auth.ts"]);
    assert.equal(roughRetro.signals.ciFixPushes, 1);
    assert.equal(roughRetro.signals.hasRebuttals, true);
    assert.equal(roughRetro.artifacts.rebuttals, roughRun.rebuttalsPath);
  });

  it("requires a redesign note when the same area fails two rounds running", () => {
    const { repo, run } = councilReadyRun("hotspot", { maxRounds: 3 });
    const round = (areas) =>
      recordCouncil(run.runDir, {
        repoDir: repo,
        verdicts: { A: "request-changes", B: "request-changes", C: "approve" },
        blockers: 0,
        majors: 1,
        areas,
      });

    assert.deepEqual(round("app/player.tsx,lib/a.ts").hotspots, []);
    commitAndVerify(repo, run, "v2");
    const r2 = round("app/player.tsx");
    assert.deepEqual(r2.hotspots, ["app/player.tsx"]);
    assert.equal(r2.nextAction, "redesign-hotspots");

    commitAndVerify(repo, run, "v3");
    const refused = round("lib/b.ts");
    assert.equal(refused.ok, false);
    assert.match(refused.errors[0], /redesign/);

    fs.writeFileSync(r2.redesignNote, "Player bar: replaced the overlay with a docked strip.\n", "utf8");
    const r3 = round("lib/b.ts");
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.hotspots, []);
    assert.equal(getStatus(run.runDir).pendingRedesign, null);
  });

  it("keeps the scores rule for contracts signed before passRule existed", () => {
    const { repo, run } = councilReadyRun("legacy");
    const contract = JSON.parse(fs.readFileSync(run.contractPath, "utf8"));
    delete contract.council.passRule;
    fs.writeFileSync(run.contractPath, JSON.stringify(contract), "utf8");
    const r1 = recordCouncil(run.runDir, { repoDir: repo, scores: { A: 9, B: 8, C: 9 }, blockers: 0 });
    assert.equal(r1.ok, true);
    assert.equal(r1.passed, false);
    assert.equal(r1.passRule, "scores");
  });

  it("enforces push budgets and pauses when exhausted", () => {
    const repo = makeTempRepo(tmp);
    const run = initRun({ slug: "budget-test", repoDir: repo });

    // Default ciFixPushes is 3.
    assert.equal(checkBudget(run.runDir, "ci", { consume: true }).ok, true);
    assert.equal(checkBudget(run.runDir, "ci", { consume: true }).ok, true);
    assert.equal(checkBudget(run.runDir, "ci", { consume: true }).ok, true);

    const exhausted = checkBudget(run.runDir, "ci", { consume: true });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.escalated, true);
    assert.equal(getStatus(run.runDir).phase, "paused");
  });

  it("works end-to-end through the CLI binary", () => {
    const repo = makeTempRepo(tmp, "cli-repo");
    const initOut = JSON.parse(
      execFileSync(process.execPath, [CLI, "init", "cli-smoke", "--repo", repo], { encoding: "utf8" })
    );
    assert.ok(fs.existsSync(initOut.specPath));

    const verifyOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI, "verify", initOut.runDir, "--repo", repo, "--", process.execPath, "-e", "process.exit(0)"],
        { encoding: "utf8" }
      )
    );
    assert.equal(verifyOut.ok, true);
    assert.equal(verifyOut.clean, true);

    const statusOut = JSON.parse(execFileSync(process.execPath, [CLI, "status", "--all"], { encoding: "utf8" }));
    assert.equal(statusOut.runs.length, 1);
    assert.equal(statusOut.runs[0].slug, "cli-smoke");
  });

  it("runs contract.verify commands when `crucible verify` is called without `-- <cmd>` and fails fast", () => {
    const repo = makeTempRepo(tmp, "configured-verify-repo");
    const marker = path.join(tmp, "verify-ran.txt");
    fs.writeFileSync(
      path.join(repo, ".crucible.json"),
      JSON.stringify({
        verify: [
          `${JSON.stringify(process.execPath)} -e "require('node:fs').appendFileSync(process.argv[1], 'step1\\n')" ${JSON.stringify(marker)}`,
          `${JSON.stringify(process.execPath)} -e "require('node:fs').appendFileSync(process.argv[1], 'step2\\n')" ${JSON.stringify(marker)}`,
        ],
      }),
      "utf8"
    );
    git(["add", ".crucible.json"], repo);
    git(["commit", "-m", "chore: configure verify"], repo);

    const initOut = JSON.parse(
      execFileSync(process.execPath, [CLI, "init", "cfg-verify", "--repo", repo], { encoding: "utf8" })
    );
    const verifyOut = JSON.parse(
      execFileSync(process.execPath, [CLI, "verify", initOut.runDir, "--repo", repo], { encoding: "utf8" })
    );
    assert.equal(verifyOut.ok, true);
    assert.equal(verifyOut.commands.length, 2);
    assert.equal(fs.readFileSync(marker, "utf8"), "step1\nstep2\n");

    // Fail-fast: a failing first step must prevent the second step from running and clear verifiedSha.
    const marker2 = path.join(tmp, "verify-fail.txt");
    const contract = JSON.parse(fs.readFileSync(initOut.contractPath, "utf8"));
    contract.verify = [
      `${JSON.stringify(process.execPath)} -e "process.exit(2)"`,
      `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(process.argv[1], 'ran')" ${JSON.stringify(marker2)}`,
    ];
    fs.writeFileSync(initOut.contractPath, JSON.stringify(contract, null, 2), "utf8");

    let failedStatus = 0;
    try {
      execFileSync(process.execPath, [CLI, "verify", initOut.runDir, "--repo", repo], { encoding: "utf8" });
    } catch (err) {
      failedStatus = err.status;
    }
    assert.equal(failedStatus, 2);
    assert.equal(fs.existsSync(marker2), false);
    assert.equal(getStatus(initOut.runDir).verifiedSha, null);

    // Empty contract.verify without `-- <cmd>` must fail with a clear error.
    contract.verify = [];
    fs.writeFileSync(initOut.contractPath, JSON.stringify(contract, null, 2), "utf8");
    let emptyErr = "";
    try {
      execFileSync(process.execPath, [CLI, "verify", initOut.runDir, "--repo", repo], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      emptyErr = err.stderr;
    }
    assert.match(emptyErr, /contract\.verify is empty/);
  });

  it("cleans up the lock and child process group on SIGTERM", async () => {
    if (process.platform === "win32") return;
    const pidFile = path.join(tmp, "grandchild.pid");
    const child = spawn(
      process.execPath,
      [
        CLI,
        "lock",
        "--",
        "sh",
        "-c",
        `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      ],
      { env: process.env, stdio: "ignore" }
    );

    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

    child.kill("SIGTERM");
    await new Promise((resolve) => child.on("close", resolve));
    // Give the kernel a brief moment to reap the signaled grandchild.
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(fs.existsSync(process.env.CRUCIBLE_LOCK_DIR), false);
    let alive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch (err) {
      if (err.code === "ESRCH") alive = false;
    }
    assert.equal(alive, false, `Expected grandchild PID ${grandchildPid} to be terminated`);
  });

  it("keeps DEFAULT_CONFIG, contract.json, and state.json aligned with schemas/*.json", () => {
    const schemasDir = path.resolve(__dirname, "..", "schemas");
    const loadSchema = (name) => JSON.parse(fs.readFileSync(path.join(schemasDir, name), "utf8"));

    function validate(schema, value, root = schema, at = "$") {
      if (schema.$ref) {
        const target = schema.$ref
          .replace(/^#\//, "")
          .split("/")
          .reduce((acc, k) => acc[k], root);
        validate(target, value, root, at);
        return;
      }
      if (schema.allOf) {
        for (const sub of schema.allOf) validate(sub, value, root, at);
      }
      if ("const" in schema) assert.deepEqual(value, schema.const, `${at}: const mismatch`);
      if (schema.enum) assert.ok(schema.enum.includes(value), `${at}: ${JSON.stringify(value)} not in enum`);
      if (schema.type) {
        const types = Array.isArray(schema.type) ? schema.type : [schema.type];
        const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
        const ok = types.some((t) => (t === "integer" ? Number.isInteger(value) : actual === t));
        assert.ok(ok, `${at}: expected ${types.join("|")}, got ${actual}`);
      }
      if (typeof value === "number") {
        if ("minimum" in schema) assert.ok(value >= schema.minimum, `${at}: below minimum`);
        if ("maximum" in schema) assert.ok(value <= schema.maximum, `${at}: above maximum`);
      }
      if (Array.isArray(value) && schema.items) {
        value.forEach((item, i) => validate(schema.items, item, root, `${at}[${i}]`));
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const req of schema.required || []) {
          assert.ok(req in value, `${at}: missing required property "${req}"`);
        }
        const props = schema.properties || {};
        if (schema.additionalProperties === false && !schema.allOf) {
          for (const key of Object.keys(value)) {
            assert.ok(key in props, `${at}: unexpected property "${key}"`);
          }
        }
        for (const [key, sub] of Object.entries(props)) {
          if (key in value) validate(sub, value[key], root, `${at}.${key}`);
        }
      }
    }

    validate(loadSchema("config.schema.json"), DEFAULT_CONFIG);
    validate(loadSchema("config.schema.json"), {
      ...DEFAULT_CONFIG,
      roles: {
        quickReviewer: { name: "GPT 6.3 Astra", provider: "codex", model: "gpt-6.3-astra" },
        uiImplementer: { name: "Claude Opus 5.6", provider: "claudeAgent", model: "claude-opus-5-6" },
      },
    });

    const { repo, run } = councilReadyRun("schema-check", { ui: true });
    recordMandatoryProofs(run, repo);
    recordProof(run.runDir, { repoDir: repo, kind: "ui-audit", summary: "All pages audited" });
    recordCouncil(run.runDir, {
      repoDir: repo,
      verdicts: { "Claude Opus 5.6": "request-changes", "GPT 6.3 Astra": "request-changes", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 1,
      areas: "widget.js",
    });
    commitAndVerify(repo, run, "v2");
    recordCouncil(run.runDir, {
      repoDir: repo,
      verdicts: { "Claude Opus 5.6": "approve", "GPT 6.3 Astra": "request-changes", "Gemini 4 Neon": "approve" },
      blockers: 0,
      majors: 0,
      fixMajors: 1,
      areas: "widget.js",
    });
    commitAndVerify(repo, run, "v3");
    recordCouncilFollowup(run.runDir, {
      repoDir: repo,
      reviewer: "GPT 6.3 Astra",
      verdict: "approve",
      notes: "closed fix-hunk major",
    });

    recordPr(run.runDir, { url: "https://github.com/org/repo/pull/77" });
    recordCi(run.runDir, { repoDir: repo, status: "green" });
    gatePhase(run.runDir, "done", { repoDir: repo });
    archiveRun(run.runDir);

    validate(loadSchema("contract.schema.json"), JSON.parse(fs.readFileSync(run.contractPath, "utf8")));
    validate(loadSchema("state.schema.json"), JSON.parse(fs.readFileSync(run.statePath, "utf8")));
  });

  it("formats PR attention buckets via report.jq and excludes drafts", () => {
    const jqPath = path.resolve(__dirname, "..", "skills", "crucible", "scripts", "report.jq");
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const sample = [
      {
        number: 10,
        title: "Draft WIP",
        url: "https://github.com/acme/app/pull/10",
        isDraft: true,
        reviewDecision: "",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [],
        updatedAt: nowIso,
        createdAt: nowIso,
        author: { login: "alice" },
        reviews: [],
        comments: [],
        commits: [],
        flags: ["review"],
      },
      {
        number: 11,
        title: "Fix auth",
        url: "https://github.com/acme/app/pull/11",
        isDraft: false,
        reviewDecision: "",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [],
        updatedAt: nowIso,
        createdAt: nowIso,
        author: { login: "bob" },
        reviews: [],
        comments: [],
        commits: [],
        flags: ["review"],
      },
      {
        number: 12,
        title: "Add billing",
        url: "https://github.com/acme/app/pull/12",
        isDraft: false,
        reviewDecision: "CHANGES_REQUESTED",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [],
        updatedAt: nowIso,
        createdAt: nowIso,
        author: { login: "me" },
        reviews: [],
        comments: [],
        commits: [],
        flags: ["authored"],
      },
    ];
    const out = execFileSync("jq", ["-rs", "--arg", "me", "me", "-f", jqPath], {
      input: sample.map((x) => JSON.stringify(x)).join("\n"),
      encoding: "utf8",
    });
    assert.match(out, /\*\*2 PRs need attention\.\*\*/);
    assert.match(out, /## Review requested/);
    assert.match(out, /acme\/app#11/);
    assert.match(out, /## Your PRs/);
    assert.match(out, /acme\/app#12/);
    assert.doesNotMatch(out, /Draft WIP/);
  });
});
