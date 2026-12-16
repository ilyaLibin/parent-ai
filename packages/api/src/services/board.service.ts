import { db } from '@parent-ai/shared';
import {
  browserRunnerConfigured, listDevSessions, getDevSession, activeBrowserTasks,
  type RunnerDevSession, type RunnerOtherSession, type RunnerTask,
} from './browser-runner.client.js';

// The dashboard's task board (/board): the Claude Code sessions the owner started, as kanban
// columns, plus the browser tasks in flight and the last usage-limit hit. Actions on the cards
// (answer, approve, stop, archive) live in routes/board.routes.ts behind Cloudflare Access.

export type Column = 'needs' | 'running' | 'waiting' | 'queued' | 'tonight' | 'done';
export const COLUMNS: Column[] = ['needs', 'running', 'waiting', 'queued', 'tonight', 'done'];

/** Why a card is in its column (the badge on the card). */
export type Reason =
  | 'question' | 'approval' | 'decision' | 'failed' | 'permission'   // needs you
  | 'usage-limit'                                                     // waiting
  | 'stuck' | 'night'
  | 'merged' | 'reported-done' | 'archived' | 'stopped' | 'cleaned-up' // done
  | null;

export interface BoardSession {
  /** Runner sessions: the number; local sessions: the Claude session id. Used for /board/sessions/:key. */
  key: string;
  id: number | null;
  source: 'runner' | 'local';
  title: string;
  branch: string | null;
  project: string | null;
  status: string;
  column: Column;
  reason: Reason;
  /** One line: what the owner needs to do ("asks: approve deploy?"), or why it waits / is done. */
  need: string | null;
  /** Approval about merging / deploying: the card offers "Approve: merge & deploy". */
  approveMerge: boolean;
  createdAt: number | null;
  updatedAt: number;
  lastActivityAt: number;
  startsAt: number | null;
  resetAt: number | null;
  preview: string | null;
  lastActivity: { at: number; kind: string; text: string } | null;
  night: boolean;
  stuck: boolean;
  merged: boolean;
  archived: boolean;
  /** Runner sessions that aren't working can be continued with a message. */
  canMessage: boolean;
  canStop: boolean;
  turns: number | null;
  costUsd: number | null;
}

export interface BoardBrowserTask { id: number; status: string; title: string; silent: boolean; createdAt: number; updatedAt: number }

export interface UsageState { lastHitAt: number; resetAt: number | null; text: string | null; sessionKey: string; sessionTitle: string }

export interface Board {
  now: number;
  sessions: { available: boolean; error: string | null; items: BoardSession[] };
  browser: { available: boolean; error: string | null; tasks: BoardBrowserTask[] };
  usage: UsageState | null;
}

const DAY = 86_400_000;
/** Done cards stay on the board this long. */
export const DONE_KEEP_MS = 7 * DAY;
/** Other Claude Code sessions on the Mac (read from transcripts) show this long. */
export const LOCAL_KEEP_MS = DAY;

// --- text helpers ---------------------------------------------------------------------------

