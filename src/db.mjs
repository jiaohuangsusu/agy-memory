import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getMemoriesDbPath, getMemoryRoot } from './paths.mjs';

export const JOB_KIND_MEMORY_STAGE1 = 'memory_stage1';
export const JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL = 'memory_consolidate_global';
export const MEMORY_CONSOLIDATION_JOB_KEY = 'global';
export const DEFAULT_RETRY_REMAINING = 3;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stage1_outputs (
  thread_id TEXT PRIMARY KEY,
  source_updated_at INTEGER NOT NULL,
  raw_memory TEXT NOT NULL DEFAULT '',
  rollout_summary TEXT NOT NULL,
  rollout_slug TEXT,
  generated_at INTEGER NOT NULL,
  usage_count INTEGER,
  last_usage INTEGER,
  selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
  selected_for_phase2_source_updated_at INTEGER,
  cwd TEXT NOT NULL DEFAULT '',
  rollout_path TEXT NOT NULL DEFAULT '',
  git_branch TEXT
);

CREATE INDEX IF NOT EXISTS idx_stage1_outputs_source_updated_at
  ON stage1_outputs(source_updated_at DESC, thread_id DESC);

CREATE TABLE IF NOT EXISTS jobs (
  kind TEXT NOT NULL,
  job_key TEXT NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT,
  ownership_token TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  lease_until INTEGER,
  retry_at INTEGER,
  retry_remaining INTEGER NOT NULL,
  last_error TEXT,
  input_watermark INTEGER,
  last_success_watermark INTEGER,
  PRIMARY KEY (kind, job_key)
);

CREATE INDEX IF NOT EXISTS idx_jobs_kind_status_retry_lease
  ON jobs(kind, status, retry_at, lease_until);

