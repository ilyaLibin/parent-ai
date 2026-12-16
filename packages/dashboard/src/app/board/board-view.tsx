'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { Board, BoardSession, Column, RecurringRow, BoardBrowserTask, UsageState } from './types';
import { clock, rel, tone, COLUMNS, COLUMN_META, REASON_LABEL, BROWSER_STATUS, RUN_TONE } from './format';
import { SessionSheet, HuntRunSheet } from './sheets';

const REFRESH_MS = 25_000;

type Open = { kind: 'session'; card: BoardSession } | { kind: 'hunt-run'; id: number; name: string } | null;

export function BoardView({ initial }: { initial: Board | null }) {
  const [board, setBoard] = useState<Board | null>(initial);
  const [fetchedAt, setFetchedAt] = useState<number>(initial ? Date.now() : 0);
  const [error, setError] = useState<string | null>(initial ? null : 'Loading…');
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => initial?.now ?? Date.now());
  const [open, setOpen] = useState<Open>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/board', { cache: 'no-store' });
      if (!res.ok) throw new Error(`api ${res.status}`);
      setBoard((await res.json()) as Board);
      setFetchedAt(Date.now());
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

  const counts = useMemo(() => {
    const c = Object.fromEntries(COLUMNS.map((k) => [k, 0])) as Record<Column, number>;
    for (const s of board?.sessions.items ?? []) c[s.column]++;
    return c;
  }, [board]);

  return (
    <div className="max-w-[1600px] mx-auto pb-16">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 pr-12 md:pr-0 mb-5">
        <div className="min-w-0">
          <h2 className="text-2xl font-bold tracking-tight">Board</h2>
          <p className="text-xs text-fg-muted mt-1 font-content">Everything running on the Mac mini</p>
        </div>
        <button
          onClick={load}
          className="flex items-center gap-2 text-xs text-fg-muted hover:text-fg rounded-full px-3 py-1.5 border border-border-subtle bg-surface-secondary shrink-0"
          title="Refreshes every 25 s"
        >
          <span
            className={`w-2 h-2 rounded-full tone-dot ${loading ? 'board-pulse' : ''}`}
            style={tone(error && board ? 'waiting' : 'done')}
          />
          {fetchedAt ? `updated ${rel(fetchedAt, now) === 'now' ? 'just now' : rel(fetchedAt, now)}` : 'loading'}
        </button>
      </div>

      {error && board && (
        <Banner col="waiting">Could not refresh ({error}) — showing data from {clock(fetchedAt, now)}.</Banner>
      )}
      {!board ? (
        <div className="text-fg-muted text-sm py-20 text-center">{error === 'Loading…' ? 'Loading…' : `Could not load the board: ${error}`}</div>
      ) : (
        <>
          <SummaryStrip counts={counts} usage={board.usage} now={now} onUsage={() => {
            const card = board.sessions.items.find((s) => s.key === board.usage?.sessionKey);
            if (card) setOpen({ kind: 'session', card });
          }} />
          <BrowserStrip browser={board.browser} now={now} />

          <SectionTitle title="Claude Code sessions" note={board.sessions.available ? `${board.sessions.items.length} this week` : undefined} />
          {board.sessions.available ? (
            <Kanban items={board.sessions.items} counts={counts} now={now} onOpen={(card) => setOpen({ kind: 'session', card })} />
          ) : (
            <Banner col="failed">Sessions unavailable: {board.sessions.error}</Banner>
          )}

          <SectionTitle title="Recurring" note={`${board.recurring.filter((r) => r.enabled).length} on · ${board.recurring.filter((r) => !r.enabled).length} off · Israel time`} />
          <Recurring rows={board.recurring} now={now} onHuntRun={(id, name) => setOpen({ kind: 'hunt-run', id, name })} />
        </>
      )}

      {open?.kind === 'session' && <SessionSheet card={open.card} now={now} onClose={() => setOpen(null)} />}
      {open?.kind === 'hunt-run' && <HuntRunSheet id={open.id} name={open.name} now={now} onClose={() => setOpen(null)} />}
    </div>
  );
}

// --- pieces -----------------------------------------------------------------------------------

