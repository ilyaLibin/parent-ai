import { CronExpressionParser } from 'cron-parser';
import cronstrue from 'cronstrue';
import { db, getCronJobs, type CronJob } from '@parent-ai/shared';
import { listHunts, listHuntRuns, type Hunt, type HuntRun } from '@parent-ai/shared';
import {
  browserRunnerConfigured, listDevSessions, activeBrowserTasks,
  type RunnerDevSession, type RunnerOtherSession, type RunnerTask,
} from './browser-runner.client.js';
import { loadSnapshots } from './harel.service.js';

// The dashboard's task board (/board): read-only. Claude Code dev sessions as kanban columns,
// every recurring job (cron tasks + hunts) with its next and last run, the browser tasks in
// flight, and the last usage-limit hit. Everything is computed here so the page only renders.

export const TZ = 'Asia/Jerusalem';
export type Column = 'queued' | 'tonight' | 'running' | 'waiting' | 'done' | 'failed';
export const COLUMNS: Column[] = ['queued', 'tonight', 'running', 'waiting', 'done', 'failed'];

/** Why a card is in its column (the badge on the card). */
export type Reason =
  | 'replied' | 'usage-limit' | 'needs-approval' | 'stuck' | 'night' | 'merged' | 'stopped' | 'interrupted' | 'error' | null;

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
  createdAt: number | null;
  updatedAt: number;
  lastActivityAt: number;
  /** Queued: when it may start (night window / usage-limit reset). */
  startsAt: number | null;
  /** Usage limit: when it resets (epoch ms) or, for old failures, the text Claude printed. */
  resetAt: number | null;
  limitText: string | null;
  /** The first lines of the last reply (or the error). */
  preview: string | null;
  lastActivity: { at: number; kind: string; text: string } | null;
  night: boolean;
  stuck: boolean;
  merged: boolean;
  turns: number | null;
  costUsd: number | null;
}

export interface RecurringRun {
  id: number;
  at: number;
  finishedAt: number | null;
  status: 'ok' | 'failed' | 'running' | 'skipped';
  error: string | null;
  /** Dashboard path of the result (task runs) or the board's hunt-run sheet key. */
  href: string | null;
}

export interface RecurringRow {
  kind: 'task' | 'hunt' | 'report';
  key: string;
  id: number;
  name: string;
  schedule: string | null;
  scheduleText: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRun: RecurringRun | null;
  hunt?: {
    slug: string;
    status: string;
    huntKind: 'listings' | 'price';
    best: string | null;
    bestUrl: string | null;
    detail: string | null;
    endsAt: number | null;
    runs: number;
  };
}

export interface BoardBrowserTask { id: number; status: string; title: string; silent: boolean; createdAt: number; updatedAt: number }

export interface UsageState {
  lastHitAt: number;
  /** When the limit resets (epoch ms), when known. */
  resetAt: number | null;
  text: string | null;
  sessionKey: string;
  sessionTitle: string;
}

export interface Board {
  now: number;
  sessions: { available: boolean; error: string | null; items: BoardSession[] };
  recurring: RecurringRow[];
  browser: { available: boolean; error: string | null; tasks: BoardBrowserTask[] };
  usage: UsageState | null;
}

// --- sessions -------------------------------------------------------------------------------

