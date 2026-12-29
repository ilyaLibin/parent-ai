// The recipe feed's public address (dashboard /feed behind Cloudflare Access).
// Telegram only opens Mini Apps from https URLs.
export function feedUrl(): string | null {
  const raw = process.env.FEED_URL;
  if (!raw) return null;
  try {
    return new URL(raw).protocol === 'https:' ? raw : null;
  } catch {
    return null;
  }
}

// Dashboard Settings on the same host as the feed (for "log in again" links).
export function settingsUrl(): string | null {
  const feed = feedUrl();
  return feed ? `${new URL(feed).origin}/settings` : null;
}

// The ideas feed (dashboard /ideas) on the same host as the recipe feed:
// ?kind=kids for things to do with the kids, ?c=<id> for one collection.
export function ideasUrl(opts: { kind?: string; collectionId?: number } = {}): string | null {
  const feed = feedUrl();
  if (!feed) return null;
  const url = new URL('/ideas', feed);
  if (opts.collectionId) url.searchParams.set('c', String(opts.collectionId));
  else if (opts.kind) url.searchParams.set('kind', opts.kind);
  return url.toString();
}

// The reelbanana live numbers (dashboard /site) on the same host as the recipe feed.
export function siteUrl(): string | null {
  const feed = feedUrl();
  return feed ? new URL('/site', feed).toString() : null;
}
