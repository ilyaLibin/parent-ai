import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Dev sessions: Claude Code working on the parent-ai repo (each with its own DB), started and
// followed from the MCP server — e.g. from claude.ai on the phone while driving.
// Each session gets its own git worktree on a new branch off origin/main, runs `claude -p`
// with stream-json output (so we see what it's doing while it works) in permission mode
// "auto" (the classifier blocks risky actions; nothing can stop to ask), and is continued
// with --resume. A turn that ends is "idle": it replied and waits for the owner.

export type DevStatus = 'queued' | 'running' | 'idle' | 'failed' | 'stopped';

export interface Activity {
  at: number;
  kind: 'tool' | 'text' | 'result' | 'error' | 'user';
  text: string;
}

export interface DevSession {
  id: number;
  sessionId: string;
  title: string;
  prompt: string;
  status: DevStatus;
  branch: string | null;
  worktree: string | null;
  pendingInput: string | null;
  lastText: string | null;
  error: string | null;
  lastActivityAt: number;
  turns: number;
  costUsd: number;
  activity: Activity[];
  createdAt: number;
  updatedAt: number;
  /** Runs only in the night window (00:00–04:30 Israel time), to keep the day's usage window fresh. */
  night: boolean;
  /** Queued but not before this time (epoch ms): the usage limit's reset. */
  notBefore: number | null;
  /** Usage-limit hits in a row (reset when a turn ends normally). */
  limitHits: number;
  lastLimitAt: number | null;
}

export type DevWhen = 'now' | 'night';

export const DEV_TURN_TIMEOUT_MS = 60 * 60_000;
export const DEV_MAX_TURNS = 300;
/** Default for how many sessions run at once (runner.env DEV_PARALLEL overrides). */
export const DEV_PARALLEL = 4;
export const STUCK_AFTER_MS = 10 * 60_000;
const ACTIVITY_KEEP = 40;

// --- Night window (Israel time) ---------------------------------------------------------------
export const NIGHT_TZ = 'Asia/Jerusalem';
/** Night sessions start only in [00:00, 04:30) Israel time; one already running finishes its turn. */
export const NIGHT_START_MIN = 0;
export const NIGHT_END_MIN = 4 * 60 + 30;
/** After this many usage-limit hits in a row the session fails instead of waiting again. */
export const LIMIT_MAX_RESUMES = 8;
/** Start a little after the announced reset. */
export const LIMIT_MARGIN_MS = 2 * 60_000;
/** A limit message whose reset time can't be read: try again after this. */
export const LIMIT_FALLBACK_MS = 60 * 60_000;
export const LIMIT_RESUME_PROMPT =
  'Your previous turn stopped because the usage limit was hit; it has reset now. Continue the task where you left off ' +
  '(check git status and what you already did first), then end with the usual short report.';

interface Zoned { y: number; mo: number; d: number; h: number; mi: number; wd: number }
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Wall-clock parts of an instant in a time zone. */
export function zoned(t: number, tz = NIGHT_TZ): Zoned {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date(t));
  const g = (k: string) => parts.find((p) => p.type === k)?.value ?? '';
  return { y: +g('year'), mo: +g('month'), d: +g('day'), h: +g('hour') % 24, mi: +g('minute'), wd: WEEKDAYS.indexOf(g('weekday').slice(0, 3).toLowerCase()) };
}

/** The instant of a wall-clock time in a time zone (day/month overflow is fine). */
export function fromZoned(y: number, mo: number, d: number, h: number, mi: number, tz = NIGHT_TZ): number {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const z = zoned(t, tz);
    const diff = want - Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi);
    if (!diff) break;
    t += diff;
  }
  return t;
}

export function inNightWindow(t: number): boolean {
  const z = zoned(t);
  const m = z.h * 60 + z.mi;
  return m >= NIGHT_START_MIN && m < NIGHT_END_MIN;
}

/** When a night session queued at `t` may start: `t` inside the window, else the next 00:00 Israel time. */
export function nextNightStart(t: number): number {
  if (inNightWindow(t)) return t;
  const z = zoned(t);
  return fromZoned(z.y, z.mo, z.d + 1, 0, 0);
}

