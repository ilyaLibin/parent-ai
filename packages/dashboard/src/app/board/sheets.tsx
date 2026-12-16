'use client';

import { useEffect, useState } from 'react';
import type { Activity, BoardSession, Column } from './types';
import { clock, rel, tone, COLUMN_META, REASON_LABEL, RUN_TONE } from './format';

// Read-only detail sheets: a bottom sheet on a phone, a side drawer on a desktop.

function Sheet({ title, sub, col, onClose, children }: { title: string; sub?: React.ReactNode; col: Column; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" onClick={onClose} />
      <div
        style={tone(col)}
        className="absolute inset-x-0 bottom-0 max-h-[88vh] rounded-t-2xl md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-[580px] md:rounded-none md:rounded-l-2xl bg-surface-secondary border border-border shadow-2xl flex flex-col"
      >
        <div className="md:hidden flex justify-center pt-2"><span className="w-10 h-1 rounded-full bg-border" /></div>
        <div className="flex items-start gap-3 px-5 pt-3 md:pt-5 pb-3 border-b border-border-subtle tone-bar">
          <div className="min-w-0 flex-1">
            <div className="text-base font-bold leading-snug font-content" dir="auto">{title}</div>
            {sub && <div className="mt-1 text-[11px] text-fg-muted flex flex-wrap items-center gap-x-2 gap-y-1">{sub}</div>}
          </div>
          <button onClick={onClose} className="btn-raised rounded-lg p-1.5 text-fg-muted hover:text-fg shrink-0" aria-label="Close">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeWidth={2} d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
        <div className="overflow-y-auto px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] flex-1">{children}</div>
      </div>
    </div>
  );
}

function Block({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="mb-5">
      <h4 className="text-[10px] font-bold uppercase tracking-[0.14em] text-fg-muted mb-2">{label}</h4>
      {children}
    </section>
  );
}

function Meta({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 mb-5">
      {items.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-[10px] uppercase tracking-wider text-fg-muted">{k}</dt>
          <dd className="text-xs text-fg truncate">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Plain text: markdown emphasis markers dropped (the replies are written for Telegram/markdown). */
const plain = (t: string) => t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, '');

const Prose = ({ text }: { text: string }) => (
  <div className="text-[13px] leading-relaxed whitespace-pre-wrap break-words font-content text-fg bg-inset rounded-xl p-3 border border-border-subtle" dir="auto">{plain(text)}</div>
);

const KIND_ICON: Record<string, string> = { tool: '›', text: '“', result: '✓', error: '!', user: '•' };

function ActivityList({ items, now }: { items: Activity[]; now: number }) {
  if (!items.length) return <p className="text-xs text-fg-muted">No activity recorded.</p>;
  return (
    <ol className="relative border-l border-border-subtle ml-1.5">
      {items.map((a, i) => {
        const col: Column = a.kind === 'error' ? 'failed' : a.kind === 'result' ? 'done' : a.kind === 'user' ? 'tonight' : a.kind === 'text' ? 'waiting' : 'running';
        return (
          <li key={i} className="pl-4 pb-2.5 relative" style={tone(col)}>
            <span className="absolute -left-[5px] top-1 w-2.5 h-2.5 rounded-full tone-dot ring-2 ring-[var(--surface-secondary)]" />
            <div className="text-[10px] text-fg-muted">{clock(a.at, now)} · {a.kind} <span className="tone-text">{KIND_ICON[a.kind] ?? ''}</span></div>
            <div className="text-xs text-fg-secondary break-words font-content" dir="auto">{a.text}</div>
          </li>
        );
      })}
    </ol>
  );
}

function useJson<T>(url: string): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    let live = true;
    fetch(url, { cache: 'no-store' })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error ?? `${r.status}`);
        if (live) setState({ data: body as T, error: null });
      })
      .catch((e) => live && setState({ data: null, error: e instanceof Error ? e.message : String(e) }));
    return () => { live = false; };
  }, [url]);
  return state;
}

interface SessionDetail {
  lastText?: string | null; error?: string | null; prompt?: string | null; activity?: Activity[];
  messages?: { role: string; at: string | null; text: string }[];
}

