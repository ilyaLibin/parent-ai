import { randomBytes, randomUUID } from 'node:crypto';
import type { Store, Task, TaskOptions } from './store.ts';
import type { RunOutcome } from './claude.ts';

// The queue: one claude process at a time. A task that asks the user something (or needs a
// login) goes waiting and frees the slot once its claude process has ended its turn; the
// user's answer queues it again as a resume of the same Claude session.

export interface RunInput {
  prompt: string;
  resume?: string;
  /** Fixed on the first run (stored at once), so a restart mid-task can still resume. */
  sessionId?: string;
  /** Per-run secret the helper commands must present. */
  secret: string;
  /** Turn limit for this run (the wrap-up run gets a small one). */
  maxTurns?: number;
  /** Time limit for this run (default RUN_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Run in a fresh browser context of its own, disposed afterwards (never the shared profile's). */
  isolated?: boolean;
}

export type Runner = (task: Task, input: RunInput) => Promise<RunOutcome>;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const LOGIN_DONE_NOTE = 'The user finished logging in.';
export const AUTH_FAILED = 'החיבור של Claude פג — צריך להריץ claude setup-token במק מיני';
/** Sent when a run hits its turn limit: one short resume to report what was found so far. */
export const WRAP_UP =
  'You ran out of steps for this task. Stop browsing now. In your final message, report what you found so far ' +
  '(with links and prices you saw) and what is still missing, in the language of the task.';
export const WRAP_UP_TURNS = 3;
export const OUT_OF_TURNS = 'נגמרו לסוכן הצעדים לפני שסיים, ולא הצליח לסכם מה מצא.';
const STOP_WORDS = new Set(['stop', 'עצור', 'בטל']);

export class Scheduler {
  private store: Store;
  private run: Runner;
  /** The task whose claude process is alive right now (status may already be waiting_*). */
  private current: { taskId: number; secret: string; wrapUp: boolean } | null = null;
  private kill: (() => void) | null = null;

  constructor(store: Store, run: Runner) {
    this.store = store;
    this.run = run;
  }

  /** The real spawner hands over a way to kill the live claude process. */
  registerKill(kill: () => void): void {
    this.kill = kill;
  }

  inputEnabled(): boolean {
    return this.current === null;
  }

  currentTaskId(): number | null {
    return this.current?.taskId ?? null;
  }

  submit(chatId: string, prompt: string, opts: TaskOptions = {}): Task {
    const t = this.store.createTask(chatId, prompt, opts);
    this.kick();
    return this.store.get(t.id)!;
  }

  reply(taskId: number, text: string): Task {
    const t = this.mustGet(taskId);
    if (t.status !== 'waiting_user') throw new HttpError(409, 'task is not waiting for an answer');
    if (STOP_WORDS.has(text.trim().toLowerCase())) return this.store.setStatus(taskId, 'cancelled');
    this.store.setStatus(taskId, 'queued', { pendingInput: text });
    this.kick();
    return this.store.get(taskId)!;
  }

  /**
   * Any message the user sends to a task (a reply to one of its Telegram messages, or from the
   * chat agent): answers a waiting task, and continues a finished one in the same Claude session
   * (same memory, same browser state). Refused while the task is queued or running.
   */
  message(taskId: number, text: string): Task {
    const t = this.mustGet(taskId);
    if (t.status === 'waiting_user') return this.reply(taskId, text);
    const stop = STOP_WORDS.has(text.trim().toLowerCase());
    if (t.status === 'waiting_login') {
      if (stop) return this.store.setStatus(taskId, 'cancelled');
      this.store.setStatus(taskId, 'queued', { pendingInput: text });
      this.kick();
      return this.store.get(taskId)!;
    }
    if (t.status === 'queued' || t.status === 'running') throw new HttpError(409, 'the task is still working');
    if (stop) return t; // already finished
    if (!t.sessionId) throw new HttpError(409, 'this task has no Claude session to continue');
    this.store.setStatus(taskId, 'queued', { pendingInput: text });
    this.kick();
    return this.store.get(taskId)!;
  }

  loginDone(taskId: number): Task {
    const t = this.mustGet(taskId);
    if (t.status !== 'waiting_login') throw new HttpError(409, 'task is not waiting for a login');
    this.store.setStatus(taskId, 'queued', { pendingInput: LOGIN_DONE_NOTE });
    this.kick();
    return this.store.get(taskId)!;
  }

