import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  fileUriToPath,
  getAnnotationsDir,
  getConversationDbPath,
  getProjectsConfigDir,
  normalizeWorkspace,
} from './paths.mjs';

import {
  WORKER_MARKER,
  createSessionControlTracker,
  forEachTranscriptLine,
  isWorkerUserInput,
} from './session-control.mjs';

export { WORKER_MARKER, isWorkerUserInput };

// Mirrors codex-rs/memories/write/src/rollout_input.rs constants
const MAX_ROLLOUT_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const OMITTED_LINE = '[... response items omitted ...]\n';
const TRUNCATION_RESERVE_BYTES = 96;
const TOOL_OUTPUT_TOKENS = 2000;
const MAX_ROW_BYTES = 10_000;

export function approxBytesForTokens(tokens) {
  return Math.max(0, Math.trunc(Number(tokens || 0)) * 4);
}

export function sliceUtf8ByBytes(str, maxBytes) {
  if (!str || maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = Math.min(maxBytes, buf.length);
  // Step back from UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function truncateTextByBytes(text, maxBytes, marker = '\n... [truncated] ...\n') {
  const s = String(text || '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markerBytes + 16) {
    return sliceUtf8ByBytes(s, maxBytes);
  }
  const budget = maxBytes - markerBytes;
  const headBytes = Math.floor(budget / 2);
  const tailBytes = budget - headBytes;
  const buf = Buffer.from(s, 'utf8');

  let headEnd = headBytes;
  while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd--;

  let tailStart = buf.length - tailBytes;
  while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80) tailStart++;

  return buf.subarray(0, headEnd).toString('utf8') + marker + buf.subarray(tailStart).toString('utf8');
}

export function truncateTextByTokens(text, maxTokens) {
  return truncateTextByBytes(text, approxBytesForTokens(maxTokens));
}

