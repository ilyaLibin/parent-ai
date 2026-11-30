import type { FunctionDeclaration } from '@google/genai';
import { randomUUID } from 'node:crypto';
import {
  getCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
  type EventEdit,
  type EventScope,
} from '../services/google-calendar.service.js';
import {
  getTask,
  updateTask,
  deleteTask,
  listTaskLists,
  type TaskEdit,
} from '../services/google-tasks.service.js';
import type { ToolContext } from './kavanu.tools.js';

// Editing and deleting Google Calendar events and Google Tasks. Edits apply at once;
// deletes are two-step: delete* returns a proposal, and confirmDeletion only accepts it
// from a LATER agent run — i.e. after the user replied "yes" (same guard as the barber).

export interface GoogleDeps {
  getEvent: (id: string) => Promise<{ id?: string | null; summary: string; start?: string | null; isAllDay: boolean; recurring: boolean; seriesId?: string | null }>;
  updateEvent: (id: string, scope: EventScope, edit: EventEdit) => Promise<unknown>;
  deleteEvent: (id: string) => Promise<void>;
  getTask: (id: string, taskListId?: string) => Promise<{ id?: string | null; title?: string | null; due?: string | null }>;
  updateTask: (id: string, edit: TaskEdit, taskListId?: string) => Promise<unknown>;
  deleteTask: (id: string, taskListId?: string) => Promise<void>;
  listTaskLists: () => Promise<unknown[]>;
  now: () => number;
}

const realDeps: GoogleDeps = {
  getEvent: getCalendarEvent,
  updateEvent: updateCalendarEvent,
  deleteEvent: deleteCalendarEvent,
  getTask,
  updateTask,
  deleteTask,
  listTaskLists,
  now: Date.now,
};

const PROPOSAL_TTL_MS = 15 * 60 * 1000;
const SCOPES = new Set(['occurrence', 'series']);

interface Proposal {
  runId: number | undefined;
  /** The chat it was proposed in; undefined when a scheduled task proposed it (never confirmable). */
  chatId: string | undefined;
  createdAt: number;
  summary: string;
  execute: () => Promise<void>;
}

const LIST_ID = { type: 'string', description: 'Optional Google Tasks list id (from listTaskLists). Omit for the default list.' };