const validTz = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/**
 * Claude Code's usage-limit error ("You've hit your 5-hour limit · resets 3pm (Asia/Jerusalem)",
 * "Claude AI usage limit reached|1734567890", "weekly limit · resets Mon 9am", "resets Dec 18, 3:30pm")
 * → when to resume (reset + margin). null = not a usage-limit message.
 */
export function parseUsageLimit(text: string, now: number): number | null {
  if (!/(?:you'?ve|you have) hit your [^\n]{0,40}limit|usage limit reached|(?:5-hour|weekly|session|opus|usage) limit (?:reached|hit)/i.test(text)) return null;
  const epoch = text.match(/limit reached\|(\d{10,13})/i);
  if (epoch) {
    const n = Number(epoch[1]);
    return Math.max(now, n < 1e12 ? n * 1000 : n) + LIMIT_MARGIN_MS;
  }
  const m = text.match(/resets?\s+(?:at\s+)?([^\n(]*?)\s*(?:\(([^)]+)\))?\s*(?:$|\n|[.·])/im);
  const when = m?.[1]?.trim().toLowerCase() ?? '';
  const tm = when.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/);
  if (!tm) return now + LIMIT_FALLBACK_MS;
  const tz = m?.[2] && validTz(m[2].trim()) ? m[2].trim() : NIGHT_TZ;
  let h = Number(tm[1]);
  const mi = Number(tm[2] ?? 0);
  if (tm[3] === 'pm' && h < 12) h += 12;
  if (tm[3] === 'am' && h === 12) h = 0;
  if (h > 23 || mi > 59) return now + LIMIT_FALLBACK_MS;
  const z = zoned(now, tz);
  const rest = when.slice(0, tm.index).replace(/\bat\b|,/g, ' ').trim();
  const md = rest.match(/([a-z]{3})[a-z]*\.?\s+(\d{1,2})/);
  const wdName = rest.match(/\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*/);
  let at: number;
  if (md && MONTHS.includes(md[1])) {
    const mo = MONTHS.indexOf(md[1]) + 1;
    at = fromZoned(z.y, mo, Number(md[2]), h, mi, tz);
    if (at < now - 86_400_000) at = fromZoned(z.y + 1, mo, Number(md[2]), h, mi, tz);
  } else if (wdName && z.wd >= 0) {
    const add = (WEEKDAYS.indexOf(wdName[1]) - z.wd + 7) % 7;
    at = fromZoned(z.y, z.mo, z.d + add, h, mi, tz);
    if (at <= now) at = fromZoned(z.y, z.mo, z.d + add + 7, h, mi, tz);
  } else {
    at = fromZoned(z.y, z.mo, z.d, h, mi, tz);
    if (at <= now) at = fromZoned(z.y, z.mo, z.d + 1, h, mi, tz);
  }
  return at + LIMIT_MARGIN_MS;
}

export interface DevConfig {
  repo: string;
  dataDir: string | null;
  oauthToken: string;
  /** How many sessions run at once; the rest queue. Default DEV_PARALLEL. */
  parallel?: number;
  /** Clock (tests). */
  now?: () => number;
}

/** DEV_PARALLEL from runner.env: a whole number 1–16, otherwise the default. */
export function parseParallel(v: string | undefined): number {
  const n = Number(v);
  return v && Number.isInteger(n) && n >= 1 && n <= 16 ? n : DEV_PARALLEL;
}

export function devSystemPrompt(cfg: DevConfig, branch: string): string {
  return [
    'You are running unattended on the owner\'s Mac mini, started remotely (the owner is probably driving',
    'and reads your replies later, on the phone). You cannot ask questions mid-task — nothing can answer',
    'until your turn ends. If you need a decision, finish what you can and end your turn with the question.',
    `You work in your own git worktree (.claude/worktrees/${branch.replace('/', '-')}) on the branch ${branch}, branched from origin/main.`,
    'Other sessions may run at the same time in their own worktrees. Shared and LIVE: the agent Chrome',
    '(reached only through the runner CDP proxy) and the Docker services (api :3033, dashboard :3000, mcp :3034, runner :3060).',
    'Never start a dev server on those fixed ports; use a random free port (scripts/sandbox-api.sh picks one).',
    'Commit your work on this branch with clear messages and push the branch (git push -u origin HEAD).',
    'Never push to main, merge, force-push, or deploy (deploy.sh, docker compose, launchctl) unless the',
    'owner explicitly asked for it in this session.',
    `This session has its OWN database: DB_PATH is set to ${sessionDbFile(worktreeDir(cfg, branch))}. ` +
      'Default: a fresh DB with the schema only (created on first use, or now with scripts/sandbox-db.sh). ' +
      'When the work needs data, opt in to a seed: scripts/sandbox-db.sh --seed <file.sql|.ts> (example: scripts/seeds/example.sql) ' +
      'or a scrubbed copy of the live DB: scripts/sandbox-db.sh --snapshot (online backup made inside the api container). ' +
      'Run your own api on it with scripts/sandbox-api.sh (random port, never 3033). See CLAUDE.md, "Dev sessions".',
    cfg.dataDir
      ? `The live production data is in ${cfg.dataDir} (messages.db, WAL mode; the running services use it). ` +
        'Use the live DB only when the task explicitly says so. Then never open it with sqlite3 (or any SQLite client) ' +
        'from the host — WAL over the Docker VM file share has already lost an api write; open it inside the api container ' +
        '(docker exec parent-ai-api-1 node, require(\'/app/packages/shared/node_modules/better-sqlite3\')), and back up ' +
        'the rows you change first (save them to a file in your worktree).'
      : 'The live database is not available in this session.',
    'Your final message is what the owner reads: short, plain text, lead with the outcome — what you did,',
    'the branch and commits, test results, and anything waiting for their decision. Reply in the language',
    'of the task.',
  ].join('\n');
}

/** Where a session's worktree lives (the runner creates it in prepareWorktree). */
export function worktreeDir(cfg: Pick<DevConfig, 'repo'>, branch: string): string {
  return join(cfg.repo, '.claude', 'worktrees', branch.replace('/', '-'));
}

/** The session's own DB (gitignored .sandbox/ in its worktree), passed to claude as DB_PATH. */
export function sessionDbFile(worktree: string): string {
  return join(worktree, '.sandbox', 'messages.db');
}

export function devArgs(opts: { prompt: string; sessionId: string; resume: boolean; systemPrompt: string; dataDir: string | null }): string[] {
  return [
    '-p', opts.prompt,
    '--output-format', 'stream-json', '--verbose',
    '--max-turns', String(DEV_MAX_TURNS),
    '--permission-mode', 'auto',
    ...(opts.dataDir ? ['--add-dir', opts.dataDir] : []),
    ...(opts.resume ? ['--resume', opts.sessionId] : ['--session-id', opts.sessionId, '--append-system-prompt', opts.systemPrompt]),
  ];
}

/** One stream-json line → activity entries + what to record. */
export function readStreamLine(line: string): { activity: Activity[]; result?: { text: string; isError: boolean; turns?: number; cost?: number } } {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line);
  } catch {
    return { activity: [] };
  }
  const now = Date.now();
  const out: Activity[] = [];
  if (o.type === 'assistant') {
    const content = ((o.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
    for (const c of content) {
      if (c.type === 'tool_use') out.push({ at: now, kind: 'tool', text: describeTool(String(c.name), c.input) });
      else if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push({ at: now, kind: 'text', text: clip(c.text, 300) });
    }
    return { activity: out };
  }
  if (o.type === 'user') return { activity: [{ at: now, kind: 'user', text: 'tool result' }] };
  if (o.type === 'result') {
    const text = typeof o.result === 'string' ? o.result.trim() : '';
    const isError = o.is_error === true || (typeof o.subtype === 'string' && o.subtype !== 'success');
    return {
      activity: [{ at: now, kind: isError ? 'error' : 'result', text: clip(text || String(o.subtype ?? ''), 300) }],
      result: { text: text || String(o.subtype ?? ''), isError, turns: num(o.num_turns), cost: num(o.total_cost_usd) },
    };
  }
  return { activity: [] };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export function describeTool(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const arg = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? '';
  return clip(`${name}${arg ? `: ${String(arg)}` : ''}`, 200);
}

interface Row {
  id: number; session_id: string; title: string; prompt: string; status: DevStatus; branch: string | null;
  worktree: string | null; pending_input: string | null; last_text: string | null; error: string | null;
  last_activity_at: number; turns: number; cost_usd: number; activity_json: string; created_at: number; updated_at: number;
  night: number; not_before: number | null; limit_hits: number; last_limit_at: number | null;
}

const toSession = (r: Row): DevSession => ({
  id: r.id, sessionId: r.session_id, title: r.title, prompt: r.prompt, status: r.status, branch: r.branch,
  worktree: r.worktree, pendingInput: r.pending_input, lastText: r.last_text, error: r.error,
  lastActivityAt: r.last_activity_at, turns: r.turns, costUsd: r.cost_usd, activity: JSON.parse(r.activity_json),
  createdAt: r.created_at, updatedAt: r.updated_at,
  night: !!r.night, notBefore: r.not_before ?? null, limitHits: r.limit_hits ?? 0, lastLimitAt: r.last_limit_at ?? null,
});

export type LineSpawner = (
  args: string[], env: Record<string, string>, cwd: string, timeoutMs: number, onLine: (line: string) => void,
) => { done: Promise<{ code: number | null; stderr: string; timedOut: boolean }>; kill: () => void };

export type Git = (args: string[], cwd: string) => string;

export const realGit: Git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 });

