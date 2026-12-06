import type { RunnerEvent } from './browser-format.js';

// HTTP client for the host-side browser runner (BROWSER_RUNNER_URL, bearer BROWSER_RUNNER_TOKEN).

export interface BrowserTask { id: number; status: string; prompt: string; chatId: string }

export function browserConfigured(): boolean {
  return !!process.env.BROWSER_RUNNER_URL && !!process.env.BROWSER_RUNNER_TOKEN;
}

async function call(path: string, method = 'GET', body?: unknown): Promise<Response> {
  return fetch(`${process.env.BROWSER_RUNNER_URL}${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.BROWSER_RUNNER_TOKEN}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(`browser runner ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

export const submitTask = async (chatId: string, prompt: string) => json<BrowserTask>(await call('/tasks', 'POST', { chatId, prompt }));
export const activeTasks = async () => (await json<{ tasks: BrowserTask[] }>(await call('/tasks?active=1'))).tasks;
export const cancelTask = async (id: number) => json<BrowserTask>(await call(`/tasks/${id}/cancel`, 'POST'));
export const events = async (after: number) => (await json<{ events: RunnerEvent[] }>(await call(`/events?after=${after}`))).events;
export const ack = async (upTo: number) => void (await json(await call('/events/ack', 'POST', { upTo })));
export const taskMessage = async (taskId: number, messageId: number) =>
  void (await json(await call(`/tasks/${taskId}/message-ids`, 'POST', { messageId })));
export const getProfile = async () => (await json<{ text: string }>(await call('/owner-profile'))).text;
export const setProfile = async (text: string) => void (await json(await call('/owner-profile', 'PUT', { text })));
export const viewerLink = async () => (await json<{ url: string }>(await call('/viewer-links', 'POST'))).url;

/** 200 continuing, 404 not a browser task message, 409 the task is still working. */
export async function reply(messageId: number, text: string): Promise<number> {
  return (await call('/replies', 'POST', { messageId, text })).status;
}

export async function loginDone(taskId: number): Promise<number> {
  return (await call(`/tasks/${taskId}/done`, 'POST')).status;
}
