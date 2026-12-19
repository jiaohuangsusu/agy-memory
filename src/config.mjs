import fs from 'node:fs';
import path from 'node:path';
import { getMemoryRoot } from './paths.mjs';

// Mirrors openai/codex codex-rs/config/src/types.rs & codex-rs/memories/write/src/lib.rs
export const DEFAULT_CONFIG = {
  useMemories: true,
  generateMemories: true,
  provider: 'agy-cli',
  agyPath: '',
  model: 'gemini-4-hydrogen-medium',
  phase1ReasoningEffort: 'low',
  phase2ReasoningEffort: 'medium',
  maxRawMemoriesForConsolidation: 256,
  maxUnusedDays: 30,
  maxRolloutAgeDays: 10,
  maxRolloutsPerStartup: 2,
  minRolloutIdleHours: 6,
  phase1Concurrency: 2,
  phase1ThreadScanLimit: 5000,
  phase1JobLeaseSeconds: 3600,
  phase1JobRetryDelaySeconds: 3600,
  phase1PruneBatchSize: 200,
  phase1TimeoutSec: 120,
  phase2JobLeaseSeconds: 300,
  phase2JobRetryDelaySeconds: 3600,
  phase2SuccessCooldownSeconds: 6 * 60 * 60,
  phase2TimeoutSec: 240,
  phase2MaxCompactRetries: 2,
  summaryMaxBytes: 10000,
  summaryInjectMaxTokens: 2500,
  rolloutMaxBytes: 9000,
  rolloutInputTokenLimit: 150000,
  extensionRetentionDays: 14,
  ignorePaths: [],
};

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function loadConfig(root = getMemoryRoot()) {
  const cfgPath = path.join(root, 'config.json');
  let raw = {};
  if (fs.existsSync(cfgPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
    } catch {
      raw = {};
    }
  }
  const merged = { ...DEFAULT_CONFIG, ...raw };
  return {
    ...merged,
    useMemories: merged.useMemories !== false,
    generateMemories: merged.generateMemories !== false,
    agyPath: typeof merged.agyPath === 'string' ? merged.agyPath.trim() : '',
    maxRawMemoriesForConsolidation: clampInt(
      merged.maxRawMemoriesForConsolidation,
      DEFAULT_CONFIG.maxRawMemoriesForConsolidation,
      1,
      4096
    ),
    maxUnusedDays: clampInt(merged.maxUnusedDays, DEFAULT_CONFIG.maxUnusedDays, 0, 365),
    maxRolloutAgeDays: clampInt(merged.maxRolloutAgeDays, DEFAULT_CONFIG.maxRolloutAgeDays, 0, 90),
    maxRolloutsPerStartup: clampInt(merged.maxRolloutsPerStartup, DEFAULT_CONFIG.maxRolloutsPerStartup, 1, 128),
    minRolloutIdleHours: clampInt(merged.minRolloutIdleHours, DEFAULT_CONFIG.minRolloutIdleHours, 0, 48),
    phase1Concurrency: clampInt(merged.phase1Concurrency, DEFAULT_CONFIG.phase1Concurrency, 1, 8),
    phase1ThreadScanLimit: clampInt(merged.phase1ThreadScanLimit, DEFAULT_CONFIG.phase1ThreadScanLimit, 10, 50000),
    phase1JobLeaseSeconds: clampInt(merged.phase1JobLeaseSeconds, DEFAULT_CONFIG.phase1JobLeaseSeconds, 30, 86400),
    phase1JobRetryDelaySeconds: clampInt(
      merged.phase1JobRetryDelaySeconds,
      DEFAULT_CONFIG.phase1JobRetryDelaySeconds,
      10,
      86400
    ),
    phase1PruneBatchSize: clampInt(merged.phase1PruneBatchSize, DEFAULT_CONFIG.phase1PruneBatchSize, 1, 5000),
    phase1TimeoutSec: clampInt(merged.phase1TimeoutSec, DEFAULT_CONFIG.phase1TimeoutSec, 15, 600),
    phase2JobLeaseSeconds: clampInt(merged.phase2JobLeaseSeconds, DEFAULT_CONFIG.phase2JobLeaseSeconds, 60, 86400),
    phase2JobRetryDelaySeconds: clampInt(
      merged.phase2JobRetryDelaySeconds,
      DEFAULT_CONFIG.phase2JobRetryDelaySeconds,
      10,
      86400
    ),
    phase2SuccessCooldownSeconds: clampInt(
      merged.phase2SuccessCooldownSeconds,
      DEFAULT_CONFIG.phase2SuccessCooldownSeconds,
      0,
      604800
    ),
    phase2TimeoutSec: clampInt(merged.phase2TimeoutSec, DEFAULT_CONFIG.phase2TimeoutSec, 30, 900),
    phase2MaxCompactRetries: clampInt(merged.phase2MaxCompactRetries, DEFAULT_CONFIG.phase2MaxCompactRetries, 0, 5),
    summaryMaxBytes: clampInt(merged.summaryMaxBytes, DEFAULT_CONFIG.summaryMaxBytes, 2000, 64000),
    summaryInjectMaxTokens: clampInt(merged.summaryInjectMaxTokens, DEFAULT_CONFIG.summaryInjectMaxTokens, 500, 16000),
    rolloutMaxBytes: clampInt(merged.rolloutMaxBytes, DEFAULT_CONFIG.rolloutMaxBytes, 1000, 32000),
    rolloutInputTokenLimit: clampInt(
      merged.rolloutInputTokenLimit,
      DEFAULT_CONFIG.rolloutInputTokenLimit,
      4000,
      300000
    ),
    extensionRetentionDays: clampInt(merged.extensionRetentionDays, DEFAULT_CONFIG.extensionRetentionDays, 0, 365),
    ignorePaths: Array.isArray(merged.ignorePaths) ? merged.ignorePaths : [],
  };
}
