import { configuredPromotion } from "./configured-promotion";
import { createReviewScheduler } from "./review-scheduler";
import { offlineCommandTransport, type OfflineCommand } from "./semantic-promotion-command";
import {transportHost,type SyntheticTransport} from "./semantic-promotion-transport";
import { Type } from "@sinclair/typebox";
import { readFileSync, watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { ensureMemoryDirs, resolveRoot } from "./paths";
import { appendDailyLog, todayString } from "./daily";
import { listCandidates } from "./inbox";
import { curateInbox } from "./curator";
import { selectInboxBatchApplyOpIds } from "./curation-selection";
import { retryVerifiedSourceCandidatesAtSessionStart } from "./next-session-source-retry";
import { renderInboxCurationSummary, summarizeInboxCuration } from "./inbox-curation-summary";
import { applyPatch } from "./patch";
import { buildRetrievalContext, syncFtsIndex } from "./retriever";
import { setupQmd, updateQmd, runQmd, qmdCollectionName } from "./qmd";
import {
  refreshSessionSemanticCollection,
  runSessionSemanticSearch,
} from "./session-semantic";
import { runConsolidation, type ConsolidationResult, type ConsolidationRunner } from "./consolidator";
import { loadConfig } from "./config";
import { SessionStore, buildSessionSearchTools, buildSessionContextBlock, SESSION_SYNC_INTERVAL_MS } from "./session-search";
import { isChildProcess } from "./sessions/store";
import { createInboxReviewComponent, buildInboxNotification, shouldPromptForInbox, type InboxOverlayAction } from "./tui/InboxReviewOverlay";
import { maybeCorrectionSignal } from "./corrections";
import { actionsFromAgentMessages } from "./capture-activity";
import { processCaptureTurn } from "./capture-coordinator";
import { promoteSemanticTurnAutomatically } from "./semantic-auto-promote";
import { configuredSemanticAutoAdapter, configuredTypedReviewAdapter, resolvePersistedSemanticUserTurn, type SemanticSessionManager } from "./semantic-host-capture";
import {holdRedactedSources,bindSyntheticSessionPolicy,type SyntheticHostPromotion,runSyntheticPromotionCheckpoint,enqueueSyntheticHostTurn,typedReviewEnabled,enqueueTypedReview,drainTypedReview,typedReviewStatus} from "./semantic-review-queue";
import { resolveProjectIdentity } from "./profile";
import { scanSecrets, shouldBlockPersistence } from "./secret-scanner";
import { isSyntheticCaptureContext } from "./capture-intent";
import { resolveCaptureSessionIdentity } from "./capture-provenance";
import { buildInboxRejectionPatch } from "./inbox-rejection";
import { createPatchReviewComponent } from "./tui/PatchReviewPanel";
import { MemoryFtsIndex } from "./search/fts";
import { captureReinforcementLink, classifyRecordedToolOutcome, linkExplicitCorrectionToMemory } from "./reinforcement";
import { selectRelevantInquiries, renderInquiryInjectionBlock } from "./inquiries";
import { appendRuntimeEvent } from "./runtime-events";
import type { CaptureCandidate, MemoryPatch } from "./types";
import type { CommandUiContext } from "./commands/types";

export type LifecycleState = {
  root: string;
  ftsIndex: MemoryFtsIndex;
  sessionStore: SessionStore;
  sessionCwd: string;
  inboxOverlayShown: boolean;
  syncTimer: ReturnType<typeof setInterval> | null;
  syncDebounce: ReturnType<typeof setTimeout> | null;
  fsWatchers: ReturnType<typeof fsWatch>[];
  pendingUserMessages: string[];
  pendingAssistantMessages: string[];
  lastObservedModel: string | null;
};

type LifecycleApi = ConsolidationRunner & {
  registerTool(definition: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    execute(id: string, params: any): Promise<unknown> | unknown;
  }): void;
  sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" | "nextTurn" }): void;
};

export function buildApplyReceiptNotification(applied: MemoryPatch, selectedOpIds: string[]): string {
  const selected = new Set(selectedOpIds);
  const skipped = applied.skipped_ops.filter((skip) => selected.has(skip.op_id));
  const prefix = applied.applied_ops.length > 0 ? "✓ " : "";
  const reasons = [...new Set(skipped.map((item) => item.reason))];
  return `${prefix}Applied ${applied.applied_ops.length} memory op(s)${skipped.length > 0 ? `; ${skipped.length} skipped for review [${reasons.join(", ")}]` : ""}.`;
}

type LifecycleDependencies = {
  /** Only supplied by isolated synthetic hosts. The extension entry point omits this. */
  syntheticPromotion?: SyntheticHostPromotion;
  syntheticTransport?: SyntheticTransport;
  offlinePromotionCommand?: OfflineCommand;
  requireSyntheticPolicy?: boolean;
  nowIso(): string;
  extractText(content: unknown): string;
  extractMessageModel(message: any): string | null;
  resolveConsolidationModel(observedModel: string | null): { model: string | null; source: "env" | "current" | "pi-default" };
  syncFtsAfterPatch(patch: import("./types").MemoryPatch, applied: import("./types").MemoryPatch): void;
};

