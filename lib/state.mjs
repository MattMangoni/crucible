import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "./config.mjs";
import {
  expandHome,
  getGitSnapshot,
  getStateRoot,
  onlyMergesBase,
  readJsonIfExists,
  repoKey,
  sanitizeSlug,
  tryGitTopLevel,
  writeJsonAtomic,
} from "./paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_SPEC = path.resolve(__dirname, "..", "templates", "spec.md");

const BUDGET_MAP = {
  council: "councilRounds",
  ci: "ciFixPushes",
  watch: "prWatchPushes",
};

const VALID_TIERS = new Set(["quick", "standard", "heavy"]);
const VALID_PROOF_KINDS = new Set(["tla", "e2e", "ui-audit"]);

const PROOF_FIELD_MAP = {
  tla: "tla",
  e2e: "e2e",
  "ui-audit": "uiAudit",
};

const VALID_PHASES = new Set([
  "grill",
  "implement",
  "tidy",
  "council",
  "pr-open",
  "pr-ready",
  "pr-watch",
  "paused",
  "done",
]);

function loadRun(runDir) {
  const dir = path.resolve(expandHome(runDir));
  const contractPath = path.join(dir, "contract.json");
  const statePath = path.join(dir, "state.json");
  const contract = readJsonIfExists(contractPath);
  const state = readJsonIfExists(statePath);
  if (!contract || !state) {
    throw new Error(`Not a valid crucible run directory: ${dir}`);
  }
  return { dir, contractPath, statePath, contract, state };
}

function resolveWorkdir(contract, explicitRepo) {
  if (explicitRepo) return path.resolve(expandHome(explicitRepo));
  const cwdTop = tryGitTopLevel(process.cwd());
  if (cwdTop) return cwdTop;
  return contract.repo;
}

export function getVerifyCommands(runDir) {
  const { contract } = loadRun(runDir);
  return Array.isArray(contract.verify) ? contract.verify.filter((c) => typeof c === "string" && c.trim()) : [];
}

export function initRun({
  slug,
  repoDir = process.cwd(),
  base = "origin/main",
  branch = "",
  ticket = null,
  dependsOn = null,
  group = null,
  markReady = null,
  force = false,
}) {
  const cleanSlug = sanitizeSlug(slug);
  const { repoRoot, canonicalRepoRoot, config, sources } = resolveConfig(repoDir);
  const runDir = path.join(getStateRoot(), repoKey(canonicalRepoRoot), cleanSlug);

  if (fs.existsSync(runDir) && !force) {
    throw new Error(`Run already exists at ${runDir} (pass --force to overwrite)`);
  }

  fs.mkdirSync(path.join(runDir, "council"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "formal"), { recursive: true });

  const resolvedBranch = branch || `feat/${cleanSlug}`;
  if (typeof markReady === "boolean") {
    config.pr.markReadyOnGreen = markReady;
  }

  const now = new Date().toISOString();
  const contract = {
    version: 1,
    slug: cleanSlug,
    repo: repoRoot,
    canonicalRepo: canonicalRepoRoot,
    tier: "standard",
    base,
    branch: resolvedBranch,
    ticket: ticket || null,
    dependsOn: dependsOn || null,
    group: group || null,
    createdAt: now,
    signedAt: null,
    configSources: sources,
    ...config,
  };

  const state = {
    version: 1,
    slug: cleanSlug,
    repo: repoRoot,
    phase: "grill",
    previousPhase: null,
    updatedAt: now,
    verifiedSha: null,
    verifiedClean: false,
    verifiedAt: null,
    proofs: {
      tla: null,
      e2e: null,
      uiAudit: null,
    },
    tidySha: null,
    tidySummary: null,
    councilPassed: false,
    councilSha: null,
    councilRounds: [],
    councilFollowup: null,
    pendingRedesign: null,
    prUrl: null,
    prReady: false,
    ciStatus: null,
    ciSha: null,
    pauseReason: null,
    archived: false,
    archivedAt: null,
    budgetsUsed: {
      councilRounds: 0,
      ciFixPushes: 0,
      prWatchPushes: 0,
    },
  };

  const template = fs.readFileSync(TEMPLATE_SPEC, "utf8");
  const specText = template
    .replace("<title>", cleanSlug)
    .replace("<slug>", cleanSlug)
    .replace("<repo>", repoRoot)
    .replace("<base>", base)
    .replace("<branch>", resolvedBranch)
    .replace("<ticket-url-or-none>", ticket || "none");

  fs.writeFileSync(path.join(runDir, "spec.md"), specText, "utf8");
  fs.writeFileSync(path.join(runDir, "rebuttals.md"), "# Council Rebuttals\n\n", "utf8");
  writeJsonAtomic(path.join(runDir, "contract.json"), contract);
  writeJsonAtomic(path.join(runDir, "state.json"), state);

  return {
    runDir,
    formalDir: path.join(runDir, "formal"),
    specPath: path.join(runDir, "spec.md"),
    contractPath: path.join(runDir, "contract.json"),
    statePath: path.join(runDir, "state.json"),
    rebuttalsPath: path.join(runDir, "rebuttals.md"),
    contract,
    state,
  };
}

