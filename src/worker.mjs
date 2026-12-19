import fs from 'node:fs';
import path from 'node:path';
import { getMemoryRoot } from './paths.mjs';
import { runConsolidation } from './consolidator.mjs';

function parseArgs(argv) {
  const opts = { excludeConvId: '', forceAllNew: false, forcePhase2: false, conversationId: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--exclude' && argv[i + 1]) opts.excludeConvId = argv[++i];
    else if (argv[i] === '--force') {
      opts.forceAllNew = true;
      opts.forcePhase2 = true;
    } else if (argv[i] === '--conversation' && argv[i + 1]) opts.conversationId = argv[++i];
  }
  return opts;
}

function appendLog(line) {
  try {
    const logDir = path.join(getMemoryRoot(), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'worker.log');
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 200_000) {
      const tail = fs.readFileSync(logPath, 'utf8').slice(-50_000);
      fs.writeFileSync(logPath, tail, 'utf8');
    }
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {}
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const res = await runConsolidation({
      excludeConvId: opts.excludeConvId,
      forceAllNew: opts.forceAllNew,
      forcePhase2: opts.forcePhase2,
      conversationId: opts.conversationId,
      logFn: appendLog,
    });
    appendLog(`done: ${JSON.stringify(res)}`);
  } catch (err) {
    appendLog(`error: ${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}

await main();
