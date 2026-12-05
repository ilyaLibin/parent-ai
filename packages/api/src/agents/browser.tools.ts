import type { FunctionDeclaration } from '@google/genai';
import type { ToolContext } from './kavanu.tools.js';
import { browserRunnerConfigured, submitBrowserTask } from '../services/browser-runner.client.js';

// Hands web tasks to the browser agent (Claude Code + Chrome on the Mac mini). It reports
// back in Telegram by itself; scheduled tasks report to the owner's chat.

export interface BrowserDeps {
  submit: (chatId: string, prompt: string) => Promise<{ id: number; status: string }>;
  ownerChat: () => string | undefined;
  configured: () => boolean;
}

const realDeps: BrowserDeps = {
  submit: submitBrowserTask,
  ownerChat: () => process.env.TELEGRAM_CHAT_ID,
  configured: browserRunnerConfigured,
};

const definitions: FunctionDeclaration[] = [
  {
    name: 'startBrowserTask',
    description:
      'Hand a task that needs a real web browser (visit a site, log in, fill a form, check something on a page) to the browser agent on the home server. Put the full task, with URLs and details from the conversation, in `task`. It runs for minutes and reports back in Telegram by itself — don\'t wait for it.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        task: { type: 'string', description: 'The complete task, in the user\'s language, with every URL and detail needed.' },
      },
      required: ['task'],
    },
  },
];

type Impl = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

export function createBrowserTools(deps: BrowserDeps = realDeps) {
  const implementations: Record<string, Impl> = {
    async startBrowserTask(args, ctx) {
      if (!deps.configured()) return { success: false, error: 'Browser agent is not set up' };
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) return { success: false, error: 'task is required' };
      // The browser holds the owner's logins: only the owner's chat (or a scheduled task,
      // which has no chat) may use it, and it always reports to the owner.
      const owner = deps.ownerChat();
      if (!owner) return { success: false, error: 'No chat to report to (TELEGRAM_CHAT_ID unset)' };
      if (ctx.chatId && ctx.chatId !== owner) return { success: false, error: 'Only the owner can use the browser agent' };
      const chatId = owner;
      try {
        const t = await deps.submit(chatId, task);
        return { success: true, taskId: t.id, status: t.status, note: 'Started. The browser agent will report in this chat.' };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
  return { definitions, implementations };
}

const browserTools = createBrowserTools();
export const browserToolDefinitions = browserTools.definitions;
export const browserToolImplementations = browserTools.implementations;
