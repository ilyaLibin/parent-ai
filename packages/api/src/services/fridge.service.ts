import type { Content, FunctionDeclaration, GenerateContentParameters, GenerateContentResponse, Part } from '@google/genai';
import { FunctionCallingConfigMode, ThinkingLevel } from '@google/genai';
import { createCronJob, getCronJobs, createTaskRun, completeTaskRun, updateTaskRunSteps } from '@parent-ai/shared';
import { getGeminiClient, GEMINI_MODEL } from './gemini.service.js';
import { createTask, listTasks, updateTask, ensureTaskList } from './google-tasks.service.js';

/*
 * Fridge voice assistant: a small, scoped Gemini agent behind POST /fridge/talk.
 * It hears one utterance (WAV) per request, keeps a short per-session text history
 * (X-Session-Id from the device), and can only read / add to / tick off the shopping
 * list in Google Tasks. It always ends a turn with the `reply` tool, which says what
 * to speak and whether the device should listen again for an answer.
 */

const FRIDGE_TASK = 'fridge-talk';
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 50;
const MAX_TURNS = 4; // the firmware stops after 4 rounds too
const MAX_STEPS = 6;

export interface FridgeTurnInput {
  sessionId: string;
  deviceId?: string;
  audio?: { data: Buffer; mimeType: string };
  text?: string;
  /** Header + level stats of the incoming audio, shown in the run (prompt + first step). */
  audioInfo?: string;
  /** Started by the route when the request arrived, so body read + save count too. */
  timer?: FridgeTimer;
}

export interface FridgeTurnResult {
  heard: string;
  speech: string;
  followup: boolean;
  added: string[];
  completed: string[];
  runId: number;
  /** Steps as stored on the run; the route appends the TTS timing to them. */
  steps: Step[];
  timer: FridgeTimer;
}

// ---------------- sessions ----------------
interface Session { history: Content[]; turns: number; updatedAt: number }
const sessions = new Map<string, Session>();

export function getSession(id: string, now = Date.now()): Session {
  for (const [k, s] of sessions) if (now - s.updatedAt > SESSION_TTL_MS) sessions.delete(k);
  let s = sessions.get(id);
  if (!s) {
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
      if (oldest) sessions.delete(oldest[0]);
    }
    s = { history: [], turns: 0, updatedAt: now };
    sessions.set(id, s);
  }
  return s;
}

export function resetSessions(): void { sessions.clear(); }

// ---------------- shopping list ----------------
export function normalizeItem(s: string): string {
  return s.toLowerCase().replace(/\s*\([^)]*\)\s*$/, '').replace(/[\s־\-–—]+/g, ' ').trim();
}

export function itemTitle(name: string, quantity?: string): string {
  const n = name.trim();
  const q = quantity?.trim();
  return q ? `${n} (${q})` : n;
}

// ---------------- timing ----------------
/** Stage durations of one turn, shown as a step in the run and logged. */
export class FridgeTimer {
  readonly start = Date.now();
  readonly stages: [string, number][] = [];
  private counts = new Map<string, number>();
  add(label: string, ms: number): void {
    const n = (this.counts.get(label) ?? 0) + 1;
    this.counts.set(label, n);
    // Repeated stages are numbered: gemini#1, gemini#2…
    const name = label === 'gemini' ? `gemini#${n}` : n > 1 ? `${label}#${n}` : label;
    this.stages.push([name, Math.round(ms)]);
  }
  async time<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const t = Date.now();
    try { return await fn(); } finally { this.add(label, Date.now() - t); }
  }
  totalMs(): number { return Date.now() - this.start; }
  toJSON(): Record<string, number> {
    return { ...Object.fromEntries(this.stages), total: this.totalMs() };
  }
  line(): string {
    return `timing: ${this.stages.map(([k, v]) => `${k} ${v}ms`).join(' · ')} · total ${(this.totalMs() / 1000).toFixed(1)}s`;
  }
}

// ---------------- shopping list ----------------
// Hardcoded for now; found by title (or created) in Google Tasks.
const SHOPPING_LIST_TITLE = 'Shopping List';

export interface ShopItem { id: string; title: string }

/** Everything the turn touches outside this file — swapped out in tests. */
export interface FridgeDeps {
  generate(req: GenerateContentParameters): Promise<GenerateContentResponse>;
  listOpen(): Promise<ShopItem[]>;
  add(title: string): Promise<void>;
  complete(id: string): Promise<void>;
}

