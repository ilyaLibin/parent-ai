'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

// Retry a failed run (POST /api/task-runs/:id/retry). The api accepts it only through Cloudflare
// Access on brain.chia.so (it re-runs an agent / Claude with the owner's tools), so on the LAN the
// button is shown disabled with a note.

export const SECURE_HOST = 'brain.chia.so';

export interface RetryInfo {
  retryable: boolean;
  why: string | null;
  /** Automatic retry after a usage-limit reset (ms), if one is scheduled. */
  at: number | null;
}

export interface ActionsAccess { enabled: boolean; reason: string | null }

let accessPromise: Promise<ActionsAccess> | null = null;
/** One check per page load, shared by every button on the page. */
function loadAccess(): Promise<ActionsAccess> {
  accessPromise ??= fetch('/api/actions/access', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : { enabled: false, reason: `api ${r.status}` }))
    .catch((e) => ({ enabled: false, reason: String(e) }));
  return accessPromise;
}

export function useActionsAccess(): ActionsAccess | null {
  const [access, setAccess] = useState<ActionsAccess | null>(null);
  useEffect(() => {
    let live = true;
    loadAccess().then((a) => live && setAccess(a));
    return () => { live = false; };
  }, []);
  return access;
}

export function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
}

function RetryIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h5M20 20v-5h-5M5.5 15a7 7 0 0011.9 2.5M18.5 9A7 7 0 006.6 6.5" />
    </svg>
  );
}

export function RetryButton({ runId, taskId, info, compact = false }: { runId: number; taskId: number; info: RetryInfo; compact?: boolean }) {
  const router = useRouter();
  const access = useActionsAccess();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [onSecureHost, setOnSecureHost] = useState(false);
  useEffect(() => setOnSecureHost(window.location.hostname === SECURE_HOST), []);

  if (!info.retryable) return null;
  const enabled = access?.enabled === true;
  const why = access === null ? 'checking access…'
    : enabled ? null
    : onSecureHost ? `Cloudflare Access login not verified (${access.reason ?? 'unknown'}) — reload the page`
    : `Retry works only on ${SECURE_HOST} (behind the Cloudflare Access login)`;

  async function retry(e: React.MouseEvent) {
    e.stopPropagation();
    if (!enabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/task-runs/${runId}/retry`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.runId) return router.push(`/tasks/${data.taskId ?? taskId}/runs/${data.runId}`);
      // Already being retried: go to that run.
      if (res.status === 409 && data.runId) return router.push(`/tasks/${taskId}/runs/${data.runId}`);
      setError(data.error ?? `error ${res.status}`);
      setBusy(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  if (compact) {
    return (
      <span className="inline-flex flex-col items-start gap-0.5" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          onClick={retry}
          disabled={!enabled || busy}
          title={why ?? 'Run it again with the same inputs'}
          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs font-medium text-fg-secondary hover:text-fg hover:bg-surface-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          <RetryIcon className="w-3 h-3" />
          {busy ? 'Starting…' : 'Retry'}
        </button>
        {error && <span className="text-[11px] text-error max-w-[14rem]" dir="auto">{error}</span>}
      </span>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={retry}
          disabled={!enabled || busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent text-white px-3.5 py-2 text-sm font-semibold hover:bg-accent/85 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          <RetryIcon className="w-4 h-4" />
          {busy ? 'Starting…' : 'Retry'}
        </button>
        <span className="text-xs text-fg-muted">Runs it again with the same inputs, as a new run.</span>
      </div>
      {why && access !== null && (
        <div className="rounded-lg px-3 py-2 text-xs text-fg-secondary border border-dashed border-border">
          {why}
          {!onSecureHost && (
            <>
              {' · '}
              <a href={`https://${SECURE_HOST}/tasks/${taskId}/runs/${runId}`} className="font-semibold underline underline-offset-2">open there</a>
            </>
          )}
        </div>
      )}
      {error && <div className="text-xs text-error" dir="auto">{error}</div>}
    </div>
  );
}

/** "retry of #759" / "retried as #760" / "will retry at 20:32". */
export function RetryLinks({ taskId, retryOf, retriedBy, at }: { taskId: number; retryOf: number | null; retriedBy: number | null; at: number | null }) {
  if (!retryOf && !retriedBy && !at) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      {retryOf && (
        <Link href={`/tasks/${taskId}/runs/${retryOf}`} onClick={(e) => e.stopPropagation()} className="text-fg-muted hover:text-accent">
          retry of #{retryOf}
        </Link>
      )}
      {retriedBy && (
        <Link href={`/tasks/${taskId}/runs/${retriedBy}`} onClick={(e) => e.stopPropagation()} className="text-accent hover:underline">
          retried as #{retriedBy}
        </Link>
      )}
      {at && !retriedBy && <span className="text-warning">will retry at {clock(at)}</span>}
    </span>
  );
}