const DAY = 86_400_000;
/** Done / failed cards stay on the board this long. */
export const FINISHED_KEEP_MS = 7 * DAY;
/** Other Claude Code sessions on the Mac (read from transcripts) show this long. */
export const LOCAL_KEEP_MS = DAY;
const LIMIT_RE = /(?:you'?ve|you have) hit your [^\n]{0,40}limit|usage limit (?:reached|hit)|(?:5-hour|weekly) limit/i;

/** "You've hit your 5-hour limit · resets 10:40pm (Asia/Jerusalem)" → "resets 10:40pm (Asia/Jerusalem)". */
export function limitResetText(text: string | null | undefined): string | null {
  if (!text || !LIMIT_RE.test(text)) return null;
  const m = text.match(/resets?\s+[^\n.·]{1,60}/i);
  return m ? m[0].trim() : 'usage limit hit';
}

/** First few lines of a reply, for the card. */
export function preview(text: string | null | undefined, maxLines = 3, maxChars = 280): string | null {
  if (!text) return null;
  const lines = text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1').split('\n')
    .map((l) => l.replace(/^#{1,6}\s+/, '').trim()).filter(Boolean).slice(0, maxLines);
  const out = lines.join('\n');
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out || null;
}

export function runnerSessionCard(s: RunnerDevSession, now: number): BoardSession {
  const merged = !!s.merged;
  let column: Column;
  let reason: Reason = null;
  let resetAt: number | null = null;
  let limitText: string | null = null;
  switch (s.status) {
    case 'queued':
      if (s.notBefore && s.notBefore > now) {
        column = 'waiting';
        reason = 'usage-limit';
        resetAt = s.notBefore;
      } else if (s.night) {
        column = 'tonight';
        reason = 'night';
      } else column = 'queued';
      break;
    case 'running':
      column = 'running';
      if (s.stuck) reason = 'stuck';
      break;
    case 'idle':
      column = merged ? 'done' : 'waiting';
      reason = merged ? 'merged' : 'replied';
      break;
    case 'failed': {
      limitText = limitResetText(s.error) ?? limitResetText(s.lastText);
      if (merged) {
        column = 'done';
        reason = 'merged';
      } else if (limitText) {
        // An old turn that stopped on the usage limit (before auto-resume): it waits for a message.
        column = 'waiting';
        reason = 'usage-limit';
      } else {
        column = 'failed';
        reason = /runner restart/i.test(s.error ?? '') ? 'interrupted' : 'error';
      }
      break;
    }
    case 'stopped':
      column = merged ? 'done' : 'failed';
      reason = merged ? 'merged' : 'stopped';
      break;
    default:
      column = 'failed';
      reason = 'error';
  }
  const text = s.status === 'failed' && !merged ? s.error || s.lastText : s.lastText || s.error;
  return {
    key: String(s.id), id: s.id, source: 'runner', title: s.title, branch: s.branch, project: null, status: s.status,
    column, reason, createdAt: s.createdAt, updatedAt: s.updatedAt, lastActivityAt: s.lastActivityAt,
    startsAt: s.status === 'queued' ? s.startsAt ?? null : null, resetAt, limitText,
    preview: s.status === 'queued' && !s.lastText ? preview(s.prompt) : preview(text),
    lastActivity: s.lastActivity ?? null, night: !!s.night, stuck: !!s.stuck, merged,
    turns: s.turns, costUsd: s.costUsd,
  };
}

const LOCAL_COLUMN: Record<string, [Column, Reason]> = {
  working: ['running', null],
  stuck: ['running', 'stuck'],
  tool_pending: ['waiting', 'needs-approval'],
  replied: ['waiting', 'replied'],
  interrupted: ['failed', 'interrupted'],
};

/** Session in the Mac's transcripts that the runner didn't start (read-only). Browser-agent runs are browser tasks, not sessions. */
export function localSessionCard(o: RunnerOtherSession): BoardSession | null {
  if (/browser-agent/.test(o.project) || /browser-agent/.test(o.cwd ?? '')) return null;
  const [column, reason] = LOCAL_COLUMN[o.state] ?? ['waiting', null];
  const project = (o.cwd ?? o.project).split('/').filter(Boolean).slice(-2).join('/');
  const title = preview(o.lastPrompt, 1, 80) ?? project;
  return {
    key: o.sessionId, id: null, source: 'local', title, branch: o.branch && o.branch !== 'HEAD' ? o.branch : null, project,
    status: o.state, column, reason, createdAt: null, updatedAt: o.updatedAt, lastActivityAt: o.updatedAt,
    startsAt: null, resetAt: null, limitText: limitResetText(o.lastReply),
    preview: preview(o.lastReply) ?? (o.lastTool ? `→ ${o.lastTool}` : null),
    lastActivity: o.lastTool ? { at: o.updatedAt, kind: 'tool', text: o.lastTool } : null,
    night: false, stuck: o.state === 'stuck', merged: false, turns: null, costUsd: null,
  };
}

export function sessionCards(sessions: RunnerDevSession[], others: RunnerOtherSession[], now: number): BoardSession[] {
  const cards = [
    ...sessions.map((s) => runnerSessionCard(s, now)),
    ...others.filter((o) => now - o.updatedAt <= LOCAL_KEEP_MS).map(localSessionCard).filter((c): c is BoardSession => !!c),
  ].filter((c) => !(c.column === 'done' || c.column === 'failed') || now - c.updatedAt <= FINISHED_KEEP_MS);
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

// --- recurring ------------------------------------------------------------------------------

/** "At 01:30, only on Sunday" — the cron container runs on Israel time, so this is Israel time. */
export function describeSchedule(schedule: string | null | undefined): string {
  if (!schedule?.trim()) return 'manual only';
  try {
    return cronstrue.toString(schedule, { use24HourTimeFormat: true, verbose: false });
  } catch {
    return schedule;
  }
}

export function nextRun(schedule: string | null | undefined, now: number): number | null {
  if (!schedule?.trim()) return null;
  try {
    return CronExpressionParser.parse(schedule, { tz: TZ, currentDate: new Date(now) }).next().toDate().getTime();
  } catch {
    return null;
  }
}

interface RunRow { id: number; task_id: number; started_at: number; completed_at: number | null; success: number | null; error: string | null }

function lastTaskRuns(): Map<number, RunRow> {
  const rows = db.prepare(`SELECT r.id, r.task_id, r.started_at, r.completed_at, r.success, r.error FROM task_runs r
    JOIN (SELECT task_id, MAX(started_at) AS m FROM task_runs GROUP BY task_id) x ON x.task_id = r.task_id AND x.m = r.started_at`).all() as RunRow[];
  return new Map(rows.map((r) => [r.task_id, r]));
}

function taskRun(r: RunRow): RecurringRun {
  return {
    id: r.id, at: r.started_at, finishedAt: r.completed_at,
    status: r.success === 1 ? 'ok' : r.success === 0 ? 'failed' : 'running',
    error: r.error ? preview(r.error, 2, 200) : null, href: `/tasks/${r.task_id}/runs/${r.id}`,
  };
}

function huntRun(r: HuntRun): RecurringRun {
  return {
    id: r.id, at: r.startedAt, finishedAt: r.finishedAt,
    status: r.status === 'done' ? 'ok' : r.status,
    error: r.error ? preview(r.error, 2, 200) : null, href: `hunt-run:${r.id}`,
  };
}

const ils = (n: number) => `₪${Math.round(n).toLocaleString('en-US')}`;

/** Best so far: the lowest complete price (price trackers) or the newest match (listings). */
export function huntBest(h: Hunt): { best: string | null; bestUrl: string | null; detail: string | null } {
  if (h.kind === 'price') {
    const p = db.prepare(`SELECT total, currency, airline, route, depart_date, return_date, url, seen_at FROM hunt_prices
      WHERE hunt_id = ? AND complete = 1 ORDER BY total, seen_at DESC LIMIT 1`).get(h.id) as
      { total: number; currency: string; airline: string | null; route: string | null; depart_date: string | null; return_date: string | null; url: string | null; seen_at: number } | undefined;
    if (!p) return { best: null, bestUrl: null, detail: 'no complete price yet' };
    const latest = db.prepare(`SELECT MIN(total) AS t FROM hunt_prices WHERE hunt_id = ? AND complete = 1
      AND run_id = (SELECT MAX(run_id) FROM hunt_prices WHERE hunt_id = ? AND complete = 1)`).get(h.id, h.id) as { t: number | null };
    const money = p.currency === 'ILS' ? ils(p.total) : `${Math.round(p.total)} ${p.currency}`;
    const what = [p.airline, p.route, p.depart_date && `${p.depart_date}${p.return_date ? ` → ${p.return_date}` : ''}`].filter(Boolean).join(' · ');
    const last = latest.t !== null && latest.t !== p.total ? `latest ${p.currency === 'ILS' ? ils(latest.t) : Math.round(latest.t)}` : null;
    return { best: `${money} lowest`, bestUrl: p.url, detail: [what, last].filter(Boolean).join(' — ') || null };
  }
  const counts = db.prepare(`SELECT SUM(verdict = 'match') AS m, SUM(verdict = 'maybe') AS y, COUNT(*) AS n FROM hunt_listings WHERE hunt_id = ?`).get(h.id) as { m: number | null; y: number | null; n: number };
  const match = db.prepare(`SELECT title, price, location, url FROM hunt_listings WHERE hunt_id = ? AND verdict IN ('match','maybe')
    ORDER BY verdict = 'match' DESC, last_run_id DESC, id DESC LIMIT 1`).get(h.id) as { title: string | null; price: string | null; location: string | null; url: string } | undefined;
  const tally = `${counts.m ?? 0} match · ${counts.y ?? 0} maybe · ${counts.n} seen`;
  if (!match) return { best: counts.n ? 'no match yet' : null, bestUrl: null, detail: counts.n ? tally : 'nothing seen yet' };
  return { best: [match.title, match.price].filter(Boolean).join(' — ') || match.url, bestUrl: match.url, detail: [match.location, tally].filter(Boolean).join(' · ') };
}

function harelLastRun(): RecurringRun | null {
  const at = loadSnapshots().map((s) => Date.parse(s.fetchedAt)).filter(Number.isFinite).sort((a, b) => b - a)[0];
  return at ? { id: 0, at, finishedAt: at, status: 'ok', error: null, href: null } : null;
}

const huntCronId = (j: CronJob) => Number(j.endpoint?.match(/^\/hunts\/(\d+)\/run$/)?.[1]) || null;

export function recurringRows(now: number): RecurringRow[] {
  const jobs = getCronJobs();
  const hunts = listHunts();
  const huntJobIds = new Set<number>([
    ...hunts.map((h) => h.cronJobId).filter((x): x is number => !!x),
    ...jobs.filter((j) => huntCronId(j)).map((j) => j.id),
  ]);
  const runs = lastTaskRuns();
  const rows: RecurringRow[] = [];
  for (const j of jobs) {
    if (!j.schedule?.trim() || huntJobIds.has(j.id)) continue; // placeholders (chat, imports, fridge) and hunts
    const harel = !j.prompt && j.endpoint === '/harel/report';
    const r = runs.get(j.id);
    rows.push({
      kind: harel ? 'report' : 'task', key: `task:${j.id}`, id: j.id, name: j.name, schedule: j.schedule,
      scheduleText: describeSchedule(j.schedule), enabled: j.enabled, nextRunAt: j.enabled ? nextRun(j.schedule, now) : null,
      lastRun: r ? taskRun(r) : harel ? harelLastRun() : null,
    });
  }
  for (const h of hunts) {
    const job = (h.cronJobId ? jobs.find((j) => j.id === h.cronJobId) : undefined) ?? jobs.find((j) => huntCronId(j) === h.id);
    const enabled = h.status === 'active' && !!job?.enabled;
    const last = listHuntRuns(h.id, 1)[0];
    const runCount = (db.prepare('SELECT COUNT(*) AS n FROM hunt_runs WHERE hunt_id = ?').get(h.id) as { n: number }).n;
    rows.push({
      kind: 'hunt', key: `hunt:${h.id}`, id: h.id, name: h.name, schedule: job?.schedule ?? null,
      scheduleText: describeSchedule(job?.schedule), enabled, nextRunAt: enabled ? nextRun(job?.schedule, now) : null,
      lastRun: last ? huntRun(last) : null,
      hunt: { slug: h.slug, status: h.status, huntKind: h.kind, ...huntBest(h), endsAt: h.endsAt, runs: runCount },
    });
  }
  // Enabled first, then by the next run; disabled ones by name.
  return rows.sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name));
}

// --- browser tasks --------------------------------------------------------------------------

export function browserTaskCard(t: RunnerTask): BoardBrowserTask {
  const first = t.prompt.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
  return { id: t.id, status: t.status, title: first.length > 120 ? `${first.slice(0, 119)}…` : first, silent: !!t.silent, createdAt: t.createdAt, updatedAt: t.updatedAt };
}

// --- all together ---------------------------------------------------------------------------

export interface BoardDeps {
  now?: number;
  devSessions?: typeof listDevSessions;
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
  const recurring = recurringRows(now);
  return {
    now,
    sessions: dev.status === 'fulfilled'
      ? { available: true, error: null, items: sessionCards(dev.value.sessions, dev.value.otherSessions ?? [], now) }
      : { available: false, error: errText(dev.reason), items: [] },
    recurring,
    browser: tasks.status === 'fulfilled'
      ? { available: true, error: null, tasks: tasks.value.map(browserTaskCard) }
      : { available: false, error: errText(tasks.reason), tasks: [] },
    usage: dev.status === 'fulfilled' ? usageState(dev.value.sessions, now) : null,
  };
}
