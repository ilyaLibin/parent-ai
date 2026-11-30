import { savePendingImport, removePendingImport, touchPendingImport, type PendingImport } from '@parent-ai/shared';

// Reels whose import failed because the burner login was dead wait in recipe_pending and
// are retried (by the bot) once that site's cookies are written again.
export const SESSION_ERRORS = new Set(['login_required', 'checkpoint', 'relogin_started']);
/** Retrying can't help: the reel itself is the problem. */
const PERMANENT_ERRORS = new Set(['not_a_recipe', 'unavailable', 'too_long', 'unsupported_url', 'bad_request']);

/**
 * Records how an import ended (error undefined = success). Returns true when the reel
 * is now waiting. `startedAt` is when the attempt began: cookies saved after that are new
 * to it. A temporary error (fetcher down, rate limit, Gemini failure…) keeps an already
 * waiting reel until the next login save, without adding new ones.
 */
export function trackPending(p: {
  url: string; force: boolean; chatId: number | null; error?: string; site?: string; startedAt?: number;
}): boolean {
  const now = p.startedAt ?? Date.now();
  if (p.error && p.site && SESSION_ERRORS.has(p.error)) {
    savePendingImport({ url: p.url, force: p.force, chatId: p.chatId, site: p.site, error: p.error, now });
    return true;
  }
  if (!p.error || PERMANENT_ERRORS.has(p.error)) {
    removePendingImport(p.url);
    return false;
  }
  return touchPendingImport(p.url, now);
}

/** A waiting reel is ready when its site's cookies (savedAt, seconds) are newer than its last try. */
export function withReadiness(rows: PendingImport[], sessions: unknown): (PendingImport & { ready: boolean })[] {
  const s = (sessions ?? {}) as Record<string, { savedAt?: number | null } | undefined>;
  return rows.map((r) => {
    const savedAt = s[r.site]?.savedAt;
    return { ...r, ready: typeof savedAt === 'number' && savedAt * 1000 > r.triedAt };
  });
}
