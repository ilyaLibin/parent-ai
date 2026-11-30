import { savePendingImport, removePendingImport, type PendingImport } from '@parent-ai/shared';

// Reels whose import failed because the burner login was dead wait in recipe_pending and
// are retried (by the bot) once that site's cookies are written again.
export const SESSION_ERRORS = new Set(['login_required', 'checkpoint', 'relogin_started']);

/** Records how an import ended. Returns true when the reel is now waiting. */
export function trackPending(p: { url: string; force: boolean; chatId: number | null; error?: string; site?: string }): boolean {
  if (p.error && p.site && SESSION_ERRORS.has(p.error)) {
    savePendingImport({ url: p.url, force: p.force, chatId: p.chatId, site: p.site, error: p.error });
    return true;
  }
  removePendingImport(p.url);
  return false;
}

/** A waiting reel is ready when its site's cookies (savedAt, seconds) are newer than its last try. */
export function withReadiness(rows: PendingImport[], sessions: unknown): (PendingImport & { ready: boolean })[] {
  const s = (sessions ?? {}) as Record<string, { savedAt?: number | null } | undefined>;
  return rows.map((r) => {
    const savedAt = s[r.site]?.savedAt;
    return { ...r, ready: typeof savedAt === 'number' && savedAt * 1000 > r.triedAt };
  });
}
