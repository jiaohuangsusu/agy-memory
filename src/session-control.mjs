import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const WORKER_MARKER = '[agy-memory-worker]';
export const CONTROL_PREFIX_RE = /^#(nomemory|no-write|no-read|memory-on)(?=\s|$)/i;

const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_LINE_CHARS = 2 * 1024 * 1024;

const MODE_MAP = {
  '#nomemory': 'off',
  '#no-write': 'read_only',
  '#no-read': 'write_only',
  '#memory-on': 'on',
};

export function extractRawUserRequest(raw) {
  if (!raw) return '';
  const str = String(raw);
  const m = str.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  let text = m ? m[1] : str;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');
  text = text.replace(/# AGENTS\.md instructions[\s\S]*?<\/INSTRUCTIONS>/gi, '');
  text = text.replace(/<skill>[\s\S]*?<\/skill>/gi, '');
  return text.trim();
}

export function isWorkerUserInput(rawContent, workerMarker = WORKER_MARKER) {
  const txt = extractRawUserRequest(String(rawContent || ''));
  return txt.startsWith(workerMarker);
}

export function parseLeadingControl(rawText) {
  const cleaned = extractRawUserRequest(rawText);
  const trimmed = cleaned.trimStart();
  const match = trimmed.match(CONTROL_PREFIX_RE);
  if (!match) {
    return { mode: null, token: '', strippedText: trimmed };
  }
  const token = `#${match[1].toLowerCase()}`;
  return {
    mode: MODE_MAP[token] || null,
    token,
    strippedText: trimmed.slice(match[0].length).trimStart(),
  };
}

export function modeAllowsRead(mode) {
  return mode !== 'off' && mode !== 'write_only';
}

export function modeAllowsWrite(mode) {
  return mode !== 'off' && mode !== 'read_only';
}

export function createSessionControlTracker({ workerMarker = WORKER_MARKER } = {}) {
  const state = {
    isWorker: false,
    hasExplicitUser: false,
    readEnabled: true,
    writeEnabled: true,
    sawNoWriteControl: false,
    sawNoReadControl: false,
    firstMode: null,
  };

  function consumeUserInput(step) {
    const contentStr = String(step?.content || '');
    if (!state.hasExplicitUser && isWorkerUserInput(contentStr, workerMarker)) {
      state.isWorker = true;
      state.readEnabled = false;
      state.writeEnabled = false;
      return { ctrl: { mode: 'off', token: '', strippedText: '' }, skipped: true, isWorker: true };
    }
    const isExplicit = step?.source === 'USER_EXPLICIT' || !step?.source;
    const isFirstExplicit = !state.hasExplicitUser && isExplicit;
    if (isExplicit) {
      state.hasExplicitUser = true;
    }
    const ctrl = parseLeadingControl(contentStr);
    if (isFirstExplicit) {
      state.firstMode = ctrl.mode;
    }
    if (ctrl.mode === 'off') {
      state.readEnabled = false;
      state.writeEnabled = false;
      state.sawNoWriteControl = true;
      state.sawNoReadControl = true;
      return { ctrl, skipped: true, isWorker: false };
    }
    if (ctrl.mode === 'read_only') {
      state.writeEnabled = false;
      state.sawNoWriteControl = true;
      return { ctrl, skipped: true, isWorker: false };
    }
    if (ctrl.mode === 'write_only') {
      state.readEnabled = false;
      state.sawNoReadControl = true;
      return { ctrl, skipped: !state.writeEnabled, isWorker: false };
    }
    if (ctrl.mode === 'on') {
      state.readEnabled = true;
      state.writeEnabled = true;
    }
    return { ctrl, skipped: !state.writeEnabled, isWorker: false };
  }

  return { state, consumeUserInput };
}

export function forEachTranscriptLine(
  filePath,
  onLine,
  { maxLineChars = DEFAULT_MAX_LINE_CHARS, headSnippetChars = 4096, onOversizedLine = null } = {}
) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let leftover = '';
    let skipOversizedLine = false;
    let oversizedSnippet = '';
    let byteOffset = 0;

    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      const chunkStartByte = byteOffset;
      byteOffset += bytesRead;
      const text = decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      while (true) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          if (!skipOversizedLine) {
            leftover += text.slice(start);
            if (leftover.length > maxLineChars) {
              oversizedSnippet = leftover.slice(0, headSnippetChars);
              leftover = '';
              skipOversizedLine = true;
            }
          }
          break;
        }
        const piece = text.slice(start, nl);
        start = nl + 1;
        if (skipOversizedLine) {
          const snippet = oversizedSnippet;
          skipOversizedLine = false;
          oversizedSnippet = '';
          leftover = '';
          if (onOversizedLine && onOversizedLine(snippet, chunkStartByte) === false) return;
          continue;
        }
        let line = leftover + piece;
        leftover = '';
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line && onLine(line, chunkStartByte) === false) return;
      }
    }

    const tail = leftover + decoder.end();
    if (skipOversizedLine) {
      if (onOversizedLine && oversizedSnippet) onOversizedLine(oversizedSnippet, byteOffset);
    } else if (tail) {
      const line = tail.endsWith('\r') ? tail.slice(0, -1) : tail;
      if (line) onLine(line, byteOffset);
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function extractFirstUserInputFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  try {
    if (!fs.existsSync(transcriptPath) || !fs.lstatSync(transcriptPath).isFile()) return '';
    let found = '';
    forEachTranscriptLine(
      transcriptPath,
      (line) => {
        if (!line.includes('"USER_INPUT"')) return;
        let step;
        try {
          step = JSON.parse(line);
        } catch {
          return;
        }
        if (step?.type === 'USER_INPUT' && (step.source === 'USER_EXPLICIT' || !step.source)) {
          found = extractRawUserRequest(step.content);
          return false;
        }
      },
      {
        maxLineChars: DEFAULT_MAX_LINE_CHARS,
        headSnippetChars: 4096,
        onOversizedLine: (snippet) => {
          if (!snippet.includes('"USER_INPUT"')) return;
          const m = snippet.match(/<USER_REQUEST>(?:\\n|\s)*(#(?:nomemory|no-write|no-read|memory-on)(?=\\s|\s|\\n|<|$))/i);
          if (m) {
            found = m[1];
            return false;
          }
        },
      }
    );
    return found;
  } catch {
    return '';
  }
}