export function SessionSheet({ card, now, onClose }: { card: BoardSession; now: number; onClose: () => void }) {
  const { data, error } = useJson<SessionDetail>(`/api/board/sessions/${encodeURIComponent(card.key)}`);
  const [showPrompt, setShowPrompt] = useState(false);
  const sub = (
    <>
      <span className="tone-chip rounded-full px-1.5 py-px font-semibold" style={tone(card.column)}>{COLUMN_META[card.column].label}</span>
      {card.reason && <span>{REASON_LABEL[card.reason]}</span>}
      <span>{card.source === 'runner' ? `#${card.id}` : 'local session (read-only)'}</span>
    </>
  );
  return (
    <Sheet title={card.title} sub={sub} col={card.column} onClose={onClose}>
      <Meta items={[
        ['branch', card.branch ?? card.project ?? '—'],
        ['status', card.status],
        ['started', card.createdAt ? `${clock(card.createdAt, now)} · ${rel(card.createdAt, now)}` : '—'],
        ['updated', `${clock(card.updatedAt, now)} · ${rel(card.updatedAt, now)}`],
        ...(card.startsAt ? [['starts', `${clock(card.startsAt, now)} · ${rel(card.startsAt, now)}`] as [string, string]] : []),
        ...(card.resetAt ? [['limit resets', `${clock(card.resetAt, now)} · ${rel(card.resetAt, now)}`] as [string, string]] : []),
        ...(card.turns !== null ? [['turns · cost', `${card.turns} · $${(card.costUsd ?? 0).toFixed(2)}`] as [string, string]] : []),
      ]} />
      {error && <p className="text-xs text-error mb-4">Could not load the details: {error}</p>}
      {!data && !error && <p className="text-xs text-fg-muted mb-4 board-pulse">Loading…</p>}
      {data && (
        <>
          {data.error && <Block label="Error"><div className="text-xs text-error whitespace-pre-wrap break-words font-content" dir="auto">{data.error}</div></Block>}
          {data.lastText && <Block label="Last reply"><Prose text={data.lastText} /></Block>}
          {data.messages && (
            <Block label="Recent messages">
              <div className="flex flex-col gap-2">
                {data.messages.map((m, i) => (
                  <div key={i} className={`rounded-xl px-3 py-2 text-xs font-content whitespace-pre-wrap break-words ${m.role === 'user' ? 'bg-accent-subtle ml-6' : 'bg-inset mr-6'}`} dir="auto">
                    <div className="text-[10px] text-fg-muted mb-0.5">{m.role}{m.at ? ` · ${clock(Date.parse(m.at), now)}` : ''}</div>
                    {m.text}
                  </div>
                ))}
              </div>
            </Block>
          )}
          {data.activity && <Block label="Recent activity"><ActivityList items={data.activity} now={now} /></Block>}
          {data.prompt && (
            <Block label="Task">
              <button onClick={() => setShowPrompt((v) => !v)} className="text-[11px] text-accent hover:underline mb-2">{showPrompt ? 'hide' : 'show the original prompt'}</button>
              {showPrompt && <Prose text={data.prompt} />}
            </Block>
          )}
        </>
      )}
    </Sheet>
  );
}

interface HuntRunDetail {
  id: number; status: string; trigger: string; error: string | null; startedAt: number; finishedAt: number | null;
  skillVersionIn: number | null; skillVersionOut: number | null;
  report: null | {
    summary?: string; learned?: string[]; availability?: string | null;
    sites?: { name: string; url: string | null; status: string; listingsSeen: number | null; note: string | null }[];
    listings?: { url: string; title: string | null; price: string | null; location: string | null; verdict: string; reason: string | null }[];
    offers?: { airline: string | null; route: string | null; departDate: string | null; returnDate: string | null; total: number; currency: string; complete: boolean; url: string | null; priceText?: string | null }[];
  };
}

const VERDICT_TONE: Record<string, Column> = { match: 'done', maybe: 'waiting', rejected: 'queued' };
const SITE_TONE: Record<string, Column> = { ok: 'done', no_results: 'queued', login_required: 'waiting', blocked: 'failed', error: 'failed' };

