import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Every Claude Code session on this Mac (interactive, remote/bridge, browser tasks, dev
// sessions) from its transcript in ~/.claude/projects/<dir>/<session>.jsonl. Read-only and
// heuristic: the transcript shows who spoke last, not whether a permission prompt is open.

export type ScanState = 'working' | 'replied' | 'tool_pending' | 'stuck' | 'interrupted';

export interface ScannedSession {
  sessionId: string;
  project: string;
  cwd: string | null;
  branch: string | null;
  updatedAt: number;
  state: ScanState;
  lastPrompt: string | null;
  lastReply: string | null;
  lastTool: string | null;
}

export const WORKING_MS = 3 * 60_000;
export const STUCK_MS = 30 * 60_000;
const TAIL_BYTES = 512 * 1024;

function tail(path: string, bytes: number): string {
  const size = statSync(path).size;
  const fd = openSync(path, 'r');
  try {
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString('utf8');
    return size > len ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

interface Rec {
  type?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  isSidechain?: boolean;
  lastPrompt?: string;
  message?: { stop_reason?: string | null; content?: unknown };
}

/** State of one transcript from its last records. */
export function summarizeTranscript(text: string, mtime: number, now = Date.now()): Omit<ScannedSession, 'sessionId' | 'project' | 'updatedAt'> {
  let cwd: string | null = null;
  let branch: string | null = null;
  let lastPrompt: string | null = null;
  let lastReply: string | null = null;
  let lastTool: string | null = null;
  let last: { role: 'user' | 'assistant'; toolUse: boolean; toolResult: boolean; endTurn: boolean } | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: Rec;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'last-prompt' && typeof o.lastPrompt === 'string') lastPrompt = clip(o.lastPrompt, 300);
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) continue;
    cwd = o.cwd ?? cwd;
    branch = o.gitBranch ?? branch;
    const content = o.message?.content;
    const parts = (Array.isArray(content) ? content : [{ type: 'text', text: content }]) as { type?: string; text?: unknown; name?: string; input?: Record<string, unknown> }[];
    if (o.type === 'assistant') {
      const texts = parts.filter((p) => p.type === 'text' && typeof p.text === 'string' && p.text.trim()).map((p) => String(p.text));
      if (texts.length) lastReply = clip(texts.join(' '), 600);
      const tool = parts.find((p) => p.type === 'tool_use');
      if (tool) lastTool = clip(`${tool.name}${tool.input ? `: ${String(tool.input.command ?? tool.input.file_path ?? tool.input.description ?? '')}` : ''}`, 160);
      last = { role: 'assistant', toolUse: !!tool, toolResult: false, endTurn: o.message?.stop_reason === 'end_turn' || (!tool && texts.length > 0) };
    } else {
      const toolResult = parts.some((p) => p.type === 'tool_result');
      if (!toolResult) {
        const t = parts.filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => String(p.text)).join(' ');
        if (t.trim() && !t.startsWith('<')) lastPrompt = clip(t, 300);
      }
      last = { role: 'user', toolUse: false, toolResult, endTurn: false };
    }
  }
  const age = now - mtime;
  let state: ScanState;
  if (!last) state = 'interrupted';
  else if (last.role === 'assistant' && last.endTurn && !last.toolUse) state = 'replied';
  else if (age < WORKING_MS) state = 'working';
  else if (last.role === 'assistant' && last.toolUse) state = age < STUCK_MS ? 'tool_pending' : 'stuck';
  else state = age < STUCK_MS ? 'stuck' : 'interrupted';
  return { cwd, branch, state, lastPrompt, lastReply, lastTool };
}

/** Sessions whose transcript changed in the last `withinMs`, newest first. */
export function scanSessions(projectsDir: string, withinMs: number, now = Date.now(), limit = 30): ScannedSession[] {
  if (!existsSync(projectsDir)) return [];
  const found: { path: string; project: string; sessionId: string; mtime: number }[] = [];
  for (const project of readdirSync(projectsDir)) {
    if (/^-private-(var-folders|tmp)|^-tmp/.test(project)) continue; // one-off runs in temp folders
    const dir = join(projectsDir, project);
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const path = join(dir, f);
      const mtime = statSync(path).mtimeMs;
      if (now - mtime <= withinMs) found.push({ path, project, sessionId: f.slice(0, -6), mtime });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, limit).map((f) => ({
    sessionId: f.sessionId,
    project: f.project,
    updatedAt: Math.round(f.mtime),
    ...summarizeTranscript(tail(f.path, TAIL_BYTES), f.mtime, now),
  }));
}

/** The last messages of one session (for a closer look), oldest first. */
export function sessionMessages(projectsDir: string, sessionId: string, max = 12): { role: string; at: string | null; text: string }[] | null {
  if (!/^[0-9a-f-]{36}$/.test(sessionId) || !existsSync(projectsDir)) return null;
  for (const project of readdirSync(projectsDir)) {
    const path = join(projectsDir, project, `${sessionId}.jsonl`);
    if (!existsSync(path)) continue;
    const out: { role: string; at: string | null; text: string }[] = [];
    for (const line of tail(path, TAIL_BYTES).split('\n')) {
      let o: Rec;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) continue;
      const content = o.message?.content;
      const parts = (Array.isArray(content) ? content : [{ type: 'text', text: content }]) as { type?: string; text?: unknown; name?: string }[];
      const text = parts.map((p) => (p.type === 'text' && typeof p.text === 'string' ? p.text : p.type === 'tool_use' ? `[${p.name}]` : '')).filter(Boolean).join(' ');
      if (text.trim()) out.push({ role: o.type, at: o.timestamp ?? null, text: clip(text, 1500) });
    }
    return out.slice(-max);
  }
  return null;
}