function Banner({ col, children }: { col: Column; children: React.ReactNode }) {
  return (
    <div className="tone-chip rounded-lg px-3 py-2 text-xs mb-4 font-content" style={tone(col)}>
      {children}
    </div>
  );
}

function SectionTitle({ title, note }: { title: string; note?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 mt-8 mb-3">
      <h3 className="text-xs font-bold uppercase tracking-[0.14em] text-fg-secondary">{title}</h3>
      {note && <span className="text-[11px] text-fg-muted">{note}</span>}
    </div>
  );
}

function SummaryStrip({ counts, usage, now, onUsage }: { counts: Record<Column, number>; usage: UsageState | null; now: number; onUsage: () => void }) {
  const stats: { col: Column; n: number; label: string }[] = [
    { col: 'waiting', n: counts.waiting, label: 'for you' },
    { col: 'running', n: counts.running, label: 'running' },
    { col: 'queued', n: counts.queued, label: 'queued' },
    { col: 'tonight', n: counts.tonight, label: 'tonight' },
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
        style={tone(limitActive ? 'failed' : usage ? 'waiting' : 'done')}
      >
        <div className="text-[11px] text-fg-muted flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 rounded-full tone-dot" />
          Claude usage limit
        </div>
        <div className="text-sm mt-1 font-content">
          {!usage ? (
            <span className="text-fg-secondary">No limit hit in the last 24 h</span>
          ) : limitActive ? (
            <span>
              <span className="tone-text font-semibold">Hit {clock(usage.lastHitAt, now)}</span>
              <span className="text-fg-secondary"> · resets {clock(usage.resetAt!, now)} ({rel(usage.resetAt!, now)})</span>
            </span>
          ) : (
            <span>
              <span className="tone-text font-semibold">Last hit {clock(usage.lastHitAt, now)}</span>
              <span className="text-fg-secondary"> · {usage.resetAt ? `reset ${clock(usage.resetAt, now)}` : usage.text ?? 'reset passed'}</span>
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

function Kanban({ items, counts, now, onOpen }: { items: BoardSession[]; counts: Record<Column, number>; now: number; onOpen: (c: BoardSession) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<Column>(() => COLUMNS.find((c) => counts[c] > 0 && c !== 'done' && c !== 'failed') ?? 'waiting');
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

  // Start the phone view on the first column that has something to look at.
  useEffect(() => {
    const sc = scroller.current;
    if (!sc || sc.scrollWidth <= sc.clientWidth + 4 || active === COLUMNS[0]) return;
    const el = sc.querySelector<HTMLElement>(`[data-col="${active}"]`);
    if (el) sc.scrollLeft = el.offsetLeft - sc.offsetLeft;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      {/* Tabs: phone only */}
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
        className="flex gap-3 overflow-x-auto snap-x snap-mandatory -mx-4 px-4 pb-2 no-scrollbar md:grid md:grid-cols-3 2xl:grid-cols-6 md:items-start md:overflow-visible md:mx-0 md:px-0"
      >
        {COLUMNS.map((c) => (
          <section
            key={c}
            data-col={c}
            style={tone(c)}
            className="tone-col rounded-2xl snap-start shrink-0 w-[calc(100vw-2.75rem)] md:w-auto min-w-0 flex flex-col"
          >
            <header className="flex items-center justify-between px-3 pt-3 pb-2">
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full tone-dot ${c === 'running' && byCol[c].length ? 'board-pulse' : ''}`} />
                <span className="text-[11px] font-bold uppercase tracking-[0.12em] text-fg-secondary">{COLUMN_META[c].label}</span>
              </div>
              <span className="text-[11px] tone-text font-semibold">{byCol[c].length}</span>
            </header>
            <div className="flex flex-col gap-2 px-2 pb-2 md:max-h-[60vh] md:overflow-y-auto">
              {byCol[c].length === 0 ? (
                <div className="text-[11px] text-fg-muted text-center py-6 border border-dashed border-border-subtle rounded-xl">{COLUMN_META[c].empty}</div>
              ) : (
                byCol[c].map((s) => <SessionCard key={s.key} s={s} now={now} onOpen={() => onOpen(s)} />)
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function SessionCard({ s, now, onOpen }: { s: BoardSession; now: number; onOpen: () => void }) {
  const reasonCol: Column = s.reason === 'stuck' || s.reason === 'usage-limit' ? 'failed' : s.column;
  const timeLine = (() => {
    if (s.column === 'queued' || s.column === 'tonight') return s.startsAt && s.startsAt > now + 60_000 ? `starts ${clock(s.startsAt, now)} · ${rel(s.startsAt, now)}` : 'starts as soon as a slot frees';
    if (s.reason === 'usage-limit') return s.resetAt ? `resets ${clock(s.resetAt, now)} · ${rel(s.resetAt, now)}` : s.limitText ?? 'usage limit';
    return null;
  })();
  return (
    <button
      onClick={onOpen}
      className="card-raised tone-bar rounded-xl p-3 text-left w-full hover:-translate-y-px hover:shadow-md active:translate-y-0 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      style={tone(s.column)}
    >
      <div className="flex items-center gap-1.5 text-[11px] min-w-0">
        <span className="font-bold tone-text shrink-0">{s.source === 'runner' ? `#${s.id}` : 'local'}</span>
        {s.reason && s.reason !== 'night' && (
          <span className="tone-chip rounded-full px-1.5 py-px text-[10px] font-semibold shrink-0" style={tone(reasonCol)}>
            {REASON_LABEL[s.reason]}
          </span>
        )}
        {s.night && s.column !== 'tonight' && <span className="tone-chip rounded-full px-1.5 py-px text-[10px] shrink-0" style={tone('tonight')}>night</span>}
        <span className="ml-auto text-fg-muted shrink-0" title={new Date(s.updatedAt).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem' })}>
          {rel(s.column === 'running' ? s.lastActivityAt : s.updatedAt, now)}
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
      {timeLine && <div className="mt-2 text-[11px] tone-text font-semibold" style={tone(reasonCol)}>{timeLine}</div>}
      {s.preview && (
        <div className="mt-2 text-xs text-fg-secondary font-content whitespace-pre-line line-clamp-3 leading-relaxed" dir="auto">{s.preview}</div>
      )}
      {s.column === 'running' && s.lastActivity && (
        <div className="mt-2 text-[11px] text-fg-muted flex items-center gap-1.5 min-w-0">
          <span className="w-1 h-1 rounded-full tone-dot board-pulse shrink-0" />
          <span className="truncate">{s.lastActivity.text}</span>
        </div>
      )}
    </button>
  );
}

// --- recurring --------------------------------------------------------------------------------

function RunPill({ run, now, onHuntRun, name }: { run: RecurringRow['lastRun']; now: number; name: string; onHuntRun: (id: number, name: string) => void }) {
  if (!run) return <span className="text-fg-muted text-xs">never</span>;
  const col = RUN_TONE[run.status] ?? 'queued';
  const body = (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span className="tone-chip rounded-full px-1.5 py-px text-[10px] font-semibold" style={tone(col)}>{run.status}</span>
      <span className="text-fg-secondary">{clock(run.at, now)}</span>
      {run.href && <span className="text-fg-muted">›</span>}
    </span>
  );
  if (run.href?.startsWith('hunt-run:')) {
    return <button onClick={() => onHuntRun(run.id, name)} className="hover:underline" title={run.error ?? 'Open the run report'}>{body}</button>;
  }
  if (run.href) return <Link href={run.href} className="hover:underline" title={run.error ?? 'Open the run'}>{body}</Link>;
  return <span title={run.error ?? undefined}>{body}</span>;
}

function KindIcon({ row }: { row: RecurringRow }) {
  const col: Column = row.kind === 'hunt' ? 'tonight' : row.kind === 'report' ? 'done' : 'running';
  const label = row.kind === 'hunt' ? (row.hunt?.huntKind === 'price' ? 'price' : 'hunt') : row.kind === 'report' ? 'report' : 'agent';
  return <span className="tone-chip rounded px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide" style={tone(col)}>{label}</span>;
}

function Best({ row }: { row: RecurringRow }) {
  if (!row.hunt) return <span className="text-fg-muted">—</span>;
  const { best, bestUrl, detail } = row.hunt;
  return (
    <div className="min-w-0">
      {best ? (
        bestUrl ? (
          <a href={bestUrl} target="_blank" rel="noreferrer" className="text-xs font-semibold tone-text hover:underline font-content" style={tone('done')} dir="auto">{best}</a>
        ) : (
          <span className="text-xs font-semibold text-fg-secondary font-content" dir="auto">{best}</span>
        )
      ) : null}
      {detail && <div className="text-[11px] text-fg-muted font-content truncate" dir="auto" title={detail}>{detail}</div>}
    </div>
  );
}

function Recurring({ rows, now, onHuntRun }: { rows: RecurringRow[]; now: number; onHuntRun: (id: number, name: string) => void }) {
  if (!rows.length) return <p className="text-fg-muted text-sm">No scheduled jobs.</p>;
  return (
    <>
      {/* Phone: cards */}
      <div className="md:hidden flex flex-col gap-2">
        {rows.map((r) => (
          <div key={r.key} className={`card-raised rounded-xl p-3 ${r.enabled ? '' : 'opacity-55'}`}>
            <div className="flex items-center gap-2 min-w-0">
              <KindIcon row={r} />
              <span className="font-semibold text-[13px] truncate font-content" dir="auto">{r.name}</span>
              {!r.enabled && <span className="ml-auto text-[10px] text-fg-muted border border-border-subtle rounded-full px-1.5 shrink-0">off</span>}
            </div>
            <div className="mt-1.5 text-[11px] text-fg-secondary">{r.scheduleText}</div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-fg-muted">next</div>
                <div className="text-xs">{r.nextRunAt ? <>{clock(r.nextRunAt, now)} <span className="text-fg-muted">· {rel(r.nextRunAt, now)}</span></> : <span className="text-fg-muted">—</span>}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-fg-muted">last</div>
                <RunPill run={r.lastRun} now={now} name={r.name} onHuntRun={onHuntRun} />
              </div>
            </div>
            {r.hunt && (r.hunt.best || r.hunt.detail) && (
              <div className="mt-2 pt-2 border-t border-border-subtle"><Best row={r} /></div>
            )}
          </div>
        ))}
      </div>

      {/* Desktop: table */}
      <div className="hidden md:block card-raised rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[10px] uppercase tracking-[0.12em] text-fg-muted border-b border-border">
              <th className="py-2.5 px-4 font-semibold">Job</th>
              <th className="py-2.5 px-3 font-semibold">Schedule</th>
              <th className="py-2.5 px-3 font-semibold">Next run</th>
              <th className="py-2.5 px-3 font-semibold">Last run</th>
              <th className="py-2.5 px-3 font-semibold">Best so far</th>
              <th className="py-2.5 px-4 font-semibold text-right">State</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={`border-b border-border-subtle last:border-0 hover:bg-surface-hover/60 transition-colors ${r.enabled ? '' : 'opacity-55'}`}>
                <td className="py-2.5 px-4 max-w-[280px]">
                  <div className="flex items-center gap-2 min-w-0">
                    <KindIcon row={r} />
                    <span className="truncate font-semibold text-[13px] font-content" dir="auto" title={r.name}>{r.name}</span>
                  </div>
                </td>
                <td className="py-2.5 px-3 text-xs text-fg-secondary" title={r.schedule ?? undefined}>{r.scheduleText}</td>
                <td className="py-2.5 px-3 text-xs whitespace-nowrap">
                  {r.nextRunAt ? <>{clock(r.nextRunAt, now)} <span className="text-fg-muted">· {rel(r.nextRunAt, now)}</span></> : <span className="text-fg-muted">—</span>}
                </td>
                <td className="py-2.5 px-3 whitespace-nowrap"><RunPill run={r.lastRun} now={now} name={r.name} onHuntRun={onHuntRun} /></td>
                <td className="py-2.5 px-3 max-w-[300px]"><Best row={r} /></td>
                <td className="py-2.5 px-4 text-right">
                  <span className={`inline-flex items-center gap-1.5 text-[11px] ${r.enabled ? 'tone-text' : 'text-fg-muted'}`} style={tone('done')}>
                    <span className={`w-1.5 h-1.5 rounded-full ${r.enabled ? 'tone-dot' : 'bg-fg-muted'}`} />
                    {r.enabled ? 'on' : r.hunt && r.hunt.status !== 'active' ? r.hunt.status : 'off'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
