// Pure helpers for the recipe swipe feed (dashboard /feed, opened as a Telegram Mini App).
import type { Recipe } from '@parent-ai/shared';

export interface FeedItem {
  id: number;
  title: string;
  tags: string[];
  totalMinutes: number | null;
  hasVideo: boolean;
  images: string[];
  ingredientsCount: number;
  stepsCount: number;
}

/** HTTP Range for one byte range (all iPhone video players need this). */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'none' | 'invalid' {
  if (!header) return 'none';
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '') || size <= 0) return 'invalid';
  let start: number;
  let end: number;
  if (m[1] === '') {
    // suffix: the last N bytes
    start = Math.max(size - Number(m[2]), 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Fisher–Yates with mulberry32, so one feed session keeps a stable order. */
export function seededShuffle<T>(items: T[], seed: string): T[] {
  let a = hashSeed(seed);
  const random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function feedItems(recipes: Recipe[]): FeedItem[] {
  return recipes.map((r) => ({
    id: r.id,
    title: r.title,
    tags: r.tags,
    totalMinutes: r.totalMinutes,
    hasVideo: r.hasVideo,
    images: r.thumbnails,
    ingredientsCount: r.ingredients.length,
    stepsCount: r.steps.length,
  }));
}

export const MAX_CHECKLIST_BUTTONS = 100; // Telegram's inline keyboard limit
const MAX_BUTTON_TEXT = 64;
const MAX_MESSAGE = 4000;

// By code points, so an emoji is never cut in half (Telegram rejects lone surrogates).
function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

function splitMessages(lines: string[]): string[] {
  const out: string[] = [];
  let current = '';
  for (const line of lines) {
    const piece = truncate(line, MAX_MESSAGE);
    if (current && current.length + 1 + piece.length > MAX_MESSAGE) {
      out.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n${piece}` : piece;
    }
  }
  if (current) out.push(current);
  return out;
}

/**
 * The two things "I'll make this" sends: a ✅/⬜ checklist of ingredients (handled by
 * the bot's existing ci:<id> buttons) and the numbered steps. `checklistIds` are the
 * checklist_items rows created for the first ≤100 ingredients, in order.
 */
export function buildCookMessages(recipe: Recipe, checklistIds: number[]): {
  checklist: { text: string; keyboard: { text: string; callback_data: string }[][] };
  steps: string[];
} {
  const shown = recipe.ingredients.slice(0, Math.min(checklistIds.length, MAX_CHECKLIST_BUTTONS));
  const rest = recipe.ingredients.slice(shown.length);
  const keyboard = shown.map((ing, i) => [{ text: truncate(`⬜ ${ing.text}`, MAX_BUTTON_TEXT), callback_data: `ci:${checklistIds[i]}` }]);
  const text = [`🛒 ${recipe.title}`, 'סמנו מה כבר יש בבית:', ...(rest.length ? [`+${rest.length} מרכיבים נוספים בהודעה הבאה`] : [])].join('\n');
  const lines = [
    ...(rest.length ? ['מרכיבים נוספים:', ...rest.map((i) => `• ${i.text}`), ''] : []),
    ...recipe.steps.map((s, i) => `${i + 1}. ${s}`),
  ];
  return { checklist: { text, keyboard }, steps: splitMessages(lines) };
}