let cachedListId: string | null = null;
let listIdPending: Promise<string> | null = null;
function shoppingListId(): Promise<string> {
  if (cachedListId) return Promise.resolve(cachedListId);
  listIdPending ??= ensureTaskList(SHOPPING_LIST_TITLE)
    .then((id) => (cachedListId = id))
    .finally(() => { listIdPending = null; });
  return listIdPending;
}

const realDeps: FridgeDeps = {
  generate: (req) => getGeminiClient().models.generateContent(req),
  async listOpen() {
    const items = await listTasks({ taskListId: await shoppingListId() });
    return items.filter((t) => t.status !== 'completed' && t.id).map((t) => ({ id: t.id as string, title: t.title || '' }));
  },
  async add(title) { await createTask({ title, taskListId: await shoppingListId() }); },
  async complete(id) { await updateTask(id, { completed: true }, await shoppingListId()); },
};

/** Finds the list id in the background (a few seconds after start), so the first turn doesn't pay for it.
 *  Never blocks or fails the api start. */
export function warmFridge(delayMs = 5000): void {
  const t = setTimeout(() => {
    shoppingListId().then(
      () => console.log('[fridge] shopping list id cached'),
      (e) => console.warn('[fridge] could not warm the shopping list:', e instanceof Error ? e.message : e),
    );
  }, delayMs);
  t.unref?.();
}

// ---------------- agent ----------------
const tools: FunctionDeclaration[] = [
  {
    name: 'listShoppingList',
    description: 'Re-read the open items on the shopping list (id + title). The list is already given with the user message, so this is rarely needed.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'addShoppingItems',
    description: 'Add groceries/products to the shopping list. One entry per product. Items already on the list are skipped automatically.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Product name in the language the user spoke, short (e.g. "חלב 3%", "eggs").' },
              quantity: { type: 'string', description: 'Only if the user said one, e.g. "2", "1 kg", "a dozen".' },
            },
            required: ['name'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'markBought',
    description: 'Tick items off the list (when the user says they bought them or wants them removed). Use ids from listShoppingList.',
    parametersJsonSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } } },
      required: ['ids'],
    },
  },
  {
    name: 'reply',
    description: 'End this turn. Always the last call.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        heard: { type: 'string', description: 'Verbatim transcript of what the user just said, in their language.' },
        speech: { type: 'string', description: 'What the speaker will say: 1–2 short spoken sentences in the user\'s language, no lists, symbols, emoji or markdown.' },
        expectAnswer: { type: 'boolean', description: 'true only if speech asks the user a question that needs an answer now.' },
      },
      required: ['heard', 'speech', 'expectAnswer'],
    },
  },
];

function systemInstruction(lastTurn: boolean): string {
  return `You are the voice of a small speaker on the family fridge. Someone presses its button and says what groceries are needed; you keep the shopping list in Google Tasks.

- The user's audio may be Hebrew, Russian or English (often mixed). Answer in the language they spoke.
- The current shopping list (id + title) is given with the user's message — you don't need listShoppingList.
- Add every product they mention with addShoppingItems (items already on the list are skipped automatically). Don't ask about brands, sizes or quantities unless they are genuinely ambiguous and it matters — usually just add it.
- Call the action tools (addShoppingItems / markBought) and reply together in one response; the reply's speech should say what you are adding or ticking off.
- If the audio is unclear, or it is not about the shopping list, say so briefly and ask them to repeat (expectAnswer true).
- If they ask what is on the list, read the item names briefly from the given list.
- If they say they bought something or want it removed, use markBought with ids from the given list.
- If a tool result reports an error, your speech must say what did not work — never claim success for it.
- Your speech is read aloud by text-to-speech: very short, natural, one or two sentences, e.g. "הוספתי חלב וביצים." No lists, markdown, emoji, or ids.
- Ask a follow-up question only when really needed; never more than one question at a time.${lastTurn ? '\n- This is the last round of the conversation: do not ask anything, set expectAnswer false.' : ''}
- Always call reply.`;
}

function fridgeTaskId(): number {
  const existing = getCronJobs().find((j) => j.name === FRIDGE_TASK);
  return existing ? existing.id : createCronJob({ name: FRIDGE_TASK, schedule: '', enabled: false }).id;
}

export type Step = { type: 'text'; content: string; timing?: Record<string, number> } | { type: 'tool_call'; name: string; args: Record<string, unknown>; result: unknown };

/** The list as context for the model: one line per item, id first. */
export function listContext(items: ShopItem[] | null): string {
  if (!items) return 'Current shopping list: (could not be loaded — call listShoppingList if you need it)';
  if (!items.length) return 'Current shopping list: (empty)';
  return `Current shopping list (id: title):\n${items.map((i) => `${i.id}: ${i.title}`).join('\n')}`;
}

