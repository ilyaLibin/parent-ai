'use client';

import { useEffect, useRef, useState } from 'react';
import type { Activity, BoardSession, Column, RunAction } from './types';
import { clock, rel, tone, COLUMN_META, REASON_LABEL } from './format';
import { quickActions } from './actions';

// The session detail: a bottom sheet on a phone, a side drawer on a desktop. Read-only on the
// LAN; through Cloudflare Access it also answers / approves / stops / archives.

function Sheet({ title, sub, col, onClose, footer, children }: { title: string; sub?: React.ReactNode; col: Column; onClose: () => void; footer?: React.ReactNode; children: React.ReactNode }) {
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
        className="absolute inset-x-0 bottom-0 max-h-[90vh] rounded-t-2xl md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-[580px] md:rounded-none md:rounded-l-2xl bg-surface-secondary border border-border shadow-2xl flex flex-col"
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
        <div className="overflow-y-auto px-5 py-4 flex-1">{children}</div>
        {footer && <div className="border-t border-border-subtle px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-surface-secondary">{footer}</div>}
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

function ActivityList({ items, now }: { items: Activity[]; now: number }) {
  if (!items.length) return <p className="text-xs text-fg-muted">No activity recorded.</p>;
  return (
    <ol className="relative border-l border-border-subtle ml-1.5">
      {items.map((a, i) => {
        const owner = a.kind === 'user' && a.text.startsWith('owner:');
        const col: Column | 'failed' = a.kind === 'error' ? 'failed' : a.kind === 'result' ? 'done' : owner ? 'needs' : a.kind === 'user' ? 'tonight' : a.kind === 'text' ? 'queued' : 'running';
        return (
          <li key={i} className="pl-4 pb-2.5 relative" style={tone(col)}>
            <span className="absolute -left-[5px] top-1 w-2.5 h-2.5 rounded-full tone-dot ring-2 ring-[var(--surface-secondary)]" />
            <div className="text-[10px] text-fg-muted">{clock(a.at, now)} · {owner ? 'you' : a.kind}</div>
            <div className={`text-xs break-words font-content ${owner ? 'tone-text font-semibold' : 'text-fg-secondary'}`} dir="auto">{owner ? a.text.replace(/^owner:\s*/, '') : a.text}</div>
          </li>
        );
      })}
    </ol>
  );
}

interface SessionDetail {
  lastText?: string | null; error?: string | null; prompt?: string | null; activity?: Activity[];
  messages?: { role: string; at: string | null; text: string }[];
}

function useDetail(key: string, version: number) {
  const [state, setState] = useState<{ data: SessionDetail | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    let live = true;
    fetch(`/api/board/sessions/${encodeURIComponent(key)}`, { cache: 'no-store' })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error ?? `${r.status}`);
        if (live) setState({ data: body as SessionDetail, error: null });
      })
      .catch((e) => live && setState((s) => ({ data: s.data, error: e instanceof Error ? e.message : String(e) })));
    return () => { live = false; };
  }, [key, version]);
  return state;
}

function Composer({ card, busy, run }: { card: BoardSession; busy?: string; run: RunAction }) {
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const resume = card.column === 'done';
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setErr(null);
    const e = await run(card, 'message', { text: t });
    if (e) setErr(e);
    else setText('');
  };
  return (
    <div>
      <div className="flex items-end gap-2">
        <textarea
          ref={ref}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}
          rows={2}
          maxLength={4000}
          dir="auto"
          placeholder={resume ? 'Resume with a new instruction…' : card.reason === 'failed' ? 'Tell it how to continue…' : 'Answer or give a new instruction…'}
          className="input-inset flex-1 rounded-xl px-3 py-2 text-[13px] font-content resize-none max-h-40 leading-relaxed"
        />
        <button onClick={send} disabled={!text.trim() || !!busy} className="btn-accent rounded-xl px-4 py-2.5 text-xs font-semibold disabled:opacity-40 shrink-0">
          {busy === 'message' ? 'Sending…' : 'Send'}
        </button>
      </div>
      {err && <p className="text-[11px] text-error mt-1.5">{err}</p>}
      <p className="text-[10px] text-fg-muted mt-1.5">Continues the same Claude session and worktree, like message_claude_session.</p>
    </div>
  );
}

