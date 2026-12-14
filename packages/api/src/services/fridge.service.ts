import type { Content, FunctionDeclaration, Part } from '@google/genai';
import { FunctionCallingConfigMode } from '@google/genai';
import { createCronJob, getCronJobs, createTaskRun, completeTaskRun } from '@parent-ai/shared';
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
}

export interface FridgeTurnResult {
  heard: string;
  speech: string;
  followup: boolean;
  added: string[];
  completed: string[];
  runId: number;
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

// Hardcoded for now; found by title (or created) in Google Tasks.
const SHOPPING_LIST_TITLE = 'Shopping List';

let cachedListId: string | null = null;
async function shoppingListId(): Promise<string> {
  if (!cachedListId) cachedListId = await ensureTaskList(SHOPPING_LIST_TITLE);
  return cachedListId;
}

async function openItems() {
  const taskListId = await shoppingListId();
  const items = await listTasks({ taskListId });
  return { taskListId, items: items.filter((t) => t.status !== 'completed') };
}

// ---------------- agent ----------------
const tools: FunctionDeclaration[] = [
  {
    name: 'listShoppingList',
    description: 'The open items on the shopping list (id + title). Call it before adding, to avoid duplicates, and when the user asks what is on the list.',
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
- Add every product they mention with addShoppingItems (check listShoppingList first). Don't ask about brands, sizes or quantities unless they are genuinely ambiguous and it matters — usually just add it.
- If the audio is unclear, or it is not about the shopping list, say so briefly and ask them to repeat (expectAnswer true).
- If they ask what is on the list, read the item names briefly.
- If they say they bought something or want it removed, use markBought.
- Your speech is read aloud by text-to-speech: very short, natural, one or two sentences, e.g. "הוספתי חלב וביצים." No lists, markdown, emoji, or ids.
- Ask a follow-up question only when really needed; never more than one question at a time.${lastTurn ? '\n- This is the last round of the conversation: do not ask anything, set expectAnswer false.' : ''}
- Always finish by calling reply.`;
}

function fridgeTaskId(): number {
  const existing = getCronJobs().find((j) => j.name === FRIDGE_TASK);
  return existing ? existing.id : createCronJob({ name: FRIDGE_TASK, schedule: '', enabled: false }).id;
}

type Step = { type: 'text'; content: string } | { type: 'tool_call'; name: string; args: Record<string, unknown>; result: unknown };

export async function runFridgeTurn(input: FridgeTurnInput): Promise<FridgeTurnResult> {
  const session = getSession(input.sessionId);
  session.turns += 1;
  session.updatedAt = Date.now();
  const lastTurn = session.turns >= MAX_TURNS;

  const runId = createTaskRun({ task_id: fridgeTaskId(), started_at: Date.now(), model: GEMINI_MODEL, prompt: input.text ?? `[voice] ${input.audioInfo ?? ''}`.trim() });
  const steps: Step[] = [];
  if (input.audioInfo) steps.push({ type: 'text', content: input.audioInfo });
  const tokenUsage = { input_tokens: 0, output_tokens: 0 };
  const added: string[] = [];
  const completed: string[] = [];

  const userParts: Part[] = [];
  if (input.audio) userParts.push({ inlineData: { mimeType: input.audio.mimeType, data: input.audio.data.toString('base64') } });
  userParts.push({ text: input.text ?? '(voice message from the fridge speaker)' });
  const contents: Content[] = [...session.history, { role: 'user', parts: userParts }];

  const exec = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === 'listShoppingList') {
      const { items } = await openItems();
      return { items: items.map((t) => ({ id: t.id, title: t.title })) };
    }
    if (name === 'addShoppingItems') {
      const wanted = (args.items as { name?: string; quantity?: string }[] | undefined) ?? [];
      const { taskListId, items } = await openItems();
      const have = new Set(items.map((t) => normalizeItem(t.title || '')));
      const addedNow: string[] = [];
      const skipped: string[] = [];
      for (const w of wanted) {
        if (!w?.name?.trim()) continue;
        const key = normalizeItem(w.name);
        if (have.has(key)) { skipped.push(w.name); continue; }
        const title = itemTitle(w.name, w.quantity);
        await createTask({ title, taskListId });
        have.add(key);
        addedNow.push(title);
      }
      added.push(...addedNow);
      return { added: addedNow, alreadyOnList: skipped };
    }
    if (name === 'markBought') {
      const ids = (args.ids as string[] | undefined) ?? [];
      const { taskListId, items } = await openItems();
      const done: string[] = [];
      for (const id of ids) {
        const item = items.find((t) => t.id === id);
        if (!item) continue;
        await updateTask(id, { completed: true }, taskListId);
        done.push(item.title || id);
      }
      completed.push(...done);
      return { completed: done };
    }
    return { error: `Unknown tool: ${name}` };
  };

  let final: { heard: string; speech: string; expectAnswer: boolean } | null = null;
  try {
    const ai = getGeminiClient();
    for (let i = 0; i < MAX_STEPS && !final; i++) {
      const res = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents,
        config: {
          systemInstruction: systemInstruction(lastTurn),
          tools: [{ functionDeclarations: tools }],
          toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } },
        },
      });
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

      const responses: Part[] = [];
      for (const call of calls) {
        const args = (call.args || {}) as Record<string, unknown>;
        let result: unknown;
        if (call.name === 'reply') {
          final = { heard: String(args.heard ?? ''), speech: String(args.speech ?? ''), expectAnswer: args.expectAnswer === true };
          result = { ok: true };
        } else {
          try { result = await exec(call.name!, args); } catch (e) { result = { error: e instanceof Error ? e.message : String(e) }; }
        }
        steps.push({ type: 'tool_call', name: call.name!, args, result });
        responses.push({ functionResponse: { name: call.name!, id: call.id, response: { result } } });
      }
      if (!final) contents.push({ role: 'user', parts: responses });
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

    completeTaskRun(runId, {
      completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps),
      result_text: `heard: ${final.heard}\nsaid: ${final.speech}`, token_usage_json: JSON.stringify(tokenUsage),
    });
    return { heard: final.heard, speech: final.speech, followup, added, completed, runId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    completeTaskRun(runId, {
      completed_at: Date.now(), success: false, error: msg, steps_json: JSON.stringify(steps),
      token_usage_json: JSON.stringify(tokenUsage),
    });
    sessions.delete(input.sessionId);
    throw Object.assign(new Error(msg), { added, completed, runId });
  }
}
