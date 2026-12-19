import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { DEFAULT_RETRY_REMAINING, MemoryDb } from './db.mjs';
import { getAdHocNotesDir, getMemoryRoot, getRolloutSummariesDir } from './paths.mjs';

export const PLUGIN_VERSION = '0.5.1';

function listMarkdownFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function readTailLines(filePath, maxLines = 8) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const stat = fs.statSync(filePath);
    const readSize = Math.min(stat.size, 16 * 1024);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      const n = fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
      return buf
        .subarray(0, n)
        .toString('utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export function buildMemoryStatus(root = getMemoryRoot()) {
  const cfg = loadConfig(root);
  const sumPath = path.join(root, 'memory_summary.md');
  const sumExists = fs.existsSync(sumPath);
  const sumBytes = sumExists ? Buffer.byteLength(fs.readFileSync(sumPath, 'utf8'), 'utf8') : 0;
  const maxBytes = Number(cfg.summaryMaxBytes || 10000);

  const notes = listMarkdownFiles(getAdHocNotesDir(root));
  const diskRollouts = listMarkdownFiles(getRolloutSummariesDir(root));

  let dbStatus = {
    total: 0,
    selected: 0,
    withUsage: 0,
    maxConsolidated: 0,
    stage1Jobs: { done: 0, running: 0, error: 0, pending: 0 },
    phase2: {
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
  const db = new MemoryDb(root);
  try {
    dbStatus = db.getDetailedStatus(cfg.phase2SuccessCooldownSeconds);
  } finally {
    db.close();
  }

  return {
    version: PLUGIN_VERSION,
    memoryRoot: root,
    toggles: {
      useMemories: cfg.useMemories,
      generateMemories: cfg.generateMemories,
    },
    model: cfg.model,
    ignorePaths: cfg.ignorePaths,
    summary: {
      exists: sumExists,
      bytes: sumBytes,
      maxBytes,
      usagePct: maxBytes > 0 ? Math.round((sumBytes / maxBytes) * 1000) / 10 : 0,
    },
    rolloutFilesOnDisk: diskRollouts.length,
    adHocNotes: {
      count: notes.length,
      recent: notes.slice(-5),
    },
    db: dbStatus,
    recentWorkerLog: readTailLines(path.join(root, 'logs', 'worker.log'), 8),
  };
}
