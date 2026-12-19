import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryDb } from './db.mjs';
import { getAdHocNotesDir, getMemoryRoot, normalizeWorkspace } from './paths.mjs';
import { redactSecrets } from './rollout-input.mjs';
import { formatUtcFilenameTimestamp } from './storage.mjs';
import { ensureLayout } from './workspace.mjs';

const FILENAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,79}\.md$/;
const MAX_FILENAME_BYTES = 128;
const INJECTION_TAG_RE = /<\s*\/?(?:system|developer|tool_call|instructions?)\b|(?:^|\s)BEGIN (?:SYSTEM|INSTRUCTIONS)\b/i;

function assertSafeAdHocText(cleanText, fieldName = 'ad-hoc note') {
  if (!cleanText) throw new Error(`${fieldName} cannot be empty`);
  if (INJECTION_TAG_RE.test(cleanText)) {
    throw new Error(`${fieldName} rejected: contains disallowed instruction/system tags`);
  }
}

export function makeAdHocSlug(text, fallback = 'note') {
  const ascii = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (ascii) return ascii;
  const hash = crypto.createHash('sha1').update(String(text || fallback)).digest('hex').slice(0, 8);
  return `${fallback}-${hash}`;
}

function notifyGlobalConsolidation(root) {
  let db;
  try {
    db = new MemoryDb(root);
    db.enqueueGlobalConsolidation();
  } catch {
    // Non-fatal: workspace_baseline diff still detects the file on next Phase 2
  } finally {
    db?.close();
  }
}

// Mirrors codex-rs/ext/memories/src/local/ad_hoc_note.rs
export function addAdHocNote({ filename = '', slug = '', note = '' }, root = getMemoryRoot()) {
  const cleanNote = redactSecrets(String(note || '').trim());
  assertSafeAdHocText(cleanNote, 'ad-hoc note');

  ensureLayout(root);
  const notesDir = getAdHocNotesDir(root);

  let targetName = String(filename || '').trim();
  if (targetName) {
    if (Buffer.byteLength(targetName, 'utf8') > MAX_FILENAME_BYTES || !FILENAME_RE.test(targetName)) {
      throw new Error(
        `invalid ad-hoc note filename "${targetName}": must match YYYY-MM-DDTHH-MM-SS-<lowercase-slug>.md (<=128 bytes)`
      );
    }
    const fullPath = path.join(notesDir, targetName);
    fs.writeFileSync(fullPath, cleanNote + '\n', { encoding: 'utf8', flag: 'wx' });
    notifyGlobalConsolidation(root);
    return {
      filename: targetName,
      relPath: `extensions/ad_hoc/notes/${targetName}`,
      path: fullPath,
    };
  }

  const tsPrefix = formatUtcFilenameTimestamp(Math.floor(Date.now() / 1000));
  const baseSlug = makeAdHocSlug(slug || cleanNote, 'note').slice(0, 72);

  for (let suffix = 0; suffix < 100; suffix++) {
    const candidateSlug = suffix === 0 ? baseSlug : `${baseSlug.slice(0, 68)}-${suffix + 1}`;
    const candidate = `${tsPrefix}-${candidateSlug}.md`;
    const fullPath = path.join(notesDir, candidate);
    try {
      fs.writeFileSync(fullPath, cleanNote + '\n', { encoding: 'utf8', flag: 'wx' });
      notifyGlobalConsolidation(root);
      return {
        filename: candidate,
        relPath: `extensions/ad_hoc/notes/${candidate}`,
        path: fullPath,
      };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('failed to allocate unique ad-hoc note filename');
}

export function addRememberNote({ content, scope = 'global', projectPath = '', tags = [] }, root = getMemoryRoot()) {
  const clean = redactSecrets(String(content || '').trim());
  assertSafeAdHocText(clean, 'content');
  const scopeLabel = scope === 'project' && projectPath ? `project:${normalizeWorkspace(projectPath)}` : 'global';
  const tagLine = Array.isArray(tags) && tags.length > 0 ? `Tags: ${tags.join(', ')}\n` : '';
  const note = [
    '# Authoritative Remember Request',
    `Action: REMEMBER`,
    `Scope: ${scopeLabel}`,
    tagLine.trimEnd(),
    '',
    clean,
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');

  const res = addAdHocNote({ slug: `remember-${makeAdHocSlug(clean, 'fact')}`, note }, root);
  return { ...res, scope: scopeLabel, action: 'remember' };
}

export function addForgetNote({ query, scope = '', projectPath = '' }, root = getMemoryRoot()) {
  const clean = redactSecrets(String(query || '').trim());
  assertSafeAdHocText(clean, 'query');
  const scopeLabel = scope === 'project' && projectPath ? `project:${normalizeWorkspace(projectPath)}` : scope || 'all';
  const note = [
    '# Authoritative Forget / Removal Request',
    `Action: FORGET`,
    `Scope: ${scopeLabel}`,
    '',
    `Remove or deprecate all memories, facts, preferences, and pointers matching: ${clean}`,
  ].join('\n');

  const res = addAdHocNote({ slug: `forget-${makeAdHocSlug(clean, 'item')}`, note }, root);
  return { ...res, scope: scopeLabel, action: 'forget' };
}
