import fs from 'node:fs';
import path from 'node:path';
import { getBrainDir, getConversationDbPath } from './paths.mjs';
import { lookupConversationMeta } from './rollout-input.mjs';
import {
  WORKER_MARKER,
  createSessionControlTracker,
  forEachTranscriptLine,
} from './session-control.mjs';
import { computeShortHash4, rolloutSummaryFileStem } from './storage.mjs';

const ROLLOUT_PATH_RE = /(?:^|[^A-Za-z0-9_-])(?:memories\/)?(rollout_summaries|archive)\/([A-Za-z0-9._-]+\.md)/gi;

function unwrapPossibleJsonString(val, maxDepth = 3) {
  let cur = val;
  for (let i = 0; i < maxDepth; i++) {
    if (typeof cur !== 'string') break;
    const trimmed = cur.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        cur = JSON.parse(trimmed);
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  return cur;
}

function collectStrings(val, out = []) {
  const unwrapped = unwrapPossibleJsonString(val);
  if (typeof unwrapped === 'string') {
    out.push(unwrapped);
  } else if (Array.isArray(unwrapped)) {
    for (const item of unwrapped) collectStrings(item, out);
  } else if (unwrapped && typeof unwrapped === 'object') {
    for (const v of Object.values(unwrapped)) collectStrings(v, out);
  }
  return out;
}

function extractRolloutFilenamesFromToolCalls(toolCalls) {
  const hits = new Set();
  if (!Array.isArray(toolCalls)) return hits;
  for (const tc of toolCalls) {
    const name = String(tc?.name || tc?.tool_name || '');
    // Only count direct file-reading tools (exclude shell commands, searches, and write/edit tools)
    if (!/(?:read_file|view_file|read_slices|read_memory|get_file_content)/i.test(name)) continue;
    const strs = collectStrings(tc?.args);
    for (const raw of strs) {
      const normalized = raw.replace(/\\\\/g, '/').replace(/\\/g, '/');
      ROLLOUT_PATH_RE.lastIndex = 0;
      let m;
      while ((m = ROLLOUT_PATH_RE.exec(normalized)) !== null) {
        const fname = m[2];
        if (fname && fname.endsWith('.md')) hits.add(fname);
      }
    }
  }
  return hits;
}

function buildThreadLookup(outputs, root) {
  const byExactFile = new Map();
  const byHex8 = new Map();
  const byHash4 = new Map();

  for (const out of outputs) {
    const tid = String(out.thread_id || '');
    if (!tid) continue;
    const stem = rolloutSummaryFileStem(out);
    byExactFile.set(`${stem}.md`.toLowerCase(), tid);

    const hex8 = tid.slice(0, 8).toLowerCase();
    if (!byHex8.has(hex8)) byHex8.set(hex8, []);
    byHex8.get(hex8).push(tid);

    const h4 = computeShortHash4(tid);
    if (!byHash4.has(h4)) byHash4.set(h4, []);
    byHash4.get(h4).push(tid);
  }

  return function resolveFilenameToThreadId(filename) {
    const lower = filename.toLowerCase();
    if (byExactFile.has(lower)) return byExactFile.get(lower);

    // Legacy naming: YYYY-MM-DD_<8hex>_<slug>.md
    const legacyMatch = filename.match(/^\d{4}-\d{2}-\d{2}_([0-9a-f]{8})_/i);
    if (legacyMatch) {
      const candidates = byHex8.get(legacyMatch[1].toLowerCase()) || [];
      if (candidates.length === 1) return candidates[0];
    }

    // Codex naming: YYYY-MM-DDTHH-MM-SS-<4base62>(-<slug>)?.md
    const codexMatch = filename.match(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9A-Za-z]{4})(?:-|\.md$)/);
    if (codexMatch) {
      const candidates = byHash4.get(codexMatch[1]) || [];
      if (candidates.length === 1) return candidates[0];
    }

    // Fallback: inspect file header on disk if present
    for (const sub of ['rollout_summaries', 'archive']) {
      const fp = path.join(root, sub, filename);
      if (fs.existsSync(fp)) {
        try {
          const head = fs.readFileSync(fp, 'utf8').slice(0, 512);
          const m = head.match(/^(?:thread_id|conversation_id):\s*([A-Za-z0-9_-]+)/m);
          if (m) return m[1].trim();
        } catch {}
      }
    }

    return '';
  };
}

