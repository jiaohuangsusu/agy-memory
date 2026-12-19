import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig } from './config.mjs';
import { MemoryDb } from './db.mjs';
import { createAgyCliProvider, isDeterministicPhase2Error, isTransientWorkerError } from './llm.mjs';
import { migrateLegacyStoreIfNeeded } from './migrate.mjs';
import {
  getAgyExePath,
  getAnnotationsDir,
  getBrainDir,
  getConversationDbPath,
  getMemoryRoot,
  getProjectsConfigDir,
} from './paths.mjs';
import {
  buildPhase1Prompt,
  buildPhase2CompactPrompt,
  buildPhase2Prompt,
  buildPhase2RepairPrompt,
} from './prompts.mjs';
import {
  isConversationArchived,
  loadConversationMetaSnapshot,
  lookupConversationMeta,
  parseTranscript,
  redactSecrets,
  truncateTextByBytes,
} from './rollout-input.mjs';
import {
  atomicWriteFileSync,
  rolloutSummaryFileStem,
  sanitizeRolloutSlug,
  syncRolloutSummariesFromMemories,
} from './storage.mjs';
import { scanTranscriptReadUsage } from './usage-scan.mjs';
import {
  SEED_V2_SUMMARY,
  bootstrapLegacyGitBaselineIfNeeded,
  captureWorkspaceSnapshot,
  computePhase2InputFingerprint,
  computeWorkspaceDiff,
  ensureLayout,
  extractThreadIdsFromSummary,
  formatWorkspaceDiffMarkdown,
  pruneOldExtensionResources,
  readExtensionInstructions,
  validateV2Summary,
  validateWorkspaceArtifacts,
} from './workspace.mjs';

const REPAIRABLE_VALIDATION_CODES = new Set([
  'invalid_route',
  'invalid_headings',
  'missing_routes',
  'unclosed_fence',
  'invalid_header',
]);

function getAgyExeStat(agyPathOverride = '') {
  try {
    const exePath = getAgyExePath(agyPathOverride);
    if (!exePath || !fs.existsSync(exePath)) return '0';
    const stat = fs.statSync(exePath);
    if (!stat.isFile()) return '0';
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '0';
  }
}

export function ensureInitialized({
  root = getMemoryRoot(),
  brainDir = getBrainDir(),
  dbPath = getConversationDbPath(),
  logFn = () => {},
} = {}) {
  ensureLayout(root);
  const cfgPath = path.join(root, 'config.json');
  const sumPath = path.join(root, 'memory_summary.md');

  const db = new MemoryDb(root);
  try {
    migrateLegacyStoreIfNeeded(db, root, { brainDir, dbPath, logFn });
    bootstrapLegacyGitBaselineIfNeeded(db, root, logFn);
  } finally {
    db.close();
  }

  if (!fs.existsSync(cfgPath)) {
    atomicWriteFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
  }
  if (!fs.existsSync(sumPath)) {
    atomicWriteFileSync(sumPath, SEED_V2_SUMMARY);
  }
  return root;
}

