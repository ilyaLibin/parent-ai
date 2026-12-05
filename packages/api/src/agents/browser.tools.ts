import type { FunctionDeclaration } from '@google/genai';
import type { ToolContext } from './kavanu.tools.js';
import {
  browserRunnerConfigured, messageBrowserTask, recentBrowserTasks, saveBrowserOwnerProfile, submitBrowserTask,
  type BrowserTaskSummary,
} from '../services/browser-runner.client.js';

// The browser agent (Claude Code + Chrome on the Mac mini): start a task, see recent ones,
// continue one (same Claude session, same browser state), and keep the owner's details it
// uses for forms. It reports back in Telegram by itself; everything goes to the owner only.

export interface BrowserDeps {
  submit: (chatId: string, prompt: string) => Promise<{ id: number; status: string }>;
  recent: () => Promise<BrowserTaskSummary[]>;
  /** 200 sent, 409 still working, 404 no such task. */
  message: (taskId: number, text: string) => Promise<number>;
  saveProfile: (text: string) => Promise<void>;
  ownerChat: () => string | undefined;
  configured: () => boolean;
}

const LIST_WINDOW_MS = 48 * 3600_000;

const realDeps: BrowserDeps = {
  submit: submitBrowserTask,
  recent: () => recentBrowserTasks(LIST_WINDOW_MS, 5),
  message: messageBrowserTask,
  saveProfile: saveBrowserOwnerProfile,
  ownerChat: () => process.env.TELEGRAM_CHAT_ID,
  configured: browserRunnerConfigured,
};

const definitions: FunctionDeclaration[] = [
  {
    name: 'startBrowserTask',
    description:
      'Hand a NEW task that needs a real web browser (visit a site, log in, fill a form, check something on a page) to the browser agent on the home server. Put the full task, with URLs and details from the conversation, in `task`. It runs for minutes and reports back in Telegram by itself — don\'t wait for it. For anything about a task the agent already worked on (its results, its cart, details it asked for, "continue", "also add…"), use continueBrowserTask instead.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        task: { type: 'string', description: 'The complete task, in the user\'s language, with every URL and detail needed.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'listBrowserTasks',
    description: 'Recent browser agent tasks (last 48 hours): id, status (running, waiting_user, waiting_login, done, failed, cancelled), the task, and its last report or open question.',
    parametersJsonSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'continueBrowserTask',
    description:
      'Send a follow-up to an existing browser task: answers its open question, or continues a finished one in the same session — the agent remembers what it did and the browser still has its tabs and cart. Use it for follow-ups ("go ahead", "use these details", "add one more", "cheaper option?"). Put everything the agent needs in `message` (e.g. the delivery details the user just gave). Reports come back in Telegram by itself.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        taskId: { type: 'number', description: 'The browser task id (from the recent browser tasks or listBrowserTasks).' },
        message: { type: 'string', description: 'The follow-up, in the user\'s language, complete.' },
      },
      required: ['taskId', 'message'],
    },
  },
  {
    name: 'saveBrowserProfile',
    description:
      'Save the owner\'s details the browser agent uses to fill delivery and contact fields (name, address with floor/apartment, phone, email…). Replaces the whole profile — pass everything, merged with what was saved before. Use it when the user gives such details for orders or forms. Never put passwords or card numbers here.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: { details: { type: 'string', description: 'All the details, one per line.' } },
      required: ['details'],
    },
  },
];

type Impl = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

function clip(s: string | null | undefined, n: number): string {
  const t = (s ?? '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function ago(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

/** The recent browser tasks, as context for a chat run (empty when there are none). */
export function formatBrowserContext(tasks: BrowserTaskSummary[], now = Date.now()): string {
  if (!tasks.length) return '';
  const lines = tasks.map((t) => {
    const report = t.status === 'waiting_user' || t.status === 'waiting_login'
      ? `open question: ${clip(t.question, 300)}`
      : `last report: ${clip(t.result, 600) || '(none yet)'}`;
    return `- #${t.id} [${t.status}, ${ago(now - t.updatedAt)}] task: ${clip(t.prompt, 250)}\n  ${report}`;
  });
  return `[Context, not from the user — recent browser agent tasks. If the message is a follow-up to one of them, use continueBrowserTask with its id instead of starting a new task.]\n${lines.join('\n')}`;
}

export function createBrowserTools(deps: BrowserDeps = realDeps) {
  /** The browser holds the owner's logins: only the owner's chat, or a scheduled task (no chat). */
  function guard(ctx: ToolContext): { error: string } | { owner: string } {
    if (!deps.configured()) return { error: 'Browser agent is not set up' };
    const owner = deps.ownerChat();
    if (!owner) return { error: 'No chat to report to (TELEGRAM_CHAT_ID unset)' };
    if (ctx.chatId && ctx.chatId !== owner) return { error: 'Only the owner can use the browser agent' };
    return { owner };
  }
  const fail = (err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) });

  const implementations: Record<string, Impl> = {
    async startBrowserTask(args, ctx) {
      const g = guard(ctx);
      if ('error' in g) return { success: false, error: g.error };
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) return { success: false, error: 'task is required' };
      try {
        const t = await deps.submit(g.owner, task);
        return { success: true, taskId: t.id, status: t.status, note: 'Started. The browser agent will report in this chat.' };
      } catch (err) {
        return fail(err);
      }
    },

    async listBrowserTasks(_args, ctx) {
      const g = guard(ctx);
      if ('error' in g) return { success: false, error: g.error };
      try {
        const now = Date.now();
        const tasks = (await deps.recent()).map((t) => ({
          id: t.id, status: t.status, task: clip(t.prompt, 500), lastReport: clip(t.result, 1500) || null,
          openQuestion: t.question && t.status.startsWith('waiting') ? t.question : null, updated: ago(now - t.updatedAt),
        }));
        return { success: true, tasks };
      } catch (err) {
        return fail(err);
      }
    },

    async continueBrowserTask(args, ctx) {
      const g = guard(ctx);
      if ('error' in g) return { success: false, error: g.error };
      const taskId = Number(args.taskId);
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      if (!Number.isInteger(taskId) || !message) return { success: false, error: 'taskId and message are required' };
      try {
        const status = await deps.message(taskId, message);
        if (status === 200) return { success: true, note: 'Sent. The browser agent continues and will report in this chat.' };
        if (status === 409) return { success: false, error: 'The task is still working (or cannot be continued) — tell the user to wait for its report.' };
        if (status === 404) return { success: false, error: `No browser task #${taskId}` };
        return { success: false, error: `browser runner ${status}` };
      } catch (err) {
        return fail(err);
      }
    },

    async saveBrowserProfile(args, ctx) {
      const g = guard(ctx);
      if ('error' in g) return { success: false, error: g.error };
      const details = typeof args.details === 'string' ? args.details.trim() : '';
      if (!details) return { success: false, error: 'details are required' };
      try {
        await deps.saveProfile(details);
        return { success: true };
      } catch (err) {
        return fail(err);
      }
    },
  };
  return { definitions, implementations };
}

/** Context block for a chat run in the owner's chat: recent browser tasks (12 h), or ''. Never throws. */
export async function browserContextForChat(chatId: string | undefined): Promise<string> {
  if (!chatId || chatId !== process.env.TELEGRAM_CHAT_ID || !browserRunnerConfigured()) return '';
  try {
    return formatBrowserContext(await recentBrowserTasks(12 * 3600_000, 3, 2000));
  } catch {
    return ''; // runner down: the chat still works
  }
}

const browserTools = createBrowserTools();
export const browserToolDefinitions = browserTools.definitions;
export const browserToolImplementations = browserTools.implementations;