const definitions: FunctionDeclaration[] = [
  {
    name: 'updateCalendarEvent',
    description:
      'Change an existing Google Calendar event. Get eventId from getCalendarEvents. Pass only the fields to change. For a repeating event (recurring: true) set scope: "occurrence" changes just that date, "series" changes every occurrence (ask the user which if unclear). Moving only startDate keeps the event length. Applies immediately.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        eventId: { type: 'string', description: 'The event id from getCalendarEvents.' },
        scope: { type: 'string', enum: ['occurrence', 'series'], description: 'For repeating events: this occurrence only, or the whole series. Use "occurrence" for one-off events.' },
        summary: { type: 'string', description: 'New title.' },
        description: { type: 'string', description: 'New description ("" clears it).' },
        location: { type: 'string', description: 'New location ("" clears it).' },
        startDate: { type: 'string', description: 'New start: YYYY-MM-DD for all-day, or ISO 8601 datetime with offset for timed.' },
        endDate: { type: 'string', description: 'New end, same format as startDate.' },
        isAllDay: { type: 'boolean', description: 'Set when switching between all-day and timed.' },
        color: { type: 'string', description: 'Google Calendar color name (e.g. "tomato", "sage") or id 1-11.' },
        recurrenceRule: { type: 'string', description: 'Series only: new RRULE (e.g. "FREQ=WEEKLY;BYDAY=TU"), or "" to stop repeating.' },
      },
      required: ['eventId', 'scope'],
    },
  },
  {
    name: 'deleteCalendarEvent',
    description:
      'Step 1 of deleting a Google Calendar event: returns a proposalId and a summary WITHOUT deleting. Show the summary to the user and ask them to confirm; only after they reply yes, call confirmDeletion. For a repeating event choose scope "occurrence" (just that date) or "series" (every occurrence).',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        eventId: { type: 'string', description: 'The event id from getCalendarEvents.' },
        scope: { type: 'string', enum: ['occurrence', 'series'], description: 'This occurrence only, or the whole series. Use "occurrence" for one-off events.' },
      },
      required: ['eventId', 'scope'],
    },
  },
  {
    name: 'updateTask',
    description:
      'Change a Google Tasks to-do: title, notes, due date, or mark it done / not done. Get taskId from listTasks. Pass only the fields to change. Applies immediately.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        taskId: { type: 'string', description: 'The task id from listTasks.' },
        title: { type: 'string', description: 'New title.' },
        notes: { type: 'string', description: 'New notes ("" clears them).' },
        due: { type: 'string', description: 'New due date YYYY-MM-DD, or "" to remove the due date.' },
        completed: { type: 'boolean', description: 'true = done, false = not done.' },
        taskListId: LIST_ID,
      },
      required: ['taskId'],
    },
  },
  {
    name: 'deleteTask',
    description:
      'Step 1 of deleting a Google Tasks to-do: returns a proposalId and a summary WITHOUT deleting. Ask the user to confirm; only after they reply yes, call confirmDeletion. (To just tick a task off, use updateTask with completed: true instead.)',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        taskId: { type: 'string', description: 'The task id from listTasks.' },
        taskListId: LIST_ID,
      },
      required: ['taskId'],
    },
  },
  {
    name: 'confirmDeletion',
    description:
      'Step 2: deletes what deleteCalendarEvent / deleteTask proposed. Call ONLY after the user explicitly confirmed in a new message. Proposals expire after 15 minutes.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        proposalId: { type: 'string', description: 'The proposalId from step 1. Omit it if you no longer have it — the most recent proposal is used.' },
      },
      required: [],
    },
  },
  {
    name: 'listTaskLists',
    description: 'List the Google Tasks lists (id and title). Use a list id as taskListId in the task tools to work outside the default list.',
    parametersJsonSchema: { type: 'object' as const, properties: {}, required: [] },
  },
];

type Impl = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

