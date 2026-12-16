// Client for the host-side browser runner (packages/browser-runner) — reached from the
// container at BROWSER_RUNNER_URL with the shared BROWSER_RUNNER_TOKEN.

export interface BrowserTaskSummary {
  id: number;
  status: string;
  prompt: string;
  result: string | null;
  question: string | null;
  updatedAt: number;
}

export function browserRunnerConfigured(): boolean {
  return !!process.env.BROWSER_RUNNER_URL && !!process.env.BROWSER_RUNNER_TOKEN;
}

function call(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<Response> {
  return fetch(`${process.env.BROWSER_RUNNER_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${process.env.BROWSER_RUNNER_TOKEN}`, 'content-type': 'application/json' },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
}

async function ok(res: Response): Promise<Response> {
  if (!res.ok) throw new Error(`browser runner ${res.status}: ${await res.text()}`);
  return res;
}

export async function submitBrowserTask(
  chatId: string,
  prompt: string,
  /** silent: the runner posts no started/result/failed events — the caller polls getBrowserTask. */
  /** isolated: a fresh browser context (no cookies/history of the shared profile), disposed at the end. */
  opts: { silent?: boolean; maxTurns?: number; timeoutMin?: number; isolated?: boolean } = {},
): Promise<{ id: number; status: string }> {
  const t = (await (await ok(await call('/tasks', { method: 'POST', body: { chatId, prompt, ...opts } }))).json()) as { id: number; status: string };
  return { id: t.id, status: t.status };
}

/** null when the runner doesn't know the task. */
export async function getBrowserTask(id: number): Promise<BrowserTaskSummary | null> {
  const res = await call(`/tasks/${id}`);
  if (res.status === 404) return null;
  const t = (await (await ok(res)).json()) as BrowserTaskSummary;
  return { id: t.id, status: t.status, prompt: t.prompt, result: t.result, question: t.question, updatedAt: t.updatedAt };
}

/** Tasks changed in the last `withinMs`, newest first. */
export async function recentBrowserTasks(withinMs: number, limit: number, timeoutMs = 10_000): Promise<BrowserTaskSummary[]> {
  const res = await ok(await call(`/tasks?recent=${withinMs}&limit=${limit}`, { timeoutMs }));
  const { tasks } = (await res.json()) as { tasks: BrowserTaskSummary[] };
  return tasks.map(({ id, status, prompt, result, question, updatedAt }) => ({ id, status, prompt, result, question, updatedAt }));
}

/** 200 sent (answers or continues the task), 409 still working, 404 no such task. */
export async function messageBrowserTask(taskId: number, text: string): Promise<number> {
  return (await call(`/tasks/${taskId}/messages`, { method: 'POST', body: { text } })).status;
}


// --- reel analysis for collections (no browser; see browser-runner src/analyze.ts) ---

export interface AnalysisJob {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  text?: string;
  error?: string;
  auth?: boolean;
}

export async function submitAnalysis(prompt: string, files: { name: string; data: string }[]): Promise<AnalysisJob> {
  return (await (await ok(await call('/analyze', { method: 'POST', body: { prompt, files }, timeoutMs: 60_000 }))).json()) as AnalysisJob;
}

export async function getAnalysis(id: string): Promise<AnalysisJob> {
  return (await (await ok(await call(`/analyze/${encodeURIComponent(id)}`))).json()) as AnalysisJob;
}

// --- dev sessions (Claude Code on the repo) and active tasks, for the dashboard's task board ---

export interface RunnerActivity { at: number; kind: string; text: string }
export interface RunnerDevSession {
  id: number; sessionId: string; title: string; prompt: string; status: string; stuck: boolean; merged?: boolean; workGone?: boolean;
  branch: string | null; lastText: string | null; error: string | null; lastActivityAt: number;
  turns: number; costUsd: number; createdAt: number; updatedAt: number;
  lastActivity?: RunnerActivity | null; activity?: RunnerActivity[];
  night?: boolean; notBefore?: number | null; startsAt?: number | null; limitHits?: number; lastLimitAt?: number | null;
}
export interface RunnerOtherSession {
  sessionId: string; project: string; cwd: string | null; branch: string | null; updatedAt: number;
  state: string; lastPrompt: string | null; lastReply: string | null; lastTool: string | null;
}
export interface RunnerTask { id: number; status: string; prompt: string; silent?: boolean; createdAt: number; updatedAt: number }

export async function listDevSessions(hours: number, timeoutMs = 8_000): Promise<{ sessions: RunnerDevSession[]; otherSessions: RunnerOtherSession[] }> {
  return (await (await ok(await call(`/dev-sessions?hours=${hours}`, { timeoutMs }))).json()) as { sessions: RunnerDevSession[]; otherSessions: RunnerOtherSession[] };
}

/** One session with its full last reply and activity (or an external session's messages); null = unknown. */
export async function getDevSession(key: string, timeoutMs = 8_000): Promise<Record<string, unknown> | null> {
  const res = await call(`/dev-sessions/${encodeURIComponent(key)}`, { timeoutMs });
  if (res.status === 404) return null;
  return (await (await ok(res)).json()) as Record<string, unknown>;
}

export async function activeBrowserTasks(timeoutMs = 8_000): Promise<RunnerTask[]> {
  const { tasks } = (await (await ok(await call('/tasks?active=1', { timeoutMs }))).json()) as { tasks: RunnerTask[] };
  return tasks;
}

/** Continue a dev session (same Claude session and worktree), like the MCP's message_claude_session. */
export async function messageDevSession(id: number, text: string, timeoutMs = 15_000): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call(`/dev-sessions/${id}/messages`, { method: 'POST', body: { text }, timeoutMs });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

export async function stopDevSession(id: number, timeoutMs = 15_000): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call(`/dev-sessions/${id}/stop`, { method: 'POST', body: {}, timeoutMs });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}