export function SessionSheet({ card, now, actions, busy, run, onClose }: { card: BoardSession; now: number; actions: boolean; busy?: string; run: RunAction; onClose: () => void }) {
  // Re-read the detail whenever the card changes (after an action, or the 25 s refresh).
  const { data, error } = useDetail(card.key, card.updatedAt);
  const [showPrompt, setShowPrompt] = useState(false);
  const quick = actions ? quickActions(card).filter((q) => q.kind !== 'stop') : [];
  const reasonCol: Column | 'failed' = card.reason === 'failed' || card.reason === 'stuck' ? 'failed' : card.column;

  const footer = card.source !== 'runner' ? (
    actions && card.column === 'needs' ? (
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-fg-muted">Local session — answer it in its own terminal.</span>
        <button onClick={() => run(card, 'archive', {})} className="btn-raised rounded-lg px-3 py-1.5 text-[11px] font-semibold text-fg-secondary">Archive</button>
      </div>
    ) : null
  ) : !actions ? (
    <p className="text-[11px] text-fg-muted text-center">
      Read-only on the home network —{' '}
      <a href="https://brain.chia.so/board" className="font-semibold underline underline-offset-2 text-fg-secondary">open brain.chia.so/board</a>{' '}
      to answer, approve or stop.
    </p>
  ) : (
    <div className="flex flex-col gap-2.5">
      {(quick.length > 0 || card.canStop || card.column !== 'done' || card.archived) && (
        <div className="flex flex-wrap gap-1.5">
          {quick.map((q) => (
            <button key={q.label} disabled={!!busy} onClick={() => run(card, q.kind, q.body)}
              className={`rounded-lg px-3 py-1.5 text-[11px] font-semibold disabled:opacity-50 ${q.primary ? 'btn-accent' : 'btn-raised text-fg-secondary'}`}>
              {q.label}
            </button>
          ))}
          {card.column !== 'done' && !quick.some((q) => q.kind === 'archive') && (
            <button disabled={!!busy} onClick={() => run(card, 'archive', {})} className="btn-raised rounded-lg px-3 py-1.5 text-[11px] font-semibold text-fg-secondary disabled:opacity-50">Close · move to Done</button>
          )}
          {card.archived && (
            <button disabled={!!busy} onClick={() => run(card, 'unarchive', {})} className="btn-raised rounded-lg px-3 py-1.5 text-[11px] font-semibold text-fg-secondary disabled:opacity-50">Back on the board</button>
          )}
          {(card.canStop || card.column === 'needs') && (
            <button disabled={!!busy} onClick={() => { if (!card.canStop || confirm(`Stop #${card.id} now?`)) run(card, 'stop', {}); }}
              className="btn-raised rounded-lg px-3 py-1.5 text-[11px] font-semibold text-error disabled:opacity-50 ml-auto">
              Stop
            </button>
          )}
        </div>
      )}
      {card.canMessage && <Composer card={card} busy={busy} run={run} />}
      {!card.canMessage && card.status === 'running' && <p className="text-[11px] text-fg-muted">Working — you can answer when this turn ends.</p>}
      {!card.canMessage && card.status === 'queued' && <p className="text-[11px] text-fg-muted">Queued — it starts on its own.</p>}
    </div>
  );

  const sub = (
    <>
      <span className="tone-chip rounded-full px-1.5 py-px font-semibold" style={tone(card.column)}>{COLUMN_META[card.column].label}</span>
      {card.reason && <span>{REASON_LABEL[card.reason]}</span>}
      <span>{card.source === 'runner' ? `#${card.id}` : 'local session (read-only)'}</span>
    </>
  );
  return (
    <Sheet title={card.title} sub={sub} col={card.column} onClose={onClose} footer={footer}>
      {card.need && (
        <div className="tone-chip rounded-xl px-3 py-2 text-[13px] font-semibold mb-4 font-content" style={tone(reasonCol)} dir="auto">{card.need}</div>
      )}
      <Meta items={[
        ['branch', card.branch ?? card.project ?? '—'],
        ['status', card.status],
        ['started', card.createdAt ? `${clock(card.createdAt, now)} · ${rel(card.createdAt, now)}` : '—'],
        ['updated', `${clock(card.updatedAt, now)} · ${rel(card.updatedAt, now)}`],
        ...(card.startsAt ? [['starts', `${clock(card.startsAt, now)} · ${rel(card.startsAt, now)}`] as [string, string]] : []),
        ...(card.resetAt ? [['limit resets', `${clock(card.resetAt, now)} · ${rel(card.resetAt, now)}`] as [string, string]] : []),
        ...(card.turns !== null ? [['turns · cost', `${card.turns} · $${(card.costUsd ?? 0).toFixed(2)}`] as [string, string]] : []),
      ]} />
      {error && !data && <p className="text-xs text-error mb-4">Could not load the details: {error}</p>}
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