  cancel(taskId: number): Task {
    const t = this.mustGet(taskId);
    if (!['queued', 'running', 'waiting_user', 'waiting_login'].includes(t.status)) {
      throw new HttpError(409, 'task is not active');
    }
    const out = this.store.setStatus(taskId, 'cancelled');
    if (this.current?.taskId === taskId) this.kill?.();
    return out;
  }

  ask(taskId: number, secret: string, question: string): void {
    const t = this.helperTask(taskId, secret);
    this.store.setStatus(t.id, 'waiting_user', { question });
    this.store.addEvent({ taskId: t.id, chatId: t.chatId, type: 'question', text: question });
  }

  needLogin(taskId: number, secret: string, site: string, what: string): void {
    const t = this.helperTask(taskId, secret);
    this.store.setStatus(t.id, 'waiting_login', { question: what });
    this.store.addEvent({ taskId: t.id, chatId: t.chatId, type: 'need_login', text: what, site });
  }

  notify(taskId: number, secret: string, text: string): void {
    const t = this.helperTask(taskId, secret);
    this.store.addEvent({ taskId: t.id, chatId: t.chatId, type: 'notify', text });
  }

  /** Start the next queued task if no claude process is alive. */
  kick(): void {
    if (this.current) return;
    const t = this.store.nextQueued();
    if (!t) return;
    const secret = randomBytes(16).toString('hex');
    const sessionId = t.sessionId ?? randomUUID();
    const wrapUp = !!t.sessionId && t.pendingInput === WRAP_UP;
    const input: RunInput = {
      prompt: t.pendingInput ?? t.prompt,
      ...(t.sessionId ? { resume: t.sessionId } : { sessionId }),
      secret,
      ...(wrapUp ? { maxTurns: WRAP_UP_TURNS } : t.maxTurns ? { maxTurns: t.maxTurns } : {}),
      ...(t.timeoutMin ? { timeoutMs: t.timeoutMin * 60_000 } : {}),
      ...(t.isolated ? { isolated: true } : {}),
    };
    this.current = { taskId: t.id, secret, wrapUp };
    this.store.setStatus(t.id, 'running', { pendingInput: null, sessionId });
    if (!t.sessionId) this.store.addOutcomeEvent(t, { type: 'started', text: t.prompt });
    this.run(t, input)
      .catch((err): RunOutcome => ({ kind: 'error', sessionId: null, reason: String(err?.message ?? err), auth: false }))
      .then((outcome) => this.finish(t.id, outcome));
  }

  private finish(taskId: number, outcome: RunOutcome): void {
    const wasWrapUp = this.current?.wrapUp ?? false;
    this.current = null;
    this.kill = null;
    const t = this.store.get(taskId);
    // cancelled: nothing to report. queued: the user answered while claude was still ending
    // its turn — leave it queued so kick() resumes it with that answer.
    if (t && t.status !== 'cancelled' && t.status !== 'queued') {
      const sessionId = outcome.sessionId ?? t.sessionId;
      const waiting = t.status === 'waiting_user' || t.status === 'waiting_login';
      if (waiting && sessionId) {
        this.store.setStatus(taskId, t.status, { sessionId }); // keep waiting; resume needs the id
      } else if (outcome.kind === 'error' && outcome.maxTurns && !waiting && sessionId && !wasWrapUp) {
        this.store.setStatus(taskId, 'queued', { sessionId, pendingInput: WRAP_UP }); // kick() below resumes it
      } else if (outcome.kind === 'finished' && !waiting) {
        const text = outcome.text || 'סיימתי.';
        this.store.setStatus(taskId, 'done', { sessionId, result: text });
        this.store.addOutcomeEvent(t, { type: 'result', text });
      } else {
        const reason = outcome.kind === 'error'
          ? (outcome.auth ? AUTH_FAILED : outcome.maxTurns ? OUT_OF_TURNS : outcome.reason)
          : 'the Claude session id was lost, cannot continue';
        this.store.setStatus(taskId, 'failed', { sessionId, result: reason });
        this.store.addOutcomeEvent(t, { type: 'failed', text: reason });
      }
    }
    this.kick();
  }

  private mustGet(taskId: number): Task {
    const t = this.store.get(taskId);
    if (!t) throw new HttpError(404, 'no such task');
    return t;
  }

  private helperTask(taskId: number, secret: string): Task {
    if (!this.current || this.current.taskId !== taskId || this.current.secret !== secret) {
      throw new HttpError(403, 'not the running task');
    }
    const t = this.mustGet(taskId);
    if (t.status !== 'running') throw new HttpError(403, `task is ${t.status}`); // e.g. cancelled
    return t;
  }
}
