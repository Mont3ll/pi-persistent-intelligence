import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ensureMemoryDirs, readStoreMetadata } from "./paths";

export interface PiMemoryConfig {
  qmd: { collection: string; enabled: boolean; injectionTimeoutMs: number };
  curator: {
    minConfidence: number;
    minEvidenceCount: number;
    /** Explicit opt-in; off retains the configured reference-count floor. */
    sourceAwareAuto: "off" | "transcript-verified-direct-user";
    /** R4 automatic project L2 path; OFF until real semantic accuracy acceptance. */
    semanticAuto: "off" | "guarded-project";
    mode: "propose" | "supervised" | "auto";
    /**
     * Tiered auto-curation at session end.
     *
     * "off"          — never auto-curate (pure manual, original behaviour)
     * "high-only"    — auto-apply ops where confidence >= autoCurateHighThreshold
     *                  and not L1 / supersede (default, recommended)
     * "all-eligible" — auto-apply every default_selected non-high-risk op
     *                  (matches pi-memory behaviour; less governance)
     */
    autoCurate: "off" | "high-only" | "all-eligible";
    /** Confidence floor for "high-only" auto-apply (default 0.85) */
    autoCurateHighThreshold: number;
    /**
     * Minimum pending inbox candidates before the review overlay appears.
     * Set to 0 to always show, or 999 to disable. Default: 3.
     */
    inboxPromptThreshold: number;
  };
  maintainer: { semiStableDecay: number; stableDecay: number; mode: "propose" | "supervised" | "auto" };
  llm: { enabled: boolean; sessionConsolidation?: boolean; model: string | null; instructions?: string; command?: string | null };
  vault: { enabled: boolean; path: string | null; reportOnly: boolean };
  governance: { mode: "compatibility" | "strict" };
  piGovernance: { enabled: boolean; mode: "external"; command: string | null; store: string | null; namespace: string };
  retrieval: { injectionMode: "scoped" | "policy_only" | "wakeup"; maxRecords?: number; maxL1Records?: number; maxL2Records?: number };
  inquiries: { reviewWindowDays: number };
  reinforcement: { neutralExposureEnabled: boolean };
  privacy: {
    /** Raw user prompt excerpts are excluded from recall telemetry unless explicitly enabled. */
    persistPromptExcerpts: boolean;
    /** Maximum age of recall/runtime diagnostic records retained on disk. */
    diagnosticRetentionDays: number;
  };
  capture: {
    activityRetentionCount: number;
    activityRetentionDays: number;
    singletonDirectReview: boolean;
    checkpointEveryTurn: boolean;
    /** Experimental review-only lifecycle; no automatic promotion. */
    semanticReview?: "off" | "queued-typed";
    /** Cumulative reserved assessment attempts for this store, not a provider billing limit. */
    semanticReviewMaxAttempts?: number;
    implicitConsolidationTurnInterval: number;
  };
  metaConsolidation: {
    enabled: boolean;
    cadence: "manual" | "weekly" | "monthly";
    min_l2_records: number;
    min_reinforcement_score: number;
    max_candidates_per_run: number;
    max_input_records: number;
    require_counterexample_search: boolean;
  };
}

