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
