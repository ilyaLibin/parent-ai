import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';

// Durable state of the browser runner: tasks, the event outbox the bot polls (an event
// stays until the bot acks it, so restarts lose nothing), and viewer link tokens.

export type TaskStatus = 'queued' | 'running' | 'waiting_user' | 'waiting_login' | 'done' | 'failed' | 'cancelled';

export interface Task {
  id: number;
  chatId: string;
  prompt: string;
  status: TaskStatus;
  sessionId: string | null;
  question: string | null;
  questionMessageId: number | null;
  /** Text to resume the Claude session with when this queued task runs again. */
  pendingInput: string | null;
  result: string | null;
  /**
   * Silent tasks (e.g. the api's scheduled searches) post no started/result/failed/expired
   * events: their owner polls GET /tasks/:id and reports itself. Questions, login requests
   * and notes still reach the user.
   */
  silent: boolean;
  /** Per-task limits; null = the defaults (MAX_TURNS, RUN_TIMEOUT_MS). */
  maxTurns: number | null;
  timeoutMin: number | null;
  /** Runs in a fresh browser context (no cookies/history of the shared profile), disposed at the end. */
  isolated: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TaskOptions {
  silent?: boolean;
  maxTurns?: number;
  timeoutMin?: number;
  isolated?: boolean;
}

export type EventType = 'started' | 'notify' | 'question' | 'need_login' | 'result' | 'failed' | 'expired';

export interface RunnerEvent {
  seq: number;
  taskId: number;
  chatId: string;
  type: EventType;
  text: string;
  site?: string;
}

export const ACTIVE: TaskStatus[] = ['queued', 'running', 'waiting_user', 'waiting_login'];
const WAITING: TaskStatus[] = ['waiting_user', 'waiting_login'];

type Patch = Partial<Pick<Task, 'sessionId' | 'question' | 'result' | 'pendingInput'>>;

interface TaskRow {
  id: number; chat_id: string; prompt: string; status: TaskStatus; session_id: string | null;
  question: string | null; question_message_id: number | null; pending_input: string | null;
  result: string | null; silent: number | null; max_turns: number | null; timeout_min: number | null;
  isolated: number | null; created_at: number; updated_at: number;
}

function toTask(r: TaskRow): Task {
  return {
    id: r.id, chatId: r.chat_id, prompt: r.prompt, status: r.status, sessionId: r.session_id,
    question: r.question, questionMessageId: r.question_message_id, pendingInput: r.pending_input,
    result: r.result, silent: !!r.silent, maxTurns: r.max_turns ?? null, timeoutMin: r.timeout_min ?? null, isolated: !!r.isolated,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export class Store {
  private db: DatabaseSync;
  private now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
        session_id TEXT, question TEXT, question_message_id INTEGER, pending_input TEXT,
        result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL, chat_id TEXT NOT NULL, type TEXT NOT NULL,
        text TEXT NOT NULL, site TEXT, acked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS viewer_tokens (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_messages (message_id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_tabs (target_id TEXT PRIMARY KEY, task_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS runner_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const cols = new Set((this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('silent')) this.db.exec('ALTER TABLE tasks ADD COLUMN silent INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('max_turns')) this.db.exec('ALTER TABLE tasks ADD COLUMN max_turns INTEGER');
    if (!cols.has('timeout_min')) this.db.exec('ALTER TABLE tasks ADD COLUMN timeout_min INTEGER');
    if (!cols.has('isolated')) this.db.exec('ALTER TABLE tasks ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0');
  }

  createTask(chatId: string, prompt: string, opts: TaskOptions = {}): Task {
    const t = this.now();
    const r = this.db
      .prepare('INSERT INTO tasks (chat_id, prompt, status, silent, max_turns, timeout_min, isolated, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(chatId, prompt, 'queued', opts.silent ? 1 : 0, opts.maxTurns ?? null, opts.timeoutMin ?? null, opts.isolated ? 1 : 0, t, t);
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return r ? toTask(r) : null;
  }

  list(filter: { active?: boolean } = {}): Task[] {
    const rows = filter.active
      ? this.db.prepare(`SELECT * FROM tasks WHERE status IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY id`).all(...ACTIVE)
      : this.db.prepare('SELECT * FROM tasks ORDER BY id').all();
    return (rows as unknown as TaskRow[]).map(toTask);
  }

  nextQueued(): Task | null {
    const r = this.db.prepare("SELECT * FROM tasks WHERE status = 'queued' ORDER BY id LIMIT 1").get() as TaskRow | undefined;
    return r ? toTask(r) : null;
  }

  running(): Task | null {
    const r = this.db.prepare("SELECT * FROM tasks WHERE status = 'running' LIMIT 1").get() as TaskRow | undefined;
    return r ? toTask(r) : null;
  }

  setStatus(id: number, status: TaskStatus, patch: Patch = {}): Task {
    const cols: Record<keyof Patch, string> = {
      sessionId: 'session_id', question: 'question', result: 'result', pendingInput: 'pending_input',
    };
    const sets = ['status = ?', 'updated_at = ?'];
    const vals: (string | number | null)[] = [status, this.now()];
    for (const [k, col] of Object.entries(cols) as [keyof Patch, string][]) {
      if (k in patch) {
        sets.push(`${col} = ?`);
        vals.push(patch[k] ?? null);
      }
    }
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    const t = this.get(id);
    if (!t) throw new Error(`task ${id} not found`);
    return t;
  }

  setQuestionMessage(id: number, messageId: number): void {
    this.db.prepare('UPDATE tasks SET question_message_id = ? WHERE id = ?').run(messageId, id);
  }

  /** A Telegram message the bot sent for this task (question, result, …): a reply to it goes to the task. */
  addTaskMessage(taskId: number, messageId: number): void {
    this.db.prepare('INSERT OR REPLACE INTO task_messages (message_id, task_id) VALUES (?, ?)').run(messageId, taskId);
  }

  byMessage(messageId: number): Task | null {
    const r = this.db.prepare('SELECT task_id FROM task_messages WHERE message_id = ?').get(messageId) as { task_id: number } | undefined;
    return r ? this.get(r.task_id) : this.byQuestionMessage(messageId);
  }

  /** Tasks changed since `sinceMs`, newest first (silent ones report elsewhere, so they're left out). */
  recent(sinceMs: number, limit: number): Task[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE updated_at >= ? AND silent = 0 ORDER BY updated_at DESC, id DESC LIMIT ?').all(sinceMs, limit);
    return (rows as unknown as TaskRow[]).map(toTask);
  }

  byQuestionMessage(messageId: number): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE question_message_id = ?').get(messageId) as TaskRow | undefined;
    return r ? toTask(r) : null;
  }

  /** Started/result/failed/expired: not for silent tasks, whose owner polls their status. */
  addOutcomeEvent(t: Task, e: Omit<RunnerEvent, 'seq' | 'taskId' | 'chatId'>): void {
    if (!t.silent) this.addEvent({ taskId: t.id, chatId: t.chatId, ...e });
  }

  addEvent(e: Omit<RunnerEvent, 'seq'>): RunnerEvent {
    const r = this.db
      .prepare('INSERT INTO events (task_id, chat_id, type, text, site) VALUES (?, ?, ?, ?, ?)')
      .run(e.taskId, e.chatId, e.type, e.text, e.site ?? null);
    return { ...e, seq: Number(r.lastInsertRowid) };
  }

  events(after: number): RunnerEvent[] {
    const rows = this.db
      .prepare('SELECT seq, task_id, chat_id, type, text, site FROM events WHERE acked = 0 AND seq > ? ORDER BY seq')
      .all(after) as { seq: number; task_id: number; chat_id: string; type: EventType; text: string; site: string | null }[];
    return rows.map((r) => ({
      seq: r.seq, taskId: r.task_id, chatId: r.chat_id, type: r.type, text: r.text, ...(r.site ? { site: r.site } : {}),
    }));
  }

  ack(upTo: number): void {
    this.db.prepare('UPDATE events SET acked = 1 WHERE seq <= ?').run(upTo);
  }

  /** On startup: a task left `running` lost its claude process. */
  failOrphans(): Task[] {
    const orphans = this.list().filter((t) => t.status === 'running');
    for (const t of orphans) {
      this.setStatus(t.id, 'failed', { result: 'runner restarted' });
      this.addOutcomeEvent(t, { type: 'failed', text: 'runner restarted' });
    }
    return orphans.map((t) => this.get(t.id)!);
  }

  expireWaiting(maxAgeMs: number): Task[] {
    const cutoff = this.now() - maxAgeMs;
    const stale = this.list().filter((t) => WAITING.includes(t.status) && t.updatedAt <= cutoff);
    for (const t of stale) {
      this.setStatus(t.id, 'failed', { result: 'expired' });
      this.addOutcomeEvent(t, { type: 'expired', text: 'expired' });
    }
    return stale.map((t) => this.get(t.id)!);
  }

  /** Chrome tabs a task's runs opened (CDP target ids); closed by the tab janitor later. */
  addTaskTabs(taskId: number, targetIds: string[]): void {
    const st = this.db.prepare('INSERT OR IGNORE INTO task_tabs (target_id, task_id, created_at) VALUES (?, ?, ?)');
    for (const id of targetIds) st.run(id, taskId, this.now());
  }

  taskTabs(): { targetId: string; taskId: number }[] {
    return (this.db.prepare('SELECT target_id, task_id FROM task_tabs ORDER BY created_at').all() as { target_id: string; task_id: number }[])
      .map((r) => ({ targetId: r.target_id, taskId: r.task_id }));
  }

  forgetTabs(targetIds: string[]): void {
    const st = this.db.prepare('DELETE FROM task_tabs WHERE target_id = ?');
    for (const id of targetIds) st.run(id);
  }

  getMeta(key: string): string | null {
    return (this.db.prepare('SELECT value FROM runner_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO runner_meta (key, value) VALUES (?, ?)').run(key, value);
  }

  issueViewerToken(ttlMs: number): string {
    const token = randomBytes(24).toString('base64url');
    this.db.prepare('DELETE FROM viewer_tokens WHERE expires_at < ?').run(this.now());
    this.db.prepare('INSERT INTO viewer_tokens (token, expires_at) VALUES (?, ?)').run(token, this.now() + ttlMs);
    return token;
  }

  checkViewerToken(token: string): boolean {
    const r = this.db.prepare('SELECT expires_at FROM viewer_tokens WHERE token = ?').get(token) as { expires_at: number } | undefined;
    return !!r && r.expires_at >= this.now();
  }
}
