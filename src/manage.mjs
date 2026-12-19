import fs from 'node:fs';
import path from 'node:path';
import { addForgetNote, addRememberNote } from './ad-hoc.mjs';
import { DEFAULT_CONFIG, loadConfig } from './config.mjs';
import { ensureInitialized, runConsolidation } from './consolidator.mjs';
import { MemoryDb } from './db.mjs';
import { checkAgyIsolation } from './llm.mjs';
import { getAdHocNotesDir, getRolloutSummariesDir } from './paths.mjs';
import { searchMemories } from './search.mjs';
import { buildMemoryStatus } from './status.mjs';
import { atomicWriteFileSync, rolloutSummaryFileStem } from './storage.mjs';
import { SEED_V2_SUMMARY } from './workspace.mjs';

function printJson(val) {
  process.stdout.write(JSON.stringify(val, null, 2) + '\n');
}

function getFlagValue(args, name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return '';
  return args[idx + 1];
}

function stripFlags(args, valueFlags = []) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i];
    if (valueFlags.includes(cur)) {
      i++;
      continue;
    }
    if (cur.startsWith('--')) continue;
    out.push(cur);
  }
  return out;
}

function listFilesSafe(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort();
}

async function main() {
  const [cmd = 'status', ...args] = process.argv.slice(2);
  const root = ensureInitialized();
  const cfg = loadConfig(root);
  const confirmed = args.includes('--confirm');

  if (cmd === 'status') {
    printJson(buildMemoryStatus(root));
    return;
  }

  if (cmd === 'check-agy') {
    const res = await checkAgyIsolation(cfg);
    printJson(res);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'list') {
    const showAll = args.includes('--all');
    const notesOnly = args.includes('--notes');
    const notes = listFilesSafe(getAdHocNotesDir(root));
    if (notesOnly) {
      printJson({ adHocNotes: notes });
      return;
    }
    const db = new MemoryDb(root);
    try {
      const rows = db.listAllStage1Outputs();
      const filtered = showAll ? rows : rows.filter((r) => Number(r.selected_for_phase2) === 1);
      const effective = filtered.length > 0 || showAll ? filtered : rows;
      printJson({
        total: rows.length,
        showing: effective.length,
        adHocNotes: notes,
        rollouts: effective.map((r) => ({
          threadId: r.thread_id,
          file: `rollout_summaries/${rolloutSummaryFileStem(r)}.md`,
          selected: Number(r.selected_for_phase2) === 1,
          usageCount: Number(r.usage_count || 0),
          lastUsage: r.last_usage ? new Date(Number(r.last_usage) * 1000).toISOString() : null,
          updatedAt: new Date(Number(r.source_updated_at || 0) * 1000).toISOString(),
          cwd: r.cwd || '',
          slug: r.rollout_slug || '',
        })),
      });
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'search') {
    const mode = getFlagValue(args, '--mode') || 'any';
    const subPath = getFlagValue(args, '--path') || '';
    const limit = Number(getFlagValue(args, '--limit') || 30);
    const normalized = args.includes('--normalized');
    const query = stripFlags(args, ['--mode', '--path', '--limit']).join(' ').trim();
    if (!query) throw new Error('Usage: manage.mjs search <query> [--mode any|all_on_same_line|all_within_lines] [--normalized]');
    const db = new MemoryDb(root);
    try {
      printJson(searchMemories({ query, matchMode: mode, path: subPath, normalized, maxResults: limit, db }, root));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'set') {
    const [key, val] = stripFlags(args);
    const allowedBooleans = ['useMemories', 'generateMemories'];
    if (!allowedBooleans.includes(key) || !['true', 'false'].includes(val)) {
      throw new Error(`Usage: manage.mjs set <${allowedBooleans.join('|')}> <true|false>`);
    }
    const cfgPath = path.join(root, 'config.json');
    let existing = {};
    if (fs.existsSync(cfgPath)) {
      existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
    const next = { ...DEFAULT_CONFIG, ...existing, [key]: val === 'true' };
    atomicWriteFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n');
    printJson({ updated: key, value: next[key], configPath: cfgPath });
    return;
  }

  if (cmd === 'remember') {
    const projectPath = getFlagValue(args, '--project');
    const content = stripFlags(args, ['--project']).join(' ').trim();
    if (!content) throw new Error('Usage: manage.mjs remember <text> [--project <workspacePath>]');
    const res = addRememberNote(
      { content, scope: projectPath ? 'project' : 'global', projectPath },
      root
    );
    printJson(res);
    return;
  }

  if (cmd === 'forget') {
    const projectPath = getFlagValue(args, '--project');
    const query = stripFlags(args, ['--project']).join(' ').trim();
    if (!query) throw new Error('Usage: manage.mjs forget <query> [--project <workspacePath>] [--confirm]');
    if (!confirmed) {
      const db = new MemoryDb(root);
      try {
        const preview = searchMemories({ query, maxResults: 30, db }, root);
        printJson({
          preview: true,
          hint: 'Re-run with --confirm to append an authoritative forget note.',
          matchCount: preview.totalMatches,
          matches: preview.matches,
        });
      } finally {
        db.close();
      }
      return;
    }
    const res = addForgetNote(
      { query, scope: projectPath ? 'project' : '', projectPath },
      root
    );
    printJson(res);
    return;
  }

  if (cmd === 'consolidate') {
    const force = args.includes('--force');
    const dryRun = args.includes('--dry-run');
    const conversationId = getFlagValue(args, '--conversation');
    const maxBatch = Number(getFlagValue(args, '--max-batch') || 0);
    const res = await runConsolidation({
      forceAllNew: force,
      forcePhase2: force,
      dryRun,
      conversationId,
      maxBatch,
      allowWhenDisabled: force,
      logFn: (msg) => process.stderr.write(`[agy-memory] ${msg}\n`),
    });
    printJson(res);
    return;
  }

  if (cmd === 'reset') {
    const rolloutDir = getRolloutSummariesDir(root);
    const notesDir = getAdHocNotesDir(root);
    const rolloutFiles = listFilesSafe(rolloutDir);
    const noteFiles = listFilesSafe(notesDir);
    const db = new MemoryDb(root);
    let stats;
    try {
      stats = db.getStats();
      if (!confirmed) {
        printJson({
          preview: true,
          hint: 'Re-run with --confirm to clear memories.db, rollout_summaries, ad_hoc/notes, and reset memory_summary.md. config.json and Antigravity transcripts are preserved.',
          stage1Outputs: stats.total,
          rolloutFiles: rolloutFiles.length,
          adHocNotes: noteFiles.length,
        });
        return;
      }
      if (db.isPhase2Running()) {
        throw new Error('Cannot reset while Phase 2 consolidation is actively running; retry shortly.');
      }
      db.clearMemoryData();
    } finally {
      db.close();
    }
    for (const f of rolloutFiles) {
      try {
        fs.unlinkSync(path.join(rolloutDir, f));
      } catch {}
    }
    for (const f of noteFiles) {
      try {
        fs.unlinkSync(path.join(notesDir, f));
      } catch {}
    }
    atomicWriteFileSync(path.join(root, 'memory_summary.md'), SEED_V2_SUMMARY);
    printJson({
      reset: true,
      clearedStage1Outputs: stats.total,
      removedRolloutFiles: rolloutFiles.length,
      removedAdHocNotes: noteFiles.length,
      configPreserved: true,
    });
    return;
  }

  throw new Error(
    `Unknown command "${cmd}". Supported commands: status, check-agy, list, search, set, remember, forget, consolidate, reset.`
  );
}

main().catch((err) => {
  process.stderr.write(`Error: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
});
