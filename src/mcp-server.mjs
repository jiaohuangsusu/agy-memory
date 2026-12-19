import fs from 'node:fs';
import path from 'node:path';
import { addForgetNote, addRememberNote } from './ad-hoc.mjs';
import { ensureInitialized, runConsolidation } from './consolidator.mjs';
import { MemoryDb } from './db.mjs';
import { searchMemories } from './search.mjs';
import { buildMemoryStatus, PLUGIN_VERSION } from './status.mjs';

if (process.env.AGY_MEMORY_WORKER === '1') {
  process.exit(0);
}

function appendWorkerLog(root, line) {
  try {
    const logDir = path.join(root, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'worker.log');
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 200_000) {
      const tail = fs.readFileSync(logPath, 'utf8').slice(-50_000);
      fs.writeFileSync(logPath, tail, 'utf8');
    }
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {}
}

const TOOLS = [
  {
    name: 'memory_status',
    description:
      'Inspect agy-memory health, active read/write toggles, memory_summary.md byte budget, SQLite rollout/job counts, Phase 2 cooldown, ad-hoc notes count, and recent worker log lines.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'search_memories',
    description:
      'Search Codex v2 long-term memory files (memory_summary.md, rollout_summaries/, extensions/ad_hoc/notes/, and DB-retained stage-1 memories) using substring matching. Supports multi-term Any (default), AllOnSameLine, AllWithinLines, normalized punctuation-free matching, and pagination. Never mutates usage counts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords or phrase (whitespace-separated terms matched by matchMode; default any).',
        },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional explicit array of query substrings (takes precedence over query).',
        },
        matchMode: {
          type: 'string',
          enum: ['any', 'all_on_same_line', 'all_within_lines'],
          description: 'How multiple query terms match (default any).',
        },
        lineCount: {
          type: 'integer',
          description: 'Window size in lines when matchMode is all_within_lines (default 5).',
        },
        path: {
          type: 'string',
          description: 'Optional relative path inside the memories root (e.g. "rollout_summaries").',
        },
        contextLines: { type: 'integer', description: 'Surrounding context lines per match (default 1).' },
        caseSensitive: { type: 'boolean', description: 'Case-sensitive match (default false).' },
        normalized: { type: 'boolean', description: 'Ignore separators/punctuation when matching (default false).' },
        limit: { type: 'integer', description: 'Max matches to return (default 30, max 200).' },
        cursor: { type: 'string', description: 'Pagination cursor from previous response.' },
      },
    },
  },
  {
    name: 'remember',
    description:
      'Append an authoritative ad-hoc memory note under extensions/ad_hoc/notes/ when the user explicitly asks to remember a fact, preference, or decision. Consolidation applies it to memory_summary.md without editing generated files directly.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Concise factual memory to persist.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'Target scope (default global).' },
        projectPath: { type: 'string', description: 'Workspace path when scope is project.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      },
      required: ['content'],
    },
  },
  {
    name: 'forget',
    description:
      'Preview matching memory lines (dryRun=true) or append an authoritative forget/removal ad-hoc note under extensions/ad_hoc/notes/ (dryRun=false) so Phase 2 consolidation removes the outdated or unwanted memory cleanly.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text/keyword describing the memory to forget or preview.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'Optional scope label.' },
        projectPath: { type: 'string', description: 'Optional workspace path when scope is project.' },
        dryRun: { type: 'boolean', description: 'Preview matching lines without writing a forget note (default false).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'consolidate_now',
    description:
      'Run the Codex v2 two-phase memory pipeline immediately (bypasses the 6-hour Phase 2 success cooldown).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional specific conversation ID to consolidate immediately (forces re-extraction/retry).',
        },
        excludeConversationId: {
          type: 'string',
          description: 'Optional conversation ID to exclude (e.g. current active conversation when forceAllNew=true).',
        },
        forceAllNew: { type: 'boolean', description: 'Bypass the 6-hour idle wait for new sessions.' },
        sinceDate: { type: 'string', description: 'Optional ISO date cutoff (e.g. "2026-12-03") for backfill.' },
        maxBatch: { type: 'integer', description: 'Optional max batch size override for this run.' },
        dryRun: { type: 'boolean', description: 'List candidate conversation IDs without calling the model.' },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleRequest(req) {
  const { id, method, params } = req;
  if (method === 'initialize') {
    ensureInitialized();
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agy-memory', version: PLUGIN_VERSION },
      },
    });
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const root = ensureInitialized();
      let payload;
      if (name === 'memory_status') {
        payload = buildMemoryStatus(root);
      } else if (name === 'search_memories') {
        const db = new MemoryDb(root);
        try {
          payload = searchMemories(
            {
              query: args.query,
              queries: args.queries,
              matchMode: args.matchMode,
              lineCount: args.lineCount,
              path: args.path,
              contextLines: args.contextLines,
              caseSensitive: args.caseSensitive,
              normalized: args.normalized,
              maxResults: args.limit,
              cursor: args.cursor,
              db,
            },
            root
          );
        } finally {
          db.close();
        }
      } else if (name === 'remember') {
        payload = addRememberNote(args, root);
      } else if (name === 'forget') {
        if (args.dryRun) {
          const db = new MemoryDb(root);
          try {
            const preview = searchMemories({ query: args.query, maxResults: 30, db }, root);
            payload = { dryRun: true, matchCount: preview.totalMatches, matches: preview.matches };
          } finally {
            db.close();
          }
        } else {
          payload = addForgetNote(args, root);
        }
      } else if (name === 'consolidate_now') {
        const logFn = (msg) => appendWorkerLog(root, `[mcp] ${msg}`);
        payload = await runConsolidation({
          conversationId: args.conversationId || '',
          excludeConvId: args.excludeConversationId || '',
          forceAllNew: Boolean(args.forceAllNew),
          forcePhase2: true,
          sinceDate: args.sinceDate || '',
          maxBatch: Number(args.maxBatch || 0),
          dryRun: Boolean(args.dryRun),
          logFn,
        });
        if (!args.dryRun) {
          appendWorkerLog(root, `[mcp] done: ${JSON.stringify(payload)}`);
        }
      } else {
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] },
      });
    } catch (err) {
      return send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] },
      });
    }
  }
  return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

function dispatchLine(line) {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err?.message || 'Parse error' } });
    return;
  }
  void handleRequest(req).catch((err) => {
    send({
      jsonrpc: '2.0',
      id: req?.id ?? null,
      error: { code: -32603, message: err?.message || String(err) },
    });
  });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? '';
  for (const line of lines) dispatchLine(line);
});
process.stdin.on('end', () => {
  if (buffer.trim()) {
    const tail = buffer;
    buffer = '';
    dispatchLine(tail);
  }
});
process.stdin.resume();