export function createLifecycleHandlers(pi: LifecycleApi, state: LifecycleState, dependencies: LifecycleDependencies) {
  const command = dependencies.offlinePromotionCommand;
  if (command && (dependencies.syntheticTransport || dependencies.syntheticPromotion))
    throw Error("ambiguous_synthetic_host");
  const supplied = command ? offlineCommandTransport(command) : dependencies.syntheticTransport;
  const transport=supplied && Object.freeze({...supplied,worker:Object.freeze({...supplied.worker}),
    target:Object.freeze({...supplied.target})});
  if(transport){
    if(dependencies.syntheticPromotion)throw Error("ambiguous_synthetic_host");
    dependencies={...dependencies,requireSyntheticPolicy:true,
      syntheticPromotion:transportHost(transport)};
  }
  // No repeated provider calls for the same persisted message in one
  // extension lifetime; normal candidate/evidence replays remain idempotent.
  const semanticTurnsSeen = new Set<string>();
  let reviewEpoch=0, typedSession=false;
  const scheduleReview = createReviewScheduler();
  // Epochs invalidate existing work. A closed session also rejects new events
  // that would otherwise capture the post-shutdown epoch as if it were live.
  const requirePolicy=dependencies.requireSyntheticPolicy===true;
  let sessionPolicy:()=>boolean=()=>!requirePolicy;
  let sessionClosed=false;
  const live=(epoch:number)=>!sessionClosed && epoch===reviewEpoch;
  let requested = false;
  let configuredTransport: SyntheticTransport | undefined;
  const managed = () => requested || !!dependencies.syntheticPromotion;
  function boundHost(){
    if(sessionClosed)return;
    if (requested) {
      const selected = configuredTransport, epoch = reviewEpoch;
      if (!selected || isChildProcess()) return;
      const {root,projectId,lane} = selected.worker;
      const current = () => live(epoch) && selected === configuredTransport &&
        state.root === root && resolveProjectIdentity(state.sessionCwd).project_id === projectId &&
        (lane === "fact" ? typedReviewEnabled(root) : !typedSession);
      if (!current()) return;
      return transportHost(selected, current);
    }
    const host=dependencies.syntheticPromotion;
    if(!host || isChildProcess()) return;
    const worker=host.worker, epoch=reviewEpoch;
    const {root,projectId}=worker;
    const active=()=>live(epoch) && dependencies.syntheticPromotion===host
      && state.root===root && resolveProjectIdentity(state.sessionCwd).project_id===projectId
      && (worker.lane==="fact" ? typedReviewEnabled(root) : !typedSession);
    if(!active()) return;
    const check=sessionPolicy;
    if(transport)return transportHost(transport,()=>active() && check());
    return {...host,worker:{...worker,approved:()=>active() && worker.approved()===true && check()}};
  }
  let syntheticTail=Promise.resolve();
  function kickReview(ctx:CommandUiContext|undefined, originatingEpoch:number){
    if(!live(originatingEpoch))return;
    if(managed()){
      const epoch=reviewEpoch;
      syntheticTail=syntheticTail.then(async()=>{
        if(!live(epoch))return;
        const host=boundHost();
        if(!host)return;
        const result=await runSyntheticPromotionCheckpoint(host,dependencies.nowIso);
        if(epoch===reviewEpoch && ctx?.hasUI)ctx.ui.notify((requested?"Governed promotion: ":"Synthetic promotion: ")+result,"info");
      }).catch(()=>{if(epoch===reviewEpoch && ctx?.hasUI)ctx.ui.notify(requested?"Governed promotion held. Inspect promotion-status.":"Synthetic promotion held. Inspect promotion-status.","warning");});
      return;
    }
    if(isChildProcess()||!typedReviewEnabled(state.root))return;
    const root=state.root,epoch=reviewEpoch;
    let projectId:string;
    try{projectId=resolveProjectIdentity(state.sessionCwd).project_id;}catch{return;}
    const configured=configuredTypedReviewAdapter(root,projectId);
    if(!configured)return;
    // Capture this checkpoint's approval. A later session or changed target
    // must not inherit permission while waiting for an earlier drain.
    const current = () => live(epoch) && state.root === root &&
      resolveProjectIdentity(state.sessionCwd).project_id === projectId &&
      configured.stillApproved();
    void scheduleReview(async () => {
      if (!current() || isChildProcess() || !typedReviewEnabled(root)) return;
      const result = await drainTypedReview({
        root, projectId, now: dependencies.nowIso, adapter: configured.adapter,
        stillApproved: current
      });
      if (live(epoch) && ctx?.hasUI) {
        const status = typedReviewStatus(root);
        ctx.ui.notify("Typed review queue: "+result+"; reserved "+status.reserved+"/"+status.limit+". /memory-semantic-queue","info");
      }
    }).catch(() => {
      if (live(epoch) && ctx?.hasUI) ctx.ui.notify("Typed review queue held; inspect /memory-semantic-queue","warning");
    });
  }
  return {
    sessionStart: async (_event: any, ctx: CommandUiContext) => {
      const eventEpoch=++reviewEpoch;
      sessionClosed=false;
      configuredTransport=undefined;
      requested=!dependencies.syntheticPromotion && !!process.env.PI_R4_PROMOTION_COMMAND &&
        process.env.PI_R4_PROMOTION_COMMAND !== "off";
      sessionPolicy=()=>!requirePolicy;
      if(requirePolicy){
        const worker=dependencies.syntheticPromotion?.worker;
        if(worker && !isChildProcess()){
          const bound=bindSyntheticSessionPolicy(worker);
          sessionPolicy=()=>dependencies.syntheticPromotion?.worker===worker && bound();
        }
      }
      semanticTurnsSeen.clear();
      // Resolve state.root from cwd settings.json (localPath cascade)
      const newRoot = resolveRoot(ctx.cwd);
      if (newRoot !== state.root) {
        state.root = newRoot;
        state.ftsIndex.close();
        state.ftsIndex = new MemoryFtsIndex(state.root + "/search/memory-fts.db");
        state.sessionStore = new SessionStore(state.root);
        state.sessionStore.load();
      }
      // Sync FTS with current records on session start
      syncFtsIndex(state.root, state.ftsIndex);

      ensureMemoryDirs(state.root);
      state.sessionCwd = ctx.cwd ?? process.cwd();
      typedSession=typedReviewEnabled(state.root);
      if (!isChildProcess() && (requested || typedSession)) {
        try { holdRedactedSources(state.root); }
        catch { if (ctx?.hasUI) ctx.ui.notify("Queue privacy sweep unavailable. Inspect queue storage.","warning"); }
      }
      if (requested && !isChildProcess()) {
        try { configuredTransport = configuredPromotion(state.root,resolveProjectIdentity(state.sessionCwd).project_id); }
        catch { configuredTransport = undefined; }
        if (!configuredTransport && ctx?.hasUI)
          ctx.ui.notify("Promotion command disabled for this session. Check approval and promotion-preflight.","warning");
      }
      state.inboxOverlayShown = false;  // reset per session
      await setupQmd(state.root);
      if(!live(eventEpoch))return;

      // ── Session index sync ────────────────────────────────────────────
      try {
        const { added, updated } = state.sessionStore.sync();
        // Export markdown summaries for qmd semantic indexing
        const summariesDir = join(state.root, "sessions", "summaries");
        state.sessionStore.exportMarkdown(summariesDir);
        void refreshSessionSemanticCollection(summariesDir);
        if (added + updated > 0 && ctx.hasUI) {
          ctx.ui.notify(`Session index: ${state.sessionStore.size()} sessions (${added} new, ${updated} updated)`, "info");
        }
      } catch { /* best-effort */ }

      // A previous session may have ended before its transcript was flushed.
      // On the next primary-session start, retry ONLY attributable one-source
      // candidates and ONLY with explicit source-aware auto curation enabled.
      // No timers, legacy backfill, or relaxed eligibility. The apply boundary
      // independently revalidates the original source and governs every write.
      if (!managed() && !isChildProcess() && !typedReviewEnabled(state.root)) {
        try {
          const retry = retryVerifiedSourceCandidatesAtSessionStart(state.root, {
            now: dependencies.nowIso(),
          });
          if (retry.applied_ops > 0 && retry.proposed_patch && retry.apply_receipt) {
            dependencies.syncFtsAfterPatch(retry.proposed_patch, retry.apply_receipt);
            await updateQmd();
            if (ctx.hasUI) {
              ctx.ui.notify(`Retained ${retry.applied_ops} previously held, transcript-verified memory candidate(s).`, "success");
            }
          }
        } catch (error) {
          // Preserve the session startup path if the optional retry fails.
          // Avoid transcript paths or user text in logs.
          appendRuntimeEvent(state.root, {
            type: "warn", severity: "medium", component: "curation",
            message: `Next-session source retry held after error: ${error instanceof Error ? error.name : "unknown"}`,
          });
        }
      }

      // ── Session tools ─────────────────────────────────────────────────
      const sessionTools = buildSessionSearchTools(state.root, state.sessionStore);

      pi.registerTool({
        name: "session_search",
        label: "Session Search",
        description: "Search past pi sessions by content, decisions, project, or date. Use mode=semantic for conceptual queries (requires qmd embeddings).",
        parameters: Type.Object({
          query: Type.String(),
          project: Type.Optional(Type.String()),
          after: Type.Optional(Type.String({ description: "ISO date e.g. 2026-04-01" })),
          limit: Type.Optional(Type.Number()),
          include_archived: Type.Optional(Type.Boolean()),
          mode: Type.Optional(Type.Union([Type.Literal("keyword"), Type.Literal("semantic")], { description: "Search mode: keyword (default, instant) or semantic (requires qmd)" })),
        }),
        async execute(_id, params) {
          if (params.mode === "semantic") {
            const result = await runSessionSemanticSearch({
              query: params.query,
              limit: params.limit ?? 8,
              qmdRunner: runQmd,
              keywordFallback: () =>
                sessionTools.session_search({
                  ...params,
                  mode: "keyword",
                }),
            });

            return {
              content: [{ type: "text", text: result.text }],
              details: result.details,
            };
          }

          return {
            content: [{ type: "text", text: await sessionTools.session_search(params) }],
            details: {},
          };
        },
      });

      pi.registerTool({
        name: "session_list",
        label: "Session List",
        description: "List past pi sessions filtered by project or date range.",
        parameters: Type.Object({
          project: Type.Optional(Type.String()),
          after: Type.Optional(Type.String()),
          before: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number()),
          include_archived: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          return { content: [{ type: "text", text: await sessionTools.session_list(params) }], details: {} };
        },
      });

      pi.registerTool({
        name: "session_read",
        label: "Session Read",
        description: "Read the full conversation from a past session by ID or file path.",
        parameters: Type.Object({
          session: Type.String({ description: "Session UUID or file path" }),
          offset: Type.Optional(Type.Number()),
          limit: Type.Optional(Type.Number()),
        }),
        async execute(_id, params) {
          return { content: [{ type: "text", text: await sessionTools.session_read(params) }], details: {} };
        },
      });

      pi.registerTool({
        name: "session_decisions",
        label: "Session Decisions",
        description: "List #decision markers from recent sessions. Review past architectural and workflow decisions.",
        parameters: Type.Object({
          days: Type.Optional(Type.Number({ description: "Days back to look (default 7)" })),
          project: Type.Optional(Type.String()),
        }),
        async execute(_id, params) {
          return { content: [{ type: "text", text: await sessionTools.session_decisions(params) }], details: {} };
        },
      });

      // ── Periodic sync (like pi-session-search, 5min interval) ─────────
      if (!isChildProcess()) {
        // File-watch for instant detection of new session files
        try {
          const { homedir } = await import("node:os");
          if(!live(eventEpoch))return;
          const sessDirs = [join(homedir(), ".pi", "agent", "sessions")];
          for (const dir of sessDirs) {
            try {
              const watcher = fsWatch(dir, { persistent: false }, () => {
                if (state.syncDebounce) clearTimeout(state.syncDebounce);
                state.syncDebounce = setTimeout(() => {
                  try {
                    state.sessionStore.sync();
                    const summariesDir = join(state.root, "sessions", "summaries");
                    state.sessionStore.exportMarkdown(summariesDir);
                    void refreshSessionSemanticCollection(summariesDir);
                  } catch { /* ignore */ }
                }, 2000);
              });
              state.fsWatchers.push(watcher);
            } catch { /* fs.watch may not be available for this dir */ }
          }
        } catch { /* dynamic import may fail in some envs */ }

        // Fallback periodic sync every 5 minutes
        state.syncTimer = setInterval(() => {
          try {
            const { added, updated } = state.sessionStore.sync();
            if (added + updated > 0) {
              const summariesDir = join(state.root, "sessions", "summaries");
              state.sessionStore.exportMarkdown(summariesDir);
              void refreshSessionSemanticCollection(summariesDir);
            }
          } catch { /* ignore */ }
        }, SESSION_SYNC_INTERVAL_MS);
      }

      if(!live(eventEpoch))return;
      if (ctx.hasUI) ctx.ui.notify("Persistent Intelligence ready", "info");
      kickReview(ctx,eventEpoch);

      // ── Version update check ──────────────────────────────────────────
      // Check npm registry for a newer version once per session, non-blocking.
      // Skipped in subagents and headless mode.
      if (ctx.hasUI && !isChildProcess()) {
        (async () => {
          try {
            const { readFileSync } = await import("node:fs");
            const { join: pathJoin } = await import("node:path");
            const pkgPath = pathJoin(import.meta.dir, "package.json");
            const currentVersion: string = (JSON.parse(readFileSync(pkgPath, "utf-8")) as { version: string }).version;
            const response = await fetch(`https://registry.npmjs.org/pi-persistent-intelligence/latest`, {
              signal: AbortSignal.timeout(8_000),
            });
            if (!response.ok) return;
            const data = await response.json() as { version?: string };
            const latestVersion = data.version;
            if (typeof latestVersion !== "string" || !latestVersion.trim()) return;

            // Simple semver comparison: split on . and compare numerically
            const parseVer = (v: string) => v.replace(/^v/, "").split(".").map(Number);
            const current = parseVer(currentVersion);
            const latest = parseVer(latestVersion);
            const isNewer = latest[0] > current[0] || (latest[0] === current[0] && latest[1] > current[1]) || (latest[0] === current[0] && latest[1] === current[1] && latest[2] > current[2]);

            if (isNewer) {
              ctx.ui.notify(
                `pi-persistent-intelligence ${latestVersion} is available (you have ${currentVersion}).\nRun: pi install npm:pi-persistent-intelligence`,
                "warning",
              );
            }
          } catch { /* best-effort: network unavailable, offline, etc. */ }
        })();
      }
    },
    beforeAgentStart: async (event: any, ctx: CommandUiContext) => {
      // ── Inbox review — first turn only ─────────────────────────────────────
      // Step 1: InboxReviewOverlay summary — ✓/~ badges, [A]/[R]/[S] actions.
      //         Uses the same theme color mappings as PatchReviewPanel (via
      //         themeFromInbox) for visual consistency across the extension.
      // Step 2: If user picks [R] → open PatchReviewPanel for per-op selection
      //         (identical to /curate-memory propose mode).
      // minEvidenceCount: 1 — show all candidates for human review; evidence
      // gate (≥2) still enforced by the curator at apply time.
      if (!state.inboxOverlayShown && ctx.hasUI && ctx.ui.custom) {
        state.inboxOverlayShown = true;
        const cfg = loadConfig(state.root);
        const threshold = cfg.curator.autoCurateHighThreshold ?? 0.85;
        const promptThreshold = cfg.curator.inboxPromptThreshold ?? 3;
        const pending = listCandidates(state.root).filter((c) => c.status === "new");

        if (shouldPromptForInbox(pending, { batchThreshold: promptThreshold, singletonDirectReview: cfg.capture.singletonDirectReview })) {
          const highConfidence = pending.filter((c) => (c.confidence ?? 0) >= threshold);
          const vaultPath = cfg.vault.path ?? process.env.PI_VAULT_PATH;

          try {
            // ── Step 1: summary overlay ──────────────────────────────────
            const action = await ctx.ui.custom<InboxOverlayAction>(
              (tui, theme, _kb, done) =>
                createInboxReviewComponent(
                  { candidates: pending, highConfidenceCount: highConfidence.length, highThreshold: threshold },
                  done,
                  tui as { requestRender(): void },
                  theme,
                ),
            );

            if (action === "approve") {
              // Apply only curator-approved operations that meet the confidence threshold.
              // Review-only and high-risk candidates remain pending for explicit Review.
              const patch = curateInbox(state.root, { now: dependencies.nowIso(), mode: "auto", vaultPath, governanceMode: cfg.governance.mode });
              const eligibleIds = selectInboxBatchApplyOpIds(patch, threshold);
              if (eligibleIds.length > 0) {
                const applied = applyPatch(state.root, patch, { selectedOpIds: eligibleIds, now: dependencies.nowIso() });
                if (applied.applied_ops.length > 0) {
                  await updateQmd();
                  dependencies.syncFtsAfterPatch(patch, applied);
                }
                ctx.ui.notify(
                  buildApplyReceiptNotification(applied, eligibleIds),
                  applied.applied_ops.length > 0 ? "success" : "warning",
                );
              } else {
                const summary = summarizeInboxCuration(pending, patch, cfg.curator.minConfidence, cfg.curator.minEvidenceCount, threshold);
                ctx.ui.notify(`Auto-apply made no changes. ${renderInboxCurationSummary(summary)}`, "warning");
              }

            } else if (action === "reject") {
              const rejectionPatch = buildInboxRejectionPatch(pending, dependencies.nowIso());
              if (rejectionPatch.ops.length > 0 && ctx.ui.custom) {
                const selectedIds = await ctx.ui.custom<string[] | null>(
                  (tui, theme, _kb, done) =>
                    createPatchReviewComponent(rejectionPatch, done, tui as any, undefined, theme),
                );
                if (selectedIds && selectedIds.length > 0) {
                  const applied = applyPatch(state.root, rejectionPatch, { selectedOpIds: selectedIds, now: dependencies.nowIso() });
                  ctx.ui.notify(`✓ Rejected ${applied.applied_ops.length} memory candidate(s).`, "success");
                }
              }
            } else if (action === "review") {
              // Chain a second ctx.ui.custom() call to show PatchReviewPanel.
              // The first ctx.ui.custom() (inbox overlay) must fully resolve before
              // calling the second -- they are sequential, not concurrent.
              // We are still inside before_agent_start at this point.
              if (ctx.ui.custom) {
                try {
                  const cfg2 = loadConfig(state.root);
                  const vaultPath2 = cfg2.vault.path ?? process.env.PI_VAULT_PATH;
                  const reviewPatch = curateInbox(state.root, { now: dependencies.nowIso(), mode: "supervised", vaultPath: vaultPath2, minEvidenceCount: 1, governanceMode: cfg2.governance.mode });
                  if (reviewPatch.ops.length > 0) {
                    const selectedIds = await ctx.ui.custom<string[] | null>(
                      (tui, theme, _kb, done) =>
                        createPatchReviewComponent(reviewPatch, done, tui as any, undefined, theme),
                    );
                    if (selectedIds && selectedIds.length > 0) {
                      const applied = applyPatch(state.root, reviewPatch, { selectedOpIds: selectedIds, now: dependencies.nowIso() });
                      if (applied.applied_ops.length > 0) {
                        await updateQmd();
                        dependencies.syncFtsAfterPatch(reviewPatch, applied);
                      }
                      ctx.ui.notify(
                        buildApplyReceiptNotification(applied, selectedIds),
                        applied.applied_ops.length > 0 ? "success" : "warning",
                      );
                    } else if (selectedIds?.length === 0) {
                      ctx.ui.notify("No operations selected; use Space to select before Enter.", "warning");
                    }
                  } else {
                    const summary = summarizeInboxCuration(pending, reviewPatch, cfg.curator.minConfidence, 1, threshold);
                    ctx.ui.notify(renderInboxCurationSummary(summary), "warning");
                  }
                } catch {
                  ctx.ui.notify("Type /curate-memory to review pending candidates.", "info");
                }
              } else {
                ctx.ui.notify("Type /curate-memory to review pending candidates.", "info");
              }
            }
            // "skip" / null — candidates stay in inbox, session continues
          } catch {
            ctx.ui.notify(buildInboxNotification(pending, highConfidence.length), "info");
          }
        }
      }

      // ── Context injection ───────────────────────────────────────────────
      const context = await buildRetrievalContext(state.root, {
        prompt: event.prompt ?? "",
        today: todayString(),
        useQmd: true,
        qmdCollection: qmdCollectionName,
        ftsIndex: state.ftsIndex,
        cwd: ctx.cwd ?? state.sessionCwd,
        threadId: (event as { session_id?: string; sessionId?: string }).session_id ?? (event as { sessionId?: string }).sessionId ?? "current-session",
      });
      const sessionBlock = buildSessionContextBlock(state.sessionStore, todayString(), ctx.cwd ?? state.sessionCwd);
      const inquiries = selectRelevantInquiries(state.root, {
        profile_id: context.processorTraces.length > 0 ? (context.selectedMemory[0]?.profile_id ?? undefined) : undefined,
        current_message: event.prompt ?? "",
        tags: [],
      });
      const inquiryBlock = renderInquiryInjectionBlock(inquiries);
      const combined = [sessionBlock ? `${context.markdown}\n\n## Today's Sessions\n${sessionBlock}` : context.markdown, inquiryBlock].filter(Boolean).join("\n\n");

      if (!combined.trim()) return;
      return {
        message: {
          customType: "pi-persistent-intelligence-context",
          content: combined,
          display: false,
        },
      };
    },
    agentEnd: async (event: any, ctx?: CommandUiContext & { sessionManager?: SemanticSessionManager }) => {
      if(sessionClosed)return;
      const eventEpoch=reviewEpoch;
      let sawObservableOutcome = false;
      const eventMessages = (event.messages as any[]) ?? [];
      const captureActions = actionsFromAgentMessages(eventMessages, state.sessionCwd);
      const identity = resolveCaptureSessionIdentity(event, ctx);
      const captureSessionId = identity.session_id;
      const typedEnabled = typedReviewEnabled(state.root);
      typedSession ||= typedEnabled;
      const semanticEnabled = !managed() && !typedSession && loadConfig(state.root).curator.semanticAuto === "guarded-project";
      const semanticAdapter = semanticEnabled ? configuredSemanticAutoAdapter() : null;
      for (const [messageIndex, msg] of eventMessages.entries()) {
        if(!live(eventEpoch))return;
        if (msg.role === "user" && !msg.customType) {
          const text = dependencies.extractText(msg.content);
          if (text.trim() && !isSyntheticCaptureContext(text) && !shouldBlockPersistence(scanSecrets(text))) {
            state.pendingUserMessages.push(text);
            if (state.pendingUserMessages.length > 60) state.pendingUserMessages.shift();

            const messageTurnId = String(msg.id ?? msg.messageId ?? msg.timestamp ?? (event as any).turn_id ?? (event as any).turnId ?? (event as any).id ?? `user-${messageIndex}`);
            const persistedTurn = semanticEnabled && semanticAdapter
              && identity.identity_quality === "observed_session_id"
              ? resolvePersistedSemanticUserTurn(ctx?.sessionManager, msg) : null;
            const semanticKey = persistedTurn ? `${captureSessionId}:${persistedTurn.turnId}` : "";
            const semanticAttempted = Boolean(semanticKey && semanticAdapter);
            if (semanticAttempted && !semanticTurnsSeen.has(semanticKey)) {
              semanticTurnsSeen.add(semanticKey);
              try {
                const result = await promoteSemanticTurnAutomatically({
                  root: state.root,
                  original: { sessionId: captureSessionId, turnId: persistedTurn!.turnId,
                    text: persistedTurn!.text },
                  projectId: resolveProjectIdentity(state.sessionCwd).project_id,
                  now: dependencies.nowIso(), adapter: semanticAdapter!,
                });
                if (result.applied_ops > 0) {
                  syncFtsIndex(state.root, state.ftsIndex);
                  await updateQmd();
                }
              } catch {
                // Source/model/store failures never cause a fallback automatic
                // v1 promotion. Keep diagnostics generic and private.
                appendRuntimeEvent(state.root, {
                  type: "warn", severity: "medium", component: "curation",
                  message: "Guarded semantic capture held after a source or assessor failure.",
                });
              }
            }
            if (managed()) {
              try {
                const host=boundHost(), manager=ctx?.sessionManager;
                const turn=host && identity.identity_quality==="observed_session_id"
                  && manager?.getSessionId?.()===captureSessionId
                  ? resolvePersistedSemanticUserTurn(manager,msg) : null;
                if(host && turn && host.worker.approved()){
                  const original={sessionId:captureSessionId,turnId:turn.turnId,text:turn.text};
                  const result=enqueueSyntheticHostTurn(host,original,dependencies.nowIso());
                  if(ctx?.hasUI && result!=="queued" && result!=="existing")ctx.ui.notify((requested?"Semantic source ":"Synthetic source ")+result,"warning");
                }
              } catch { if(ctx?.hasUI)ctx.ui.notify(requested?"Semantic enqueue held.":"Synthetic enqueue held.","warning"); }
            } else if (typedEnabled && !isChildProcess()) {
              try{
                const manager=ctx?.sessionManager;
                const turn=identity.identity_quality==="observed_session_id"&&manager?.getSessionId?.()===captureSessionId?resolvePersistedSemanticUserTurn(manager,msg):null;
                const result=turn?enqueueTypedReview(state.root,{sessionId:captureSessionId,turnId:turn.turnId,text:turn.text},resolveProjectIdentity(state.sessionCwd).project_id,dependencies.nowIso()):"held";
                if((result==="held"||result==="full")&&ctx?.hasUI)ctx.ui.notify("Typed review source "+result+"; no legacy capture fallback.","warning");
              }catch{if(ctx?.hasUI)ctx.ui.notify("Typed review enqueue failed; no legacy capture fallback.","warning");}
            }
            if (!managed() && !typedSession && !semanticAttempted) {
              // Without an explicitly authorized model or a real persisted
              // Pi entry ID, retain the legacy inbox route for manual review.
              // Generic v1 auto-curation is disabled below in semantic mode.
              processCaptureTurn(state.root, {
                session_id: captureSessionId,
                turn_id: messageTurnId,
                persistedUserTurn: () => {
                  const manager = ctx?.sessionManager;
                  return identity.identity_quality === "observed_session_id" && manager?.getSessionId?.() === captureSessionId
                    ? resolvePersistedSemanticUserTurn(manager, msg) : null;
                },
                message: text,
                launch_cwd: state.sessionCwd,
                actions: captureActions,
                now: dependencies.nowIso(),
              });
            }

            if (maybeCorrectionSignal(text)) {
              try {
                const selected = JSON.parse((await import("node:fs")).readFileSync(ensureMemoryDirs(state.root).runtime.selected, "utf-8")) as import("./types").MemoryRecord[];
                linkExplicitCorrectionToMemory(state.root, text, selected, { thread_id: captureSessionId, now: dependencies.nowIso() });
              } catch { /* best-effort reinforcement linking */ }
            }
          }
        } else if (msg.role === "toolResult" || msg.role === "tool") {
          const toolName = String(msg.toolName ?? msg.name ?? msg.tool_name ?? "");
          const details = msg.details ?? {};
          const observableCommand = String(msg.input?.command ?? details.command ?? "");
          const observableLabel = `${toolName} ${observableCommand}`;
          if (/\b(test|typecheck|lint|check|build|playwright|vitest|tsc|cargo)\b/i.test(observableLabel)) {
            const recordedOutcome = classifyRecordedToolOutcome({ ...details, isError: msg.isError === true || details.isError === true });
            if (recordedOutcome !== "unknown") {
              sawObservableOutcome = true;
              try {
                const selected = JSON.parse((await import("node:fs")).readFileSync(ensureMemoryDirs(state.root).runtime.selected, "utf-8")) as import("./types").MemoryRecord[];
                captureReinforcementLink(state.root, {
                  selected_memory: selected,
                  session_id: captureSessionId,
                  observable_outcome: { kind: /\b(test|playwright|vitest)\b/i.test(observableLabel) ? "test" : "tool", success: recordedOutcome === "success", tool_name: toolName, command: observableCommand },
                  neutral_exposure_enabled: loadConfig(state.root).reinforcement.neutralExposureEnabled,
                  now: dependencies.nowIso(),
                });
              } catch { /* observable reinforcement is best-effort and never mutates memory */ }
            }
          }
        } else if (msg.role === "assistant") {
          const observed = dependencies.extractMessageModel(msg);
          if (observed) state.lastObservedModel = observed;
          const text = dependencies.extractText(msg.content);
          if (text.trim() && !shouldBlockPersistence(scanSecrets(text))) {
            state.pendingAssistantMessages.push(text);
            if (state.pendingAssistantMessages.length > 60) state.pendingAssistantMessages.shift();
          }
        }
      }
      kickReview(ctx,eventEpoch);
      if (!sawObservableOutcome && loadConfig(state.root).reinforcement.neutralExposureEnabled) {
        try {
          const selected = JSON.parse((await import("node:fs")).readFileSync(ensureMemoryDirs(state.root).runtime.selected, "utf-8")) as import("./types").MemoryRecord[];
          captureReinforcementLink(state.root, {
            selected_memory: selected,
            session_id: "current-session",
            neutral_exposure_enabled: true,
            now: dependencies.nowIso(),
          });
        } catch { /* neutral exposure is optional and best-effort */ }
      }
    },
    sessionShutdown: async (event: any) => {
      sessionClosed=true;
      configuredTransport=undefined;
      sessionPolicy=()=>false;
      reviewEpoch++;
      // Clear all timers and watchers
      if (state.syncTimer) { clearInterval(state.syncTimer); state.syncTimer = null; }
      if (state.syncDebounce) { clearTimeout(state.syncDebounce); state.syncDebounce = null; }
      for (const w of state.fsWatchers) { try { w.close(); } catch { /* ignore */ } }
      state.fsWatchers.length = 0;

      if ((event as { reason?: string }).reason === "reload") return;

      appendDailyLog(state.root, todayString(), `<!-- ${dependencies.nowIso()} -->\n## Session ended\n- Persistent Intelligence captured session end marker.`);

      // LLM consolidation — extracts candidates to inbox, deduped by Jaccard
      const cfg = loadConfig(state.root);
      let consolidationResult: ConsolidationResult | null = null;

      if (cfg.llm.enabled === true && cfg.llm.sessionConsolidation === true &&
          !managed() && !typedSession && !typedReviewEnabled(state.root) && state.pendingUserMessages.length >= 3) {
        const consolidationModel = dependencies.resolveConsolidationModel(state.lastObservedModel);
        consolidationResult = await runConsolidation(
          state.root, state.pendingUserMessages, state.pendingAssistantMessages,
          todayString(), state.sessionCwd, pi, consolidationModel.model,
        );
        if (consolidationResult.status === "failed") {
          const modelLabel = consolidationModel.model ? `${consolidationModel.model} (${consolidationModel.source})` : "Pi CLI default";
          const reason = consolidationResult.failure_reason ?? "unknown failure";
          appendRuntimeEvent(state.root, { type: "warn", severity: "medium", component: "consolidation", message: `session consolidation failed using ${modelLabel}: ${reason}` });
          appendDailyLog(
            state.root, todayString(),
            `<!-- ${dependencies.nowIso()} -->\n## Consolidation skipped\n- Persistent Intelligence could not run session consolidation using ${modelLabel}: ${reason}`,
          );
        }
      }

      // ── Tiered auto-curation ──────────────────────────────────────────
      // Runs after consolidation so freshly extracted candidates are eligible.
      //
      // "off"          — never auto-curate; user runs /curate-memory manually
      // "high-only"    — auto-apply only ops with confidence >= threshold AND
      //                  not L1 / supersede (default_selected=true, risk=low)
      // "all-eligible" — auto-apply every default_selected non-high-risk op
      //
      // L1 writes and supersede ops are NEVER auto-applied regardless of mode
      // because they are marked risk="high" / default_selected=false by the curator.
      const autoCurate = cfg.curator.autoCurate ?? "high-only";
      const highThreshold = cfg.curator.autoCurateHighThreshold ?? 0.85;

      // Guarded semantic mode only applies its own source-bound operation
      // at agentEnd. Never let generic v1 recurrence/bulk auto curation
      // authorize a semantic turn through the legacy evidence floor.
      if (!managed() && autoCurate !== "off" && cfg.curator.semanticAuto === "off" && !typedSession && !typedReviewEnabled(state.root)) {
        try {
          const vaultPath = cfg.vault.path ?? process.env.PI_VAULT_PATH;
          const patch = curateInbox(state.root, { now: dependencies.nowIso(), mode: "auto", vaultPath, governanceMode: cfg.governance.mode });

          if (patch.ops.length > 0) {
            // Filter ops to apply based on the autoCurate tier
            const eligibleIds = patch.ops
              .filter((op) => {
                if (!op.default_selected || op.risk === "high") return false;
                if (autoCurate === "high-only") {
                  const confidence = op.record?.confidence ?? op.to_record?.confidence ?? 0;
                  return confidence >= highThreshold;
                }
                return true; // "all-eligible"
              })
              .map((op) => op.op_id);

            if (eligibleIds.length > 0) {
              const applied = applyPatch(state.root, patch, { selectedOpIds: eligibleIds, now: dependencies.nowIso() });
              dependencies.syncFtsAfterPatch(patch, applied); // F-03 fix: sync immediately after auto-curation patch plus post-sync diagnostics
              const skipped = patch.ops.length - eligibleIds.length;
              appendDailyLog(
                state.root, todayString(),
                `<!-- ${dependencies.nowIso()} -->\n## Auto-curation\n- Applied ${applied.applied_ops.length} L2 op(s) automatically (${skipped} held for /curate-memory review).`,
              );
            }
          }
        } catch { /* best-effort — never crash shutdown */ }
      }

      // Log consolidation result (after curation, so it appears below auto-curation note)
      if (consolidationResult && consolidationResult.candidates_added > 0) {
        const held = listCandidates(state.root).filter((c) => c.status === "new").length;
        if (held > 0) {
          appendDailyLog(
            state.root, todayString(),
            `<!-- ${dependencies.nowIso()} -->\n## Consolidation\n- ${consolidationResult.candidates_added} candidate(s) in inbox (${consolidationResult.candidates_skipped_dedup} deduped). ${held} await /curate-memory review.`,
          );
        }
      }

      state.pendingUserMessages.length = 0;
      state.pendingAssistantMessages.length = 0;
      state.lastObservedModel = null;

      await updateQmd();
        syncFtsIndex(state.root, state.ftsIndex);
    },
  };
}