function fail(err: unknown) {
  return { success: false, error: err instanceof Error ? err.message : String(err) };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function pick<T extends object>(args: Record<string, unknown>, keys: (keyof T & string)[]): T {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out as T;
}

function formatWhen(start: string | null | undefined, isAllDay: boolean): string {
  if (!start) return '';
  const d = new Date(isAllDay ? `${start}T12:00:00Z` : start);
  return d.toLocaleString('en-GB', {
    timeZone: 'Asia/Jerusalem', weekday: 'short', day: 'numeric', month: 'short',
    ...(isAllDay ? {} : { hour: '2-digit', minute: '2-digit' }),
  });
}

export function createGoogleTools(deps: GoogleDeps = realDeps) {
  const proposals = new Map<string, Proposal>();

  function propose(ctx: ToolContext, summary: string, execute: () => Promise<void>) {
    for (const [id, p] of proposals) if (deps.now() - p.createdAt > PROPOSAL_TTL_MS) proposals.delete(id);
    const id = randomUUID().slice(0, 8);
    proposals.set(id, { runId: ctx.runId, chatId: ctx.chatId, createdAt: deps.now(), summary, execute });
    return { success: true, proposalId: id, summary, note: 'Nothing is deleted yet. Ask the user to confirm, then call confirmDeletion.' };
  }

  const implementations: Record<string, Impl> = {
    async updateCalendarEvent(args) {
      const eventId = str(args.eventId);
      const scope = String(args.scope ?? 'occurrence');
      if (!eventId) return fail('eventId is required');
      if (!SCOPES.has(scope)) return fail('scope must be "occurrence" or "series"');
      const edit = pick<EventEdit>(args, ['summary', 'description', 'location', 'startDate', 'endDate', 'isAllDay', 'color', 'recurrenceRule']);
      if (!Object.keys(edit).length) return fail('Nothing to change.');
      try {
        return { success: true, ...(await deps.updateEvent(eventId, scope as EventScope, edit) as object) };
      } catch (err) {
        return fail(err);
      }
    },

    async deleteCalendarEvent(args, ctx) {
      const eventId = str(args.eventId);
      const scope = String(args.scope ?? 'occurrence');
      if (!eventId) return fail('eventId is required');
      if (!SCOPES.has(scope)) return fail('scope must be "occurrence" or "series"');
      try {
        const e = await deps.getEvent(eventId);
        const series = scope === 'series' && e.recurring && e.seriesId;
        const target = series ? e.seriesId! : eventId;
        const summary = `Delete calendar event "${e.summary}" — ${series ? 'every occurrence of the series' : formatWhen(e.start, e.isAllDay)}`;
        return propose(ctx, summary, () => deps.deleteEvent(target));
      } catch (err) {
        return fail(err);
      }
    },

    async updateTask(args) {
      const taskId = str(args.taskId);
      if (!taskId) return fail('taskId is required');
      const edit = pick<TaskEdit>(args, ['title', 'notes', 'due', 'completed']);
      if (edit.due === '') edit.due = null;
      if (!Object.keys(edit).length) return fail('Nothing to change.');
      try {
        return { success: true, ...(await deps.updateTask(taskId, edit, str(args.taskListId)) as object) };
      } catch (err) {
        return fail(err);
      }
    },

    async deleteTask(args, ctx) {
      const taskId = str(args.taskId);
      if (!taskId) return fail('taskId is required');
      const list = str(args.taskListId);
      try {
        const t = await deps.getTask(taskId, list);
        const due = t.due ? ` (due ${t.due.slice(0, 10)})` : '';
        return propose(ctx, `Delete task "${t.title ?? taskId}"${due}`, () => deps.deleteTask(taskId, list));
      } catch (err) {
        return fail(err);
      }
    },

    async confirmDeletion(args, ctx) {
      // Chat history keeps only text, so on the user's "yes" the next run may not know
      // the id — fall back to the newest proposal from an earlier run.
      // Only the user can confirm: a later chat run in the chat the deletion was proposed
      // in. Scheduled tasks (no chatId) can neither confirm nor have their proposals confirmed.
      if (!ctx.chatId) return fail('Deletions can only be confirmed by the user in the chat.');
      let id = str(args.proposalId);
      if (!id) {
        const earlier = [...proposals.entries()].filter(([, p]) => p.chatId === ctx.chatId && p.runId !== ctx.runId);
        id = earlier.at(-1)?.[0]; // Map keeps insertion order: the last one is the newest
      }
      if (!id) return fail('Nothing is waiting for confirmation. Propose the deletion again.');
      const p = proposals.get(id);
      if (!p || deps.now() - p.createdAt > PROPOSAL_TTL_MS) {
        proposals.delete(id);
        return fail('Unknown or expired proposal. Propose the deletion again.');
      }
      if (p.chatId !== ctx.chatId) {
        return fail('This deletion was not proposed in this chat. Propose it again.');
      }
      if (p.runId === ctx.runId) {
        return fail('The user has not confirmed yet. Show them the summary and wait for their reply.');
      }
      proposals.delete(id);
      try {
        await p.execute();
        return { success: true, deleted: p.summary };
      } catch (err) {
        return fail(err);
      }
    },

    async listTaskLists() {
      try {
        return { success: true, lists: await deps.listTaskLists() };
      } catch (err) {
        return fail(err);
      }
    },
  };

  return { definitions, implementations };
}

const googleTools = createGoogleTools();
export const googleToolDefinitions = googleTools.definitions;
export const googleToolImplementations = googleTools.implementations;
