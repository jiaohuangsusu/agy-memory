import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SRC_DIR, '..');

export function getPluginRoot() {
  return PLUGIN_ROOT;
}

export function getTemplatesDir() {
  return path.join(PLUGIN_ROOT, 'templates');
}

export function getMemoryRoot() {
  return process.env.AGY_MEMORY_ROOT || path.join(os.homedir(), '.gemini', 'memories');
}

export function getMemoriesDbPath(root = getMemoryRoot()) {
  return path.join(root, 'memories.db');
}

export function getRolloutSummariesDir(root = getMemoryRoot()) {
  return path.join(root, 'rollout_summaries');
}

export function getExtensionsRoot(root = getMemoryRoot()) {
  return path.join(root, 'extensions');
}

export function getAdHocNotesDir(root = getMemoryRoot()) {
  return path.join(root, 'extensions', 'ad_hoc', 'notes');
}

export function getAntigravityDir() {
  return process.env.AGY_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

export function getBrainDir() {
  return process.env.AGY_BRAIN_DIR || path.join(getAntigravityDir(), 'brain');
}

export function getConversationDbPath() {
  return process.env.AGY_CONVERSATION_DB_PATH || path.join(getAntigravityDir(), 'conversation_summaries.db');
}

export function getProjectsConfigDir() {
  return process.env.AGY_PROJECTS_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config', 'projects');
}

export function getAnnotationsDir() {
  return process.env.AGY_ANNOTATIONS_DIR || path.join(getAntigravityDir(), 'annotations');
}

export function getAgyExePath(overridePath = '') {
  const explicit = String(overridePath || process.env.AGY_CLI_PATH || '').trim();
  if (explicit) return explicit;
  const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const defaultBin = path.join(os.homedir(), '.gemini', 'bin', binName);
  try {
    if (fs.existsSync(defaultBin) && fs.statSync(defaultBin).isFile()) return defaultBin;
  } catch {}
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '');
    if (!cleanDir) continue;
    const candidate = path.join(cleanDir, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return defaultBin;
}

export function fileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    try {
      let decoded = decodeURIComponent(trimmed.replace(/^file:\/+/, ''));
      if (process.platform === 'win32') {
        decoded = decoded.replace(/\//g, '\\');
      } else if (!decoded.startsWith('/')) {
        decoded = '/' + decoded;
      }
      return decoded;
    } catch {
      return '';
    }
  }
}

export function normalizeWorkspace(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  const converted = fileUriToPath(inputPath);
  const trimmed = converted.trim();
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed);
  if (resolved.length > 3) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