function listEligibleThreads(
  brainDir,
  cfg,
  { excludeConvId, forceAllNew, conversationId, sinceDate, dbPath, annotationsDir, metaSnapshot, nowMs }
) {
  if (!brainDir || !fs.existsSync(brainDir)) return [];

  if (conversationId) {
    const tp = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tp)) return [];
    const stat = fs.statSync(tp);
    return [{ convId: conversationId, mtimeMs: stat.mtimeMs, sourceUpdatedAt: Math.floor(stat.mtimeMs / 1000) }];
  }

  const maxAgeMs = Math.max(0, Number(cfg.maxRolloutAgeDays ?? 10)) * 86_400_000;
  const minIdleMs = Math.max(0, Number(cfg.minRolloutIdleHours ?? 6)) * 3_600_000;
  const sinceMs = sinceDate ? Date.parse(sinceDate) : 0;
  const ageCutoffMs = sinceMs > 0 ? sinceMs : nowMs - maxAgeMs;
  const idleCutoffMs = nowMs - minIdleMs;

  const items = [];
  for (const dir of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const convId = dir.name;
    if (convId === excludeConvId) continue;

    const tp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tp)) continue;
    let stat;
    try {
      stat = fs.statSync(tp);
    } catch {
      continue;
    }

    if (stat.mtimeMs < ageCutoffMs) continue;
    if (!forceAllNew && stat.mtimeMs > idleCutoffMs) continue;

    const meta = lookupConversationMeta(convId, dbPath, metaSnapshot);
    if (meta && (meta.parentConversationId || meta.nestingDepth > 0)) continue;
    if (isConversationArchived(convId, { annotationsDir, dbPath, metaSnapshot })) continue;

    items.push({
      convId,
      mtimeMs: stat.mtimeMs,
      sourceUpdatedAt: Math.floor(stat.mtimeMs / 1000),
    });
  }

  // Codex order: newest updated threads first
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, Number(cfg.phase1ThreadScanLimit || 5000));
}