CREATE TABLE IF NOT EXISTS consolidation_progress (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  max_thread_count INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO consolidation_progress (singleton, max_thread_count) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS usage_scan_state (
  conv_id TEXT PRIMARY KEY,
  mtime_ms INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  source_conv_id TEXT NOT NULL,
  target_thread_id TEXT NOT NULL,
  referenced_at INTEGER NOT NULL,
  PRIMARY KEY (source_conv_id, target_thread_id)
);

CREATE TABLE IF NOT EXISTS workspace_baseline (
  rel_path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function isBusyError(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('SQLITE_BUSY') || msg.includes('database is locked');
}

export class MemoryDb {
  constructor(root = getMemoryRoot()) {
    this.root = root;
    this.dbPath = getMemoriesDbPath(root);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA_SQL);
    this._ensureSchemaUpgrades();
  }

  _ensureSchemaUpgrades() {
    const cols = new Set(this.db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
    if (!cols.has('last_success_at')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN last_success_at INTEGER');
      this.db
        .prepare(
          `UPDATE jobs
           SET last_success_at = finished_at
           WHERE kind = ? AND last_error IS NULL AND finished_at IS NOT NULL AND last_success_at IS NULL`
        )
        .run(JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL);
    }
    if (!cols.has('worker_pid')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN worker_pid INTEGER');
    }
    if (!cols.has('blocked_fingerprint')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN blocked_fingerprint TEXT');
      this.db
        .prepare(
          `UPDATE jobs
           SET retry_remaining = ?
           WHERE kind = ? AND status = 'done' AND retry_remaining < ?`
        )
        .run(DEFAULT_RETRY_REMAINING, JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL, DEFAULT_RETRY_REMAINING);
    }
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  tx(fn) {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const result = fn();
          this.db.exec('COMMIT');
          return result;
        } catch (err) {
          try {
            this.db.exec('ROLLBACK');
          } catch {}
          throw err;
        }
      } catch (err) {
        if (isBusyError(err) && attempt < 5) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw new Error('SQLite transaction failed after busy retries');
  }

  _enqueueGlobalConsolidation(inputWatermark) {
    this.db
      .prepare(
        `INSERT INTO jobs (
          kind, job_key, status, worker_id, ownership_token, started_at, finished_at,
          lease_until, retry_at, retry_remaining, last_error, input_watermark, last_success_watermark
        ) VALUES (?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, 0)
        ON CONFLICT(kind, job_key) DO UPDATE SET
          status = CASE WHEN jobs.status = 'running' THEN 'running' ELSE 'pending' END,
          retry_at = CASE WHEN jobs.status = 'running' THEN jobs.retry_at ELSE NULL END,
          retry_remaining = max(jobs.retry_remaining, excluded.retry_remaining),
          blocked_fingerprint = CASE WHEN jobs.status = 'running' THEN jobs.blocked_fingerprint ELSE NULL END,
          input_watermark = CASE
            WHEN excluded.input_watermark > COALESCE(jobs.input_watermark, 0) THEN excluded.input_watermark
            ELSE COALESCE(jobs.input_watermark, 0) + 1
          END`
      )
      .run(
        JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
        MEMORY_CONSOLIDATION_JOB_KEY,
        DEFAULT_RETRY_REMAINING,
        Math.trunc(inputWatermark || 0)
      );
  }

  enqueueGlobalConsolidation(inputWatermark = nowSec()) {
    return this.tx(() => this._enqueueGlobalConsolidation(inputWatermark));
  }

  clearMemoryData() {
    return this.tx(() => {
      this.db.exec('UPDATE consolidation_progress SET max_thread_count = 0');
      this.db.exec('DELETE FROM stage1_outputs');
      this.db
        .prepare('DELETE FROM jobs WHERE kind = ? OR kind = ?')
        .run(JOB_KIND_MEMORY_STAGE1, JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL);
      this.db.exec('DELETE FROM usage_scan_state; DELETE FROM usage_events; DELETE FROM workspace_baseline;');
    });
  }

  stage1SourceNeedsUpdate(threadId, sourceUpdatedAt) {
    const existingOutput = this.db
      .prepare('SELECT source_updated_at FROM stage1_outputs WHERE thread_id = ?')
      .get(threadId);
    if (existingOutput && Number(existingOutput.source_updated_at) >= sourceUpdatedAt) {
      return false;
    }
    const existingJob = this.db
      .prepare('SELECT last_success_watermark FROM jobs WHERE kind = ? AND job_key = ?')
      .get(JOB_KIND_MEMORY_STAGE1, threadId);
    if (
      existingJob &&
      existingJob.last_success_watermark !== null &&
      existingJob.last_success_watermark !== undefined &&
      Number(existingJob.last_success_watermark) >= sourceUpdatedAt
    ) {
      return false;
    }
    return true;
  }

  tryClaimStage1Job(
    threadId,
    workerId,
    sourceUpdatedAt,
    leaseSeconds,
    maxRunningJobs,
    now = nowSec(),
    { force = false } = {}
  ) {
    const leaseUntil = now + Math.max(0, leaseSeconds);
    const ownershipToken = crypto.randomUUID();
    const forceFlag = force ? 1 : 0;
    return this.tx(() => {
      if (!force) {
        const existingOutput = this.db
          .prepare('SELECT source_updated_at FROM stage1_outputs WHERE thread_id = ?')
          .get(threadId);
        if (existingOutput && Number(existingOutput.source_updated_at) >= sourceUpdatedAt) {
          return { outcome: 'skipped_up_to_date' };
        }
        const existingJobWm = this.db
          .prepare('SELECT last_success_watermark FROM jobs WHERE kind = ? AND job_key = ?')
          .get(JOB_KIND_MEMORY_STAGE1, threadId);
        if (
          existingJobWm &&
          existingJobWm.last_success_watermark !== null &&
          existingJobWm.last_success_watermark !== undefined &&
          Number(existingJobWm.last_success_watermark) >= sourceUpdatedAt
        ) {
          return { outcome: 'skipped_up_to_date' };
        }
      }

      const res = this.db
        .prepare(
          `INSERT INTO jobs (
            kind, job_key, status, worker_id, ownership_token, started_at, finished_at,
            lease_until, retry_at, retry_remaining, last_error, input_watermark, last_success_watermark
          )
          SELECT ?, ?, 'running', ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, NULL
          WHERE (
            SELECT COUNT(*) FROM jobs
            WHERE kind = ? AND status = 'running' AND lease_until IS NOT NULL AND lease_until > ?
          ) < ?
          ON CONFLICT(kind, job_key) DO UPDATE SET
            status = 'running',
            worker_id = excluded.worker_id,
            ownership_token = excluded.ownership_token,
            started_at = excluded.started_at,
            finished_at = NULL,
            lease_until = excluded.lease_until,
            retry_at = NULL,
            retry_remaining = CASE
              WHEN ? = 1 OR excluded.input_watermark > COALESCE(jobs.input_watermark, -1) THEN ?
              ELSE jobs.retry_remaining
            END,
            last_error = NULL,
            input_watermark = excluded.input_watermark
          WHERE
            (jobs.status != 'running' OR jobs.lease_until IS NULL OR jobs.lease_until <= excluded.started_at)
            AND (
              ? = 1
              OR jobs.retry_at IS NULL
              OR jobs.retry_at <= excluded.started_at
              OR excluded.input_watermark > COALESCE(jobs.input_watermark, -1)
            )
            AND (
              ? = 1
              OR jobs.retry_remaining > 0
              OR excluded.input_watermark > COALESCE(jobs.input_watermark, -1)
            )
            AND (
              SELECT COUNT(*) FROM jobs AS running_jobs
              WHERE running_jobs.kind = excluded.kind
                AND running_jobs.status = 'running'
                AND running_jobs.lease_until IS NOT NULL
                AND running_jobs.lease_until > excluded.started_at
                AND running_jobs.job_key != excluded.job_key
            ) < ?`
        )
        .run(
          JOB_KIND_MEMORY_STAGE1,
          threadId,
          workerId,
          ownershipToken,
          now,
          leaseUntil,
          DEFAULT_RETRY_REMAINING,
          sourceUpdatedAt,
          JOB_KIND_MEMORY_STAGE1,
          now,
          maxRunningJobs,
          forceFlag,
          DEFAULT_RETRY_REMAINING,
          forceFlag,
          forceFlag,
          maxRunningJobs
        );

      if (res.changes > 0) {
        return { outcome: 'claimed', ownershipToken };
      }

      const existing = this.db
        .prepare('SELECT status, lease_until, retry_at, retry_remaining FROM jobs WHERE kind = ? AND job_key = ?')
        .get(JOB_KIND_MEMORY_STAGE1, threadId);
      if (existing) {
        if (Number(existing.retry_remaining) <= 0) return { outcome: 'skipped_retry_exhausted' };
        if (existing.retry_at !== null && Number(existing.retry_at) > now) {
          return { outcome: 'skipped_retry_backoff' };
        }
        if (existing.status === 'running' && existing.lease_until !== null && Number(existing.lease_until) > now) {
          return { outcome: 'skipped_running' };
        }
      }
      return { outcome: 'skipped_running' };
    });
  }

  markStage1JobSucceeded(
    threadId,
    ownershipToken,
    sourceUpdatedAt,
    rolloutSummary,
    rolloutSlug,
    { cwd = '', rolloutPath = '', gitBranch = null, rawMemory = '' } = {},
    now = nowSec()
  ) {
    return this.tx(() => {
      const updated = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'done', finished_at = ?, lease_until = NULL, last_error = NULL,
               last_success_watermark = input_watermark
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(now, JOB_KIND_MEMORY_STAGE1, threadId, ownershipToken);
      if (updated.changes === 0) return false;

      // Preserves existing usage_count, last_usage, selected_for_phase2 on conflict update!
      this.db
        .prepare(
          `INSERT INTO stage1_outputs (
            thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug,
            generated_at, cwd, rollout_path, git_branch
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            source_updated_at = excluded.source_updated_at,
            raw_memory = excluded.raw_memory,
            rollout_summary = excluded.rollout_summary,
            rollout_slug = excluded.rollout_slug,
            generated_at = excluded.generated_at,
            cwd = excluded.cwd,
            rollout_path = excluded.rollout_path,
            git_branch = excluded.git_branch
          WHERE excluded.source_updated_at >= stage1_outputs.source_updated_at`
        )
        .run(
          threadId,
          sourceUpdatedAt,
          rawMemory || '',
          rolloutSummary,
          rolloutSlug || null,
          now,
          cwd || '',
          rolloutPath || '',
          gitBranch || null
        );

      this._enqueueGlobalConsolidation(sourceUpdatedAt);
      return true;
    });
  }

  markStage1JobSucceededNoOutput(threadId, ownershipToken, now = nowSec()) {
    return this.tx(() => {
      const updated = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'done', finished_at = ?, lease_until = NULL, last_error = NULL,
               last_success_watermark = input_watermark
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(now, JOB_KIND_MEMORY_STAGE1, threadId, ownershipToken);
      if (updated.changes === 0) return false;

      const jobRow = this.db
        .prepare('SELECT input_watermark FROM jobs WHERE kind = ? AND job_key = ? AND ownership_token = ?')
        .get(JOB_KIND_MEMORY_STAGE1, threadId, ownershipToken);
      const sourceUpdatedAt = Number(jobRow?.input_watermark || now);

      const deleted = this.db.prepare('DELETE FROM stage1_outputs WHERE thread_id = ?').run(threadId);
      if (deleted.changes > 0) {
        this._enqueueGlobalConsolidation(sourceUpdatedAt);
      }
      return true;
    });
  }

  markStage1JobFailed(
    threadId,
    ownershipToken,
    failureReason,
    retryDelaySeconds,
    now = nowSec(),
    { isTransient = false } = {}
  ) {
    const retryAt = now + Math.max(0, retryDelaySeconds);
    return this.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'error', finished_at = ?, lease_until = NULL, retry_at = ?,
               retry_remaining = CASE WHEN ? = 1 THEN max(retry_remaining, 1) ELSE max(retry_remaining - 1, 0) END,
               last_error = ?
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(
          now,
          retryAt,
          isTransient ? 1 : 0,
          String(failureReason || ''),
          JOB_KIND_MEMORY_STAGE1,
          threadId,
          ownershipToken
        );
      return res.changes > 0;
    });
  }

  markStage1Skipped(threadId, sourceUpdatedAt, now = nowSec()) {
    return this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO jobs (
            kind, job_key, status, worker_id, ownership_token, started_at, finished_at,
            lease_until, retry_at, retry_remaining, last_error, input_watermark, last_success_watermark
          ) VALUES (?, ?, 'done', NULL, NULL, ?, ?, NULL, NULL, ?, NULL, ?, ?)
          ON CONFLICT(kind, job_key) DO UPDATE SET
            status = 'done',
            worker_id = NULL,
            ownership_token = NULL,
            finished_at = excluded.finished_at,
            lease_until = NULL,
            retry_at = NULL,
            last_error = NULL,
            input_watermark = max(COALESCE(jobs.input_watermark, 0), excluded.input_watermark),
            last_success_watermark = max(COALESCE(jobs.last_success_watermark, 0), excluded.last_success_watermark)`
        )
        .run(
          JOB_KIND_MEMORY_STAGE1,
          threadId,
          now,
          now,
          DEFAULT_RETRY_REMAINING,
          sourceUpdatedAt,
          sourceUpdatedAt
        );
      const deleted = this.db.prepare('DELETE FROM stage1_outputs WHERE thread_id = ?').run(threadId);
      if (deleted.changes > 0) {
        this._enqueueGlobalConsolidation(sourceUpdatedAt);
      }
      return true;
    });
  }

  deleteThreadMemory(threadId, now = nowSec()) {
    return this.tx(() => {
      const existing = this.db
        .prepare('SELECT selected_for_phase2 FROM stage1_outputs WHERE thread_id = ?')
        .get(threadId);
      const wasSelected = Boolean(existing && Number(existing.selected_for_phase2) !== 0);

      const deleted = this.db.prepare('DELETE FROM stage1_outputs WHERE thread_id = ?').run(threadId);
      this.db.prepare('DELETE FROM jobs WHERE kind = ? AND job_key = ?').run(JOB_KIND_MEMORY_STAGE1, threadId);

      if (deleted.changes > 0 && wasSelected) {
        this._enqueueGlobalConsolidation(now);
      }
      return deleted.changes > 0;
    });
  }

  pruneStage1OutputsForRetention(maxUnusedDays, limit, now = nowSec()) {
    if (limit <= 0) return 0;
    const cutoff = now - Math.max(0, maxUnusedDays) * 86400;
    return this.tx(() => {
      const res = this.db
        .prepare(
          `DELETE FROM stage1_outputs
           WHERE thread_id IN (
             SELECT thread_id FROM stage1_outputs
             WHERE selected_for_phase2 = 0
               AND COALESCE(last_usage, source_updated_at) < ?
             ORDER BY COALESCE(last_usage, source_updated_at) ASC, source_updated_at ASC, thread_id ASC
             LIMIT ?
           )`
        )
        .run(cutoff, limit);
      return Number(res.changes || 0);
    });
  }

  getPhase2InputSelection(n, maxUnusedDays, now = nowSec()) {
    if (n <= 0) return [];
    const cutoff = now - Math.max(0, maxUnusedDays) * 86400;
    const rows = this.db
      .prepare(
        `SELECT thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug,
                generated_at, usage_count, last_usage, cwd, rollout_path, git_branch
         FROM stage1_outputs
         WHERE (length(trim(raw_memory)) > 0 OR length(trim(rollout_summary)) > 0)
           AND (
             (last_usage IS NOT NULL AND last_usage >= ?)
             OR (last_usage IS NULL AND source_updated_at >= ?)
           )
         ORDER BY
           COALESCE(usage_count, 0) DESC,
           COALESCE(last_usage, source_updated_at) DESC,
           source_updated_at DESC,
           thread_id DESC
         LIMIT ?`
      )
      .all(cutoff, cutoff, n);

    // Return in stable ascending thread_id order (prevents usage-rank churn in diffs)
    rows.sort((a, b) => (a.thread_id < b.thread_id ? -1 : a.thread_id > b.thread_id ? 1 : 0));
    return rows;
  }

  _replaceWorkspaceBaselineInTx(snapshotEntries, now = nowSec()) {
    const items = snapshotEntries instanceof Map ? [...snapshotEntries.values()] : snapshotEntries || [];
    this.db.exec('DELETE FROM workspace_baseline');
    const ins = this.db.prepare(
      'INSERT INTO workspace_baseline (rel_path, sha256, content, updated_at) VALUES (?, ?, ?, ?)'
    );
    for (const item of items) {
      if (!item?.relPath) continue;
      ins.run(item.relPath, item.sha256 || '', item.content ?? '', now);
    }
  }

  getWorkspaceBaselineMap() {
    const rows = this.db
      .prepare('SELECT rel_path, sha256, content, updated_at FROM workspace_baseline ORDER BY rel_path ASC')
      .all();
    const map = new Map();
    for (const r of rows) {
      map.set(r.rel_path, {
        relPath: r.rel_path,
        sha256: r.sha256,
        content: r.content,
        updatedAt: Number(r.updated_at || 0),
      });
    }
    return map;
  }

  hasWorkspaceBaseline() {
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM workspace_baseline LIMIT 1').get()?.hit);
  }

  replaceWorkspaceBaseline(snapshotEntries, now = nowSec()) {
    return this.tx(() => {
      this._replaceWorkspaceBaselineInTx(snapshotEntries, now);
    });
  }

  clearWorkspaceBaseline() {
    return this.tx(() => {
      this.db.exec('DELETE FROM workspace_baseline');
    });
  }

  getCommittedAdHocNotesMap() {
    const rows = this.db
      .prepare("SELECT rel_path, sha256 FROM workspace_baseline WHERE rel_path LIKE 'extensions/ad_hoc/notes/%'")
      .all();
    const map = new Map();
    for (const r of rows) map.set(r.rel_path, r.sha256);
    return map;
  }

  isPhase2Running(now = nowSec()) {
    const row = this.db
      .prepare('SELECT status, lease_until, worker_pid FROM jobs WHERE kind = ? AND job_key = ?')
      .get(JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL, MEMORY_CONSOLIDATION_JOB_KEY);
    if (!row || row.status !== 'running' || row.lease_until === null || Number(row.lease_until) <= now) {
      return false;
    }
    const pid = Number(row.worker_pid || 0);
    return !pid || isProcessAlive(pid);
  }

  tryClaimGlobalPhase2Job(
    workerId,
    leaseSeconds,
    { cooldownSeconds = 6 * 3600, ignoreCooldown = false, now = nowSec(), workerPid = process.pid } = {}
  ) {
    const leaseUntil = now + Math.max(0, leaseSeconds);
    const cooldownCutoff = ignoreCooldown ? now + 1 : now - Math.max(0, cooldownSeconds);
    const ownershipToken = crypto.randomUUID();

    return this.tx(() => {
      const existing = this.db
        .prepare(
          `SELECT status, lease_until, retry_at, retry_remaining, blocked_fingerprint,
                  input_watermark, last_success_watermark,
                  finished_at, last_success_at, last_error, worker_pid
           FROM jobs WHERE kind = ? AND job_key = ?`
        )
        .get(JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL, MEMORY_CONSOLIDATION_JOB_KEY);

      if (!existing) {
        const res = this.db
          .prepare(
            `INSERT INTO jobs (
              kind, job_key, status, worker_id, worker_pid, ownership_token, started_at, finished_at,
              last_success_at, lease_until, retry_at, retry_remaining, last_error, input_watermark, last_success_watermark
            ) VALUES (?, ?, 'running', ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, NULL, 0, 0)`
          )
          .run(
            JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
            MEMORY_CONSOLIDATION_JOB_KEY,
            workerId,
            Number(workerPid || 0) || null,
            ownershipToken,
            now,
            leaseUntil,
            DEFAULT_RETRY_REMAINING
          );
        return res.changes > 0
          ? {
              outcome: 'claimed',
              ownershipToken,
              inputWatermark: 0,
              blockedFingerprint: null,
              retryRemaining: DEFAULT_RETRY_REMAINING,
              prevLastError: null,
            }
          : { outcome: 'skipped_running' };
      }

      const inputWatermark = Number(existing.input_watermark || 0);
      if (!ignoreCooldown && existing.retry_at !== null && Number(existing.retry_at) > now) {
        return { outcome: 'skipped_retry_unavailable' };
      }
      if (existing.status === 'running' && existing.lease_until !== null && Number(existing.lease_until) > now) {
        const ownerPid = Number(existing.worker_pid || 0);
        if (!ownerPid || isProcessAlive(ownerPid)) {
          return { outcome: 'skipped_running' };
        }
      }
      if (
        !ignoreCooldown &&
        existing.last_success_at !== null &&
        existing.last_success_at !== undefined &&
        Number(existing.last_success_at) > cooldownCutoff
      ) {
        return { outcome: 'skipped_cooldown' };
      }

      const resetFlag = ignoreCooldown ? 1 : 0;
      const res = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'running', worker_id = ?, worker_pid = ?, ownership_token = ?, started_at = ?,
               lease_until = ?, retry_at = NULL, last_error = NULL,
               blocked_fingerprint = CASE WHEN ? = 1 THEN NULL ELSE blocked_fingerprint END,
               retry_remaining = CASE WHEN ? = 1 THEN max(retry_remaining, ?) ELSE retry_remaining END
           WHERE kind = ? AND job_key = ?`
        )
        .run(
          workerId,
          Number(workerPid || 0) || null,
          ownershipToken,
          now,
          leaseUntil,
          resetFlag,
          resetFlag,
          DEFAULT_RETRY_REMAINING,
          JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
          MEMORY_CONSOLIDATION_JOB_KEY
        );
      const prevRetryRemaining = Number(existing.retry_remaining ?? DEFAULT_RETRY_REMAINING);
      return res.changes > 0
        ? {
            outcome: 'claimed',
            ownershipToken,
            inputWatermark,
            blockedFingerprint: ignoreCooldown ? null : existing.blocked_fingerprint || null,
            retryRemaining: ignoreCooldown
              ? Math.max(prevRetryRemaining, DEFAULT_RETRY_REMAINING)
              : prevRetryRemaining,
            prevLastError: existing.last_error || null,
          }
        : { outcome: 'skipped_running' };
    });
  }

  heartbeatGlobalPhase2Job(ownershipToken, leaseSeconds, now = nowSec()) {
    const leaseUntil = now + Math.max(0, leaseSeconds);
    return this.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE jobs SET lease_until = ?
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(leaseUntil, JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL, MEMORY_CONSOLIDATION_JOB_KEY, ownershipToken);
      return res.changes > 0;
    });
  }

  releaseGlobalPhase2JobBlocked(ownershipToken, blockedFingerprint, lastError = null) {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'error', worker_pid = NULL, ownership_token = NULL, lease_until = NULL,
               retry_at = NULL, retry_remaining = 0, last_error = ?, blocked_fingerprint = ?
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(
          lastError === null || lastError === undefined ? null : String(lastError),
          blockedFingerprint ? String(blockedFingerprint) : null,
          JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
          MEMORY_CONSOLIDATION_JOB_KEY,
          ownershipToken
        );
      return res.changes > 0;
    });
  }

  resetGlobalPhase2RetryState(ownershipToken) {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE jobs
           SET blocked_fingerprint = NULL, retry_remaining = ?, last_error = NULL
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(
          DEFAULT_RETRY_REMAINING,
          JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
          MEMORY_CONSOLIDATION_JOB_KEY,
          ownershipToken
        );
      return res.changes > 0;
    });
  }

  releaseGlobalPhase2JobNoChanges(ownershipToken, completedWatermark, selectedOutputs = null) {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE jobs
           SET status = CASE WHEN COALESCE(input_watermark, 0) > ? THEN 'pending' ELSE 'done' END,
               worker_pid = NULL, ownership_token = NULL, lease_until = NULL, last_error = NULL,
               blocked_fingerprint = NULL, retry_remaining = ?,
               last_success_watermark = max(COALESCE(last_success_watermark, 0), ?)
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(
          completedWatermark,
          DEFAULT_RETRY_REMAINING,
          completedWatermark,
          JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
          MEMORY_CONSOLIDATION_JOB_KEY,
          ownershipToken
        );
      if (res.changes === 0) return false;

      if (Array.isArray(selectedOutputs)) {
        this.db.exec(
          `UPDATE stage1_outputs
           SET selected_for_phase2 = 0, selected_for_phase2_source_updated_at = NULL
           WHERE selected_for_phase2 != 0 OR selected_for_phase2_source_updated_at IS NOT NULL`
        );
        const markStmt = this.db.prepare(
          `UPDATE stage1_outputs
           SET selected_for_phase2 = 1, selected_for_phase2_source_updated_at = ?
           WHERE thread_id = ? AND source_updated_at = ?`
        );
        for (const out of selectedOutputs) {
          markStmt.run(out.source_updated_at, out.thread_id, out.source_updated_at);
        }
      }
      return true;
    });
  }

  markGlobalPhase2JobSucceeded(
    ownershipToken,
    completedWatermark,
    selectedOutputs,
    now = nowSec(),
    { snapshotEntries = null } = {}
  ) {
    return this.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE jobs
           SET status = CASE WHEN COALESCE(input_watermark, 0) > ? THEN 'pending' ELSE 'done' END,
               finished_at = ?, last_success_at = ?, worker_pid = NULL, ownership_token = NULL,
               lease_until = NULL, last_error = NULL,
               blocked_fingerprint = NULL, retry_remaining = ?,
               last_success_watermark = max(COALESCE(last_success_watermark, 0), ?)
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(
          completedWatermark,
          now,
          now,
          DEFAULT_RETRY_REMAINING,
          completedWatermark,
          JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
          MEMORY_CONSOLIDATION_JOB_KEY,
          ownershipToken
        );
      if (res.changes === 0) return false;

      this.db.exec(
        `UPDATE stage1_outputs
         SET selected_for_phase2 = 0, selected_for_phase2_source_updated_at = NULL
         WHERE selected_for_phase2 != 0 OR selected_for_phase2_source_updated_at IS NOT NULL`
      );
      const markStmt = this.db.prepare(
        `UPDATE stage1_outputs
         SET selected_for_phase2 = 1, selected_for_phase2_source_updated_at = ?
         WHERE thread_id = ? AND source_updated_at = ?`
      );
      for (const out of selectedOutputs) {
        markStmt.run(out.source_updated_at, out.thread_id, out.source_updated_at);
      }
      this.db
        .prepare('UPDATE consolidation_progress SET max_thread_count = MAX(max_thread_count, ?)')
        .run(selectedOutputs.length);

      if (snapshotEntries !== null) {
        this._replaceWorkspaceBaselineInTx(snapshotEntries, now);
      }
      return true;
    });
  }

  markGlobalPhase2JobFailed(
    ownershipToken,
    failureReason,
    retryDelaySeconds,
    now = nowSec(),
    { isTransient = false, isDeterministic = false, blockedFingerprint = null } = {}
  ) {
    const retryAtCandidate = now + Math.max(0, retryDelaySeconds);
    const fp = blockedFingerprint ? String(blockedFingerprint) : null;
    return this.tx(() => {
      const cur = this.db
        .prepare(
          `SELECT retry_remaining
           FROM jobs
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .get(JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL, MEMORY_CONSOLIDATION_JOB_KEY, ownershipToken);
      if (!cur) return false;

      const curRem = Number(cur.retry_remaining ?? DEFAULT_RETRY_REMAINING);
      let nextRem;
      let nextRetryAt;
      let nextBlockedFp;

      if (isTransient) {
        nextRem = Math.max(curRem, 1);
        nextRetryAt = retryAtCandidate;
        nextBlockedFp = null;
      } else if (isDeterministic && fp) {
        nextRem = 0;
        nextRetryAt = null;
        nextBlockedFp = fp;
      } else {
        nextRem = Math.max(curRem - 1, 0);
        if (nextRem === 0 && fp) {
          nextRetryAt = null;
          nextBlockedFp = fp;
        } else {
          nextRetryAt = retryAtCandidate;
          nextBlockedFp = null;
        }
      }

      const res = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'error', finished_at = ?, worker_pid = NULL, ownership_token = NULL,
               lease_until = NULL, retry_at = ?, retry_remaining = ?,
               blocked_fingerprint = ?, last_error = ?
           WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?`
        )
        .run(
          now,
          nextRetryAt,
          nextRem,
          nextBlockedFp,
          String(failureReason || ''),
          JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL,
          MEMORY_CONSOLIDATION_JOB_KEY,
          ownershipToken
        );
      return res.changes > 0;
    });
  }

  // Codex-equivalent direct usage increment (atomic per thread_id)
  recordStage1OutputUsage(threadIds, now = nowSec()) {
    if (!Array.isArray(threadIds) || threadIds.length === 0) return 0;
    return this.tx(() => {
      const stmt = this.db.prepare(
        `UPDATE stage1_outputs
         SET usage_count = COALESCE(usage_count, 0) + 1,
             last_usage = CASE WHEN last_usage IS NULL OR ? > last_usage THEN ? ELSE last_usage END
         WHERE thread_id = ?`
      );
      let updated = 0;
      for (const tid of threadIds) {
        updated += Number(stmt.run(now, now, tid).changes || 0);
      }
      return updated;
    });
  }

  // Idempotent per-(sourceConvId, targetThreadId) usage event ingestion from transcript scans
  recordUsageEvents(events) {
    if (!Array.isArray(events) || events.length === 0) return 0;
    return this.tx(() => {
      const existsStmt = this.db.prepare('SELECT 1 FROM stage1_outputs WHERE thread_id = ?');
      const insEventStmt = this.db.prepare(
        'INSERT OR IGNORE INTO usage_events (source_conv_id, target_thread_id, referenced_at) VALUES (?, ?, ?)'
      );
      const updStmt = this.db.prepare(
        `UPDATE stage1_outputs
         SET usage_count = COALESCE(usage_count, 0) + 1,
             last_usage = CASE WHEN last_usage IS NULL OR ? > last_usage THEN ? ELSE last_usage END
         WHERE thread_id = ?`
      );
      let recorded = 0;
      for (const ev of events) {
        if (!ev?.sourceConvId || !ev?.targetThreadId) continue;
        if (!existsStmt.get(ev.targetThreadId)) continue;
        const ts = Math.trunc(ev.referencedAt || nowSec());
        const inserted = insEventStmt.run(ev.sourceConvId, ev.targetThreadId, ts);
        if (inserted.changes > 0) {
          updStmt.run(ts, ts, ev.targetThreadId);
          recorded++;
        }
      }
      return recorded;
    });
  }

  getUsageScanMtime(convId) {
    const row = this.db.prepare('SELECT mtime_ms FROM usage_scan_state WHERE conv_id = ?').get(convId);
    return row ? Number(row.mtime_ms) : -1;
  }

  getAllUsageScanMtimes() {
    const rows = this.db.prepare('SELECT conv_id, mtime_ms FROM usage_scan_state').all();
    const map = new Map();
    for (const r of rows) map.set(r.conv_id, Number(r.mtime_ms));
    return map;
  }

  setUsageScanMtime(convId, mtimeMs, now = nowSec()) {
    return this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO usage_scan_state (conv_id, mtime_ms, scanned_at) VALUES (?, ?, ?)
           ON CONFLICT(conv_id) DO UPDATE SET mtime_ms = excluded.mtime_ms, scanned_at = excluded.scanned_at`
        )
        .run(convId, Math.trunc(mtimeMs), now);
    });
  }

  listStage1FileIndex() {
    return this.db
      .prepare('SELECT thread_id, source_updated_at, rollout_slug FROM stage1_outputs')
      .all();
  }

  listAllStage1Outputs() {
    return this.db
      .prepare(
        `SELECT thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug,
                generated_at, usage_count, last_usage, selected_for_phase2,
                selected_for_phase2_source_updated_at, cwd, rollout_path, git_branch
         FROM stage1_outputs
         ORDER BY source_updated_at DESC, thread_id DESC`
      )
      .all();
  }

  listTrackedThreadIds() {
    const rows = this.db
      .prepare(
        `SELECT thread_id AS id FROM stage1_outputs
         UNION
         SELECT job_key AS id FROM jobs WHERE kind = ?`
      )
      .all(JOB_KIND_MEMORY_STAGE1);
    return rows.map((r) => r.id);
  }

  getStats() {
    const total = this.db.prepare('SELECT COUNT(*) AS c FROM stage1_outputs').get().c;
    const selected = this.db.prepare('SELECT COUNT(*) AS c FROM stage1_outputs WHERE selected_for_phase2 = 1').get().c;
    const withUsage = this.db.prepare('SELECT COUNT(*) AS c FROM stage1_outputs WHERE COALESCE(usage_count, 0) > 0').get().c;
    const maxConsolidated = this.db.prepare('SELECT max_thread_count FROM consolidation_progress WHERE singleton = 1').get()?.max_thread_count || 0;
    return { total, selected, withUsage, maxConsolidated };
  }

  getDetailedStatus(cooldownSeconds = 6 * 3600, now = nowSec()) {
    const base = this.getStats();
    const stage1Rows = this.db
      .prepare('SELECT status, COUNT(*) AS c FROM jobs WHERE kind = ? GROUP BY status')
      .all(JOB_KIND_MEMORY_STAGE1);
    const stage1Jobs = { done: 0, running: 0, error: 0, pending: 0 };
    for (const r of stage1Rows) {
      if (Object.hasOwn(stage1Jobs, r.status)) stage1Jobs[r.status] = Number(r.c || 0);
    }
    const p2 = this.db
      .prepare(
        `SELECT status, finished_at, last_success_at, last_error, retry_at,
                retry_remaining, blocked_fingerprint, input_watermark, last_success_watermark
         FROM jobs WHERE kind = ? AND job_key = ?`
      )
      .get(JOB_KIND_MEMORY_CONSOLIDATE_GLOBAL, MEMORY_CONSOLIDATION_JOB_KEY);
    let cooldownRemainingSec = 0;
    if (p2 && p2.last_success_at !== null && p2.last_success_at !== undefined) {
      const elapsed = now - Number(p2.last_success_at);
      cooldownRemainingSec = Math.max(0, Math.trunc(cooldownSeconds - elapsed));
    }
    return {
      ...base,
      stage1Jobs,
      phase2: p2
        ? {
            status: p2.status,
            finishedAt: p2.finished_at ? new Date(Number(p2.finished_at) * 1000).toISOString() : null,
            lastSuccessAt: p2.last_success_at ? new Date(Number(p2.last_success_at) * 1000).toISOString() : null,
            lastError: p2.last_error || null,
            cooldownRemainingSec,
            blocked: Boolean(p2.blocked_fingerprint),
            retryRemaining: Number(p2.retry_remaining ?? DEFAULT_RETRY_REMAINING),
            inputWatermark: Number(p2.input_watermark || 0),
            lastSuccessWatermark: Number(p2.last_success_watermark || 0),
            hasPendingWatermark: Number(p2.input_watermark || 0) > Number(p2.last_success_watermark || 0),
          }
        : {
            status: 'never_run',
            finishedAt: null,
            lastSuccessAt: null,
            lastError: null,
            cooldownRemainingSec: 0,
            blocked: false,
            retryRemaining: DEFAULT_RETRY_REMAINING,
            inputWatermark: 0,
            lastSuccessWatermark: 0,
            hasPendingWatermark: false,
          },
    };
  }

  // Used for one-time migration from legacy state.json
  importLegacyStage1Output({
    threadId,
    sourceUpdatedAt,
    rolloutSummary,
    rolloutSlug,
    generatedAt,
    usageCount = null,
    lastUsage = null,
    selectedForPhase2 = 0,
    cwd = '',
    rolloutPath = '',
    gitBranch = null,
  }) {
    return this.tx(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO stage1_outputs (
            thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug,
            generated_at, usage_count, last_usage, selected_for_phase2,
            selected_for_phase2_source_updated_at, cwd, rollout_path, git_branch
          ) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          threadId,
          sourceUpdatedAt,
          rolloutSummary,
          rolloutSlug || null,
          generatedAt,
          usageCount,
          lastUsage,
          selectedForPhase2 ? 1 : 0,
          selectedForPhase2 ? sourceUpdatedAt : null,
          cwd || '',
          rolloutPath || '',
          gitBranch || null
        );
      this.db
        .prepare(
          `INSERT OR IGNORE INTO jobs (
            kind, job_key, status, finished_at, retry_remaining, input_watermark, last_success_watermark
          ) VALUES (?, ?, 'done', ?, ?, ?, ?)`
        )
        .run(
          JOB_KIND_MEMORY_STAGE1,
          threadId,
          generatedAt,
          DEFAULT_RETRY_REMAINING,
          sourceUpdatedAt,
          sourceUpdatedAt
        );
    });
  }

  importLegacyDoneJob(threadId, sourceUpdatedAt, now = nowSec()) {
    return this.tx(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO jobs (
            kind, job_key, status, finished_at, retry_remaining, input_watermark, last_success_watermark
          ) VALUES (?, ?, 'done', ?, ?, ?, ?)`
        )
        .run(
          JOB_KIND_MEMORY_STAGE1,
          threadId,
          now,
          DEFAULT_RETRY_REMAINING,
          sourceUpdatedAt,
          sourceUpdatedAt
        );
    });
  }
}