const LIMIT_RE = /(?:you'?ve|you have) hit your [^\n]{0,40}limit|usage limit (?:reached|hit)|(?:5-hour|weekly) limit/i;

/** "You've hit your 5-hour limit · resets 10:40pm (Asia/Jerusalem)" → "resets 10:40pm (Asia/Jerusalem)". */
export function limitResetText(text: string | null | undefined): string | null {
  if (!text || !LIMIT_RE.test(text)) return null;
  const m = text.match(/resets?\s+[^\n.·]{1,60}/i);
  return m ? m[0].trim() : 'usage limit hit';
}

const unmark = (t: string) => t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1');

/** First few lines of a reply, for the card. */
export function preview(text: string | null | undefined, maxLines = 3, maxChars = 280): string | null {
  if (!text) return null;
  const lines = unmark(text).split('\n').map((l) => l.replace(/^#{1,6}\s+/, '').trim()).filter(Boolean).slice(0, maxLines);
  const out = lines.join('\n');
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out || null;
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// --- what does a reply need? ----------------------------------------------------------------

export interface ReplyNeed { kind: 'question' | 'approval' | 'decision' | null; need: string | null; approveMerge: boolean }

const NOTHING_RE = /(?:need(?:ed)? from you|waiting (?:on|for) you|מחכה לך|צריך ממך|נדרש ממך)\W{0,6}(?:nothing|none|כלום|שום דבר|אין)|nothing (?:is )?(?:waiting|pending|needed) (?:for|from) you|אין צורך בפעולה|לא צריך ממך (?:כלום|שום דבר)/i;
const APPROVAL_RE = /(?:waiting for|awaiting|needs?|requires?|pending) (?:your )?(?:separate )?approv\w*|(?:once|when|if) you approve|approve (?:the )?(?:merge|deploy|this)|(?:כש|אם |ברגע ש)תאשר|(?:ממתין|מחכה|מחכים) ל?אישור|צריך (?:את )?(?:ה)?אישור|(?:ה)?אישור (?:ה)?נפרד|אחרי שתאשר|באישורך/i;
const DECISION_RE = /waiting (?:for|on) your (?:decision|call|choice)|your (?:decision|call)\b|(?:ממתין|מחכה) (?:ל)?החלטה|ההחלטה שלך|תחליט|(?:need|want) you to (?:decide|choose|pick)/i;
const ASK_HEAD_RE = /^\W*(?:need(?:ed)? from you|question for you|waiting (?:on|for) you|decision|שאלה|מחכה לך|צריך ממך|נדרש ממך|ממתין להחלטה שלך)\W*[:：]/i;
const MERGE_RE = /merge|deploy|מיזוג|למזג|מוזג|פריסה|לפרוס|deploy\.sh/i;

/** The sentence around a match (one line, no markdown). */
function sentenceAt(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf('\n', index - 1), text.slice(0, index).search(/[.!?]\s[^.!?]*$/) + 1, 0);
  let end = text.slice(index).search(/[.!?](?:\s|$)|\n/);
  end = end < 0 ? text.length : index + end + 1;
  return clip(unmark(text.slice(start, end)).replace(/^[\s\-–•*#\d.)]+/, ''), 140);
}

/**
 * Reads a finished turn's reply: does it ask the owner something (a question, an approval, a decision),
 * or is it a report with nothing pending? Looks at the end of the reply, where the reports put it.
 */
export function classifyReply(text: string | null | undefined): ReplyNeed {
  if (!text?.trim()) return { kind: null, need: null, approveMerge: false };
  const tail = text.slice(-1500);
  if (NOTHING_RE.test(tail)) return { kind: null, need: null, approveMerge: false };
  const approval = tail.match(APPROVAL_RE);
  if (approval?.index !== undefined) {
    const s = sentenceAt(tail, approval.index);
    return { kind: 'approval', need: /approv|אישור|תאשר/i.test(s) ? s : `approve: ${s}`, approveMerge: MERGE_RE.test(s) || MERGE_RE.test(tail.slice(Math.max(0, approval.index - 300), approval.index + 300)) };
  }
  const decision = tail.match(DECISION_RE);
  if (decision?.index !== undefined) {
    const s = sentenceAt(tail, decision.index);
    return { kind: 'decision', need: /decision|decide|החלטה|תחליט/i.test(s) ? s : `decide: ${s}`, approveMerge: false };
  }
  // A "Need from you: …" line, or a question in the last paragraphs (not inside code or a URL).
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 14); i--) {
    const raw = unmark(lines[i]).trim();
    if (ASK_HEAD_RE.test(raw)) {
      const rest = clip(raw.replace(ASK_HEAD_RE, '') || unmark(lines[i + 1] ?? ''), 140);
      if (rest) return { kind: 'question', need: `asks: ${rest}`, approveMerge: MERGE_RE.test(rest) };
    }
  }
  const prose = tail.split('\n').slice(-10).join('\n').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').replace(/https?:\/\/\S+/g, '');
  const q = prose.match(/[^\n.!?]{8,}\?(?=\s|$)/g);
  if (q?.length) {
    const s = clip(unmark(q[q.length - 1]).replace(/^[\s\-–•*#\d.)]+/, ''), 140);
    return { kind: 'question', need: `asks: ${s}`, approveMerge: MERGE_RE.test(s) };
  }
  return { kind: null, need: null, approveMerge: false };
}

// --- archive (the owner moved a card to Done) -----------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS board_archive (
    session_key TEXT PRIMARY KEY,
    archived_at INTEGER NOT NULL,
    session_updated_at INTEGER NOT NULL,   -- the session's updatedAt when archived: newer activity un-archives it
    note TEXT,
    by TEXT
  );
`);

interface ArchiveRow { session_key: string; archived_at: number; session_updated_at: number; note: string | null; by: string | null }

export function archiveSession(key: string, sessionUpdatedAt: number, note: string | null, by: string | null, now = Date.now()): void {
  db.prepare(`INSERT INTO board_archive (session_key, archived_at, session_updated_at, note, by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET archived_at = excluded.archived_at, session_updated_at = excluded.session_updated_at, note = excluded.note, by = excluded.by`)
    .run(key, now, sessionUpdatedAt, note, by);
}

export function unarchiveSession(key: string): void {
  db.prepare('DELETE FROM board_archive WHERE session_key = ?').run(key);
}

function archived(): Map<string, ArchiveRow> {
  return new Map((db.prepare('SELECT * FROM board_archive').all() as ArchiveRow[]).map((r) => [r.session_key, r]));
}

// --- cards ----------------------------------------------------------------------------------

export function runnerSessionCard(s: RunnerDevSession, now: number, fullText?: string | null, arch?: ArchiveRow): BoardSession {
  const merged = !!s.merged;
  // Its worktree and branch were deleted (cleaned up on purpose): nothing left to answer or approve.
  const gone = !merged && !!s.workGone;
  const text = fullText ?? s.lastText;
  let column: Column;
  let reason: Reason = null;
  let need: string | null = null;
  let approveMerge = false;
  let resetAt: number | null = null;
  switch (s.status) {
    case 'queued':
      if (s.notBefore && s.notBefore > now) {
        column = 'waiting';
        reason = 'usage-limit';
        resetAt = s.notBefore;
        need = 'usage limit — resumes on its own';
      } else if (s.night) {
        column = 'tonight';
        reason = 'night';
      } else column = 'queued';
      break;
    case 'running':
      column = 'running';
      if (s.stuck) {
        reason = 'stuck';
        need = 'no activity for a while';
      }
      break;
    case 'idle': {
      if (merged || gone) {
        column = 'done';
        reason = merged ? 'merged' : 'cleaned-up';
        break;
      }
      const c = classifyReply(text);
      if (c.kind) {
        column = 'needs';
        reason = c.kind;
        need = c.need;
        approveMerge = c.approveMerge;
      } else {
        column = 'done';
        reason = 'reported-done';
      }
      break;
    }
    case 'failed': {
      if (merged || gone) {
        column = 'done';
        reason = merged ? 'merged' : 'cleaned-up';
        break;
      }
      column = 'needs';
      reason = 'failed';
      const limit = limitResetText(s.error) ?? limitResetText(s.lastText);
      need = limit
        ? `stopped on the usage limit (${limit}) — send a message to continue`
        : /runner restart/i.test(s.error ?? '') ? 'interrupted by a runner restart — send a message to continue'
        : `failed: ${clip(s.error ?? 'unknown error', 120)}`;
      break;
    }
    case 'stopped':
      column = 'done';
      reason = merged ? 'merged' : 'stopped';
      break;
    default:
      column = 'needs';
      reason = 'failed';
      need = `unknown status ${s.status}`;
  }
  // The owner archived it, and nothing happened since: Done.
  const isArchived = !!arch && s.updatedAt <= arch.session_updated_at && s.status !== 'running' && s.status !== 'queued';
  if (isArchived && column !== 'done') {
    column = 'done';
    reason = 'archived';
    need = arch!.note ? clip(arch!.note, 120) : null;
    approveMerge = false;
  }
  const shown = s.status === 'failed' && !merged && !gone ? s.error || s.lastText : s.lastText || s.error;
  return {
    key: String(s.id), id: s.id, source: 'runner', title: s.title, branch: s.branch, project: null, status: s.status,
    column, reason, need, approveMerge, createdAt: s.createdAt, updatedAt: s.updatedAt, lastActivityAt: s.lastActivityAt,
    startsAt: s.status === 'queued' ? s.startsAt ?? null : null, resetAt,
    preview: s.status === 'queued' && !s.lastText ? preview(s.prompt) : preview(shown),
    lastActivity: s.lastActivity ?? null, night: !!s.night, stuck: !!s.stuck, merged, archived: isArchived,
    canMessage: s.status === 'idle' || s.status === 'failed' || s.status === 'stopped',
    canStop: s.status === 'running' || s.status === 'queued',
    turns: s.turns, costUsd: s.costUsd,
  };
}

const LOCAL_COLUMN: Record<string, [Column, Reason, string | null]> = {
  working: ['running', null, null],
  stuck: ['running', 'stuck', 'no progress for a while'],
  tool_pending: ['needs', 'permission', 'a tool is waiting — maybe a permission prompt in that terminal'],
  replied: ['done', 'reported-done', null],
  interrupted: ['done', 'stopped', null],
};

/** A session in the Mac's transcripts that the runner didn't start (read-only). Browser-agent runs are browser tasks, not sessions. */
export function localSessionCard(o: RunnerOtherSession, arch?: ArchiveRow): BoardSession | null {
  if (/browser-agent/.test(o.project) || /browser-agent/.test(o.cwd ?? '')) return null;
  let [column, reason, need] = LOCAL_COLUMN[o.state] ?? ['done', null, null];
  if (o.state === 'replied') {
    const c = classifyReply(o.lastReply);
    if (c.kind) [column, reason, need] = ['needs', c.kind, c.need];
  }
  const isArchived = !!arch && o.updatedAt <= arch.session_updated_at;
  if (isArchived && column === 'needs') [column, reason, need] = ['done', 'archived', arch!.note];
  const project = (o.cwd ?? o.project).split('/').filter(Boolean).slice(-2).join('/');
  return {
    key: o.sessionId, id: null, source: 'local', title: preview(o.lastPrompt, 1, 80) ?? project,
    branch: o.branch && o.branch !== 'HEAD' ? o.branch : null, project,
    status: o.state, column, reason, need, approveMerge: false, createdAt: null, updatedAt: o.updatedAt, lastActivityAt: o.updatedAt,
    startsAt: null, resetAt: null,
    preview: preview(o.lastReply) ?? (o.lastTool ? `→ ${o.lastTool}` : null),
    lastActivity: o.lastTool ? { at: o.updatedAt, kind: 'tool', text: o.lastTool } : null,
    night: false, stuck: o.state === 'stuck', merged: false, archived: isArchived, canMessage: false, canStop: false, turns: null, costUsd: null,
  };
}

export function sessionCards(sessions: RunnerDevSession[], others: RunnerOtherSession[], now: number, fullTexts: Map<string, string | null> = new Map()): BoardSession[] {
  const arch = archived();
  const cards = [
    ...sessions.map((s) => runnerSessionCard(s, now, fullTexts.get(String(s.id)), arch.get(String(s.id)))),
    ...others.filter((o) => now - o.updatedAt <= LOCAL_KEEP_MS).map((o) => localSessionCard(o, arch.get(o.sessionId))).filter((c): c is BoardSession => !!c),
  ].filter((c) => c.column !== 'done' || now - c.updatedAt <= DONE_KEEP_MS);
  // Queued/tonight: the next to start first. Everything else: newest first.
  return cards.sort((a, b) => {
    if (a.column === b.column && (a.column === 'queued' || a.column === 'tonight')) return (a.startsAt ?? a.updatedAt) - (b.startsAt ?? b.updatedAt);
    return b.updatedAt - a.updatedAt;
  });
}

/** The newest usage-limit hit in the last 24 h: auto-resuming sessions know the reset; old failures only the text. */
export function usageState(sessions: RunnerDevSession[], now: number): UsageState | null {
  let best: UsageState | null = null;
  for (const s of sessions) {
    if (s.lastLimitAt && now - s.lastLimitAt <= DAY && (!best || s.lastLimitAt > best.lastHitAt)) {
      const waiting = s.status === 'queued' && s.notBefore && s.notBefore > now;
      best = { lastHitAt: s.lastLimitAt, resetAt: waiting ? s.notBefore! : null, text: waiting ? null : limitResetText(s.error), sessionKey: String(s.id), sessionTitle: s.title };
    }
    const text = s.status === 'failed' ? limitResetText(s.error) ?? limitResetText(s.lastText) : null;
    if (text && now - s.updatedAt <= DAY && (!best || s.updatedAt > best.lastHitAt)) {
      best = { lastHitAt: s.updatedAt, resetAt: null, text, sessionKey: String(s.id), sessionTitle: s.title };
    }
  }
  return best;
}

export function browserTaskCard(t: RunnerTask): BoardBrowserTask {
  const first = t.prompt.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
  return { id: t.id, status: t.status, title: first.length > 120 ? `${first.slice(0, 119)}…` : first, silent: !!t.silent, createdAt: t.createdAt, updatedAt: t.updatedAt };
}

// --- full replies (the list only has the first 600 chars; what's asked is usually at the end) --

const fullTextCache = new Map<string, { updatedAt: number; text: string | null }>();

async function fullReplies(sessions: RunnerDevSession[], fetchOne: typeof getDevSession): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const need = sessions.filter((s) => (s.status === 'idle' || s.status === 'failed') && !s.merged && !s.workGone);
  await Promise.all(need.map(async (s) => {
    const key = String(s.id);
    const hit = fullTextCache.get(key);
    if (hit && hit.updatedAt === s.updatedAt) return void out.set(key, hit.text);
    if (!s.lastText || s.lastText.length < 590) {
      fullTextCache.set(key, { updatedAt: s.updatedAt, text: s.lastText });
      return void out.set(key, s.lastText);
    }
    try {
      const d = await fetchOne(key);
      const text = typeof d?.lastText === 'string' ? d.lastText : s.lastText;
      fullTextCache.set(key, { updatedAt: s.updatedAt, text });
      out.set(key, text);
    } catch {
      out.set(key, s.lastText);
    }
  }));
  return out;
}

// --- all together ---------------------------------------------------------------------------

export interface BoardDeps {
  now?: number;
  devSessions?: typeof listDevSessions;
  devSession?: typeof getDevSession;
  browserTasks?: typeof activeBrowserTasks;
  runnerConfigured?: () => boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export async function buildBoard(deps: BoardDeps = {}): Promise<Board> {
  const now = deps.now ?? Date.now();
  const configured = (deps.runnerConfigured ?? browserRunnerConfigured)();
  const notConfigured = 'browser runner is not configured (BROWSER_RUNNER_URL / BROWSER_RUNNER_TOKEN)';
  const [dev, tasks] = await Promise.allSettled([
    configured ? (deps.devSessions ?? listDevSessions)(24 * 7) : Promise.reject(new Error(notConfigured)),
    configured ? (deps.browserTasks ?? activeBrowserTasks)() : Promise.reject(new Error(notConfigured)),
  ]);
  let sessions: Board['sessions'];
  if (dev.status === 'fulfilled') {
    const texts = await fullReplies(dev.value.sessions, deps.devSession ?? getDevSession);
    sessions = { available: true, error: null, items: sessionCards(dev.value.sessions, dev.value.otherSessions ?? [], now, texts) };
  } else sessions = { available: false, error: errText(dev.reason), items: [] };
  return {
    now,
    sessions,
    browser: tasks.status === 'fulfilled'
      ? { available: true, error: null, tasks: tasks.value.map(browserTaskCard) }
      : { available: false, error: errText(tasks.reason), tasks: [] },
    usage: dev.status === 'fulfilled' ? usageState(dev.value.sessions, now) : null,
  };
}
