import { google } from 'googleapis';
import { getGoogleConfig, getAuthorizedGoogleClient } from './google-calendar.service.js';

function getTasksClient() {
  return google.tasks({ version: 'v1', auth: getAuthorizedGoogleClient() });
}

export async function listTaskLists() {
  const tasks = getTasksClient();
  const res = await tasks.tasklists.list();
  return (res.data.items || []).map((tl) => ({ id: tl.id, title: tl.title }));
}

function defaultList(): string {
  return getGoogleConfig().task_list_id || '@default';
}

/** Tasks only keep a due DATE, sent as RFC 3339 midnight UTC. */
export function toTaskDue(due: string | undefined): string | undefined {
  if (due === undefined) return undefined;
  const m = due.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m) throw new Error(`Due date must be YYYY-MM-DD, got "${due}"`);
  return `${m[1]}T00:00:00.000Z`;
}

export interface TaskEdit {
  title?: string;
  notes?: string;
  /** YYYY-MM-DD, or null to clear. */
  due?: string | null;
  completed?: boolean;
}

export function buildTaskPatch(p: TaskEdit): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (p.title !== undefined) out.title = p.title;
  if (p.notes !== undefined) out.notes = p.notes;
  if (p.due !== undefined) out.due = p.due === null ? null : toTaskDue(p.due);
  if (p.completed === true) out.status = 'completed';
  if (p.completed === false) Object.assign(out, { status: 'needsAction', completed: null });
  return out;
}

export async function updateTask(taskId: string, edit: TaskEdit, taskListId?: string) {
  const res = await getTasksClient().tasks.patch({ tasklist: taskListId || defaultList(), task: taskId, requestBody: buildTaskPatch(edit) });
  return { taskId: res.data.id, title: res.data.title, due: res.data.due, status: res.data.status };
}

export async function deleteTask(taskId: string, taskListId?: string) {
  await getTasksClient().tasks.delete({ tasklist: taskListId || defaultList(), task: taskId });
}

export async function createTask(params: { title: string; notes?: string; due?: string; taskListId?: string }) {
  const taskListId = params.taskListId || defaultList();
  const tasks = getTasksClient();

  const res = await tasks.tasks.insert({
    tasklist: taskListId,
    requestBody: {
      title: params.title,
      notes: params.notes,
      // Tasks API only honors the date part of `due` — it always renders as a due date, not a due time.
      due: toTaskDue(params.due),
    },
  });

  return { taskId: res.data.id, title: res.data.title };
}

export async function getTask(taskId: string, taskListId?: string) {
  const tasks = getTasksClient();

  const res = await tasks.tasks.get({ tasklist: taskListId || defaultList(), task: taskId });
  return { id: res.data.id, title: res.data.title, status: res.data.status, due: res.data.due };
}

export async function setTaskStatus(taskId: string, completed: boolean) {
  const config = getGoogleConfig();
  const taskListId = config.task_list_id || '@default';
  const tasks = getTasksClient();

  const res = await tasks.tasks.patch({
    tasklist: taskListId,
    task: taskId,
    requestBody: { status: completed ? 'completed' : 'needsAction' },
  });

  return { taskId: res.data.id, status: res.data.status };
}

export async function listTasks(params: { showCompleted?: boolean; taskListId?: string } = {}) {
  const taskListId = params.taskListId || defaultList();
  const tasks = getTasksClient();

  const res = await tasks.tasks.list({
    tasklist: taskListId,
    showCompleted: params.showCompleted ?? false,
    showHidden: params.showCompleted ?? false, // completed tasks are "hidden" once cleared in the app
    maxResults: 100,
  });

  return (res.data.items || []).map((t) => ({
    id: t.id,
    title: t.title,
    notes: t.notes,
    due: t.due,
    status: t.status,
  }));
}

/** Id of the task list with this exact title (trimmed, case-insensitive); created if missing. */
export async function ensureTaskList(title: string): Promise<string> {
  const want = title.trim().toLowerCase();
  const existing = (await listTaskLists()).find((l) => (l.title || '').trim().toLowerCase() === want);
  if (existing?.id) return existing.id;
  const res = await getTasksClient().tasklists.insert({ requestBody: { title: title.trim() } });
  if (!res.data.id) throw new Error(`Could not create task list "${title}"`);
  return res.data.id;
}