/** Session numbers merged into main, from the merge commits' subjects ("Merge mcp/session-13: …"). */
export function mergedSessionNumbers(log: string): Set<number> {
  const out = new Set<number>();
  for (const m of log.matchAll(/\bMerge (?:(?:remote-tracking )?branch '?)?(?:origin\/)?mcp\/session-(\d+)\b/gi)) out.add(Number(m[1]));
  return out;
}

const MERGED_CACHE_MS = 60_000;

export class DevSessions {
  private merged: { at: number; ids: Set<number> } | null = null;
  private branches: { at: number; names: Set<string> | null } | null = null;
  private db: DatabaseSync;
  private cfg: DevConfig;
  private spawner: LineSpawner;
  private git: Git;
  private kills = new Map<number, () => void>();

  constructor(dbPath: string, cfg: DevConfig, spawner: LineSpawner, git: Git = realGit) {
    this.cfg = cfg;
    this.spawner = spawner;
    this.git = git;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS dev_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, prompt TEXT NOT NULL,
        status TEXT NOT NULL, branch TEXT, worktree TEXT, pending_input TEXT, last_text TEXT, error TEXT,
        last_activity_at INTEGER NOT NULL, turns INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
        activity_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    const cols = new Set((this.db.prepare('PRAGMA table_info(dev_sessions)').all() as { name: string }[]).map((c) => c.name));
    for (const [c, def] of [['night', 'INTEGER NOT NULL DEFAULT 0'], ['not_before', 'INTEGER'], ['limit_hits', 'INTEGER NOT NULL DEFAULT 0'], ['last_limit_at', 'INTEGER']]) {
      if (!cols.has(c)) this.db.exec(`ALTER TABLE dev_sessions ADD COLUMN ${c} ${def}`);
    }
    // A restart kills running claude processes: they can be continued with a message.
    this.db.prepare("UPDATE dev_sessions SET status = 'failed', error = 'interrupted by a runner restart — send a message to continue', updated_at = ? WHERE status = 'running'")
      .run(Date.now());
  }

  enabled(): boolean {
    return existsSync(join(this.cfg.repo, '.git'));
  }

  get(id: number): DevSession | null {
    const r = this.db.prepare('SELECT * FROM dev_sessions WHERE id = ?').get(id) as Row | undefined;
    return r ? toSession(r) : null;
  }

  bySessionId(sessionId: string): DevSession | null {
    const r = this.db.prepare('SELECT * FROM dev_sessions WHERE session_id = ?').get(sessionId) as Row | undefined;
    return r ? toSession(r) : null;
  }

  list(sinceMs: number): DevSession[] {
    return (this.db.prepare("SELECT * FROM dev_sessions WHERE updated_at >= ? OR status IN ('queued','running') ORDER BY id DESC")
      .all(sinceMs) as unknown as Row[]).map(toSession);
  }

  /**
   * Was this session's branch merged into main? Read from origin/main's merge commits in the repo
   * (cached a minute; a git error = nothing merged). The dashboard's task board puts these in "Done".
   */
  isMerged(s: Pick<DevSession, 'branch'>): boolean {
    const n = s.branch?.match(/^mcp\/session-(\d+)$/)?.[1];
    if (!n) return false;
    const now = this.now();
    if (!this.merged || now - this.merged.at > MERGED_CACHE_MS) {
      let ids = new Set<number>();
      try {
        ids = mergedSessionNumbers(this.git(['log', 'origin/main', '--merges', '--format=%s', '-n', '1000'], this.cfg.repo));
      } catch {
        /* no repo / no origin/main: nothing counts as merged */
      }
      this.merged = { at: now, ids };
    }
    return this.merged.ids.has(Number(n));
  }

  /**
   * Was this session's work deleted (cleaned up by hand or by another session)? Its worktree folder is gone
   * and its branch exists neither locally nor as origin/<branch>. Branch list cached a minute; a git
   * error = not gone (never hide a session on a guess). The task board puts these in "Done".
   */
  workGone(s: Pick<DevSession, 'branch' | 'worktree'>): boolean {
    if (!s.branch || !s.worktree || existsSync(s.worktree)) return false;
    const now = this.now();
    if (!this.branches || now - this.branches.at > MERGED_CACHE_MS) {
      let names: Set<string> | null = null;
      try {
        names = new Set(this.git(['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/origin/'], this.cfg.repo)
          .split('\n').map((l) => l.trim()).filter(Boolean));
      } catch {
        /* unknown: keep the session as it is */
      }
      this.branches = { at: now, names };
    }
    const names = this.branches.names;
    if (!names) return false;
    return !names.has(`refs/heads/${s.branch}`) && !names.has(`refs/remotes/origin/${s.branch}`);
  }

  private now(): number {
    return this.cfg.now ? this.cfg.now() : Date.now();
  }

  start(prompt: string, title?: string, when: DevWhen = 'now'): DevSession {
    if (!this.enabled()) throw new Error(`no git repo at ${this.cfg.repo} (set DEV_REPO in runner.env)`);
    const now = this.now();
    const r = this.db.prepare(`INSERT INTO dev_sessions (session_id, title, prompt, status, last_activity_at, created_at, updated_at, night)
      VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`).run(randomUUID(), (title?.trim() || clip(prompt, 60)).slice(0, 80), prompt, now, now, now, when === 'night' ? 1 : 0);
    const id = Number(r.lastInsertRowid);
    this.kick();
    return this.get(id)!;
  }

  /** Continue a session. `when` changes its mode (default: keeps it — a night session stays night). */
  message(id: number, text: string, when?: DevWhen): DevSession {
    const s = this.get(id);
    if (!s) throw Object.assign(new Error('no such session'), { status: 404 });
    if (s.status === 'running' || s.status === 'queued') throw Object.assign(new Error('the session is still working'), { status: 409 });
    if (!s.worktree) throw Object.assign(new Error('the session never started'), { status: 409 });
    this.patch(id, { status: 'queued', pending_input: text, error: null, not_before: null, limit_hits: 0, ...(when ? { night: when === 'night' ? 1 : 0 } : {}) });
    this.addActivity(id, { at: this.now(), kind: 'user', text: `owner: ${clip(text, 200)}` });
    this.kick();
    return this.get(id)!;
  }

  stop(id: number): DevSession {
    const s = this.get(id);
    if (!s) throw Object.assign(new Error('no such session'), { status: 404 });
    if (s.status === 'queued' || s.status === 'running') {
      this.patch(id, { status: 'stopped' });
      this.kills.get(id)?.();
    }
    return this.get(id)!;
  }

  private patch(id: number, cols: Partial<Record<keyof Row, string | number | null>>): void {
    const keys = Object.keys(cols);
    this.db.prepare(`UPDATE dev_sessions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...(keys.map((k) => cols[k as keyof Row] ?? null)), this.now(), id);
  }

  private addActivity(id: number, a: Activity): void {
    const s = this.get(id);
    if (!s) return;
    const activity = [...s.activity, a].slice(-ACTIVITY_KEEP);
    this.db.prepare('UPDATE dev_sessions SET activity_json = ?, last_activity_at = ? WHERE id = ?').run(JSON.stringify(activity), a.at, id);
  }

  /**
   * Start queued sessions while fewer than `parallel` run. Skips sessions waiting for a usage-limit
   * reset (not_before) and night sessions outside 00:00–04:30 Israel time. Called on every change
   * and once a minute (index.ts), so waiting sessions start on their own.
   */
  kick(): void {
    const max = this.cfg.parallel ?? DEV_PARALLEL;
    for (;;) {
      const running = (this.db.prepare("SELECT COUNT(*) AS n FROM dev_sessions WHERE status = 'running'").get() as { n: number }).n;
      if (running >= max) return;
      const now = this.now();
      const next = this.db.prepare(`SELECT * FROM dev_sessions WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?)
        AND (night = 0 OR ? = 1) ORDER BY updated_at LIMIT 1`).get(now, inNightWindow(now) ? 1 : 0) as Row | undefined;
      if (!next) return;
      this.run(toSession(next));
    }
  }

  private prepareWorktree(s: DevSession): { branch: string; worktree: string } {
    if (s.worktree && existsSync(s.worktree) && s.branch) return { branch: s.branch, worktree: s.worktree };
    const branch = `mcp/session-${s.id}`;
    const worktree = worktreeDir(this.cfg, branch);
    // Sessions share the repo's .git and may fetch at the same moment (ref lock): one retry, then
    // go on from the origin/main we already have rather than fail the session.
    try {
      this.git(['fetch', 'origin', 'main'], this.cfg.repo);
    } catch {
      try {
        this.git(['fetch', 'origin', 'main'], this.cfg.repo);
      } catch (err) {
        console.error(`[dev] git fetch failed, using the local origin/main: ${clip(String((err as Error).message), 200)}`);
      }
    }
    this.git(['worktree', 'add', '-B', branch, worktree, 'origin/main'], this.cfg.repo);
    return { branch, worktree };
  }

  private run(s: DevSession): void {
    let wt: { branch: string; worktree: string };
    try {
      wt = this.prepareWorktree(s);
    } catch (err) {
      this.patch(s.id, { status: 'failed', error: `could not create the worktree: ${clip(String((err as Error).message), 300)}` });
      return;
    }
    const resume = !!s.worktree; // a session that ran before continues its Claude session
    const prompt = s.pendingInput ?? s.prompt;
    this.patch(s.id, { status: 'running', branch: wt.branch, worktree: wt.worktree, pending_input: null, error: null, not_before: null });
    this.addActivity(s.id, { at: this.now(), kind: 'user', text: resume ? 'continues' : s.night ? 'started (night)' : 'started' });
    const env: Record<string, string> = {
      CLAUDE_CODE_OAUTH_TOKEN: this.cfg.oauthToken,
      PATH: [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
      HOME: homedir(),
      LANG: 'en_US.UTF-8',
      // Its own DB: anything the session runs (api, tests, CLI) opens this, never the live one.
      DB_PATH: sessionDbFile(wt.worktree),
    };
    let result: { text: string; isError: boolean; turns?: number; cost?: number } | undefined;
    const texts: string[] = []; // the turn's last assistant texts: the limit message may come as one
    const proc = this.spawner(
      devArgs({ prompt, sessionId: s.sessionId, resume, systemPrompt: devSystemPrompt(this.cfg, wt.branch), dataDir: this.cfg.dataDir }),
      env, wt.worktree, DEV_TURN_TIMEOUT_MS,
      (line) => {
        const r = readStreamLine(line);
        for (const a of r.activity) {
          this.addActivity(s.id, a);
          if (a.kind === 'text' && texts.push(a.text) > 3) texts.shift();
        }
        if (r.result) result = r.result;
      },
    );
    this.kills.set(s.id, proc.kill);
    proc.done.then(({ code, stderr, timedOut }) => {
      this.kills.delete(s.id);
      const cur = this.get(s.id);
      if (!cur || cur.status === 'stopped') return;
      const turns = cur.turns + (result?.turns ?? 0);
      const cost = cur.costUsd + (result?.cost ?? 0);
      if (result && !result.isError && code === 0) {
        this.patch(s.id, { status: 'idle', last_text: result.text, turns, cost_usd: cost, limit_hits: 0 });
        return;
      }
      const now = this.now();
      const resumeAt = timedOut ? null : parseUsageLimit([result?.text ?? '', stderr, ...texts.filter((t) => t.length < 200)].join('\n'), now);
      if (resumeAt !== null && cur.limitHits < LIMIT_MAX_RESUMES) {
        // Usage limit: wait for the reset, then continue the same Claude session on its own.
        const at = new Date(resumeAt).toLocaleString('en-GB', { timeZone: NIGHT_TZ, weekday: 'short', hour: '2-digit', minute: '2-digit' });
        this.patch(s.id, {
          status: 'queued', not_before: resumeAt, pending_input: LIMIT_RESUME_PROMPT, turns, cost_usd: cost,
          limit_hits: cur.limitHits + 1, last_limit_at: now,
          error: `usage limit hit — resumes on its own at ${at} (Israel time)${cur.night ? ' if still night, otherwise the next night' : ''}`,
        });
        this.addActivity(s.id, { at: now, kind: 'error', text: `usage limit — resumes at ${at}` });
        console.log(`[dev] session ${s.id}: usage limit, resumes at ${new Date(resumeAt).toISOString()}`);
      } else {
        const why = timedOut ? `stopped after ${DEV_TURN_TIMEOUT_MS / 60_000} min` : result?.text || clip(stderr, 400) || `exit ${code}`;
        this.patch(s.id, { status: 'failed', error: why, turns, cost_usd: cost, ...(result?.text ? { last_text: result.text } : {}) });
      }
    }).finally(() => this.kick());
  }
}

/** After the child exits, how long to wait for its last stdout lines before the turn counts as over. */
export const EXIT_GRACE_MS = 3000;

/**
 * A spawner that reads stdout line by line. The turn ends when the child has exited and either its
 * output closed or EXIT_GRACE_MS passed: 'close' alone would wait for every background process the
 * turn left behind (they inherit stdout), which kept finished sessions "working" for many minutes.
 */
export function makeLineSpawner(command = 'claude', graceMs = EXIT_GRACE_MS): LineSpawner {
  return (args, env, cwd, timeoutMs, onLine) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (settled) return;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    const done = new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolve) => {
      const finish = (code: number | null, extra = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (buf.trim()) onLine(buf.trim());
        buf = '';
        // Background processes may still hold the pipes; let go of them.
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ code, stderr: stderr + extra, timedOut });
      };
      child.on('error', (err) => finish(1, `\n${err.message}`));
      child.on('exit', (code, signal) => {
        const c = code ?? (signal ? 128 + (signal === 'SIGKILL' ? 9 : 15) : null);
        setTimeout(() => finish(c), graceMs).unref();
        child.once('close', () => finish(c));
      });
    });
    return { done, kill };
  };
}

/** The real spawner (claude). */
export const lineSpawner: LineSpawner = makeLineSpawner();

/** For listings: a running session with no activity for a while. */
export function isStuck(s: DevSession, now = Date.now()): boolean {
  return s.status === 'running' && now - s.lastActivityAt > STUCK_AFTER_MS;
}
