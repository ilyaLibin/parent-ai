// Reel links that aren't (only) recipes: the owner's note next to the link, and the reply
// after Claude analyzed the reel into a collection. Plain text (no Markdown).

const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4000;

/** The text sent with the link, without the link itself and without "עדכן". */
export function reelHint(text: string, url: string): string | null {
  const t = text.replace(url, ' ').replace(/עדכן/g, ' ').replace(/\s+/g, ' ').trim();
  return t || null;
}

/** The note asks for the recipe importer directly (no Claude analysis). */
export function wantsRecipe(hint: string | null): boolean {
  return !!hint && /מתכון|recipe/i.test(hint);
}

export interface CollectItemView {
  title: string;
  summary: string | null;
  region: string | null;
  mapsUrl: string | null;
  coverPath: string | null;
}

export type CollectView =
  | { route: 'recipe' }
  | { route: 'skip'; note: string | null }
  | { route: 'duplicate'; collections: { name: string }[]; items: CollectItemView[] }
  | { route: 'collection'; collection: { name: string; itemCount: number }; createdCollection: boolean; added: CollectItemView[]; merged: CollectItemView[]; note: string | null };

function itemLines(it: CollectItemView): string[] {
  return [
    `📍 ${it.title}${it.region ? ` — ${it.region}` : ''}`,
    ...(it.summary ? [it.summary] : []),
    ...(it.mapsUrl ? [it.mapsUrl] : []),
  ];
}

function fit(head: string, items: CollectItemView[], limit: number): string {
  let out = head;
  for (const [i, it] of items.entries()) {
    const block = `\n\n${itemLines(it).join('\n')}`;
    if (out.length + block.length > limit - 20) {
      out += `\n\n…ועוד ${items.length - i}`;
      break;
    }
    out += block;
  }
  return out;
}

/** text + whether it fits a photo caption (then the first item's cover goes with it). */
export function formatCollectResult(r: CollectView): { text: string; caption: boolean } {
  if (r.route === 'skip') return { text: `לא מצאתי בסרטון משהו לשמור${r.note ? `\n${r.note}` : ''}`, caption: false };
  if (r.route === 'recipe') return { text: '', caption: false };
  if (r.route === 'duplicate') {
    const where = r.collections.map((c) => `«${c.name}»`).join(', ') || 'אוסף';
    return { text: `כבר שמור ✅ ב${where}${r.items.length ? `: ${r.items.map((i) => i.title).join(', ')}` : ''}\n(לניתוח מחדש: שלח שוב עם "עדכן")`, caption: false };
  }
  const items = [...r.added, ...r.merged];
  const head = [
    `🗂 ${r.collection.name}${r.createdCollection ? ' (אוסף חדש)' : ''} — ${r.collection.itemCount} פריטים`,
    `נוספו ${r.added.length}${r.merged.length ? `, עודכנו ${r.merged.length} שכבר היו` : ''}`,
    ...(r.note ? [r.note] : []),
  ].join('\n');
  const short = fit(head, items, CAPTION_LIMIT);
  if (!short.includes('…ועוד')) return { text: short, caption: true };
  return { text: fit(head, items, TEXT_LIMIT), caption: false };
}

export function collectErrorMessage(code: string): string | null {
  switch (code) {
    case 'analyzer_auth':
      return 'החיבור של Claude פג — צריך להריץ claude setup-token במק מיני';
    case 'analysis_failed':
      return 'הניתוח של הסרטון נכשל — נסה לשלוח שוב';
    case 'relogin_started':
      return 'אינסטגרם התנתק — מתחבר מחדש. שלח את הקישור שוב בעוד כמה דקות';
    default:
      return null; // download errors: the recipe messages fit (errorMessage)
  }
}
