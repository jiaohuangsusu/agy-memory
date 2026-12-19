import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getRolloutSummariesDir } from './paths.mjs';

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        const retryable = err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY';
        if (!retryable || attempt === 3) throw err;
        sleepSync(25 * (attempt + 1));
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

const ROLLOUT_SLUG_MAX_LEN = 60;
const SHORT_HASH_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SHORT_HASH_SPACE = 14_776_336; // 62^4

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatUtcFilenameTimestamp(epochSeconds) {
  const d = new Date(Number(epochSeconds || 0) * 1000);
  if (Number.isNaN(d.getTime())) {
    return formatUtcFilenameTimestamp(Math.floor(Date.now() / 1000));
  }
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}-${pad2(d.getUTCMinutes())}-${pad2(d.getUTCSeconds())}`;
}

function parseUuidInfo(threadId) {
  const s = String(threadId || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
    return null;
  }
  const hex = s.replace(/-/g, '').toLowerCase();
  // Low 32 bits of UUID (matches Rust `(thread_uuid.as_u128() & 0xFFFF_FFFF) as u32`)
  const low32 = parseInt(hex.slice(24, 32), 16) >>> 0;
  // UUID v7 encodes 48-bit unix ms timestamp in the top 12 hex digits
  let timestampSec = null;
  if (hex[12] === '7') {
    const ms = Number(BigInt('0x' + hex.slice(0, 12)));
    if (Number.isFinite(ms) && ms > 0) {
      timestampSec = Math.floor(ms / 1000);
    }
  }
  return { low32, timestampSec };
}

export function computeShortHash4(threadId) {
  const uuidInfo = parseUuidInfo(threadId);
  let seed;
  if (uuidInfo) {
    seed = uuidInfo.low32;
  } else {
    seed = 0;
    const bytes = Buffer.from(String(threadId || ''), 'utf8');
    for (const b of bytes) {
      seed = (Math.imul(seed, 31) + b) >>> 0;
    }
  }
  let val = seed % SHORT_HASH_SPACE;
  const chars = ['0', '0', '0', '0'];
  for (let i = 3; i >= 0; i--) {
    chars[i] = SHORT_HASH_ALPHABET[val % 62];
    val = Math.floor(val / 62);
  }
  return chars.join('');
}

export function sanitizeRolloutSlug(rawSlug) {
  if (!rawSlug) return '';
  let slug = '';
  for (const ch of String(rawSlug)) {
    if (slug.length >= ROLLOUT_SLUG_MAX_LEN) break;
    if (/^[a-zA-Z0-9]$/.test(ch)) {
      slug += ch.toLowerCase();
    } else {
      slug += '_';
    }
  }
  return slug.replace(/_+$/, '');
}

// Mirrors codex-rs/memories/write/src/storage.rs rollout_summary_file_stem_from_parts()
export function rolloutSummaryFileStem(memory) {
  const threadId = String(memory.thread_id || '');
  const sourceUpdatedAt = Number(memory.source_updated_at || 0);
  const uuidInfo = parseUuidInfo(threadId);
  const tsSec = uuidInfo?.timestampSec ?? sourceUpdatedAt;
  const timestampFragment = formatUtcFilenameTimestamp(tsSec);
  const shortHash = computeShortHash4(threadId);
  const prefix = `${timestampFragment}-${shortHash}`;
  const slug = sanitizeRolloutSlug(memory.rollout_slug);
  return slug ? `${prefix}-${slug}` : prefix;
}

export function formatRolloutSummaryBody(memory) {
  const lines = [
    `thread_id: ${memory.thread_id}`,
    `updated_at: ${new Date(Number(memory.source_updated_at || 0) * 1000).toISOString()}`,
    `rollout_path: ${memory.rollout_path || ''}`,
    `cwd: ${memory.cwd || 'unknown'}`,
  ];
  if (memory.git_branch) {
    lines.push(`git_branch: ${memory.git_branch}`);
  }
  lines.push('');
  const summary = String(memory.rollout_summary || '').replace(/\r\n/g, '\n').trimEnd();
  return `${lines.join('\n')}\n${summary}\n`;
}

export function syncRolloutSummariesFromMemories(root, memories, maxCount = memories.length) {
  const dir = getRolloutSummariesDir(root);
  fs.mkdirSync(dir, { recursive: true });

  const retained = memories.slice(0, Math.min(memories.length, Math.max(0, maxCount)));
  const keepStems = new Set(retained.map((m) => rolloutSummaryFileStem(m)));

  let pruned = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const stem = entry.name.slice(0, -3);
    if (!keepStems.has(stem)) {
      try {
        fs.unlinkSync(path.join(dir, entry.name));
        pruned++;
      } catch {}
    }
  }

  let written = 0;
  for (const mem of retained) {
    const stem = rolloutSummaryFileStem(mem);
    const filePath = path.join(dir, `${stem}.md`);
    const content = formatRolloutSummaryBody(mem);
    let unchanged = false;
    if (fs.existsSync(filePath)) {
      try {
        unchanged = fs.readFileSync(filePath, 'utf8') === content;
      } catch {}
    }
    if (!unchanged) {
      atomicWriteFileSync(filePath, content);
      written++;
    }
  }

  return { retainedCount: retained.length, pruned, written };
}