function validateSpecReady(specText) {
  const errors = [];
  if (!specText || specText.trim().length < 80) {
    errors.push("spec.md is empty or too short.");
    return errors;
  }
  const stripped = specText.replace(/<!--[\s\S]*?-->/g, "");
  const goalMatch = stripped.match(/##\s+Problem & Goal\s*\n([\s\S]*?)(?:\n##\s|$)/);
  if (!goalMatch || goalMatch[1].trim().length < 15) {
    errors.push("spec.md is missing content under '## Problem & Goal'.");
  }
  const acMatch = stripped.match(/##\s+Acceptance Criteria\s*\n([\s\S]*?)(?:\n##\s|$)/);
  const acLines = (acMatch?.[1] || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^-\s+\[[ xX]\]\s+\S+/.test(l));
  if (acLines.length === 0) {
    errors.push("spec.md needs at least one concrete checklist item under '## Acceptance Criteria'.");
  }
  return errors;
}

export function signRun(
  runDir,
  { base, branch, ticket, dependsOn, group, tier, heavy = false, ui = false } = {}
) {
  const { dir, contractPath, statePath, contract, state } = loadRun(runDir);
  const specPath = path.join(dir, "spec.md");
  const specText = fs.existsSync(specPath) ? fs.readFileSync(specPath, "utf8") : "";
  const specErrors = validateSpecReady(specText);
  if (specErrors.length > 0) {
    return { ok: false, errors: specErrors };
  }

  const resolvedTier = tier || (heavy ? "heavy" : contract.tier || "standard");
  if (!VALID_TIERS.has(resolvedTier)) {
    return {
      ok: false,
      errors: [`Invalid tier "${resolvedTier}". Expected one of: quick, standard, heavy.`],
    };
  }

  const now = new Date().toISOString();
  if (base) contract.base = base;
  if (branch) contract.branch = branch;
  if (ticket !== undefined) contract.ticket = ticket;
  if (dependsOn !== undefined) contract.dependsOn = dependsOn || null;
  if (group !== undefined) contract.group = group || null;

  contract.tier = resolvedTier;
  if (resolvedTier === "quick") {
    contract.council.specCouncil = "never";
    contract.council.maxRounds = Math.min(contract.council.maxRounds, contract.council.quickMaxRounds ?? 1);
    contract.budgets.councilRounds = Math.min(contract.budgets.councilRounds, contract.council.maxRounds);
    const reviewer = contract.roles?.quickReviewer || contract.council.members?.[0];
    if (reviewer) contract.council.members = [structuredClone(reviewer)];
  } else if (resolvedTier === "heavy") {
    contract.council.heavy = true;
    contract.council.specCouncil = "always";
    contract.council.maxRounds = Math.min(contract.council.maxRounds, contract.council.heavyMaxRounds ?? 3);
    contract.budgets.councilRounds = Math.min(contract.budgets.councilRounds, contract.council.maxRounds);
  }

  if (ui) {
    contract.proofs = { tla: true, e2e: true, ...contract.proofs, uiAudit: "always" };
  }

  contract.signedAt = now;

  state.previousPhase = state.phase;
  state.phase = "implement";
  state.pauseReason = null;
  state.updatedAt = now;

  let nextSpec = specText;
  if (nextSpec.includes("- **Signed off:** pending")) {
    nextSpec = nextSpec.replace("- **Signed off:** pending", `- **Signed off:** ${now}`);
  }
  if (nextSpec.includes("- **Tier:** <tier>")) {
    nextSpec = nextSpec.replace("- **Tier:** <tier>", `- **Tier:** ${resolvedTier}`);
  }
  if (nextSpec !== specText) {
    fs.writeFileSync(specPath, nextSpec, "utf8");
  }

  writeJsonAtomic(contractPath, contract);
  writeJsonAtomic(statePath, state);
  return { ok: true, signedAt: now, tier: resolvedTier, phase: state.phase, contract };
}

export function recordProof(
  runDir,
  { repoDir, kind, artifact = null, summary = "", command = null, exitCode = null } = {}
) {
  if (!VALID_PROOF_KINDS.has(kind)) {
    throw new Error(`Unknown proof kind "${kind}". Expected one of: tla, e2e, ui-audit.`);
  }
  const { dir, statePath, contract, state } = loadRun(runDir);
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  const field = PROOF_FIELD_MAP[kind];
  if (!state.proofs) state.proofs = { tla: null, e2e: null, uiAudit: null };

  if (command && exitCode !== 0) {
    state.proofs[field] = null;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath, state);
    return { ok: false, kind, exitCode, errors: [`Proof command failed (exit ${exitCode}): ${command}`] };
  }

  const errors = [];

  if (kind === "e2e" && !command) {
    errors.push("The e2e proof must be run by Crucible: pass the test command after `--`.");
  }
  if (!snap.clean) {
    errors.push("Working tree must be clean when recording verification proof.");
  }
  if (!summary || !String(summary).trim()) {
    errors.push("--summary is required to record what the proof verified.");
  }
  let resolvedArtifact = null;
  if (artifact) {
    resolvedArtifact = path.isAbsolute(artifact)
      ? artifact
      : fs.existsSync(path.resolve(dir, artifact))
        ? path.resolve(dir, artifact)
        : path.resolve(workdir, artifact);
    if (!fs.existsSync(resolvedArtifact)) {
      errors.push(`Proof artifact not found: ${artifact}`);
    }
  } else if (kind === "tla") {
    const formalDir = path.join(dir, "formal");
    const tlaFiles = fs.existsSync(formalDir)
      ? fs.readdirSync(formalDir).filter((f) => f.endsWith(".tla"))
      : [];
    if (tlaFiles.length === 0) {
      errors.push(`TLA+ proof requires a .tla model in ${formalDir} or an explicit --artifact path.`);
    } else {
      resolvedArtifact = path.join(formalDir, tlaFiles[0]);
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const now = new Date().toISOString();
  state.proofs[field] = {
    sha: snap.head,
    status: "passed",
    ...(command ? { command } : {}),
    artifact: resolvedArtifact,
    summary: String(summary).trim(),
    recordedAt: now,
  };
  state.updatedAt = now;
  writeJsonAtomic(statePath, state);
  return { ok: true, kind, proof: state.proofs[field] };
}

export function recordVerify(runDir, { repoDir, exitCode }) {
  const { statePath, contract, state } = loadRun(runDir);
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  const now = new Date().toISOString();

  if (exitCode !== 0) {
    state.verifiedSha = null;
    state.verifiedClean = false;
    state.verifiedAt = now;
    state.updatedAt = now;
    writeJsonAtomic(statePath, state);
    return { ok: false, exitCode, head: snap.head, clean: snap.clean };
  }

  state.verifiedSha = snap.head;
  state.verifiedClean = snap.clean;
  state.verifiedAt = now;
  state.updatedAt = now;
  writeJsonAtomic(statePath, state);
  return { ok: true, exitCode: 0, head: snap.head, clean: snap.clean };
}

export function recordTidy(runDir, { repoDir, summary = "" } = {}) {
  const { statePath, contract, state } = loadRun(runDir);
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  if (!snap.clean) {
    return {
      ok: false,
      errors: ["Working tree must be clean (commit tidy edits first) before recording tidy."],
    };
  }
  const now = new Date().toISOString();
  state.tidySha = snap.head;
  state.tidySummary = summary || "completed";
  state.updatedAt = now;
  writeJsonAtomic(statePath, state);
  return { ok: true, tidySha: snap.head, tidySummary: state.tidySummary };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const isCount = (value) => Number.isInteger(value) && value >= 0;

function normalizeVerdicts(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length === 0) {
    return null;
  }
  const normalized = {};
  for (const [name, val] of Object.entries(raw)) {
    const clean = String(val || "")
      .trim()
      .toLowerCase()
      .replace(/_/g, "-");
    if (clean !== "approve" && clean !== "request-changes") {
      return null;
    }
    normalized[name] = clean;
  }
  return normalized;
}

function parseAreas(areas) {
  if (areas === undefined || areas === null) return [];
  const list = Array.isArray(areas) ? areas : String(areas).split(",");
  return [...new Set(list.map((a) => String(a).trim()).filter(Boolean))];
}

/** Areas that drew accepted findings in each of the last `window` rounds, this one included. */
function findHotspots(previousRounds, areas, window) {
  const recent = previousRounds.slice(-(window - 1));
  if (recent.length < window - 1) return [];
  return areas.filter((area) => recent.every((r) => (r.areas || []).includes(area)));
}

/** A merge of the base after a passing round earns one review that does not consume the round budget. */
function isBaseRefresh(contract, state, workdir) {
  const followupPending = state.councilFollowup && !state.councilFollowup.sha;
  return state.councilPassed && !followupPending && onlyMergesBase(workdir, state.councilSha, contract.base);
}

function redesignNotePath(runDir, round) {
  return path.join(runDir, "council", `redesign-${round}.md`);
}

export function recordCouncil(
  runDir,
  { repoDir, round, scores = null, verdicts = null, blockers, majors, fixMajors = 0, lightCheck = false, areas, notes = null }
) {
  const { dir, statePath, contract, state } = loadRun(runDir);
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  // Contracts signed before passRule existed keep the rule they were signed under.
  const passRule = contract.council.passRule ?? "scores";
  const previousRounds = state.councilRounds.filter((r) => !r.followup);
  const errors = [];

  if (!snap.clean) {
    errors.push("Working tree must be clean when recording a council round.");
  }
  if (!snap.head || state.verifiedSha !== snap.head || !state.verifiedClean) {
    errors.push(
      `HEAD (${snap.head || "none"}) has not passed clean verification (verifiedSha=${state.verifiedSha || "none"}, clean=${state.verifiedClean}). Run \`crucible verify\` first.`
    );
  }
  if (!isCount(blockers)) {
    errors.push("blockers must be a non-negative integer.");
  }

  let cleanVerdicts = null;
  if (verdicts !== null && verdicts !== undefined) {
    cleanVerdicts = normalizeVerdicts(verdicts);
    if (!cleanVerdicts) {
      errors.push("verdicts must map each member name to 'approve' or 'request-changes'.");
    }
  } else if (passRule === "verdict") {
    errors.push("verdicts is required under the verdict pass rule (map member name to 'approve' or 'request-changes').");
  }

  const hasScores = scores !== null && scores !== undefined && typeof scores === "object" && !Array.isArray(scores) && Object.keys(scores).length > 0;
  if (passRule !== "verdict") {
    if (!hasScores) {
      errors.push("scores must be a non-empty JSON object mapping member name to numeric score.");
    } else if (!Object.values(scores).every((v) => typeof v === "number" && Number.isFinite(v))) {
      errors.push("every score must be a finite number.");
    }
  } else if (scores !== null && scores !== undefined) {
    if (typeof scores !== "object" || Array.isArray(scores) || !Object.values(scores).every((v) => typeof v === "number" && Number.isFinite(v))) {
      errors.push("every score must be a finite number.");
    }
  }

  if (majors === undefined) {
    if (passRule === "convergence" || passRule === "verdict") {
      errors.push(`majors is required under the ${passRule} pass rule (accepted majors outside the latest fix hunks).`);
    }
  } else if (!isCount(majors)) {
    errors.push("majors must be a non-negative integer.");
  }
  if (!isCount(fixMajors)) {
    errors.push("fixMajors must be a non-negative integer.");
  } else if (fixMajors > 0 && previousRounds.length === 0) {
    errors.push("fixMajors needs a previous round: on the first round every accepted major counts as --majors.");
  }
  if (lightCheck) {
    if (passRule !== "verdict") {
      errors.push("--light-check is only supported under passRule 'verdict'.");
    } else if (blockers > 0) {
      errors.push("--light-check cannot be used when accepted blockers > 0.");
    } else if (cleanVerdicts) {
      const membersCount = Object.keys(cleanVerdicts).length;
      const requestingCount = Object.values(cleanVerdicts).filter((v) => v === "request-changes").length;
      if (membersCount < 2 || requestingCount > 1) {
        errors.push("--light-check requires at least 2 reviewers with at most 1 requesting changes.");
      }
    }
  }
  if (state.pendingRedesign) {
    const notePath = redesignNotePath(dir, state.pendingRedesign.round);
    const note = fs.existsSync(notePath) ? fs.readFileSync(notePath, "utf8").trim() : "";
    if (!note) {
      errors.push(
        `Hot spots (${state.pendingRedesign.areas.join(", ")}) need a redesign, not another patch. Write ${notePath} before recording the next round.`
      );
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const minScore = contract.council.minScore;
  const memberMinScores = new Map(
    (Array.isArray(contract.council.members) ? contract.council.members : [])
      .filter((m) => m && typeof m.name === "string" && typeof m.minScore === "number" && Number.isFinite(m.minScore))
      .map((m) => [m.name, m.minScore])
  );
  const maxRounds = Math.min(contract.council.maxRounds, contract.budgets.councilRounds);
  const nextRoundNum = Number.isInteger(round) && round > 0 ? round : previousRounds.length + 1;
  const baseRefresh = isBaseRefresh(contract, state, workdir);

  if (!baseRefresh && state.budgetsUsed.councilRounds >= maxRounds) {
    const reason = `Council round budget exhausted (${state.budgetsUsed.councilRounds}/${maxRounds}).`;
    state.previousPhase = state.phase;
    state.phase = "paused";
    state.pauseReason = reason;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath, state);
    return { ok: false, escalated: true, errors: [reason] };
  }

  const normalizedScores = hasScores ? scores : {};
  const medianScore = hasScores ? median(Object.values(normalizedScores)) : null;
  let passed;
  let followupMajors = 0;
  if (passRule === "verdict") {
    if (blockers === 0 && majors === 0) {
      passed = true;
      followupMajors = fixMajors;
    } else if (lightCheck && blockers === 0 && majors > 0) {
      passed = true;
      followupMajors = majors + fixMajors;
    } else {
      passed = false;
    }
  } else if (passRule === "convergence") {
    // Majors left only in the newest fix hunks are fixed as a follow-up instead of another full round.
    passed = blockers === 0 && majors === 0 && (fixMajors > 0 || medianScore >= minScore);
    followupMajors = passed ? fixMajors : 0;
  } else {
    passed =
      blockers === 0 &&
      Object.entries(normalizedScores).every(([name, score]) => score >= (memberMinScores.get(name) ?? minScore));
  }

  const roundAreas = parseAreas(areas);
  const hotspots = passed ? [] : findHotspots(previousRounds, roundAreas, contract.council.hotspotRounds ?? 2);
  const now = new Date().toISOString();

  if (!baseRefresh) state.budgetsUsed.councilRounds += 1;
  state.councilRounds.push({
    round: nextRoundNum,
    sha: snap.head,
    scores: normalizedScores,
    ...(medianScore !== null ? { medianScore } : {}),
    ...(cleanVerdicts ? { verdicts: cleanVerdicts } : {}),
    blockers,
    majors: isCount(majors) ? majors : null,
    fixMajors,
    ...(lightCheck ? { lightCheck: true } : {}),
    ...(baseRefresh ? { baseRefresh: true } : {}),
    areas: roundAreas,
    hotspots,
    passed,
    notes,
    recordedAt: now,
  });
  state.councilPassed = passed;
  state.councilSha = snap.head;
  state.councilFollowup = followupMajors > 0 ? { round: nextRoundNum, majors: followupMajors, sha: null } : null;
  state.pendingRedesign = hotspots.length > 0 ? { round: nextRoundNum, areas: hotspots } : null;
  state.updatedAt = now;

  const remainingRounds = Math.max(0, maxRounds - state.budgetsUsed.councilRounds);
  let nextAction = "fix-and-reverify";
  if (passed) nextAction = followupMajors > 0 ? "apply-followup-fixes" : "proceed-to-pr-open";
  else if (hotspots.length > 0) nextAction = "redesign-hotspots";

  if (!passed && remainingRounds === 0) {
    nextAction = "escalate-to-user";
    state.previousPhase = state.phase;
    state.phase = "paused";
    state.pauseReason = `Council did not pass after ${previousRounds.length + 1} rounds (blockers=${blockers}, majors=${majors ?? "n/a"}, verdicts=${JSON.stringify(cleanVerdicts)}, scores=${JSON.stringify(normalizedScores)}).`;
  }

  writeJsonAtomic(statePath, state);
  return {
    ok: true,
    passed,
    passRule,
    round: nextRoundNum,
    sha: snap.head,
    medianScore,
    verdicts: cleanVerdicts,
    followupMajors,
    hotspots,
    redesignNote: hotspots.length > 0 ? redesignNotePath(dir, nextRoundNum) : null,
    remainingRounds,
    nextAction,
    pauseReason: state.pauseReason,
  };
}

/** Records the coordinator's fixes (and optional +1 light reviewer verdict) for a converged round's follow-up. */
export function recordCouncilFollowup(runDir, { repoDir, reviewer = null, verdict = "approve", notes = null } = {}) {
  const { statePath, contract, state } = loadRun(runDir);
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  const followup = state.councilFollowup;
  const cleanVerdict = String(verdict || "approve")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
  const errors = [];

  if (!followup || followup.sha) {
    errors.push("No pending council follow-up: the last passing round left no fix-hunk majors.");
  }
  if (cleanVerdict !== "approve" && cleanVerdict !== "request-changes") {
    errors.push(`Invalid follow-up verdict "${verdict}". Expected 'approve' or 'request-changes'.`);
  }
  if (!snap.clean) errors.push("Working tree must be clean when recording a council follow-up.");
  if (followup && snap.head === state.councilSha) {
    errors.push("HEAD has not moved since the council round: commit the follow-up fixes first.");
  }
  if (state.verifiedSha !== snap.head || !state.verifiedClean) {
    errors.push(`HEAD (${snap.head}) has not passed clean verification. Run \`crucible verify\` first.`);
  }
  if (errors.length > 0) return { ok: false, errors };

  const approved = cleanVerdict === "approve";
  const now = new Date().toISOString();
  state.councilRounds.push({
    round: followup.round,
    sha: snap.head,
    scores: {},
    ...(reviewer ? { reviewer } : {}),
    verdict: cleanVerdict,
    blockers: 0,
    passed: approved,
    followup: true,
    notes,
    recordedAt: now,
  });
  state.councilFollowup = { ...followup, sha: snap.head };
  state.councilSha = snap.head;
  state.councilPassed = approved;
  if (!approved) {
    state.previousPhase = state.phase;
    state.phase = "paused";
    state.pauseReason = `Light fix-check after round ${followup.round} requested changes (${reviewer || "reviewer"}): ${notes || "see council notes"}.`;
  }
  state.updatedAt = now;
  writeJsonAtomic(statePath, state);
  return {
    ok: true,
    passed: approved,
    round: followup.round,
    sha: snap.head,
    reviewer: reviewer || null,
    verdict: cleanVerdict,
    nextAction: approved ? "proceed-to-pr-open" : "escalate-to-user",
    pauseReason: state.pauseReason,
  };
}

export function checkBudget(runDir, kind, { consume = false } = {}) {
  const field = BUDGET_MAP[kind];
  if (!field) {
    throw new Error(`Unknown budget kind "${kind}". Expected one of: ${Object.keys(BUDGET_MAP).join(", ")}`);
  }
  const { statePath, contract, state } = loadRun(runDir);
  const limit = contract.budgets[field];
  const used = state.budgetsUsed[field] ?? 0;

  if (used >= limit) {
    const reason = `Budget exhausted for ${kind} (${used}/${limit}). Pause and escalate to user.`;
    if (consume) {
      state.previousPhase = state.phase;
      state.phase = "paused";
      state.pauseReason = reason;
      state.updatedAt = new Date().toISOString();
      writeJsonAtomic(statePath, state);
    }
    return { ok: false, escalated: true, kind, used, limit, remaining: 0, reason };
  }

  const nextUsed = consume ? used + 1 : used;
  if (consume) {
    state.budgetsUsed[field] = nextUsed;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath, state);
  }
  return {
    ok: true,
    escalated: false,
    kind,
    used: nextUsed,
    limit,
    remaining: Math.max(0, limit - nextUsed),
  };
}

export function recordPr(runDir, { url, ready = null }) {
  const { statePath, state } = loadRun(runDir);
  if (!url) throw new Error("--url is required.");
  state.prUrl = url;
  if (typeof ready === "boolean") state.prReady = ready;
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(statePath, state);
  return { ok: true, prUrl: state.prUrl, prReady: state.prReady };
}

export function recordCi(runDir, { repoDir, status, sha = null }) {
  if (status !== "green" && status !== "failed" && status !== "pending-parent") {
    throw new Error("--status must be 'green', 'failed', or 'pending-parent'.");
  }
  const { statePath, contract, state } = loadRun(runDir);
  if (status === "pending-parent" && !contract.dependsOn) {
    return {
      ok: false,
      errors: ["--status pending-parent is only valid on stacked runs with contract.dependsOn set."],
    };
  }
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  state.ciStatus = status;
  state.ciSha = sha || snap.head;
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(statePath, state);
  return { ok: true, ciStatus: state.ciStatus, ciSha: state.ciSha };
}

export function pauseRun(runDir, { reason }) {
  const { statePath, state } = loadRun(runDir);
  state.previousPhase = state.phase === "paused" ? state.previousPhase : state.phase;
  state.phase = "paused";
  state.pauseReason = reason || "Paused for human input.";
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(statePath, state);
  return { ok: true, phase: state.phase, pauseReason: state.pauseReason };
}

export function gatePhase(runDir, targetPhase, { repoDir, overrideCouncil = false } = {}) {
  if (!VALID_PHASES.has(targetPhase) || targetPhase === "grill" || targetPhase === "paused") {
    throw new Error(`Invalid gate target phase: "${targetPhase}"`);
  }
  const { statePath, contract, state } = loadRun(runDir);
  const workdir = resolveWorkdir(contract, repoDir);
  const snap = getGitSnapshot(workdir);
  const errors = [];

  if (!contract.signedAt) {
    errors.push("Contract is not signed yet. Complete grilling and run `crucible sign` first.");
  }

  const requireVerifiedHead = () => {
    if (!snap.clean) errors.push(`Working tree is dirty (${snap.dirtyFiles.length} uncommitted entries).`);
    if (!snap.head) errors.push("Repository has no commits yet.");
    if (state.verifiedSha !== snap.head || !state.verifiedClean) {
      errors.push(
        `Current HEAD (${snap.head || "none"}) has not passed clean verification (verifiedSha=${state.verifiedSha || "none"}, clean=${state.verifiedClean}). Run \`crucible verify\`.`
      );
    }
  };

  if (targetPhase === "tidy") {
    requireVerifiedHead();
  } else if (targetPhase === "council") {
    requireVerifiedHead();
    if (!state.tidySha) {
      errors.push("Tidy pass has not been recorded. Run tidy and `crucible record-tidy` first.");
    }
    const maxRounds = Math.min(contract.council.maxRounds, contract.budgets.councilRounds);
    if (state.budgetsUsed.councilRounds >= maxRounds && !isBaseRefresh(contract, state, workdir)) {
      errors.push(`Council round budget exhausted (${state.budgetsUsed.councilRounds}/${maxRounds}).`);
    }
  } else if (targetPhase === "pr-open") {
    requireVerifiedHead();
    if (!state.tidySha) {
      errors.push("Tidy pass has not been recorded.");
    }
    if (contract.proofs) {
      if (contract.proofs.tla && state.proofs?.tla?.status !== "passed") {
        errors.push("TLA+ formal verification proof has not been recorded. Run `crucible record-proof --kind tla`.");
      }
      if (contract.proofs.e2e && state.proofs?.e2e?.status !== "passed") {
        errors.push("End-to-end test proof has not been recorded. Run `crucible record-proof --kind e2e`.");
      }
      if (contract.proofs.uiAudit === "always" && state.proofs?.uiAudit?.status !== "passed") {
        errors.push("UI/UX & motion audit proof has not been recorded. Run `crucible record-proof --kind ui-audit`.");
      }
    }
    if (!overrideCouncil) {
      if (!state.councilPassed) {
        errors.push("Council has not passed yet. Resolve findings and record a passing council round.");
      }
      if (state.councilFollowup && !state.councilFollowup.sha) {
        errors.push(
          `Round ${state.councilFollowup.round} left ${state.councilFollowup.majors} fix-hunk major(s). Fix, verify, then run \`crucible record-council --followup\`.`
        );
      }
      if (state.councilSha !== snap.head) {
        errors.push(
          `Council passed on ${state.councilSha || "none"}, but HEAD is ${snap.head}. Re-run council on HEAD before opening the PR.`
        );
      }
    }
  } else if (targetPhase === "pr-ready") {
    requireVerifiedHead();
    if (!contract.pr.markReadyOnGreen) {
      errors.push("Contract disables automatic mark-ready (pr.markReadyOnGreen=false).");
    }
    if (!state.prUrl) {
      errors.push("PR URL has not been recorded. Run `crucible record-pr` first.");
    }
    const ciAllowsReady =
      state.ciStatus === "green" || (Boolean(contract.dependsOn) && state.ciStatus === "pending-parent");
    if (!ciAllowsReady || state.ciSha !== snap.head) {
      errors.push(
        `CI is not recorded green on HEAD (${snap.head}) (ciStatus=${state.ciStatus}, ciSha=${state.ciSha}).`
      );
    }
  } else if (targetPhase === "pr-watch") {
    if (!state.prUrl) {
      errors.push("PR URL has not been recorded.");
    }
  } else if (targetPhase === "done") {
    if (!state.prUrl) {
      errors.push("Cannot mark done without a recorded PR URL.");
    }
  }

  if (errors.length > 0) {
    return { ok: false, targetPhase, currentPhase: state.phase, head: snap.head, errors };
  }

  state.previousPhase = state.phase;
  state.phase = targetPhase;
  state.pauseReason = null;
  if (targetPhase === "pr-ready") {
    state.prReady = true;
  }
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(statePath, state);

  return {
    ok: true,
    phase: state.phase,
    head: snap.head,
    prUrl: state.prUrl,
  };
}

export function getStatus(runDir) {
  const { dir, contract, state } = loadRun(runDir);
  return {
    runDir: dir,
    slug: state.slug,
    repo: contract.repo,
    canonicalRepo: contract.canonicalRepo || contract.repo,
    tier: contract.tier || (contract.council?.heavy ? "heavy" : "standard"),
    branch: contract.branch,
    base: contract.base,
    dependsOn: contract.dependsOn ?? null,
    group: contract.group ?? null,
    phase: state.phase,
    signedAt: contract.signedAt,
    verifiedSha: state.verifiedSha,
    verifiedClean: state.verifiedClean,
    proofs: state.proofs ?? null,
    tidySha: state.tidySha,
    councilPassed: state.councilPassed,
    councilSha: state.councilSha,
    councilRounds: state.councilRounds.filter((r) => !r.followup).length,
    councilFollowup: state.councilFollowup ?? null,
    pendingRedesign: state.pendingRedesign ?? null,
    prUrl: state.prUrl,
    prReady: state.prReady,
    ciStatus: state.ciStatus,
    ciSha: state.ciSha,
    budgetsUsed: state.budgetsUsed,
    budgetsLimit: {
      ...contract.budgets,
      councilRounds: Math.min(contract.council.maxRounds, contract.budgets.councilRounds),
    },
    pauseReason: state.pauseReason,
    archived: Boolean(state.archived),
    archivedAt: state.archivedAt ?? null,
    updatedAt: state.updatedAt,
  };
}

export function listRuns({ includeArchived = false, group = null } = {}) {
  const root = getStateRoot();
  if (!fs.existsSync(root)) return [];
  const results = [];
  for (const repoEntry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!repoEntry.isDirectory()) continue;
    const repoPath = path.join(root, repoEntry.name);
    for (const runEntry of fs.readdirSync(repoPath, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue;
      const runDir = path.join(repoPath, runEntry.name);
      if (fs.existsSync(path.join(runDir, "state.json")) && fs.existsSync(path.join(runDir, "contract.json"))) {
        const status = getStatus(runDir);
        if (!includeArchived && status.archived) continue;
        if (group && status.group !== group) continue;
        results.push(status);
      }
    }
  }
  return results.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export function archiveRun(runDir, { force = false } = {}) {
  const { dir, statePath, state } = loadRun(runDir);
  if (state.phase !== "done" && !force) {
    return {
      ok: false,
      errors: [`Run "${state.slug}" is in phase "${state.phase}", not "done". Pass --force to archive anyway.`],
    };
  }
  const now = new Date().toISOString();
  state.archived = true;
  state.archivedAt = now;
  state.updatedAt = now;
  writeJsonAtomic(statePath, state);
  return { ok: true, runDir: dir, slug: state.slug, archived: true, archivedAt: now };
}

export function getMergeOrder({ group = null, includeArchived = false } = {}) {
  const runs = listRuns({ includeArchived, group });
  const byDir = new Map(runs.map((r) => [path.resolve(r.runDir), r]));
  const bySlug = new Map();
  for (const r of runs) {
    if (!bySlug.has(r.slug)) bySlug.set(r.slug, []);
    bySlug.get(r.slug).push(r);
  }

  const resolveParent = (run) => {
    if (!run.dependsOn) return null;
    const asPath = path.resolve(expandHome(run.dependsOn));
    if (byDir.has(asPath)) return byDir.get(asPath);
    const sameRepo = (bySlug.get(run.dependsOn) || []).find((c) => c.canonicalRepo === run.canonicalRepo);
    if (sameRepo) return sameRepo;
    const anyMatch = (bySlug.get(run.dependsOn) || [])[0];
    return anyMatch || null;
  };

  const remaining = new Map(runs.map((r) => [r.runDir, r]));
  const placed = new Set();
  const waves = [];

  while (remaining.size > 0) {
    const ready = [];
    for (const run of remaining.values()) {
      const parent = resolveParent(run);
      // Treat external or already-placed parents as satisfied so partial stacks still order cleanly.
      if (!parent || placed.has(parent.runDir)) {
        ready.push(run);
      }
    }
    if (ready.length === 0) {
      return {
        ok: false,
        group,
        waves,
        cycle: [...remaining.values()].map((r) => ({
          slug: r.slug,
          runDir: r.runDir,
          dependsOn: r.dependsOn,
        })),
      };
    }
    ready.sort((a, b) => a.slug.localeCompare(b.slug));
    waves.push(
      ready.map((r) => ({
        slug: r.slug,
        runDir: r.runDir,
        repo: r.canonicalRepo,
        branch: r.branch,
        base: r.base,
        dependsOn: r.dependsOn,
        group: r.group,
        phase: r.phase,
        prUrl: r.prUrl,
        prReady: r.prReady,
        ciStatus: r.ciStatus,
      }))
    );
    for (const r of ready) {
      placed.add(r.runDir);
      remaining.delete(r.runDir);
    }
  }

  const groups = {};
  for (const r of runs) {
    const key = r.group || "ungrouped";
    if (!groups[key]) groups[key] = [];
    groups[key].push(r.slug);
  }

  return { ok: true, group, totalRuns: runs.length, waves, groups };
}

export function getRetroReport(runDir) {
  const { dir, contract, state } = loadRun(runDir);
  const realRounds = state.councilRounds.filter((r) => !r.followup && !(r.baseRefresh && r.passed));
  const hotspotAreas = [...new Set(realRounds.flatMap((r) => r.hotspots || []))];
  const ciFixPushes = state.budgetsUsed?.ciFixPushes ?? 0;
  const prWatchPushes = state.budgetsUsed?.prWatchPushes ?? 0;

  const rebuttalsPath = path.join(dir, "rebuttals.md");
  const rebuttalsBody = fs.existsSync(rebuttalsPath)
    ? fs
        .readFileSync(rebuttalsPath, "utf8")
        .replace(/^#\s+.*$/gm, "")
        .trim()
    : "";
  const hasRebuttals = rebuttalsBody.length > 0;

  const councilDir = path.join(dir, "council");
  const councilFiles = fs.existsSync(councilDir)
    ? fs
        .readdirSync(councilDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => path.join(councilDir, f))
    : [];

  const signals = {
    councilRounds: realRounds.length,
    multiRoundCouncil: realRounds.length >= 2,
    hotspots: hotspotAreas,
    ciFixPushes,
    prWatchPushes,
    hasRebuttals,
    wasPaused: Boolean(state.pauseReason),
  };

  const hasFriction =
    signals.multiRoundCouncil ||
    hotspotAreas.length > 0 ||
    ciFixPushes > 0 ||
    prWatchPushes > 0 ||
    hasRebuttals ||
    signals.wasPaused;

  return {
    runDir: dir,
    slug: state.slug,
    repo: contract.canonicalRepo || contract.repo,
    phase: state.phase,
    hasFriction,
    message: hasFriction
      ? "Run encountered friction; inspect the cited artifacts and propose 2-3 read-only retro candidates."
      : "Smooth run — no retro needed.",
    signals,
    artifacts: {
      spec: path.join(dir, "spec.md"),
      rebuttals: hasRebuttals ? rebuttalsPath : null,
      councilNotes: councilFiles,
    },
  };
}