// thinkingBudget 0 = no thinking (fastest). If the model ever refuses it, fall back to LOW for good.
let thinkingConfig: { thinkingBudget?: number; thinkingLevel?: ThinkingLevel } = { thinkingBudget: 0 };

const hasError = (r: unknown): boolean => {
  if (!r || typeof r !== 'object') return false;
  const o = r as { error?: unknown; failed?: unknown[] };
  return !!o.error || (Array.isArray(o.failed) && o.failed.length > 0);
};

/** Saves the route's TTS time into the run, so the dashboard shows the whole turn. Never throws. */
export function finishFridgeTiming(runId: number, steps: Step[], timer: FridgeTimer): string {
  const line = timer.line();
  try {
    const i = steps.findIndex((s) => s.type === 'text' && !!s.timing);
    const step: Step = { type: 'text', content: line, timing: timer.toJSON() };
    if (i >= 0) steps[i] = step; else steps.push(step);
    updateTaskRunSteps(runId, JSON.stringify(steps));
  } catch (e) {
    console.error('[fridge] saving timing failed:', e instanceof Error ? e.message : e);
  }
  return line;
}

export async function runFridgeTurn(input: FridgeTurnInput, deps: FridgeDeps = realDeps): Promise<FridgeTurnResult> {
  const timer = input.timer ?? new FridgeTimer();
  // The list loads while the run row is created and the request is built.
  const listT = Date.now();
  const listPromise = deps.listOpen().then(
    (items) => { timer.add('list', Date.now() - listT); return items; },
    (e) => { timer.add('list(failed)', Date.now() - listT); console.warn('[fridge] list preload failed:', e instanceof Error ? e.message : e); return null; },
  );

  const session = getSession(input.sessionId);
  session.turns += 1;
  session.updatedAt = Date.now();
  const lastTurn = session.turns >= MAX_TURNS;

  const runId = createTaskRun({ task_id: fridgeTaskId(), started_at: timer.start, model: GEMINI_MODEL, prompt: input.text ?? `[voice] ${input.audioInfo ?? ''}`.trim() });
  const steps: Step[] = [];
  if (input.audioInfo) steps.push({ type: 'text', content: input.audioInfo });
  const tokenUsage = { input_tokens: 0, output_tokens: 0 };
  const added: string[] = [];
  const completed: string[] = [];

  let list = await listPromise;
  const userParts: Part[] = [];
  if (input.audio) userParts.push({ inlineData: { mimeType: input.audio.mimeType, data: input.audio.data.toString('base64') } });
  userParts.push({ text: `${input.text ?? '(voice message from the fridge speaker)'}\n\n${listContext(list)}` });
  const contents: Content[] = [...session.history, { role: 'user', parts: userParts }];

  const exec = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === 'listShoppingList') {
      list = await timer.time('tasks.list', () => deps.listOpen());
      return { items: list };
    }
    if (name === 'addShoppingItems') {
      const wanted = (args.items as { name?: string; quantity?: string }[] | undefined) ?? [];
      if (!list) list = await timer.time('tasks.list', () => deps.listOpen());
      const have = new Set(list.map((t) => normalizeItem(t.title)));
      const addedNow: string[] = [];
      const skipped: string[] = [];
      const failed: { name: string; error: string }[] = [];
      const todo: string[] = [];
      for (const w of wanted) {
        if (!w?.name?.trim()) continue;
        const key = normalizeItem(w.name);
        if (have.has(key)) { skipped.push(w.name); continue; }
        have.add(key);
        todo.push(itemTitle(w.name, w.quantity));
      }
      await timer.time('tasks.add', () => Promise.all(todo.map(async (title) => {
        try { await deps.add(title); addedNow.push(title); list?.push({ id: '', title }); } catch (e) { failed.push({ name: title, error: e instanceof Error ? e.message : String(e) }); }
      })));
      added.push(...addedNow);
      return failed.length ? { added: addedNow, alreadyOnList: skipped, failed } : { added: addedNow, alreadyOnList: skipped };
    }
    if (name === 'markBought') {
      const ids = (args.ids as string[] | undefined) ?? [];
      if (!list) list = await timer.time('tasks.list', () => deps.listOpen());
      const done: string[] = [];
      const failed: { id: string; error: string }[] = [];
      await timer.time('tasks.complete', () => Promise.all(ids.map(async (id) => {
        const item = list!.find((t) => t.id === id);
        if (!item) { failed.push({ id, error: 'not on the list' }); return; }
        try { await deps.complete(id); done.push(item.title || id); } catch (e) { failed.push({ id, error: e instanceof Error ? e.message : String(e) }); }
      })));
      completed.push(...done);
      return failed.length ? { completed: done, failed } : { completed: done };
    }
    return { error: `Unknown tool: ${name}` };
  };

  const generate = async (): Promise<GenerateContentResponse> => {
    const req = (tc: typeof thinkingConfig): GenerateContentParameters => ({
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: systemInstruction(lastTurn),
        tools: [{ functionDeclarations: tools }],
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
        thinkingConfig: tc,
      },
    });
    return timer.time('gemini', async () => {
      try {
        return await deps.generate(req(thinkingConfig));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (thinkingConfig.thinkingBudget !== 0 || !/thinking/i.test(msg)) throw e;
        console.warn('[fridge] thinkingBudget 0 refused, using LOW:', msg.slice(0, 200));
        thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
        return deps.generate(req(thinkingConfig));
      }
    });
  };

  let final: { heard: string; speech: string; expectAnswer: boolean } | null = null;
  try {
    for (let i = 0; i < MAX_STEPS && !final; i++) {
      const res = await generate();
      tokenUsage.input_tokens += res.usageMetadata?.promptTokenCount || 0;
      tokenUsage.output_tokens += res.usageMetadata?.candidatesTokenCount || 0;

      const calls = res.functionCalls || [];
      if (calls.length === 0) {
        const text = res.text?.trim();
        if (text) {
          steps.push({ type: 'text', content: text });
          final = { heard: '', speech: text, expectAnswer: /[?？]\s*$/.test(text) };
        }
        break;
      }
      const modelContent = res.candidates?.[0]?.content;
      if (modelContent) contents.push(modelContent);

      // Actions first, then the reply from the same response — no extra round just to get the reply.
      const replyCall = calls.find((c) => c.name === 'reply');
      const results = new Map<(typeof calls)[number], unknown>();
      let actionFailed = false;
      for (const call of calls) {
        if (call === replyCall) continue;
        const args = (call.args || {}) as Record<string, unknown>;
        let result: unknown;
        try { result = await exec(call.name!, args); } catch (e) { result = { error: e instanceof Error ? e.message : String(e) }; }
        if (hasError(result)) actionFailed = true;
        results.set(call, result);
        steps.push({ type: 'tool_call', name: call.name!, args, result });
      }
      if (replyCall) {
        const args = (replyCall.args || {}) as Record<string, unknown>;
        if (!actionFailed) {
          final = { heard: String(args.heard ?? ''), speech: String(args.speech ?? ''), expectAnswer: args.expectAnswer === true };
          steps.push({ type: 'tool_call', name: 'reply', args, result: { ok: true } });
          break;
        }
        // Its speech was written before the action ran — have it say what really happened.
        const result = { error: 'Not spoken: an action in this response failed (see its result). Call reply again with speech that says what did not work.' };
        results.set(replyCall, result);
        steps.push({ type: 'tool_call', name: 'reply', args, result });
      }
      contents.push({
        role: 'user',
        parts: calls.map((call) => ({ functionResponse: { name: call.name!, id: call.id, response: { result: results.get(call) } } })),
      });
    }
    if (!final || !final.speech.trim()) throw new Error('The model did not produce a reply');

    const followup = final.expectAnswer && !lastTurn;
    // Keep history as text only — the audio itself is not needed again.
    session.history.push(
      { role: 'user', parts: [{ text: `[voice] ${final.heard || input.text || ''}`.trim() }] },
      { role: 'model', parts: [{ text: final.speech }] },
    );
    session.updatedAt = Date.now();
    if (!followup) sessions.delete(input.sessionId);

    steps.push({ type: 'text', content: timer.line(), timing: timer.toJSON() });
    completeTaskRun(runId, {
      completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps),
      result_text: `heard: ${final.heard}\nsaid: ${final.speech}`, token_usage_json: JSON.stringify(tokenUsage),
    });
    return { heard: final.heard, speech: final.speech, followup, added, completed, runId, steps, timer };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    steps.push({ type: 'text', content: timer.line(), timing: timer.toJSON() });
    completeTaskRun(runId, {
      completed_at: Date.now(), success: false, error: msg, steps_json: JSON.stringify(steps),
      token_usage_json: JSON.stringify(tokenUsage),
    });
    sessions.delete(input.sessionId);
    throw Object.assign(new Error(msg), { added, completed, runId, steps, timer });
  }
}
