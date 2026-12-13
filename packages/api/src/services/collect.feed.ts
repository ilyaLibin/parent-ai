// Collection items for the swipe feed (dashboard /ideas, a Telegram Mini App) and the links
// the bot / agent open it with.
import { listCollections, listItems, type Collection, type Item } from '@parent-ai/shared';
import { seededShuffle } from './recipe.feed.js';

export interface IdeaFeedItem {
  id: number;
  collectionId: number;
  collectionName: string;
  type: string;
  title: string;
  summary: string | null;
  status: string;
  tags: string[];
  region: string | null;
  address: string | null;
  mapsUrl: string | null;
  url: string | null;
  details: Record<string, unknown>;
  images: string[];
  sources: string[];
  votes: { voter: string; value: number; comment: string | null }[];
  score: number;
}

export function feedItem(it: Item, collectionName: string): IdeaFeedItem {
  return {
    id: it.id, collectionId: it.collectionId, collectionName, type: it.type, title: it.title, summary: it.summary,
    status: it.status, tags: it.tags, region: it.region, address: it.address, mapsUrl: it.mapsUrl, url: it.url,
    details: it.details,
    // the cover first, then the other images
    images: [...it.media].sort((a, b) => Number(b.id === it.coverMediaId) - Number(a.id === it.coverMediaId)).map((m) => `/collection-media/${m.id}`),
    sources: it.sources.map((s) => s.url),
    votes: it.votes.map(({ voter, value, comment }) => ({ voter, value, comment })),
    score: it.score,
  };
}

export const KIDS_TAG = 'עם ילדים';
export const isKidsTag = (t: string) => /ילד|kids/i.test(t);

export function collectionFeed(opts: { kind?: string; collectionId?: number; seed: string }): {
  collections: Pick<Collection, 'id' | 'name' | 'kind' | 'itemCount'>[];
  items: IdeaFeedItem[];
} {
  const all = listCollections();
  const chosen = all.filter((c) =>
    opts.collectionId !== undefined ? c.id === opts.collectionId : opts.kind ? c.kind === opts.kind : true);
  const items = chosen.flatMap((c) => listItems(c.id).filter((i) => i.status !== 'rejected').map((i) => feedItem(i, c.name)));
  // The kids feed also takes kid-friendly items from other collections (a trip, restaurants…).
  if (opts.kind === 'kids' && opts.collectionId === undefined) {
    for (const c of all.filter((x) => x.kind !== 'kids')) {
      for (const i of listItems(c.id)) {
        if (i.status !== 'rejected' && i.tags.some(isKidsTag)) items.push(feedItem(i, c.name));
      }
    }
  }
  return {
    collections: chosen.map(({ id, name, kind, itemCount }) => ({ id, name, kind, itemCount })),
    items: seededShuffle(items, opts.seed),
  };
}

/** The Mini App address, on the same public host as the recipe feed (FEED_URL). */
export function ideasUrl(opts: { kind?: string; collectionId?: number } = {}): string | null {
  const raw = process.env.FEED_URL;
  if (!raw) return null;
  try {
    const u = new URL('/ideas', raw);
    if (u.protocol !== 'https:') return null;
    if (opts.collectionId !== undefined) u.searchParams.set('c', String(opts.collectionId));
    else if (opts.kind) u.searchParams.set('kind', opts.kind);
    return u.toString();
  } catch {
    return null;
  }
}