function reconcileDeletedConversations(db, brainDir, logFn) {
  if (!brainDir || !fs.existsSync(brainDir)) return 0;
  let deleted = 0;
  for (const threadId of db.listTrackedThreadIds()) {
    if (!fs.existsSync(path.join(brainDir, threadId))) {
      if (db.deleteThreadMemory(threadId)) {
        logFn(`deleted_source ${threadId}`);
        deleted++;
      }
    }
  }
  return deleted;
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const nWorkers = Math.min(Math.max(1, concurrency), items.length);
  const workers = Array.from({ length: nWorkers }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function computeCompletionWatermark(claimedWatermark, selectedOutputs) {
  let maxWm = Number(claimedWatermark || 0);
  for (const out of selectedOutputs) {
    const ts = Number(out.source_updated_at || 0);
    if (ts > maxWm) maxWm = ts;
  }
  return maxWm;
}

function buildActiveManifest(selectedOutputs) {
  const sorted = [...selectedOutputs].sort((a, b) => {
    const uDiff = Number(b.usage_count || 0) - Number(a.usage_count || 0);
    if (uDiff !== 0) return uDiff;
    return Number(b.source_updated_at || 0) - Number(a.source_updated_at || 0);
  });
  return sorted.map((out) => ({
    relPath: `rollout_summaries/${rolloutSummaryFileStem(out)}.md`,
    threadId: out.thread_id,
    updatedAt: new Date(Number(out.source_updated_at || 0) * 1000).toISOString().slice(0, 10),
    cwd: out.cwd || '',
    uses: Number(out.usage_count || 0),
  }));
}

export async function runConsolidation({
  excludeConvId = '',
  forceAllNew = false,
  forcePhase2 = false,
  conversationId = '',
  sinceDate = '',
  maxBatch = 0,
  dryRun = false,
  allowWhenDisabled = false,
  logFn = () => {},
  providerOverride = null,
  nowMs = Date.now(),
} = {}) {
  const brainDir = getBrainDir();
  const dbPath = getConversationDbPath();
  const projectsDir = getProjectsConfigDir();
  const annotationsDir = getAnnotationsDir();
  const root = ensureInitialized({ brainDir, dbPath, logFn });
  const cfg = loadConfig(root);
  const workerId = excludeConvId || `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const nowSec = Math.floor(nowMs / 1000);
  const start = Date.now();

  if (!cfg.generateMemories && !allowWhenDisabled && !dryRun) {
    return {
      skipped: true,
      reason: 'generate_memories_disabled',
      processed: 0,
      noOp: 0,
      skippedCount: 0,
      deleted: 0,
      prunedRetention: 0,
      usageEventsRecorded: 0,
      errors: 0,
      phase2Ran: false,
      phase2Status: 'disabled',
      elapsedMs: Date.now() - start,
    };
  }

  const metaSnapshot = loadConversationMetaSnapshot(dbPath);
  const db = new MemoryDb(root);
  try {
    const maxClaimed = Number(maxBatch || cfg.maxRolloutsPerStartup || 2);
    const eligible = listEligibleThreads(brainDir, cfg, {
      excludeConvId,
      forceAllNew,
      conversationId,
      sinceDate,
      dbPath,
      annotationsDir,
      metaSnapshot,
      nowMs,
    });

    const forceSingleThread = Boolean(conversationId);

    if (dryRun) {
      const stale = [];
      for (const item of eligible) {
        if (forceSingleThread || db.stage1SourceNeedsUpdate(item.convId, item.sourceUpdatedAt)) {
          stale.push(item.convId);
          if (stale.length >= maxClaimed) break;
        }
      }
      return {
        dryRun: true,
        candidateIds: stale,
        count: stale.length,
        dbStats: db.getStats(),
      };
    }

    // 1. Zero-token housekeeping: deleted sources, offline read-usage scan, retention prune
    const deletedCount = reconcileDeletedConversations(db, brainDir, logFn);
    const usageScan = scanTranscriptReadUsage(db, root, { brainDir, dbPath, metaSnapshot, logFn });
    const prunedRetention = db.pruneStage1OutputsForRetention(
      cfg.maxUnusedDays,
      cfg.phase1PruneBatchSize,
      nowSec
    );
    if (prunedRetention > 0) {
      logFn(`pruned ${prunedRetention} stale stage1_outputs older than ${cfg.maxUnusedDays}d`);
    }

    // 2. Phase 1: pre-filter local skips before claiming DB leases so skips do not burn LLM slots
    const parseable = [];
    let skippedCount = 0;
    const maxLocalScans = Math.max(30, maxClaimed * 10);
    let scannedStale = 0;

    for (const item of eligible) {
      if (parseable.length >= maxClaimed || scannedStale >= maxLocalScans) break;
      if (!forceSingleThread && !db.stage1SourceNeedsUpdate(item.convId, item.sourceUpdatedAt)) continue;
      scannedStale++;

      const parsed = parseTranscript(item.convId, brainDir, cfg.ignorePaths, {
        dbPath,
        projectsDir,
        tokenLimit: cfg.rolloutInputTokenLimit,
        metaSnapshot,
      });
      if (parsed.skipReason) {
        db.markStage1Skipped(item.convId, item.sourceUpdatedAt, nowSec);
        skippedCount++;
        logFn(`skip ${item.convId}: ${parsed.skipReason}`);
        continue;
      }

      const claimRes = db.tryClaimStage1Job(
        item.convId,
        workerId,
        item.sourceUpdatedAt,
        cfg.phase1JobLeaseSeconds,
        maxClaimed,
        nowSec,
        { force: forceSingleThread }
      );
      if (claimRes.outcome === 'claimed') {
        parseable.push({ ...item, ownershipToken: claimRes.ownershipToken, parsed });
      }
    }

    const provider = providerOverride || createAgyCliProvider(cfg);
    let processedCount = 0;
    let noOpCount = 0;
    let errorCount = 0;

    if (parseable.length > 0) {
      const results = await runWithConcurrency(parseable, cfg.phase1Concurrency, async (item) => {
        try {
          const prompt = buildPhase1Prompt({
            rolloutPath: item.parsed.rolloutPath,
            rolloutCwd: item.parsed.workspace || 'unknown',
            rolloutGitBranch: item.parsed.gitBranch || 'unknown',
            rolloutContents: item.parsed.renderedContents,
          });
          const out = await provider.extractPhase1(prompt);
          return { ok: true, item, out };
        } catch (err) {
          return { ok: false, item, err };
        }
      });

      for (const r of results) {
        const { convId, sourceUpdatedAt, ownershipToken, parsed } = r.item;
        if (!r.ok) {
          const msg = r.err?.message || String(r.err);
          const isTransient = isTransientWorkerError(msg);
          db.markStage1JobFailed(
            convId,
            ownershipToken,
            msg,
            cfg.phase1JobRetryDelaySeconds,
            Math.floor(Date.now() / 1000),
            { isTransient }
          );
          errorCount++;
          logFn(`phase1 error ${convId}${isTransient ? ' [transient]' : ''}: ${msg}`);
          continue;
        }

        const rawSummary = redactSecrets(String(r.out.rollout_summary || '').trim());
        const rawSlug = redactSecrets(String(r.out.rollout_slug || '').trim());

        if (!rawSummary) {
          db.markStage1JobSucceededNoOutput(convId, ownershipToken);
          noOpCount++;
          logFn(`no_op ${convId}`);
          continue;
        }

        const boundedSummary = truncateTextByBytes(rawSummary, cfg.rolloutMaxBytes);
        const slug = sanitizeRolloutSlug(rawSlug || parsed.title || 'session') || 'session';
        const saved = db.markStage1JobSucceeded(
          convId,
          ownershipToken,
          sourceUpdatedAt,
          boundedSummary,
          slug,
          {
            cwd: parsed.workspace || '',
            rolloutPath: parsed.rolloutPath || '',
            gitBranch: parsed.gitBranch || null,
          }
        );
        if (saved) {
          processedCount++;
          logFn(`phase1 ok ${convId}: slug=${slug}`);
        } else {
          logFn(`phase1 lease_lost ${convId}`);
        }
      }
    }

    // 3. Phase 2: Global Consolidation (single SQLite lease + transactional S1 baseline commit)
    let phase2Status = 'not_run';
    let phase2Ran = false;
    let phase2Error = '';
    let compactRetries = 0;

    const p2Claim = db.tryClaimGlobalPhase2Job(workerId, cfg.phase2JobLeaseSeconds, {
      cooldownSeconds: cfg.phase2SuccessCooldownSeconds,
      ignoreCooldown: forcePhase2,
      now: Math.floor(Date.now() / 1000),
      workerPid: process.pid,
    });

    if (p2Claim.outcome !== 'claimed') {
      phase2Status = p2Claim.outcome;
    } else {
      const { ownershipToken, inputWatermark } = p2Claim;
      const sumPath = path.join(root, 'memory_summary.md');
      let heartbeatTimer = null;
      let hadBefore = false;
      let beforeSummary = '';
      let wroteSummary = false;
      let inputFingerprint = '';

      try {
        ensureLayout(root);
        const selectedOutputs = db.getPhase2InputSelection(
          cfg.maxRawMemoriesForConsolidation,
          cfg.maxUnusedDays,
          Math.floor(Date.now() / 1000)
        );
        const newWatermark = computeCompletionWatermark(inputWatermark, selectedOutputs);

        syncRolloutSummariesFromMemories(root, selectedOutputs, cfg.maxRawMemoriesForConsolidation);
        pruneOldExtensionResources(root, cfg.extensionRetentionDays);

        // Capture exact pre-LLM snapshot S1 so concurrent notes written during LLM execution are never swallowed
        const snapshotS1 = captureWorkspaceSnapshot(root);
        const baselineMap = db.getWorkspaceBaselineMap();
        const diff = computeWorkspaceDiff(baselineMap, snapshotS1);

        const validRolloutMap = new Map();
        for (const out of selectedOutputs) {
          validRolloutMap.set(`rollout_summaries/${rolloutSummaryFileStem(out)}.md`, out.thread_id);
        }
        const knownThreadIds = new Set(db.listStage1FileIndex().map((r) => r.thread_id));

        hadBefore = fs.existsSync(sumPath);
        beforeSummary = hadBefore ? fs.readFileSync(sumPath, 'utf8').replace(/\r\n/g, '\n') : '';
        const previousThreadIds = extractThreadIdsFromSummary(beforeSummary);
        const validationOpts = { validRolloutMap, knownThreadIds, previousThreadIds };

        const artifactsCheck = validateWorkspaceArtifacts(root, cfg.summaryMaxBytes, validationOpts);
        inputFingerprint = computePhase2InputFingerprint({
          diff,
          baselineMap,
          snapshotS1,
          beforeSummary,
          cfg,
          agyExeStat: getAgyExeStat(cfg.agyPath),
        });

        if (!diff.hasChanges && artifactsCheck.ok) {
          // Empty no-change run MUST NOT reset last_success_at cooldown
          db.releaseGlobalPhase2JobNoChanges(ownershipToken, newWatermark, selectedOutputs);
          phase2Status = 'succeeded_no_workspace_changes';
        } else if (
          !forcePhase2 &&
          p2Claim.blockedFingerprint &&
          p2Claim.blockedFingerprint === inputFingerprint
        ) {
          db.releaseGlobalPhase2JobBlocked(
            ownershipToken,
            p2Claim.blockedFingerprint,
            p2Claim.prevLastError
          );
          phase2Ran = false;
          phase2Status = 'skipped_blocked_unchanged';
          logFn('phase2 skipped: blocked fingerprint unchanged');
        } else {
          if (p2Claim.blockedFingerprint && p2Claim.blockedFingerprint !== inputFingerprint) {
            db.resetGlobalPhase2RetryState(ownershipToken);
            logFn('phase2 auto-unblocked: input fingerprint changed');
          }
          phase2Ran = true;
          heartbeatTimer = setInterval(() => {
            try {
              db.heartbeatGlobalPhase2Job(ownershipToken, cfg.phase2JobLeaseSeconds);
            } catch {}
          }, 60_000);
          heartbeatTimer.unref?.();

          const activeManifest = buildActiveManifest(selectedOutputs);
          const changedPaths = new Set(diff.changes.map((c) => c.path));
          const hasDeletions = diff.changes.some((c) => c.status === 'D');
          const corroborationRollouts = [];
          if (hasDeletions) {
            for (const item of activeManifest) {
              if (changedPaths.has(item.relPath)) continue;
              const snap = snapshotS1.get(item.relPath);
              if (snap) {
                corroborationRollouts.push({
                  relPath: item.relPath,
                  threadId: item.threadId,
                  content: snap.content,
                });
              }
              if (corroborationRollouts.length >= 20) break;
            }
          }

          const prompt2 = buildPhase2Prompt({
            memoryRoot: root,
            currentSummary: beforeSummary,
            currentBytes: Buffer.byteLength(beforeSummary, 'utf8'),
            diffMarkdown: formatWorkspaceDiffMarkdown(diff),
            extensionInstructions: readExtensionInstructions(root),
            activeManifest,
            corroborationRollouts,
            summaryMaxBytes: cfg.summaryMaxBytes,
          });
          const p2Res = await provider.consolidatePhase2(prompt2);

          let candidateSummary = p2Res.unchanged
            ? beforeSummary
            : String(p2Res.memory_summary || '').replace(/\r\n/g, '\n').trimEnd() + '\n';
          let check = validateV2Summary(candidateSummary, cfg.summaryMaxBytes, validationOpts);

          const runCompactOrRepair = provider.compactPhase2 || provider.consolidatePhase2;
          for (
            let attempt = 1;
            !check.ok && attempt <= cfg.phase2MaxCompactRetries && (check.code === 'exceeds_byte_limit' || REPAIRABLE_VALIDATION_CODES.has(check.code));
            attempt++
          ) {
            compactRetries = attempt;
            let repairPrompt;
            if (check.code === 'exceeds_byte_limit') {
              logFn(`phase2 compact retry ${attempt}/${cfg.phase2MaxCompactRetries}: ${check.bytes} >= ${cfg.summaryMaxBytes}`);
              repairPrompt = buildPhase2CompactPrompt({
                draftSummary: check.normalized || candidateSummary,
                actualBytes: check.bytes,
                summaryMaxBytes: cfg.summaryMaxBytes,
                attempt,
              });
            } else {
              logFn(`phase2 validation retry ${attempt}/${cfg.phase2MaxCompactRetries}: ${check.code} (${check.reason})`);
              repairPrompt = buildPhase2RepairPrompt({
                draftSummary: check.normalized || candidateSummary,
                errorReason: check.reason,
                badLines: check.badLines || [],
                activeManifest,
                summaryMaxBytes: cfg.summaryMaxBytes,
                actualBytes: check.bytes || Buffer.byteLength(check.normalized || candidateSummary, 'utf8'),
                mustCompact: Boolean(check.exceedsByteLimit),
                attempt,
              });
            }
            const cRes = await runCompactOrRepair(repairPrompt);
            if (!cRes.unchanged && typeof cRes.memory_summary === 'string' && cRes.memory_summary.trim()) {
              candidateSummary = cRes.memory_summary.replace(/\r\n/g, '\n').trimEnd() + '\n';
              check = validateV2Summary(candidateSummary, cfg.summaryMaxBytes, validationOpts);
            } else {
              logFn(`phase2 retry ${attempt} returned empty/unchanged draft; keeping prior draft for next check`);
            }
          }

          if (!check.ok) {
            const valErr = new Error(`Invalid memory_summary.md after Phase 2: ${check.reason}`);
            valErr.validationCode = check.code;
            throw valErr;
          }

          // Confirm lease ownership BEFORE mutating memory_summary.md on disk
          const stillOwns = db.heartbeatGlobalPhase2Job(ownershipToken, cfg.phase2JobLeaseSeconds);
          if (!stillOwns) {
            throw new Error('Lost global phase-2 lease before writing memory_summary.md');
          }

          atomicWriteFileSync(sumPath, check.normalized);
          wroteSummary = true;

          const finalArtifactCheck = validateWorkspaceArtifacts(root, cfg.summaryMaxBytes, validationOpts);
          if (!finalArtifactCheck.ok) {
            const valErr = new Error(`Workspace validation failed: ${finalArtifactCheck.reason}`);
            valErr.validationCode = finalArtifactCheck.code;
            throw valErr;
          }

          const committed = db.markGlobalPhase2JobSucceeded(
            ownershipToken,
            newWatermark,
            selectedOutputs,
            Math.floor(Date.now() / 1000),
            { snapshotEntries: snapshotS1 }
          );
          if (!committed) {
            throw new Error('Lost global phase-2 lease during final SQLite baseline commit');
          }
          phase2Status = 'succeeded';
        }
      } catch (err) {
        phase2Error = err?.message || String(err);
        const isTransient =
          !err?.validationCode &&
          (isTransientWorkerError(phase2Error) ||
            /Lost global phase-2 lease|SQLITE_BUSY|database is locked/i.test(phase2Error));
        const isDeterministic = !isTransient && !err?.validationCode && isDeterministicPhase2Error(phase2Error);
        logFn(
          `phase2 failed${isTransient ? ' [transient]' : isDeterministic ? ' [deterministic]' : ''}: ${phase2Error}`
        );
        if (wroteSummary) {
          if (hadBefore) {
            atomicWriteFileSync(sumPath, beforeSummary);
          } else if (fs.existsSync(sumPath)) {
            try {
              fs.unlinkSync(sumPath);
            } catch {}
          }
        }
        db.markGlobalPhase2JobFailed(
          ownershipToken,
          phase2Error,
          cfg.phase2JobRetryDelaySeconds,
          Math.floor(Date.now() / 1000),
          {
            isTransient,
            isDeterministic,
            blockedFingerprint: inputFingerprint || null,
          }
        );
        phase2Status = 'failed';
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    }

    return {
      processed: processedCount,
      noOp: noOpCount,
      skipped: skippedCount,
      deleted: deletedCount,
      prunedRetention,
      usageEventsRecorded: usageScan.eventsRecorded,
      errors: errorCount,
      phase2Ran,
      phase2Status,
      ...(compactRetries > 0 ? { compactRetries } : {}),
      ...(phase2Error ? { phase2Error } : {}),
      elapsedMs: Date.now() - start,
    };
  } finally {
    db.close();
  }
}