const SECRET_FIELD_RE =
  /((?<![a-z0-9_])(?:[a-z0-9_.-]{1,64}[_-])?(?:pass(?:word|wd|phrase)|pwd|secret|(?:api|private|secret|access|client)[_ -]?(?:key|secret|token)|(?:refresh|access|auth|id|session)[_ -]?token|token|authorization|cookie|session[_-]?id|签名密钥|密码|口令|密钥|秘钥|令牌|验证码)(?![a-z0-9_])["']?[ \t]*(?:[:=：]|是|为|is\b)[ \t]*|--(?:password|passwd|token|api-key|secret)[ \t]+)(?!\[REDACTED)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;，；。&"'<>]+)/gi;

const VENDOR_TOKEN_PATTERN =
  '(?<![a-zA-Z0-9_])(?:' +
  '(?:sk[-_](?:live_|test_)?|rk_(?:live|test)_|gh[pousr]_|github_pat_|xox[baprs]-|glpat-|AIza|ya29\\.)[a-zA-Z0-9_=-]{12,}' +
  '|npm_[A-Za-z0-9]{20,}' +
  '|hf_[A-Za-z0-9]{20,}' +
  '|pypi-[A-Za-z0-9_-]{30,}' +
  ')|(?:AKIA|ASIA)[A-Z0-9]{16}';

const JWT_PATTERN = 'eyJ[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}';

const SECRET_PREFIX_RE = new RegExp(`${VENDOR_TOKEN_PATTERN}|${JWT_PATTERN}`, 'g');

const HIGH_CONFIDENCE_SECRET_PATTERNS = [
  {
    name: 'private_key',
    re: /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY(?: BLOCK)?-----/i,
  },
  {
    name: 'vendor_token',
    re: new RegExp(VENDOR_TOKEN_PATTERN),
  },
  {
    name: 'jwt',
    re: new RegExp(JWT_PATTERN),
  },
  {
    name: 'url_credentials',
    re: /[a-z][a-z0-9+.-]{0,30}:\/\/(?!\[REDACTED|<)[^/?#@\s<>]+:(?!\[REDACTED|<)[^/?#@\s<>]+@/i,
  },
  {
    name: 'bearer_secret',
    re: /\bBearer\s+(?!\[REDACTED)[A-Za-z0-9._+/=-]{20,}/i,
  },
];

export function findHighConfidenceSecrets(text) {
  const s = String(text || '');
  if (!s) return [];
  const hits = [];
  for (const { name, re } of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    if (re.test(s)) hits.push(name);
  }
  return hits;
}

export function stripInvisibleControlChars(text) {
  if (!text) return '';
  return String(text).replace(
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
    ''
  );
}

export function redactSecrets(text) {
  if (!text) return '';
  return stripInvisibleControlChars(String(text))
    .replace(
      /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gi,
      '[REDACTED_SECRET]'
    )
    .replace(
      /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY(?: BLOCK)?-----(?:\r?\n(?:[A-Za-z0-9+/=]{8,}[ \t]*|(?:Proc-Type|DEK-Info):[^\r\n]*)(?=\r?\n|$))*/gi,
      '[REDACTED_SECRET]'
    )
    .replace(/([a-z][a-z0-9+.-]{0,30}:\/\/)[^/?#@\s]+@/gi, '$1[REDACTED_SECRET]@')
    .replace(
      /([?&#](?:sig(?:nature)?|code|key|auth|token|credential|password|secret|session|api[_-]?key|(?:id|access|refresh)_token|x-(?:amz|goog)-(?:credential|signature|security-token))=)[^&#\s"'<>]+/gi,
      '$1[REDACTED_SECRET]'
    )
    .replace(/((?:(?:set-)?cookie|authorization)[ \t]*:)[^\r\n]*/gi, '$1 [REDACTED_SECRET]')
    .replace(/\bBearer\s+[\w.+/=_~:-]{6,}/gi, 'Bearer [REDACTED_SECRET]')
    .replace(SECRET_FIELD_RE, '$1[REDACTED_SECRET]')
    .replace(SECRET_PREFIX_RE, '[REDACTED_SECRET]');
}

function extractLegacyWorkspace(raw) {
  if (!raw) return '';
  const m = raw.match(/\[agy-fast startup snapshot\]\s*Workspace:\s*([^\r\n]+)/);
  return m ? m[1].trim() : '';
}

function isIgnoredWorkspace(workspace, ignorePaths = []) {
  const normWs = normalizeWorkspace(workspace);
  if (!normWs || !Array.isArray(ignorePaths) || ignorePaths.length === 0) return false;
  return ignorePaths.some((p) => {
    const normIgnore = normalizeWorkspace(p);
    return normIgnore && (normWs === normIgnore || normWs.startsWith(normIgnore + path.sep));
  });
}

function resolveProjectConfigWorkspace(projectId, projectsDir = getProjectsConfigDir()) {
  if (!projectId) return '';
  try {
    const cfgPath = path.join(projectsDir, `${projectId}.json`);
    if (!fs.existsSync(cfgPath)) return '';
    const data = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const uri = data?.projectResources?.resources?.[0]?.folderUri;
    return uri ? fileUriToPath(uri) : '';
  } catch {
    return '';
  }
}

export function detectGitBranchFast(workspace) {
  if (!workspace || !fs.existsSync(workspace)) return null;
  try {
    const headPath = path.join(workspace, '.git', 'HEAD');
    if (!fs.existsSync(headPath) || !fs.statSync(headPath).isFile()) return null;
    const head = fs.readFileSync(headPath, 'utf8').trim();
    const m = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    return m ? m[1].trim() : head.slice(0, 12) || null;
  } catch {
    return null;
  }
}

export function loadConversationMetaSnapshot(dbPath = getConversationDbPath()) {
  const byId = new Map();
  const archivedIds = new Set();
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { byId, archivedIds, loaded: false };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
    } catch {}
    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, project_id, parent_conversation_id, nesting_depth, status, last_modified_time
         FROM conversation_summaries`
      )
      .all();
    for (const row of rows) {
      let workspaceUris = [];
      try {
        const parsed = JSON.parse(row.workspace_uris || '[]');
        if (Array.isArray(parsed)) workspaceUris = parsed;
      } catch {}
      byId.set(row.conversation_id, {
        conversationId: row.conversation_id,
        title: row.title || '',
        workspaceUris,
        projectId: row.project_id || '',
        parentConversationId: row.parent_conversation_id || '',
        nestingDepth: Number(row.nesting_depth || 0),
        status: row.status || '',
        lastModifiedTime: row.last_modified_time || '',
      });
    }
    try {
      const archivedRows = db
        .prepare('SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1')
        .all();
      for (const r of archivedRows) {
        if (r?.conversation_id) archivedIds.add(r.conversation_id);
      }
    } catch {}
    return { byId, archivedIds, loaded: true };
  } catch {
    return { byId, archivedIds, loaded: false };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function isConversationArchived(
  convId,
  { annotationsDir = getAnnotationsDir(), dbPath = getConversationDbPath(), metaSnapshot = null } = {}
) {
  if (!convId) return false;
  if (annotationsDir) {
    const pbtxtPath = path.join(annotationsDir, `${convId}.pbtxt`);
    if (fs.existsSync(pbtxtPath)) {
      try {
        const content = fs.readFileSync(pbtxtPath, 'utf8');
        return /\barchived\s*:\s*true\b/i.test(content);
      } catch {
        return false;
      }
    }
  }
  if (metaSnapshot?.loaded) {
    return metaSnapshot.archivedIds.has(convId);
  }
  if (dbPath && fs.existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
      } catch {}
      const row = db
        .prepare('SELECT 1 AS hit FROM conversations_fts WHERE conversation_id = ? AND archived = 1 LIMIT 1')
        .get(convId);
      return Boolean(row?.hit);
    } catch {
      return false;
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return false;
}

export function lookupConversationMeta(convId, dbPath = getConversationDbPath(), metaSnapshot = null) {
  if (!convId) return null;
  if (metaSnapshot?.loaded) {
    return metaSnapshot.byId.get(convId) || null;
  }
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
    } catch {}
    const row = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, project_id, parent_conversation_id, nesting_depth, status, last_modified_time
         FROM conversation_summaries
         WHERE conversation_id = ?`
      )
      .get(convId);
    if (!row) return null;
    let workspaceUris = [];
    try {
      const parsed = JSON.parse(row.workspace_uris || '[]');
      if (Array.isArray(parsed)) workspaceUris = parsed;
    } catch {}
    return {
      conversationId: row.conversation_id,
      title: row.title || '',
      workspaceUris,
      projectId: row.project_id || '',
      parentConversationId: row.parent_conversation_id || '',
      nestingDepth: Number(row.nesting_depth || 0),
      status: row.status || '',
      lastModifiedTime: row.last_modified_time || '',
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function resolveWorkspaceFromMeta(meta, legacyWorkspace = '', projectsDir = getProjectsConfigDir()) {
  if (meta?.workspaceUris?.length) {
    const p = fileUriToPath(meta.workspaceUris[0]);
    if (p) return p;
  }
  if (meta?.projectId) {
    const p = resolveProjectConfigWorkspace(meta.projectId, projectsDir);
    if (p) return p;
  }
  return legacyWorkspace || '';
}

function stripGenericTimestamps(text) {
  return String(text || '')
    .replace(/^Created At:[^\r\n]*\r?\n(?:Completed At:[^\r\n]*\r?\n)?(?:Duration:[^\r\n]*\r?\n)?/, '')
    .trim();
}

function summarizeToolCall(tc) {
  const name = tc?.name || tc?.tool_name || 'unknown';
  let argsStr = '';
  if (tc?.args && typeof tc.args === 'object') {
    try {
      argsStr = JSON.stringify(tc.args);
    } catch {
      argsStr = '';
    }
  } else if (typeof tc?.args === 'string') {
    argsStr = tc.args;
  }
  if (argsStr.length > 800) {
    argsStr = argsStr.slice(0, 800) + '...';
  }
  return argsStr ? `${name}(${argsStr})` : `${name}()`;
}

// Mirrors codex-rs/memories/write/src/rollout_input.rs serialize_tiered_input()
const TIER_ORDER = ['human', 'final', 'other_agent', 'commentary', 'context', 'tool'];
const TIER_LABELS = {
  human: 'human user',
  final: 'assistant final',
  other_agent: 'other agent',
  commentary: 'assistant commentary',
  context: 'harness context',
  tool: 'tool',
};

export function serializeTieredRows(rawRows, tokenLimit = 150000) {
  const toolMaxBytes = Math.max(256, approxBytesForTokens(TOOL_OUTPUT_TOKENS) - TRUNCATION_RESERVE_BYTES);
  const rowMaxBytes = Math.max(256, MAX_ROW_BYTES - TRUNCATION_RESERVE_BYTES);

  const rows = [];
  for (const r of rawRows) {
    let text = redactSecrets(r.text || '').trim();
    if (!text) continue;
    if (r.tier === 'tool' && r.isToolOutput) {
      text = truncateTextByBytes(text, toolMaxBytes);
    }
    text = truncateTextByBytes(text, rowMaxBytes);
    rows.push({
      tier: r.tier,
      rendered: `[${TIER_LABELS[r.tier] || r.tier}]\n${text}\n`,
    });
  }

  const totalBudget = approxBytesForTokens(tokenLimit);
  const omittedBytes = Buffer.byteLength(OMITTED_LINE, 'utf8');
  let remaining = Math.max(0, totalBudget - omittedBytes);
  const selected = new Array(rows.length).fill(null);

  for (const tier of TIER_ORDER) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].tier !== tier) continue;
      if (remaining <= omittedBytes + TRUNCATION_RESERVE_BYTES) break;
      const budget = remaining - omittedBytes;
      let text = rows[i].rendered;
      if (Buffer.byteLength(text, 'utf8') > budget) {
        text = truncateTextByBytes(text, Math.max(128, budget - TRUNCATION_RESERVE_BYTES));
      }
      const used = Buffer.byteLength(text, 'utf8') + omittedBytes;
      remaining = Math.max(0, remaining - used);
      selected[i] = text;
    }
  }

  let out = '';
  let gap = false;
  for (const item of selected) {
    if (item !== null) {
      out += item;
      gap = false;
    } else if (!gap) {
      out += OMITTED_LINE;
      gap = true;
    }
  }
  if (Buffer.byteLength(out, 'utf8') > totalBudget) {
    return sliceUtf8ByBytes(out, totalBudget);
  }
  return out;
}

export function parseTranscript(
  convId,
  brainDir,
  ignorePaths = [],
  {
    dbPath = getConversationDbPath(),
    projectsDir = getProjectsConfigDir(),
    tokenLimit = 150000,
    metaSnapshot = null,
  } = {}
) {
  const meta = lookupConversationMeta(convId, dbPath, metaSnapshot);
  if (meta && (meta.parentConversationId || meta.nestingDepth > 0)) {
    return { skipReason: 'subagent_or_no_user_input' };
  }

  const filePath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(filePath)) return { skipReason: 'missing_transcript' };

  const stat = fs.statSync(filePath);
  if (stat.size === 0) return { skipReason: 'empty_transcript', mtimeMs: stat.mtimeMs };
  const tailStartByte = Math.max(0, stat.size - MAX_ROLLOUT_BYTES);

  let firstTs = '';
  let lastTs = '';
  let legacyWorkspace = '';
  let sawAnyLine = false;
  let pendingTools = [];
  const rawRows = [];
  const tracker = createSessionControlTracker({ workerMarker: WORKER_MARKER });

  forEachTranscriptLine(
    filePath,
    (line, chunkByteOffset) => {
      sawAnyLine = true;
      const inTail = chunkByteOffset >= tailStartByte;
      if (!inTail) {
        if (!legacyWorkspace && line.includes('Workspace:')) {
          try {
            const s = JSON.parse(line);
            if (s.type === 'SYSTEM_MESSAGE') legacyWorkspace = extractLegacyWorkspace(String(s.content || ''));
          } catch {}
        }
        if (line.includes('"USER_INPUT"')) {
          try {
            const s = JSON.parse(line);
            if (s.type === 'USER_INPUT') {
              const res = tracker.consumeUserInput(s);
              if (res.isWorker) return false;
            }
          } catch {}
        }
        return;
      }

      if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) return;
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        return;
      }
      if (step.created_at) {
        if (!firstTs) firstTs = step.created_at;
        lastTs = step.created_at;
      }

      if (step.type === 'USER_INPUT') {
        pendingTools = [];
        const res = tracker.consumeUserInput(step);
        if (res.isWorker) return false;
        if (res.skipped) return;
        const msg = res.ctrl.strippedText;
        if (msg) rawRows.push({ tier: 'human', text: msg });
        return;
      }

      if (step.type === 'SYSTEM_MESSAGE') {
        const content = String(step.content || '');
        if (!legacyWorkspace) legacyWorkspace = extractLegacyWorkspace(content);
        if (!tracker.state.writeEnabled) return;
        // Exclude self-injected memory summary to prevent feedback loops
        if (content.includes('[agy-memory]')) return;
        if (content.includes('[agy-fast startup snapshot]')) {
          const firstLine = content.split(/\r?\n/).find((l) => l.includes('Workspace:')) || '';
          if (firstLine) rawRows.push({ tier: 'context', text: firstLine.trim() });
          return;
        }
        if (content.includes('[Message]') || content.includes('<subagent_notification>')) {
          rawRows.push({ tier: 'other_agent', text: content.trim() });
        }
        return;
      }

      if (!tracker.state.writeEnabled) {
        if (step.type === 'PLANNER_RESPONSE') pendingTools = [];
        else if (step.type === 'GENERIC' && pendingTools.length > 0) pendingTools.shift();
        return;
      }

      if (step.type === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        const content = typeof step.content === 'string' ? step.content.trim() : '';

        // Track tool call order so parallel calls do not mis-pair ask_question with an earlier GENERIC output
        pendingTools = toolCalls.map((tc) => {
          const name = String(tc?.name || tc?.tool_name || '');
          return { name, summary: name === 'ask_question' ? summarizeToolCall(tc) : '' };
        });

        if (content) {
          rawRows.push({
            tier: toolCalls.length === 0 ? 'final' : 'commentary',
            text: content,
          });
        }
        if (toolCalls.length > 0) {
          const callsText = toolCalls.map(summarizeToolCall).join('\n');
          rawRows.push({ tier: 'tool', text: `tool_calls:\n${callsText}`, isToolOutput: false });
        }
      } else if (step.type === 'GENERIC') {
        const matchedTool = pendingTools.length > 0 ? pendingTools.shift() : null;
        const hasMedia = Array.isArray(step.media) && step.media.length > 0;
        let body = stripGenericTimestamps(step.content || '');
        if (hasMedia) {
          body = body ? `${body}\n[media omitted]` : '[media omitted]';
        }
        if (!body && step.exit_code === undefined) return;

        if (matchedTool?.name === 'ask_question') {
          rawRows.push({
            tier: 'human',
            text: `Assistant question: ${matchedTool.summary}\nHuman reply: ${body}`,
          });
          return;
        }

        const exitPrefix =
          step.exit_code !== undefined && step.exit_code !== null ? `exit_code=${step.exit_code}\n` : '';
        rawRows.push({
          tier: 'tool',
          text: `${exitPrefix}${body}`,
          isToolOutput: true,
        });
      }
    },
    { maxLineChars: MAX_RECORD_BYTES }
  );

  if (!sawAnyLine) return { skipReason: 'empty_transcript', mtimeMs: stat.mtimeMs };
  if (tracker.state.isWorker) return { skipReason: 'worker_conversation', mtimeMs: stat.mtimeMs };
  if (!tracker.state.hasExplicitUser) return { skipReason: 'subagent_or_no_user_input', mtimeMs: stat.mtimeMs };
  if (tracker.state.sawNoWriteControl && rawRows.filter((r) => r.tier === 'human' || r.tier === 'final').length === 0) {
    return { skipReason: 'session_no_write', mtimeMs: stat.mtimeMs };
  }

  const workspace = resolveWorkspaceFromMeta(meta, legacyWorkspace, projectsDir);
  if (isIgnoredWorkspace(workspace, ignorePaths)) return { skipReason: 'ignored_workspace', mtimeMs: stat.mtimeMs };

  const renderedContents = serializeTieredRows(rawRows, tokenLimit);
  if (renderedContents.trim().length < 20) return { skipReason: 'too_short', mtimeMs: stat.mtimeMs };

  const title = meta?.title ? redactSecrets(meta.title) : '';
  const gitBranch = detectGitBranchFast(workspace);

  return {
    convId,
    title,
    workspace,
    gitBranch,
    rolloutPath: filePath,
    firstTs,
    lastTs,
    mtimeMs: stat.mtimeMs,
    turnCount: rawRows.filter((r) => r.tier === 'human' || r.tier === 'final').length,
    renderedContents,
  };
}
