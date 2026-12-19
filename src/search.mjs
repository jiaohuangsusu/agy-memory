import fs from 'node:fs';
import path from 'node:path';
import { getMemoryRoot } from './paths.mjs';
import { rolloutSummaryFileStem } from './storage.mjs';

const MAX_SEARCH_RESULTS = 200;

function isHiddenSegment(seg) {
  return seg.startsWith('.');
}

function resolveScopedPath(root, relPath) {
  if (!relPath) return path.resolve(root);
  const normRel = String(relPath).replace(/\\/g, '/').trim();
  if (!normRel) return path.resolve(root);
  if (path.isAbsolute(normRel) || /^[a-zA-Z]:/.test(normRel)) {
    throw new Error(`Invalid path "${relPath}": must be relative to memories root`);
  }
  const parts = normRel.split('/').filter(Boolean);
  for (const p of parts) {
    if (p === '..' || p === '.' || isHiddenSegment(p)) {
      throw new Error(`Invalid path "${relPath}": must stay within non-hidden memories root`);
    }
  }
  const resolvedRoot = path.resolve(root);
  let cur = resolvedRoot;
  for (const p of parts) {
    cur = path.join(cur, p);
    if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
      throw new Error(`Refusing to traverse symbolic link: ${relPath}`);
    }
  }
  return cur;
}

function toRelSlash(root, absPath) {
  return path.relative(root, absPath).replace(/\\/g, '/');
}

function normalizeForMatch(str, { caseSensitive = false, normalized = false } = {}) {
  let out = caseSensitive ? String(str) : String(str).toLowerCase();
  if (normalized) {
    // Keep Unicode letters and numbers (supports Latin + CJK)
    out = out.replace(/[^\p{L}\p{N}]+/gu, '');
  }
  return out;
}

// Mirrors codex-rs/ext/memories/src/local/search.rs
function searchLinesContent(
  relPath,
  content,
  queries,
  { matchMode, lineCount = 5, contextLines, caseSensitive, normalized }
) {
  const prepared = queries.map((q) => normalizeForMatch(q, { caseSensitive, normalized }));
  if (prepared.some((q) => !q)) return [];

  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const flagsPerLine = lines.map((line) => {
    const norm = normalizeForMatch(line, { caseSensitive, normalized });
    return prepared.map((q) => norm.includes(q));
  });

  const makeMatch = (startIdx, endIdx, matchedFlags) => {
    const ctxStart = Math.max(0, startIdx - contextLines);
    const ctxEnd = Math.min(lines.length, endIdx + contextLines + 1);
    const matchedQueries = queries.filter((_, i) => matchedFlags[i]);
    return {
      path: relPath,
      matchLineNumber: startIdx + 1,
      contentStartLineNumber: ctxStart + 1,
      content: lines.slice(ctxStart, ctxEnd).join('\n'),
      matchedQueries,
      matchScore: matchedQueries.length,
    };
  };

  const results = [];
  if (matchMode === 'all_on_same_line') {
    for (let i = 0; i < flagsPerLine.length; i++) {
      if (flagsPerLine[i].every(Boolean)) {
        results.push(makeMatch(i, i, flagsPerLine[i]));
      }
    }
  } else if (matchMode === 'all_within_lines') {
    const winLines = Math.max(1, Number(lineCount || 5));
    const windows = [];
    for (let start = 0; start < lines.length; start++) {
      if (!flagsPerLine[start].some(Boolean)) continue;
      const lastAllowed = Math.min(lines.length - 1, start + winLines - 1);
      const acc = new Array(queries.length).fill(false);
      for (let end = start; end <= lastAllowed; end++) {
        for (let k = 0; k < queries.length; k++) acc[k] = acc[k] || flagsPerLine[end][k];
        if (acc.every(Boolean)) {
          windows.push([start, end, acc]);
          break;
        }
      }
    }
    for (let i = 0; i < windows.length; i++) {
      const [s, e, acc] = windows[i];
      const containsSmaller = windows.some(
        ([os, oe], j) => j !== i && s <= os && e >= oe && (s !== os || e !== oe)
      );
      if (!containsSmaller) results.push(makeMatch(s, e, acc));
    }
  } else {
    // Default: 'any' (Codex SearchMatchMode::Any)
    for (let i = 0; i < flagsPerLine.length; i++) {
      if (flagsPerLine[i].some(Boolean)) {
        results.push(makeMatch(i, i, flagsPerLine[i]));
      }
    }
  }
  return results;
}

