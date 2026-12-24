import path from "node:path";
import {
  expandHome,
  getConfigPath,
  globMatch,
  readJsonIfExists,
  tryGitCommonRepoRoot,
  tryGitTopLevel,
} from "./paths.mjs";

export const GPT_CALIBRATION =
  "Treat an unlikely multi-condition race or a narrow pixel-math/layout edge case as `minor` unless it causes data loss, a security issue, or breaks an acceptance criterion. Reserve `major` for failures a user can plausibly hit.";

export const DEFAULT_CONFIG = {
  council: {
    members: [
      {
        name: "Claude Opus 5.6",
        provider: "claudeAgent",
        model: "claude-opus-5-6",
        options: { effort: "high" },
        lens: "Spec compliance, user flows, edge-case UX, copy, and acceptance criteria completeness.",
      },
      {
        name: "GPT 6.3 Astra",
        provider: "codex",
        model: "gpt-6.3-astra",
        options: { reasoningEffort: "high" },
        lens: "State transitions, concurrency, security, data integrity, error handling, and failure modes.",
        calibration: GPT_CALIBRATION,
      },
      {
        name: "Gemini 4 Neon",
        provider: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "high" },
        lens: "Architecture, cross-file contracts, external callers, DRY/KISS, and silent regressions.",
      },
    ],
    minScore: 9,
    maxRounds: 2,
    quickMaxRounds: 1,
    heavyMaxRounds: 2,
    passRule: "verdict",
    hotspotRounds: 2,
    renderCheck: "auto",
    specCouncil: "auto",
  },
  roles: {},
  proofs: {
    tla: true,
    e2e: true,
    uiAudit: "auto",
  },
  budgets: {
    councilRounds: 2,
    ciFixPushes: 3,
    prWatchPushes: 5,
  },
  pr: {
    markReadyOnGreen: true,
    autoMergeCleanBase: true,
    resolveHumanThreads: false,
    language: "en",
    reviewers: [],
    neverMerge: true,
    neverForcePush: true,
  },
  verify: [],
  hooks: {},
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function deepMerge(base, override) {
  if (!isPlainObject(override)) return base;
  const out = structuredClone(base);
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], val);
    } else {
      out[key] = structuredClone(val);
    }
  }
  return out;
}

function extractLayer(obj) {
  if (!isPlainObject(obj)) return {};
  const layer = {};
  for (const key of ["council", "roles", "proofs", "budgets", "pr", "verify", "hooks"]) {
    if (obj[key] !== undefined) layer[key] = obj[key];
  }
  return layer;
}

export function resolveConfig(repoDir = process.cwd()) {
  const resolvedInput = path.resolve(expandHome(repoDir));
  const repoRoot = tryGitTopLevel(resolvedInput) || resolvedInput;
  const canonicalRepoRoot = tryGitCommonRepoRoot(resolvedInput) || repoRoot;

  let merged = structuredClone(DEFAULT_CONFIG);
  const sources = [];

  const userConfigPath = getConfigPath();
  const userConfig = readJsonIfExists(userConfigPath);
  if (userConfig) {
    sources.push(userConfigPath);
    if (userConfig.defaults) {
      merged = deepMerge(merged, extractLayer(userConfig.defaults));
    }
    merged = deepMerge(merged, extractLayer(userConfig));
    if (Array.isArray(userConfig.profiles)) {
      for (const profile of userConfig.profiles) {
        if (
          profile?.match &&
          (globMatch(profile.match, canonicalRepoRoot) ||
            (repoRoot !== canonicalRepoRoot && globMatch(profile.match, repoRoot)))
        ) {
          merged = deepMerge(merged, extractLayer(profile));
        }
      }
    }
  }

  let repoConfigPath = path.join(repoRoot, ".crucible.json");
  let repoConfig = readJsonIfExists(repoConfigPath);
  if (!repoConfig && canonicalRepoRoot !== repoRoot) {
    const canonicalConfigPath = path.join(canonicalRepoRoot, ".crucible.json");
    repoConfig = readJsonIfExists(canonicalConfigPath);
    if (repoConfig) repoConfigPath = canonicalConfigPath;
  }
  if (repoConfig) {
    sources.push(repoConfigPath);
    merged = deepMerge(merged, extractLayer(repoConfig));
  }

  // Keep maxRounds aligned with councilRounds budget unless explicitly tightened.
  if (merged.council.maxRounds > merged.budgets.councilRounds) {
    merged.budgets.councilRounds = merged.council.maxRounds;
  }

  // Hard invariants cannot be weakened by user or repo config.
  merged.pr.neverMerge = true;
  merged.pr.neverForcePush = true;

  return {
    repoRoot,
    canonicalRepoRoot,
    sources,
    config: merged,
  };
}
