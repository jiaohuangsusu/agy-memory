import fs from 'node:fs';
import path from 'node:path';
import { addAdHocNote } from './ad-hoc.mjs';
import { DEFAULT_CONFIG } from './config.mjs';
import { getBrainDir, getConversationDbPath, getMemoryRoot, getRolloutSummariesDir } from './paths.mjs';
import { syncRolloutSummariesFromMemories } from './storage.mjs';
import { scanTranscriptReadUsage } from './usage-scan.mjs';
import { ensureLayout } from './workspace.mjs';

function parseLegacyMarkdown(rawText) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!fmMatch) {
    return { meta: {}, body: normalized.trim() };
  }
  const meta = {};
  for (const line of fmMatch[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return { meta, body: fmMatch[2].trim() };
}

function toEpochSec(isoOrMs, fallbackSec) {
  if (typeof isoOrMs === 'number' && Number.isFinite(isoOrMs) && isoOrMs > 0) {
    return isoOrMs > 1e12 ? Math.floor(isoOrMs / 1000) : Math.floor(isoOrMs);
  }
  if (typeof isoOrMs === 'string' && isoOrMs.trim()) {
    const ms = Date.parse(isoOrMs);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return fallbackSec;
}

export function migrateLegacyStoreIfNeeded(
  db,
  root = getMemoryRoot(),
  { brainDir = getBrainDir(), dbPath = getConversationDbPath(), logFn = () => {} } = {}
) {
  const legacyStatePath = path.join(root, 'state.json');
  if (!fs.existsSync(legacyStatePath)) return { migrated: false };

  ensureLayout(root);
  const nowSec = Math.floor(Date.now() / 1000);
  let legacyState;
  try {
    legacyState = JSON.parse(fs.readFileSync(legacyStatePath, 'utf8'));
  } catch (err) {
    logFn(`legacy migration skipped (corrupt state.json): ${err?.message || String(err)}`);
    return { migrated: false };
  }

  let importedRollouts = 0;
  let importedDoneJobs = 0;
  const rollDir = getRolloutSummariesDir(root);
  const arcDir = path.join(root, 'archive');

  // 1. Import all rollouts from state.json (both active rollout_summaries/ and legacy archive/)
  for (const [convId, rec] of Object.entries(legacyState.rollouts || {})) {
    if (!convId || !rec?.file) continue;
    const candidates = [path.join(rollDir, rec.file), path.join(arcDir, rec.file)];
    const foundPath = candidates.find((p) => fs.existsSync(p));
    if (!foundPath) continue;

    const stat = fs.statSync(foundPath);
    const { meta, body } = parseLegacyMarkdown(fs.readFileSync(foundPath, 'utf8'));
    if (!body) continue;

    const proc = legacyState.processed?.[convId];
    const sourceUpdatedAt = toEpochSec(
      proc?.mtimeMs || rec.createdAt || stat.mtimeMs,
      Math.floor(stat.mtimeMs / 1000)
    );
    const generatedAt = toEpochSec(rec.createdAt || stat.mtimeMs, sourceUpdatedAt);
    const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');

    db.importLegacyStage1Output({
      threadId: convId,
      sourceUpdatedAt,
      rolloutSummary: body,
      rolloutSlug: rec.slug || meta.slug || null,
      generatedAt,
      usageCount: null, // Reconstructed cleanly from real transcript reads below
      lastUsage: null,
      selectedForPhase2: rec.archived ? 0 : 1,
      cwd: rec.workspace || (meta.workspace && meta.workspace !== 'unknown' ? meta.workspace : ''),
      rolloutPath: fs.existsSync(transcriptPath) ? transcriptPath : '',
      gitBranch: null,
    });
    importedRollouts++;
  }

  // 2. Import skipped / no_op / baselineSkippedIds as done stage1 jobs so they are not re-extracted
  for (const [convId, proc] of Object.entries(legacyState.processed || {})) {
    if (!convId || legacyState.rollouts?.[convId]) continue;
    const wm = toEpochSec(proc?.mtimeMs || proc?.updatedAt, nowSec);
    db.importLegacyDoneJob(convId, wm, nowSec);
    importedDoneJobs++;
  }
  for (const convId of legacyState.baselineSkippedIds || []) {
    if (!convId || legacyState.rollouts?.[convId] || legacyState.processed?.[convId]) continue;
    db.importLegacyDoneJob(convId, nowSec, nowSec);
    importedDoneJobs++;
  }

  // 3. Migrate legacy user_notes.md bullets into an authoritative Codex ad-hoc note
  let migratedNotes = 0;
  const legacyNotesPath = path.join(root, 'user_notes.md');
  if (fs.existsSync(legacyNotesPath)) {
    const rawNotes = fs.readFileSync(legacyNotesPath, 'utf8');
    const bullets = rawNotes
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '));
    if (bullets.length > 0) {
      addAdHocNote(
        {
          slug: 'migrated-user-notes',
          note: [
            '# Migrated Authoritative User Notes',
            'Action: REMEMBER',
            'Scope: global',
            '',
            ...bullets,
          ].join('\n'),
        },
        root
      );
      migratedNotes = bullets.length;
    }
  }

  // 4. Backfill real read_file usage from historical transcripts (including legacy filenames)
  const scanRes = scanTranscriptReadUsage(db, root, { brainDir, dbPath, rescanAll: true, logFn });

  // 5. Backup legacy artifacts safely into .legacy_backup/ before syncing Codex layout
  const backupDir = path.join(root, '.legacy_backup', `v0.2-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const name of ['state.json', 'user_notes.md', 'index.sqlite', 'index.sqlite-wal', 'index.sqlite-shm', 'config.json']) {
    const src = path.join(root, name);
    if (fs.existsSync(src)) {
      fs.renameSync(src, path.join(backupDir, name));
    }
  }
  if (fs.existsSync(arcDir)) {
    fs.renameSync(arcDir, path.join(backupDir, 'archive'));
  }

  // 6. Write fresh Codex-default config.json preserving any user ignorePaths & model
  let prevCfg = {};
  const backedUpCfg = path.join(backupDir, 'config.json');
  if (fs.existsSync(backedUpCfg)) {
    try {
      prevCfg = JSON.parse(fs.readFileSync(backedUpCfg, 'utf8')) || {};
    } catch {}
  }
  const freshCfg = {
    ...DEFAULT_CONFIG,
    ...(prevCfg.model ? { model: prevCfg.model } : {}),
    ...(Array.isArray(prevCfg.ignorePaths) ? { ignorePaths: prevCfg.ignorePaths } : {}),
  };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(freshCfg, null, 2) + '\n', 'utf8');

  // 7. Materialize top-256 Codex-named rollout_summaries/ from DB and leave SQLite baseline empty so next Phase 2 sees changes
  const selected = db.getPhase2InputSelection(freshCfg.maxRawMemoriesForConsolidation, freshCfg.maxUnusedDays);
  syncRolloutSummariesFromMemories(root, selected, freshCfg.maxRawMemoriesForConsolidation);
  db.clearWorkspaceBaseline();

  logFn(
    `migrated legacy store: rollouts=${importedRollouts}, doneJobs=${importedDoneJobs}, userNotes=${migratedNotes}, usageEvents=${scanRes.eventsRecorded}, activeMaterialized=${selected.length}`
  );
  return {
    migrated: true,
    importedRollouts,
    importedDoneJobs,
    migratedNotes,
    usageEventsBackfilled: scanRes.eventsRecorded,
    activeMaterialized: selected.length,
    backupDir,
  };
}