function createParentDisabledChecker(brainDir) {
  const cache = new Map();
  return function isParentMemoryDisabled(parentConvId) {
    if (!parentConvId) return false;
    if (cache.has(parentConvId)) return cache.get(parentConvId);
    const parentTp = path.join(brainDir, parentConvId, '.system_generated', 'logs', 'transcript.jsonl');
    let disabled = false;
    if (fs.existsSync(parentTp)) {
      const tracker = createSessionControlTracker({ workerMarker: WORKER_MARKER });
      try {
        forEachTranscriptLine(parentTp, (line) => {
          if (!line.includes('"USER_INPUT"')) return;
          let step;
          try {
            step = JSON.parse(line);
          } catch {
            return;
          }
          if (step?.type === 'USER_INPUT') {
            const res = tracker.consumeUserInput(step);
            if (res.isWorker) {
              disabled = true;
              return false;
            }
          }
        });
        if (tracker.state.firstMode === 'off' || !tracker.state.readEnabled || !tracker.state.writeEnabled) {
          disabled = true;
        }
      } catch {}
    }
    cache.set(parentConvId, disabled);
    return disabled;
  };
}

export function scanTranscriptReadUsage(
  db,
  root,
  { brainDir = getBrainDir(), dbPath = getConversationDbPath(), metaSnapshot = null, rescanAll = false, logFn = () => {} } = {}
) {
  if (!brainDir || !fs.existsSync(brainDir)) return { scanned: 0, eventsRecorded: 0 };

  const outputs = db.listStage1FileIndex();
  if (outputs.length === 0) return { scanned: 0, eventsRecorded: 0 };
  const resolveThreadId = buildThreadLookup(outputs, root);
  const scanMtimes = rescanAll ? new Map() : db.getAllUsageScanMtimes();
  const isParentMemoryDisabled = createParentDisabledChecker(brainDir);

  let scanned = 0;
  const collectedEvents = [];

  for (const dir of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const convId = dir.name;
    const tp = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tp)) continue;

    let stat;
    try {
      stat = fs.statSync(tp);
    } catch {
      continue;
    }

    const mtimeInt = Math.trunc(stat.mtimeMs);
    const prevMtime = rescanAll ? -1 : (scanMtimes.get(convId) ?? -1);
    if (prevMtime >= 0 && prevMtime === mtimeInt) continue;

    const meta = lookupConversationMeta(convId, dbPath, metaSnapshot);
    const sourceConvId = meta?.parentConversationId || convId;
    if (meta?.parentConversationId && isParentMemoryDisabled(meta.parentConversationId)) {
      db.setUsageScanMtime(convId, mtimeInt);
      continue;
    }

    const perTargetTs = new Map();
    const tracker = createSessionControlTracker({ workerMarker: WORKER_MARKER });

    try {
      forEachTranscriptLine(tp, (line) => {
        if (line.includes('"USER_INPUT"')) {
          let userStep;
          try {
            userStep = JSON.parse(line);
          } catch {
            userStep = null;
          }
          if (userStep?.type === 'USER_INPUT') {
            const res = tracker.consumeUserInput(userStep);
            if (res.isWorker) return false;
            return;
          }
        }
        if (!tracker.state.readEnabled || !tracker.state.writeEnabled) return;
        if (!line.includes('"PLANNER_RESPONSE"')) return;
        if (!line.includes('rollout_summaries') && !line.includes('archive')) return;

        let step;
        try {
          step = JSON.parse(line);
        } catch {
          return;
        }
        if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) return;
        const files = extractRolloutFilenamesFromToolCalls(step.tool_calls);
        if (files.size === 0) return;

        const tsSec = step.created_at ? Math.floor(Date.parse(step.created_at) / 1000) : Math.floor(stat.mtimeMs / 1000);
        const validTs = Number.isFinite(tsSec) && tsSec > 0 ? tsSec : Math.floor(Date.now() / 1000);

        for (const fname of files) {
          const targetThreadId = resolveThreadId(fname);
          if (!targetThreadId || targetThreadId === sourceConvId) continue;
          const prev = perTargetTs.get(targetThreadId) || 0;
          if (validTs > prev) perTargetTs.set(targetThreadId, validTs);
        }
      });
    } catch {
      continue;
    }

    if (tracker.state.isWorker) {
      db.setUsageScanMtime(convId, mtimeInt);
      continue;
    }

    for (const [targetThreadId, referencedAt] of perTargetTs.entries()) {
      collectedEvents.push({ sourceConvId, targetThreadId, referencedAt });
    }
    db.setUsageScanMtime(convId, mtimeInt);
    scanned++;
  }

  const eventsRecorded = db.recordUsageEvents(collectedEvents);
  if (eventsRecorded > 0) {
    logFn(`usage_scan: scanned=${scanned}, recorded=${eventsRecorded}`);
  }
  return { scanned, eventsRecorded };
}
