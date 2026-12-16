// Retrying a failed task run from the dashboard (and automatically after a usage-limit reset).
// A retry re-runs the same inputs as a new task_runs row with retry_of = the failed run.
// What can be re-run depends on which task the run belongs to:
//   collection-import  "collect <url>[ — <hint>]"  → ingestReel(url, { hint })   (a recipe verdict → recipe importer)
//   recipe-import      "import <url>"              → importRecipe(url)
//   a task with a prompt (scheduled / run now)      → the generic agent with the run's prompt
// Not retryable: telegram-chat (the photo / voice and the chat context aren't stored, and the bot
// isn't waiting for the answer), fridge-talk (a spoken turn of a conversation with the device).
import { getCronJob, getTaskRun, dueRunRetries, clearRunRetryAt, retryDepth, type TaskRun, type CronJob } from '@parent-ai/shared';
import { runGenericAgent } from '../agents/generic.agent.js';
import { ingestReel } from './collect.service.js';
import { importRecipe } from './recipe.service.js';

export type RetryPlan =
  | { kind: 'collect'; url: string; hint: string | null }
  | { kind: 'recipe'; url: string }
  | { kind: 'agent'; taskId: number; prompt: string; model: string | null };

type OnRun = { retryOf?: number; onRun?: (runId: number) => void };

export interface RetryDeps {
  agent?: (opts: { taskId: number; prompt: string; model?: string | null } & OnRun) => Promise<unknown>;
  collect?: (url: string, opts: { hint?: string | null } & OnRun) => Promise<{ route: string }>;
  recipe?: (url: string, opts: OnRun) => Promise<unknown>;
  now?: () => number;
}

const NOT_RETRYABLE: Record<string, string> = {
  'telegram-chat': 'chat messages can’t be re-sent: the photo or voice and the chat context aren’t stored',
  'fridge-talk': 'a fridge speaker turn is part of a live conversation with the device',
};

/** After this many automatic retries in a row a run stays failed. */
export const AUTO_RETRY_MAX = 3;

/** How to re-run `run`, or why it can't be. */
export function retryPlan(run: TaskRun, job: Pick<CronJob, 'id' | 'name' | 'prompt' | 'model'> | undefined): RetryPlan | { error: string } {
  if (!job) return { error: 'the task of this run no longer exists' };
  if (NOT_RETRYABLE[job.name]) return { error: NOT_RETRYABLE[job.name] };
  const p = (run.prompt ?? '').trim();
  if (job.name === 'collection-import') {
    const m = p.match(/^collect (https?:\/\/\S+)(?: — ([\s\S]+))?$/);
    return m ? { kind: 'collect', url: m[1], hint: m[2]?.trim() || null } : { error: 'the reel link isn’t in the run’s prompt' };
  }
  if (job.name === 'recipe-import') {
    const m = p.match(/^import (https?:\/\/\S+)$/);
    return m ? { kind: 'recipe', url: m[1] } : { error: 'the reel link isn’t in the run’s prompt' };
  }
  const prompt = p || job.prompt?.trim();
  if (!prompt) return { error: 'this task has no prompt (not an agent task)' };
  return { kind: 'agent', taskId: job.id, prompt, model: job.model };
}

/** What the dashboard shows on a run: can it be retried, and when it will be on its own. */
export function retryInfo(run: TaskRun, job: Parameters<typeof retryPlan>[1]): { retryable: boolean; why: string | null; at: number | null } {
  if (run.success !== 0) return { retryable: false, why: run.success === 1 ? 'the run succeeded' : 'the run is still going', at: null };
  const plan = retryPlan(run, job);
  if ('error' in plan) return { retryable: false, why: plan.error, at: null };
  return { retryable: true, why: null, at: run.retried_by ? null : run.retry_at };
}

export type RetryResult = { ok: true; runId: number; taskId: number } | { ok: false; status: 400 | 404 | 409 | 500; error: string; runId?: number };

/**
 * Starts the retry and answers as soon as the new run exists (runs take minutes); the work goes
 * on in the background. A duplicate (the reel was saved meanwhile) finishes without a new run.
 */
export async function startRetry(runId: number, deps: RetryDeps = {}): Promise<RetryResult> {
  const run = getTaskRun(runId);
  if (!run) return { ok: false, status: 404, error: 'run not found' };
  if (run.success !== 0) return { ok: false, status: 409, error: run.success === 1 ? 'the run succeeded' : 'the run is still going' };
  if (run.retried_by) {
    const next = getTaskRun(run.retried_by);
    if (next && next.completed_at === null) return { ok: false, status: 409, error: `already retrying as run #${next.id}`, runId: next.id };
  }
  const job = getCronJob(run.task_id);
  const plan = retryPlan(run, job);
  if ('error' in plan) return { ok: false, status: 400, error: plan.error };

  const agent = deps.agent ?? runGenericAgent;
  const collect = deps.collect ?? ingestReel;
  const recipe = deps.recipe ?? importRecipe;

  let failure: unknown = null;
  const newRunId = await new Promise<number | null>((resolve) => {
    const link: OnRun = { retryOf: run.id, onRun: resolve };
    let work: Promise<unknown>;
    if (plan.kind === 'agent') work = agent({ taskId: plan.taskId, prompt: plan.prompt, model: plan.model, ...link });
    else if (plan.kind === 'recipe') work = recipe(plan.url, link);
    else {
      work = collect(plan.url, { hint: plan.hint, ...link }).then((r) => {
        // Claude said it's a recipe: the bot would hand it to the recipe importer, so do the same.
        if (r.route === 'recipe') return recipe(plan.url, {});
        return r;
      });
    }
    work.then(
      () => resolve(null),
      (err) => {
        failure = err;
        console.error(`[retry] run #${run.id}: ${err instanceof Error ? err.message : String(err)}`);
        resolve(null);
      },
    );
  });
  if (newRunId === null) {
    if (failure) return { ok: false, status: 500, error: `retry failed before it started: ${failure instanceof Error ? failure.message : String(failure)}`.slice(0, 300) };
    return { ok: false, status: 409, error: 'nothing to retry: it was imported meanwhile' };
  }
  console.log(`[retry] run #${run.id} → #${newRunId} (${plan.kind})`);
  return { ok: true, runId: newRunId, taskId: run.task_id };
}

/** Automatic retries of runs that failed on Claude's usage limit, once it has reset. */
export async function runDueRetries(deps: RetryDeps = {}): Promise<number[]> {
  const now = (deps.now ?? Date.now)();
  const started: number[] = [];
  for (const run of dueRunRetries(now)) {
    if (retryDepth(run.id) >= AUTO_RETRY_MAX) {
      console.log(`[retry] run #${run.id}: ${AUTO_RETRY_MAX} retries in a row hit the limit — no more automatic retries`);
      clearRunRetryAt(run.id);
      continue;
    }
    const r = await startRetry(run.id, deps);
    if (r.ok) started.push(r.runId);
    else {
      console.log(`[retry] automatic retry of run #${run.id} skipped: ${r.error}`);
      clearRunRetryAt(run.id);
    }
  }
  return started;
}

let timer: NodeJS.Timeout | null = null;
export function startRetryWatcher(): void {
  if (timer) return;
  timer = setInterval(() => {
    runDueRetries().catch((err) => console.error('[retry] watcher:', err));
  }, 60_000);
  timer.unref?.();
}
