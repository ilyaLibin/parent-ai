'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Board, BoardSession, Column, BoardBrowserTask, UsageState, RunAction, ActionKind } from './types';
import { clock, rel, tone, COLUMNS, COLUMN_META, REASON_LABEL, BROWSER_STATUS } from './format';
import { SessionSheet } from './sheets';
import { quickActions } from './actions';

const REFRESH_MS = 25_000;

export function BoardView({ initial }: { initial: Board | null }) {
  const [board, setBoard] = useState<Board | null>(initial);
  const [fetchedAt, setFetchedAt] = useState<number>(initial ? Date.now() : 0);
  const [error, setError] = useState<string | null>(initial ? null : 'Loading…');
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => initial?.now ?? Date.now());
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/board', { cache: 'no-store' });
      if (!res.ok) throw new Error(`api ${res.status}`);
      setBoard((await res.json()) as Board);
      setFetchedAt(Date.now());
      setNow(Date.now());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initial) load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), 5_000);
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); clearInterval(tick); document.removeEventListener('visibilitychange', onVisible); };
  }, [initial, load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4_000);
    return () => clearTimeout(t);
  }, [toast]);

  /** Posts an action; returns an error text or null. The board refreshes right after. */
  const run: RunAction = useCallback(async (card, kind, body = {}) => {
    const label: Record<ActionKind, string> = { message: 'Sent', stop: 'Stopped', archive: 'Moved to Done', unarchive: 'Back on the board' };
    setBusy((b) => ({ ...b, [card.key]: kind }));
    try {
      const res = await fetch(`/api/board/sessions/${encodeURIComponent(card.key)}/${kind}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `error ${res.status}`);
      setToast({ text: `${label[kind]} · ${card.id ? `#${card.id}` : card.title}` });
      await load();
      return null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setToast({ text: msg, bad: true });
      return msg;
    } finally {
      setBusy((b) => { const n = { ...b }; delete n[card.key]; return n; });
    }
  }, [load]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(COLUMNS.map((k) => [k, 0])) as Record<Column, number>;
    for (const s of board?.sessions.items ?? []) c[s.column]++;
    return c;
  }, [board]);

  const open = board?.sessions.items.find((s) => s.key === openKey) ?? null;
  const actions = board?.actions.enabled ?? false;

  return (
    <div className="max-w-[1600px] mx-auto pb-16">
      <div className="flex items-start justify-between gap-3 pr-12 md:pr-0 mb-5">
        <div className="min-w-0">
          <h2 className="text-2xl font-bold tracking-tight">Board</h2>
          <p className="text-xs text-fg-muted mt-1 font-content">Claude Code sessions on the Mac mini</p>
        </div>
        <button
          onClick={load}
          className="flex items-center gap-2 text-xs text-fg-muted hover:text-fg rounded-full px-3 py-1.5 border border-border-subtle bg-surface-secondary shrink-0"
          title="Refreshes every 25 s"
        >
          <span className={`w-2 h-2 rounded-full tone-dot ${loading ? 'board-pulse' : ''}`} style={tone(error && board ? 'needs' : 'done')} />
          {fetchedAt ? `updated ${rel(fetchedAt, now) === 'now' ? 'just now' : rel(fetchedAt, now)}` : 'loading'}
        </button>
      </div>

      {error && board && <Banner col="needs">Could not refresh ({error}) — showing data from {clock(fetchedAt, now)}.</Banner>}
      {!board ? (
        <div className="text-fg-muted text-sm py-20 text-center">{error === 'Loading…' ? 'Loading…' : `Could not load the board: ${error}`}</div>
      ) : (
        <>
          <SummaryStrip counts={counts} usage={board.usage} now={now} onUsage={() => board.usage && setOpenKey(board.usage.sessionKey)} />
          <BrowserStrip browser={board.browser} now={now} />
          {!actions && <ReadOnlyNote reason={board.actions.reason} />}

          <div className="flex items-baseline justify-between gap-3 mt-7 mb-3">
            <h3 className="text-xs font-bold uppercase tracking-[0.14em] text-fg-secondary">Sessions</h3>
            {board.sessions.available && <span className="text-[11px] text-fg-muted">{board.sessions.items.length} this week</span>}
          </div>
          {board.sessions.available ? (
            <Kanban items={board.sessions.items} counts={counts} now={now} actions={actions} busy={busy} run={run} onOpen={(c) => setOpenKey(c.key)} />
          ) : (
            <Banner col="failed">Sessions unavailable: {board.sessions.error}</Banner>
          )}
        </>
      )}

      {open && <SessionSheet card={open} now={now} actions={actions} busy={busy[open.key]} run={run} onClose={() => setOpenKey(null)} />}

      {toast && (
        <div className="fixed left-1/2 -translate-x-1/2 bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-[70] max-w-[92vw]">
          <div className="tone-chip rounded-full px-4 py-2 text-xs font-semibold shadow-lg backdrop-blur bg-surface-secondary" style={tone(toast.bad ? 'failed' : 'done')}>
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );
}

// --- pieces -----------------------------------------------------------------------------------

function Banner({ col, children }: { col: Column | 'failed'; children: React.ReactNode }) {
  return <div className="tone-chip rounded-lg px-3 py-2 text-xs mb-4 font-content" style={tone(col)}>{children}</div>;
}

function SummaryStrip({ counts, usage, now, onUsage }: { counts: Record<Column, number>; usage: UsageState | null; now: number; onUsage: () => void }) {
  const stats: { col: Column; n: number; label: string }[] = [
    { col: 'needs', n: counts.needs, label: 'need you' },
    { col: 'running', n: counts.running, label: 'running' },
    { col: 'waiting', n: counts.waiting, label: 'waiting' },
    { col: 'queued', n: counts.queued + counts.tonight, label: 'queued' },
  ];
  const limitActive = !!usage?.resetAt && usage.resetAt > now;
  return (
    <div className="grid grid-cols-4 gap-2 md:flex md:flex-wrap md:items-stretch">
      {stats.map((s) => (
        <div key={s.col} className="card-raised rounded-xl px-3 py-2.5 md:min-w-[120px]" style={tone(s.col)}>
          <div className={`text-2xl font-bold leading-none ${s.n ? 'tone-text' : 'text-fg-muted'}`}>{s.n}</div>
          <div className="text-[11px] text-fg-muted mt-1.5 flex items-center gap-1.5 whitespace-nowrap">
            <span className={`w-1.5 h-1.5 rounded-full tone-dot ${s.col === 'running' && s.n ? 'board-pulse' : ''}`} />
            {s.label}
          </div>
        </div>
      ))}
      <button
        onClick={onUsage}
        disabled={!usage}
        className="col-span-4 md:col-span-1 md:flex-1 md:min-w-[240px] card-raised rounded-xl px-3 py-2.5 text-left disabled:cursor-default"
        style={tone(limitActive ? 'waiting' : usage ? 'queued' : 'done')}
      >
        <div className="text-[11px] text-fg-muted flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full tone-dot" />Claude usage limit</div>
        <div className="text-sm mt-1 font-content">
          {!usage ? (
            <span className="text-fg-secondary">No limit hit in the last 24 h</span>
          ) : limitActive ? (
            <span>
              <span className="tone-text font-semibold">Hit {clock(usage.lastHitAt, now)}</span>
              <span className="text-fg-secondary"> · resets {clock(usage.resetAt!, now)} ({rel(usage.resetAt!, now)}), sessions resume on their own</span>
            </span>
          ) : (
            <span>
              <span className="font-semibold text-fg-secondary">Last hit {clock(usage.lastHitAt, now)}</span>
              <span className="text-fg-muted"> · {usage.resetAt ? `reset ${clock(usage.resetAt, now)}` : usage.text ?? 'reset passed'}</span>
            </span>
          )}
        </div>
      </button>
    </div>
  );
}

function BrowserStrip({ browser, now }: { browser: Board['browser']; now: number }) {
  return (
    <div className="mt-3 card-raised rounded-xl px-3 py-2.5 flex items-center gap-3 min-w-0">
      <div className="flex items-center gap-1.5 text-[11px] text-fg-muted shrink-0">
        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
          <circle cx="12" cy="12" r="9" strokeWidth={1.8} />
          <path strokeWidth={1.8} d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
        </svg>
        browser
      </div>
      {!browser.available ? (
        <span className="text-xs text-fg-muted truncate">runner unavailable: {browser.error}</span>
      ) : browser.tasks.length === 0 ? (
        <span className="text-xs text-fg-muted">idle — no browser task running or queued</span>
      ) : (
        <div className="flex gap-2 overflow-x-auto no-scrollbar min-w-0 -my-1 py-1">
          {browser.tasks.map((t) => <BrowserChip key={t.id} t={t} now={now} />)}
        </div>
      )}
    </div>
  );
}

function BrowserChip({ t, now }: { t: BoardBrowserTask; now: number }) {
  const s = BROWSER_STATUS[t.status] ?? { label: t.status, col: 'queued' as Column };
  return (
    <div className="tone-chip rounded-lg px-2.5 py-1 text-xs flex items-center gap-2 shrink-0 max-w-[80vw] md:max-w-[420px]" style={tone(s.col)}>
      <span className={`w-1.5 h-1.5 rounded-full tone-dot shrink-0 ${t.status === 'running' ? 'board-pulse' : ''}`} />
      <span className="font-semibold shrink-0">#{t.id}</span>
      <span className="truncate text-fg font-content" dir="auto">{t.title || '(no prompt)'}</span>
      <span className="shrink-0 opacity-80">{s.label}{t.silent ? ' · hunt' : ''} · {rel(t.updatedAt, now)}</span>
    </div>
  );
}

// --- kanban -----------------------------------------------------------------------------------

interface KanbanProps {
  items: BoardSession[]; counts: Record<Column, number>; now: number; actions: boolean;
  busy: Record<string, string>; run: RunAction; onOpen: (c: BoardSession) => void;
}

function Kanban({ items, counts, now, actions, busy, run, onOpen }: KanbanProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<Column>(() => COLUMNS.find((c) => counts[c] > 0 && c !== 'done') ?? 'needs');
  const byCol = useMemo(() => {
    const m = Object.fromEntries(COLUMNS.map((c) => [c, [] as BoardSession[]])) as Record<Column, BoardSession[]>;
    for (const s of items) m[s.column].push(s);
    return m;
  }, [items]);

  const jump = (c: Column) => {
    setActive(c);
    const el = scroller.current?.querySelector<HTMLElement>(`[data-col="${c}"]`);
    if (el && scroller.current) scroller.current.scrollTo({ left: el.offsetLeft - scroller.current.offsetLeft, behavior: 'smooth' });
  };

  // On a phone the columns snap one at a time: keep the tab in sync with the visible column.
  const onScroll = () => {
    const sc = scroller.current;
    if (!sc) return;
    const cols = Array.from(sc.querySelectorAll<HTMLElement>('[data-col]'));
    const x = sc.scrollLeft + sc.offsetLeft + 40;
    const cur = cols.reduce((best, el) => (el.offsetLeft <= x ? el : best), cols[0]);
    const c = cur?.dataset.col as Column | undefined;
    if (c && c !== active) setActive(c);
  };

  useEffect(() => {
    const sc = scroller.current;
    if (!sc || sc.scrollWidth <= sc.clientWidth + 4 || active === COLUMNS[0]) return;
    const el = sc.querySelector<HTMLElement>(`[data-col="${active}"]`);
    if (el) sc.scrollLeft = el.offsetLeft - sc.offsetLeft;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <div className="flex gap-1.5 overflow-x-auto no-scrollbar mb-3 md:hidden -mx-4 px-4">
        {COLUMNS.map((c) => (
          <button
            key={c}
            onClick={() => jump(c)}
            style={tone(c)}
            className={`shrink-0 rounded-full px-3 py-1.5 text-xs flex items-center gap-1.5 transition-all ${
              active === c ? 'tone-chip font-semibold' : 'text-fg-muted border border-border-subtle bg-surface-secondary'
            }`}
          >
            {COLUMN_META[c].short}
            <span className={`min-w-[1.25rem] rounded-full px-1 text-[10px] leading-4 ${counts[c] ? 'tone-dot' : 'bg-surface-hover'}`}
              style={counts[c] ? { color: 'var(--surface-secondary)' } : undefined}>
              {counts[c]}
            </span>
          </button>
        ))}
      </div>

      <div
        ref={scroller}
        onScroll={onScroll}
        className="flex items-start gap-3 overflow-x-auto snap-x snap-mandatory -mx-4 px-4 pb-2 no-scrollbar md:grid md:grid-cols-3 2xl:grid-cols-6 md:items-start md:overflow-visible md:mx-0 md:px-0"
      >
        {COLUMNS.map((c) => (
          <section key={c} data-col={c} style={tone(c)} className="tone-col rounded-2xl snap-start shrink-0 w-[calc(100vw-2.75rem)] md:w-auto min-w-0 flex flex-col">
            <header className="flex items-center justify-between px-3 pt-3 pb-2">
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full tone-dot ${c === 'running' && byCol[c].length ? 'board-pulse' : ''}`} />
                <span className="text-[11px] font-bold uppercase tracking-[0.12em] text-fg-secondary">{COLUMN_META[c].label}</span>
              </div>
              <span className="text-[11px] tone-text font-semibold">{byCol[c].length}</span>
            </header>
            <div className="flex flex-col gap-2 px-2 pb-2 max-h-[74vh] overflow-y-auto overscroll-contain md:max-h-[64vh]">
              {byCol[c].length === 0 ? (
                <div className="text-[11px] text-fg-muted text-center py-6 border border-dashed border-border-subtle rounded-xl">{COLUMN_META[c].empty}</div>
              ) : (
                byCol[c].map((s) => <SessionCard key={s.key} s={s} now={now} actions={actions} busy={busy[s.key]} run={run} onOpen={() => onOpen(s)} />)
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function SessionCard({ s, now, actions, busy, run, onOpen }: { s: BoardSession; now: number; actions: boolean; busy?: string; run: RunAction; onOpen: () => void }) {
  const reasonCol: Column | 'failed' = s.reason === 'failed' || s.reason === 'stuck' ? 'failed' : s.column;
  const timeLine = (() => {
    if (s.column === 'queued' || s.column === 'tonight') return s.startsAt && s.startsAt > now + 60_000 ? `starts ${clock(s.startsAt, now)} · ${rel(s.startsAt, now)}` : 'starts as soon as a slot frees';
    if (s.reason === 'usage-limit' && s.resetAt) return `resets ${clock(s.resetAt, now)} · ${rel(s.resetAt, now)} · resumes on its own`;
    return null;
  })();
  const quick = actions ? quickActions(s) : [];
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }}
      className={`card-raised tone-bar rounded-xl p-3 text-left w-full cursor-pointer hover:-translate-y-px hover:shadow-md transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${busy ? 'opacity-60' : ''}`}
      style={tone(s.column)}
    >
      <div className="flex items-center gap-1.5 text-[11px] min-w-0">
        <span className="font-bold tone-text shrink-0">{s.source === 'runner' ? `#${s.id}` : 'local'}</span>
        {s.reason && s.reason !== 'night' && (
          <span className="tone-chip rounded-full px-1.5 py-px text-[10px] font-semibold shrink-0" style={tone(reasonCol)}>{REASON_LABEL[s.reason]}</span>
        )}
        {s.night && s.column !== 'tonight' && <span className="tone-chip rounded-full px-1.5 py-px text-[10px] shrink-0" style={tone('tonight')}>night</span>}
        <span className="ml-auto text-fg-muted shrink-0" title={new Date(s.updatedAt).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem' })}>
          {busy ? `${busy}…` : rel(s.column === 'running' ? s.lastActivityAt : s.updatedAt, now)}
        </span>
      </div>
      <div className="mt-1.5 text-[13px] font-semibold leading-snug text-fg font-content line-clamp-2" dir="auto">{s.title}</div>
      {(s.branch || s.project) && (
        <div className="mt-1 text-[11px] text-fg-muted flex items-center gap-1 min-w-0">
          <svg className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
            <circle cx="6" cy="6" r="2.2" strokeWidth={2} /><circle cx="6" cy="18" r="2.2" strokeWidth={2} /><circle cx="18" cy="8" r="2.2" strokeWidth={2} />
            <path strokeWidth={2} d="M6 8.2v7.6M18 10.2c0 4-6 3-11 5.8" />
          </svg>
          <span className="truncate">{s.branch ?? s.project}</span>
        </div>
      )}
      {s.need && s.column !== 'waiting' && (
        <div className="mt-2 text-[12px] font-semibold leading-snug font-content tone-text line-clamp-2" style={tone(reasonCol)} dir="auto">{s.need}</div>
      )}
      {timeLine && <div className="mt-2 text-[11px] tone-text font-semibold">{timeLine}</div>}
      {s.preview && s.column !== 'needs' && (
        <div className="mt-2 text-xs text-fg-secondary font-content whitespace-pre-line line-clamp-3 leading-relaxed" dir="auto">{s.preview}</div>
      )}
      {s.column === 'running' && s.lastActivity && (
        <div className="mt-2 text-[11px] text-fg-muted flex items-center gap-1.5 min-w-0">
          <span className="w-1 h-1 rounded-full tone-dot board-pulse shrink-0" />
          <span className="truncate">{s.lastActivity.text}</span>
        </div>
      )}
      {quick.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5" onClick={(e) => e.stopPropagation()}>
          {quick.map((q) => (
            <button
              key={q.label}
              disabled={!!busy}
              onClick={() => run(s, q.kind, q.body)}
              className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition-all disabled:opacity-50 ${q.primary ? 'btn-accent' : q.danger ? 'btn-raised text-error' : 'btn-raised text-fg-secondary'}`}
            >
              {q.label}
            </button>
          ))}
          <button onClick={onOpen} disabled={!!busy} className="rounded-lg px-2.5 py-1.5 text-[11px] font-semibold btn-raised text-fg-secondary disabled:opacity-50">Reply…</button>
        </div>
      )}
    </div>
  );
}

export const SECURE_BOARD_URL = 'https://brain.chia.so/board';

/**
 * Why the buttons are missing. The actions drive Claude with shell access on the Mac, so the api
 * accepts them only with a Cloudflare Access login, i.e. on brain.chia.so. On the LAN (brain.local,
 * :3333) there is no such login: read-only, with a link to the secure address.
 */
function ReadOnlyNote({ reason }: { reason: string | null }) {
  const [onSecureHost, setOnSecureHost] = useState(false);
  useEffect(() => setOnSecureHost(window.location.hostname === 'brain.chia.so'), []);
  return (
    <div className="mt-3 rounded-xl px-3 py-2.5 text-[12px] text-fg-secondary border border-dashed border-border flex items-start gap-2 font-content">
      <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
        <rect x="5" y="11" width="14" height="9" rx="2" strokeWidth={1.8} /><path strokeWidth={1.8} d="M8 11V8a4 4 0 118 0v3" />
      </svg>
      {onSecureHost ? (
        <span>
          Read-only: your Cloudflare Access login could not be verified ({reason ?? 'unknown'}). Reload the page; if it stays, log in to Access again.
        </span>
      ) : (
        <span>
          Read-only on the home network. Answering, approving, stopping and archiving run Claude with shell access on the Mac, so they work only behind the Cloudflare Access login:{' '}
          <a href={SECURE_BOARD_URL} className="font-semibold underline underline-offset-2 text-fg-secondary">open brain.chia.so/board</a>
        </span>
      )}
    </div>
  );
}