export function HuntRunSheet({ id, name, now, onClose }: { id: number; name: string; now: number; onClose: () => void }) {
  const { data, error } = useJson<HuntRunDetail>(`/api/hunt-runs/${id}`);
  const col: Column = data ? RUN_TONE[data.status === 'done' ? 'ok' : data.status] ?? 'queued' : 'tonight';
  const r = data?.report;
  const offers = (r?.offers ?? []).slice().sort((a, b) => Number(b.complete) - Number(a.complete) || a.total - b.total);
  return (
    <Sheet title={name} sub={<><span>run #{id}</span>{data && <span className="tone-chip rounded-full px-1.5 py-px font-semibold" style={tone(col)}>{data.status}</span>}</>} col={col} onClose={onClose}>
      {error && <p className="text-xs text-error">Could not load the run: {error}</p>}
      {!data && !error && <p className="text-xs text-fg-muted board-pulse">Loading…</p>}
      {data && (
        <>
          <Meta items={[
            ['started', `${clock(data.startedAt, now)} · ${rel(data.startedAt, now)}`],
            ['took', data.finishedAt ? `${Math.max(1, Math.round((data.finishedAt - data.startedAt) / 60_000))} min` : 'running'],
            ['trigger', data.trigger],
            ['skill', `v${data.skillVersionIn ?? '?'} → v${data.skillVersionOut ?? data.skillVersionIn ?? '?'}`],
          ]} />
          {data.error && <Block label="Error"><div className="text-xs text-error whitespace-pre-wrap break-words font-content" dir="auto">{data.error}</div></Block>}
          {r?.summary && <Block label="Summary"><Prose text={r.summary} /></Block>}
          {offers.length > 0 && (
            <Block label="Prices">
              <div className="flex flex-col gap-1.5">
                {offers.slice(0, 12).map((o, i) => (
                  <a key={i} href={o.url ?? undefined} target="_blank" rel="noreferrer" className={`flex items-center gap-2 rounded-lg px-3 py-2 bg-inset text-xs ${o.complete ? '' : 'opacity-60'}`}>
                    <span className="font-semibold tone-text w-20 shrink-0" style={tone(i === 0 && o.complete ? 'done' : 'queued')}>
                      {o.currency === 'ILS' ? `₪${Math.round(o.total).toLocaleString('en-US')}` : `${Math.round(o.total)} ${o.currency}`}
                    </span>
                    <span className="truncate text-fg-secondary">{[o.airline, o.route, o.departDate && `${o.departDate}${o.returnDate ? ` → ${o.returnDate}` : ''}`].filter(Boolean).join(' · ')}</span>
                    {!o.complete && <span className="ml-auto text-[10px] text-fg-muted shrink-0">incomplete</span>}
                  </a>
                ))}
              </div>
            </Block>
          )}
          {r?.availability && <Block label="Availability"><Prose text={r.availability} /></Block>}
          {(r?.listings?.length ?? 0) > 0 && (
            <Block label="Listings">
              <div className="flex flex-col gap-1.5">
                {r!.listings!.slice(0, 30).map((l, i) => (
                  <a key={i} href={l.url} target="_blank" rel="noreferrer" className="block rounded-lg px-3 py-2 bg-inset text-xs hover:bg-surface-hover" style={tone(VERDICT_TONE[l.verdict] ?? 'queued')}>
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="tone-chip rounded-full px-1.5 py-px text-[10px] font-semibold shrink-0">{l.verdict}</span>
                      <span className="truncate font-content font-semibold" dir="auto">{l.title ?? l.url}</span>
                      {l.price && <span className="ml-auto shrink-0 text-fg-secondary font-content" dir="auto">{l.price}</span>}
                    </div>
                    {l.reason && <div className="mt-1 text-[11px] text-fg-muted font-content" dir="auto">{l.reason}</div>}
                  </a>
                ))}
              </div>
            </Block>
          )}
          {(r?.sites?.length ?? 0) > 0 && (
            <Block label="Sites checked">
              <div className="flex flex-col gap-1">
                {r!.sites!.map((s, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs" style={tone(SITE_TONE[s.status] ?? 'queued')}>
                    <span className="w-1.5 h-1.5 rounded-full tone-dot mt-1.5 shrink-0" />
                    <div className="min-w-0">
                      <span className="font-semibold">{s.name}</span>
                      <span className="text-fg-muted"> · {s.status.replace('_', ' ')}{s.listingsSeen !== null ? ` · ${s.listingsSeen} seen` : ''}</span>
                      {s.note && <div className="text-[11px] text-fg-muted font-content" dir="auto">{s.note}</div>}
                    </div>
                  </div>
                ))}
              </div>
            </Block>
          )}
          {(r?.learned?.length ?? 0) > 0 && (
            <Block label="Learned">
              <ul className="list-disc pl-5 text-xs text-fg-secondary font-content space-y-1" dir="auto">
                {r!.learned!.map((l, i) => <li key={i}>{l}</li>)}
              </ul>
            </Block>
          )}
        </>
      )}
    </Sheet>
  );
}