export const defaultConfig: PiMemoryConfig = {
  qmd: { collection: "pi-persistent-intelligence", enabled: true, injectionTimeoutMs: 800 },
  curator: {
    minConfidence: 0.75,
    minEvidenceCount: 2,
    sourceAwareAuto: "off",
    semanticAuto: "off",
    mode: "propose",
    autoCurate: "high-only",
    autoCurateHighThreshold: 0.85,
    inboxPromptThreshold: 3,
  },
  maintainer: { semiStableDecay: 0.15, stableDecay: 0.05, mode: "propose" },
  llm: { enabled: false, model: null, command: null },
  vault: { enabled: false, path: null, reportOnly: true },
  governance: { mode: "strict" as const },
  piGovernance: { enabled: false, mode: "external" as const, command: null, store: null, namespace: "default" },
  retrieval: { injectionMode: "scoped" as const },
  inquiries: { reviewWindowDays: 30 },
  reinforcement: { neutralExposureEnabled: false },
  privacy: { persistPromptExcerpts: false, diagnosticRetentionDays: 90 },
  capture: {
    activityRetentionCount: 500,
    activityRetentionDays: 30,
    singletonDirectReview: true,
    checkpointEveryTurn: true,
    semanticReview: "off",
    semanticReviewMaxAttempts: 0,
    implicitConsolidationTurnInterval: 20,
  },
  metaConsolidation: {
    enabled: false,
    cadence: "manual" as const,
    min_l2_records: 2,
    min_reinforcement_score: 0,
    max_candidates_per_run: 5,
    max_input_records: 50,
    require_counterexample_search: true,
  },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function mergeConfig(base: PiMemoryConfig, override: DeepPartial<PiMemoryConfig>): PiMemoryConfig {
  return {
    qmd: { ...base.qmd, ...(override.qmd ?? {}) },
    curator: { ...base.curator, ...(override.curator ?? {}) },
    maintainer: { ...base.maintainer, ...(override.maintainer ?? {}) },
    llm: { ...base.llm, ...(override.llm ?? {}) },
    vault: { ...base.vault, ...(override.vault ?? {}) },
    governance: { ...base.governance, ...(override.governance ?? {}) },
    piGovernance: { ...base.piGovernance, ...(override.piGovernance ?? {}) },
    retrieval: { ...base.retrieval, ...(override.retrieval ?? {}) },
    inquiries: { ...base.inquiries, ...(override.inquiries ?? {}) },
    reinforcement: { ...base.reinforcement, ...(override.reinforcement ?? {}) },
    privacy: { ...base.privacy, ...(override.privacy ?? {}) },
    capture: { ...base.capture, ...(override.capture ?? {}) },
    metaConsolidation: { ...base.metaConsolidation, ...(override.metaConsolidation ?? {}) },
  };
}

function storeDefaultMode(root: string): "compatibility" | "strict" {
  return readStoreMetadata(root)?.default_governance_mode ?? "strict";
}

function configForStoreDefault(root: string): PiMemoryConfig {
  return mergeConfig(defaultConfig, { governance: { mode: storeDefaultMode(root) } });
}

export function loadConfig(root: string): PiMemoryConfig {
  const paths = ensureMemoryDirs(root);
  const storeMode = storeDefaultMode(root);
  if (!existsSync(paths.config)) return configForStoreDefault(root);
  try {
    const parsed = JSON.parse(readFileSync(paths.config, "utf-8")) as DeepPartial<PiMemoryConfig>;
    const merged = mergeConfig(defaultConfig, parsed);
    if (parsed.governance?.mode !== "strict" && parsed.governance?.mode !== "compatibility") {
      merged.governance.mode = storeMode;
    }
    if (!Number.isInteger(merged.qmd.injectionTimeoutMs) || merged.qmd.injectionTimeoutMs < 100 || merged.qmd.injectionTimeoutMs > 5000) {
      merged.qmd.injectionTimeoutMs = defaultConfig.qmd.injectionTimeoutMs;
    }
    if (!Number.isInteger(merged.inquiries.reviewWindowDays) || merged.inquiries.reviewWindowDays < 1 || merged.inquiries.reviewWindowDays > 3650) {
      merged.inquiries.reviewWindowDays = defaultConfig.inquiries.reviewWindowDays;
    }
    if (!Number.isInteger(merged.privacy.diagnosticRetentionDays) || merged.privacy.diagnosticRetentionDays < 1 || merged.privacy.diagnosticRetentionDays > 3650) {
      merged.privacy.diagnosticRetentionDays = defaultConfig.privacy.diagnosticRetentionDays;
    }
    if (typeof merged.privacy.persistPromptExcerpts !== "boolean") {
      merged.privacy.persistPromptExcerpts = defaultConfig.privacy.persistPromptExcerpts;
    }
    if (!["off", "transcript-verified-direct-user"].includes(merged.curator.sourceAwareAuto)) merged.curator.sourceAwareAuto = "off";
    if (!["off", "guarded-project"].includes(merged.curator.semanticAuto)) merged.curator.semanticAuto = "off";
    if (!Number.isInteger(merged.capture.activityRetentionCount) || merged.capture.activityRetentionCount < 10 || merged.capture.activityRetentionCount > 10000) merged.capture.activityRetentionCount = defaultConfig.capture.activityRetentionCount;
    if (!Number.isInteger(merged.capture.activityRetentionDays) || merged.capture.activityRetentionDays < 1 || merged.capture.activityRetentionDays > 365) merged.capture.activityRetentionDays = defaultConfig.capture.activityRetentionDays;
    if (!Number.isInteger(merged.capture.implicitConsolidationTurnInterval) || merged.capture.implicitConsolidationTurnInterval < 3 || merged.capture.implicitConsolidationTurnInterval > 200) merged.capture.implicitConsolidationTurnInterval = defaultConfig.capture.implicitConsolidationTurnInterval;
    if (merged.capture.semanticReview !== "queued-typed") merged.capture.semanticReview = "off";
    const budget = merged.capture.semanticReviewMaxAttempts;
    if (typeof budget !== "number" || !Number.isSafeInteger(budget) || budget < 0 || budget > 10000) merged.capture.semanticReviewMaxAttempts = 0;
    return merged;
  } catch {
    return configForStoreDefault(root);
  }
}

export function writeDefaultConfig(root: string): string {
  const paths = ensureMemoryDirs(root);
  if (!existsSync(paths.config)) {
    const config = configForStoreDefault(root);
    writeFileSync(paths.config, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  }
  return paths.config;
}
