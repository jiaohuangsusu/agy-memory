// Local zero-dependency installer for AGY Memory.
// Copies plugin files into ~/.gemini/config/plugins/agy-memory without touching user data (~/.gemini/memories/).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const PLUGIN_FILES = [
  'Install.cmd',
  'LICENSE',
  'LICENSE-APACHE-2.0',
  'NOTICE',
  'README.md',
  'assets/logo.svg',
  'hooks.json',
  'install.mjs',
  'mcp_config.json',
  'plugin.json',
  'rules/AGENTS.md',
  'skills/memories/SKILL.md',
  'src/ad-hoc.mjs',
  'src/config.mjs',
  'src/consolidator.mjs',
  'src/db.mjs',
  'src/llm.mjs',
  'src/manage.mjs',
  'src/mcp-server.mjs',
  'src/migrate.mjs',
  'src/paths.mjs',
  'src/prompts.mjs',
  'src/rollout-input.mjs',
  'src/search.mjs',
  'src/session-control.mjs',
  'src/session-start.mjs',
  'src/status.mjs',
  'src/storage.mjs',
  'src/usage-scan.mjs',
  'src/worker.mjs',
  'src/workspace.mjs',
  'templates/consolidation_v2.md',
  'templates/extensions/ad_hoc/instructions.md',
  'templates/read_path_v2.md',
  'templates/stage_one_input_v2.md',
  'templates/stage_one_system_v2.md',
  'tests/smoke-test.mjs',
];

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const geminiDir = process.env.AGY_INSTALL_GEMINI_DIR || path.join(os.homedir(), '.gemini');
const pluginsRoot = path.join(geminiDir, 'config', 'plugins');
const targetDir = path.join(pluginsRoot, 'agy-memory');

function statSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function ensureRealDir(dir) {
  const st = statSafe(dir);
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Invalid directory (symlink or non-directory): ${dir}`);
    }
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
}

function fingerprintTree(rootDir) {
  const hash = createHash('sha256');
  for (const rel of PLUGIN_FILES) {
    const full = path.join(rootDir, rel);
    const st = statSafe(full);
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function findAgyBinary() {
  if (process.env.AGY_CLI_PATH && statSafe(process.env.AGY_CLI_PATH)?.isFile()) {
    return process.env.AGY_CLI_PATH;
  }
  const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const defaultBin = path.join(geminiDir, 'bin', binName);
  if (statSafe(defaultBin)?.isFile()) return defaultBin;
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    const candidate = path.join(clean, binName);
    if (statSafe(candidate)?.isFile()) return candidate;
  }
  return '';
}

function copyTree(fromDir, toDir) {
  ensureRealDir(toDir);
  for (const rel of PLUGIN_FILES) {
    const src = path.join(fromDir, rel);
    const dst = path.join(toDir, rel);
    ensureRealDir(path.dirname(dst));
    fs.copyFileSync(src, dst);
  }
}

function backupExisting(existingDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let oldVersion = 'prev';
  try {
    const m = JSON.parse(fs.readFileSync(path.join(existingDir, 'plugin.json'), 'utf8'));
    if (m?.version) oldVersion = String(m.version).replace(/[^A-Za-z0-9._-]/g, '_');
  } catch {}
  const backupDir = path.join(geminiDir, 'agy-memory-backups', `${stamp}-v${oldVersion}`);
  fs.mkdirSync(path.dirname(backupDir), { recursive: true });
  fs.cpSync(existingDir, backupDir, { recursive: true });
  return backupDir;
}

function removeObsoleteFiles(installedDir) {
  const expected = new Set(PLUGIN_FILES.map((p) => p.replace(/\\/g, '/')));
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(installedDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full);
        try {
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } catch {}
      } else if (!expected.has(rel)) {
        try {
          fs.unlinkSync(full);
        } catch {}
      }
    }
  };
  walk(installedDir);
}

async function confirmPrompt(question) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error(`需要 Node.js 22.13 或更高版本（当前 ${process.version}）。推荐安装 Node.js 24 LTS。`);
  }
  await import('node:sqlite');

  const [mode, extra] = process.argv.slice(2);
  if (extra !== undefined || ![undefined, '--upgrade', '--ask-upgrade', '--uninstall'].includes(mode)) {
    throw new Error('用法: node install.mjs [--upgrade | --uninstall]');
  }

  if (mode === '--uninstall') {
    const existing = statSafe(targetDir);
    if (!existing) {
      console.log('未检测到已安装的 AGY Memory 插件。');
      return;
    }
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`无效的目标路径: ${targetDir}`);
    }
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    console.log(`已卸载插件文件: ${targetDir}`);
    console.log(`用户记忆数据已完整保留在: ${path.join(geminiDir, 'memories')}`);
    return;
  }

  const srcFingerprint = fingerprintTree(sourceDir);
  if (!srcFingerprint) {
    throw new Error('安装包缺少文件或包含符号链接，请完整解压 ZIP 到新文件夹后再运行。');
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'plugin.json'), 'utf8'));
  if (manifest.name !== 'agy-memory' || !manifest.version) {
    throw new Error('plugin.json 校验失败。');
  }

  if (path.resolve(sourceDir).toLowerCase() === path.resolve(targetDir).toLowerCase()) {
    console.log(`当前已在目标安装目录中运行（AGY Memory ${manifest.version}），无需重复复制。`);
    return;
  }

  ensureRealDir(geminiDir);
  ensureRealDir(path.join(geminiDir, 'config'));
  ensureRealDir(pluginsRoot);

  const existing = statSafe(targetDir);
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
    throw new Error(`目标位置不是有效目录: ${targetDir}`);
  }

  const same = existing && fingerprintTree(targetDir) === srcFingerprint;
  let backupDir = '';

  if (existing && !same) {
    if (mode === '--ask-upgrade') {
      const ok = await confirmPrompt(`检测到已安装旧版/修改版 AGY Memory，是否备份并覆盖升级到 ${manifest.version}？[y/N] `);
      if (!ok) {
        console.log('已取消升级，现有插件保持不变。');
        return;
      }
    } else if (mode !== '--upgrade') {
      throw new Error(
        `检测到已安装 AGY Memory（${targetDir}）。如需备份并升级，请运行: node install.mjs --upgrade`
      );
    }
    backupDir = backupExisting(targetDir);
  }

  if (!same) {
    try {
      copyTree(sourceDir, targetDir);
      removeObsoleteFiles(targetDir);
    } catch (err) {
      if (err?.code === 'EBUSY' || err?.code === 'EPERM') {
        throw new Error(
          `写入被系统占用（${err.code}）。请从系统托盘完全退出 Antigravity 后再重新运行安装程序。`
        );
      }
      throw err;
    }
  }

  const installedFp = fingerprintTree(targetDir);
  if (installedFp !== srcFingerprint) {
    throw new Error('安装后文件校验不一致，请关闭 Antigravity 后重试。');
  }

  console.log(`${same ? '已核对' : backupDir ? '已升级' : '已安装'} AGY Memory ${manifest.version} -> ${targetDir}`);
  if (backupDir) {
    console.log(`旧版插件已备份至: ${backupDir}`);
  }

  const agyBin = findAgyBinary();
  if (agyBin) {
    console.log(`已检测到 Antigravity CLI: ${agyBin}`);
  } else {
    console.log('[提示] 未自动检测到 agy / agy.exe。后台两阶段提取需要安装并登录 Antigravity CLI：');
    console.log('       https://antigravity.google/docs/install/');
    console.log('       如已装在自定义路径，可在 ~/.gemini/memories/config.json 中设置 "agyPath"。');
  }

  console.log('');
  console.log('下一步：');
  console.log('1. 完全退出并重新启动 Antigravity。');
  console.log('2. 打开 Plugins -> Installed -> AGY Memory 确认已启用（MCP 页面显示 5 个工具）。');
  console.log('3. 可在终端运行零额度沙箱体检：');
  if (process.platform === 'win32') {
    console.log(`   node "${path.join(targetDir, 'src', 'manage.mjs')}" check-agy`);
  } else {
    console.log(`   node '${path.join(targetDir, 'src', 'manage.mjs')}' check-agy`);
  }
}

main().catch((err) => {
  console.error(`[AGY Memory] ${err?.message || String(err)}`);
  process.exitCode = 1;
});