function collectSearchableFiles(root, startPath) {
  const files = [];
  if (!fs.existsSync(startPath)) return files;
  const lst = fs.lstatSync(startPath);
  if (lst.isSymbolicLink()) return files;
  if (lst.isFile()) return [startPath];
  if (!lst.isDirectory()) return files;

  const stack = [startPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (isHiddenSegment(ent.name)) continue;
      if (ent.name === 'logs' || ent.name === 'config.json' || ent.name === 'phase2_workspace_diff.md') continue;
      const full = path.join(dir, ent.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile() && ent.name.endsWith('.md')) {
        files.push(full);
      }
    }
  }
  return files;
}

export function searchMemories(
  {
    query = '',
    queries = null,
    matchMode = 'any',
    lineCount = 5,
    path: subPath = '',
    contextLines = 1,
    caseSensitive = false,
    normalized = false,
    maxResults = 30,
    cursor = '',
    db = null,
    includeDbRetained = true,
  } = {},
  root = getMemoryRoot()
) {
  let queryList = [];
  if (Array.isArray(queries) && queries.length > 0) {
    queryList = queries.map((q) => String(q || '').trim()).filter(Boolean);
  } else if (typeof query === 'string' && query.trim()) {
    const parts = query.trim().split(/\s+/).filter(Boolean);
    queryList = [...new Set(parts)];
  }
  if (queryList.length === 0) {
    throw new Error('query/queries cannot be empty');
  }

  const mode =
    matchMode === 'all_within_lines'
      ? { type: 'all_within_lines', lineCount: Math.max(1, Number(lineCount || 5)) }
      : matchMode === 'all_on_same_line'
        ? 'all_on_same_line'
        : 'any';
  const modeArg = typeof mode === 'object' ? 'all_within_lines' : mode;
  const clampedMax = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number(maxResults || 30)));
  const startIndex = cursor ? Number.parseInt(String(cursor), 10) : 0;
  if (!Number.isFinite(startIndex) || startIndex < 0) {
    throw new Error(`Invalid cursor: ${cursor}`);
  }

  const startPath = resolveScopedPath(root, subPath);
  const files = collectSearchableFiles(root, startPath);
  const allMatches = [];
  const seenDiskFiles = new Set();
  const seenThreadIds = new Set();

  for (const file of files) {
    const rel = toRelSlash(root, file);
    seenDiskFiles.add(rel);
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const tidMatch = content.slice(0, 256).match(/^thread_id:\s*([A-Za-z0-9_-]+)/m);
    if (tidMatch) seenThreadIds.add(tidMatch[1].trim());
    const hits = searchLinesContent(rel, content, queryList, {
      matchMode: modeArg,
      lineCount: typeof mode === 'object' ? mode.lineCount : 5,
      contextLines: Math.max(0, Number(contextLines ?? 1)),
      caseSensitive: Boolean(caseSensitive),
      normalized: Boolean(normalized),
    });
    allMatches.push(...hits);
  }

  // Also search DB-retained stage1_outputs temporarily outside disk top-N (when searching whole root or rollout_summaries)
  const normSubPath = String(subPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (includeDbRetained && db && (!normSubPath || normSubPath === 'rollout_summaries')) {
    for (const row of db.listAllStage1Outputs()) {
      const rel = `rollout_summaries/${rolloutSummaryFileStem(row)}.md`;
      if (seenDiskFiles.has(rel) || seenThreadIds.has(row.thread_id)) continue;
      const virtualContent = `thread_id: ${row.thread_id}\ncwd: ${row.cwd || ''}\n\n${row.rollout_summary || ''}`;
      const hits = searchLinesContent(rel, virtualContent, queryList, {
        matchMode: modeArg,
        lineCount: typeof mode === 'object' ? mode.lineCount : 5,
        contextLines: Math.max(0, Number(contextLines ?? 1)),
        caseSensitive: Boolean(caseSensitive),
        normalized: Boolean(normalized),
      });
      for (const h of hits) {
        allMatches.push({ ...h, retainedInDbOnly: true, threadId: row.thread_id });
      }
    }
  }

  // Sort by highest matched-query count first, then deterministic path + line number
  allMatches.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    return a.matchLineNumber - b.matchLineNumber;
  });

  if (startIndex > allMatches.length) {
    return {
      queries: queryList,
      matchMode: modeArg,
      path: subPath || null,
      matches: [],
      nextCursor: null,
      truncated: false,
      totalMatches: allMatches.length,
    };
  }

  const endIndex = Math.min(allMatches.length, startIndex + clampedMax);
  const nextCursor = endIndex < allMatches.length ? String(endIndex) : null;
  return {
    queries: queryList,
    matchMode: modeArg,
    path: subPath || null,
    matches: allMatches.slice(startIndex, endIndex),
    nextCursor,
    truncated: nextCursor !== null,
    totalMatches: allMatches.length,
  };
}
