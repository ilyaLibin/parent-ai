'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

interface IdeaItem {
  id: number;
  collectionId: number;
  collectionName: string;
  type: string;
  title: string;
  summary: string | null;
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

interface MiniApp {
  ready: () => void;
  expand: () => void;
  disableVerticalSwipes?: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  openLink?: (url: string) => void;
  initDataUnsafe?: { user?: { first_name?: string; username?: string } };
  HapticFeedback?: { impactOccurred: (s: 'light' | 'medium') => void };
}

const SLIDE_MS = 3500;
const NEAR_CARDS = 2;
const VOTER_KEY = 'ideas.voter';

// Typed locally: the recipe feed declares window.Telegram with a different subset.
const tg = (): MiniApp | undefined =>
  typeof window !== 'undefined' ? (window as unknown as { Telegram?: { WebApp?: MiniApp } }).Telegram?.WebApp : undefined;
const api = (path: string) => `/api${path}`;
const stop = (e: React.SyntheticEvent) => e.stopPropagation();

function openLink(url: string) {
  const app = tg();
  if (app?.openLink) app.openLink(url);
  else window.open(url, '_blank', 'noopener');
}

const TITLES: Record<string, string> = { kids: 'מה עושים עם הילדים', trip: 'טיולים', food: 'אוכל', gear: 'ציוד', diy: 'DIY', home: 'בית', shopping: 'קניות' };

// Friendly labels for common detail keys; others show as they are.
const DETAIL_LABELS: Record<string, string> = {
  hours: 'שעות', price: 'מחיר', cost: 'עלות', ageFrom: 'מגיל', ages: 'גילאים', duration: 'משך', season: 'עונה',
  booking: 'הזמנה', tips: 'טיפים', parking: 'חניה', route: 'מסלול', materials: 'חומרים', material: 'חומר',
  quantity: 'כמות', difficulty: 'קושי', indoor: 'בפנים', outdoor: 'בחוץ', location: 'מיקום',
};

// --- Icons (inline SVG, no emoji, like the recipe feed) -------------------------

type IconProps = { className?: string; filled?: boolean };
const svg = (className = 'w-5 h-5') => ({
  className, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
  strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true,
});
const ThumbUp = ({ className, filled }: IconProps) => (
  <svg {...svg(className)} fill={filled ? 'currentColor' : 'none'}><path d="M7 10v11H3V10h4zM7 10l4-8a2 2 0 0 1 3 2l-1 5h6a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 17.6 21H7" /></svg>
);
const ThumbDown = ({ className, filled }: IconProps) => (
  <svg {...svg(className)} fill={filled ? 'currentColor' : 'none'}><path d="M17 14V3h4v11h-4zM17 14l-4 8a2 2 0 0 1-3-2l1-5H5a2 2 0 0 1-2-2.3l1.4-8A2 2 0 0 1 6.4 3H17" /></svg>
);
const PinIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M12 21s-7-6.1-7-11a7 7 0 0 1 14 0c0 4.9-7 11-7 11z" /><circle cx="12" cy="10" r="2.5" /></svg>
);
const InfoIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.01" /></svg>
);
const TagsIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M4 6h16M4 12h16M4 18h10" /></svg>
);
const CloseIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M18 6 6 18M6 6l12 12" /></svg>
);
const PlayIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M6 4l14 8-14 8z" /></svg>
);

// --- Voter -----------------------------------------------------------------

/** Who is voting: the Telegram user's first name, else a name typed once on this device. */
function useVoter(): [string | null, (name: string) => void] {
  const [voter, setVoter] = useState<string | null>(null);
  useEffect(() => {
    const fromTg = tg()?.initDataUnsafe?.user?.first_name;
    const saved = localStorage.getItem(VOTER_KEY);
    setVoter(saved || fromTg || null);
    // Telegram's script may load after this runs
    const t = setTimeout(() => {
      const late = tg()?.initDataUnsafe?.user?.first_name;
      if (!localStorage.getItem(VOTER_KEY) && late) setVoter(late);
    }, 800);
    return () => clearTimeout(t);
  }, []);
  const save = useCallback((name: string) => {
    localStorage.setItem(VOTER_KEY, name);
    setVoter(name);
  }, []);
  return [voter, save];
}

// --- Cards -------------------------------------------------------------------

function Slideshow({ item, active }: { item: IdeaItem; active: boolean }) {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!active || item.images.length < 2) return;
    const t = setInterval(() => setIndex((i) => (i + 1) % item.images.length), SLIDE_MS);
    return () => clearInterval(t);
  }, [active, item.images.length]);
  if (!item.images.length) return <div className="absolute inset-0 bg-gradient-to-b from-emerald-900 to-neutral-950" />;
  return (
    <>
      {item.images.map((path, i) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={path}
          src={api(path)}
          alt=""
          className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-1000 ${i === index ? 'opacity-100' : 'opacity-0'}`}
        />
      ))}
      {item.images.length > 1 && (
        <div className="absolute top-[calc(env(safe-area-inset-top)+3.75rem)] inset-x-0 flex justify-center gap-1.5">
          {item.images.map((p, i) => (
            <span key={p} className={`h-1 rounded-full transition-all ${i === index ? 'w-5 bg-white' : 'w-1.5 bg-white/50'}`} />
          ))}
        </div>
      )}
    </>
  );
}

function VoteButtons({ item, voter, onVote }: { item: IdeaItem; voter: string | null; onVote: (value: number) => void }) {
  const mine = item.votes.find((v) => v.voter === voter)?.value ?? 0;
  const ups = item.votes.filter((v) => v.value > 0).length;
  const downs = item.votes.filter((v) => v.value < 0).length;
  const btn = 'inline-flex items-center gap-1.5 rounded-full px-4 py-3 text-base font-semibold active:scale-95 transition';
  return (
    <>
      <button
        onClick={(e) => { e.stopPropagation(); onVote(mine === 1 ? 0 : 1); }}
        onPointerDown={stop}
        aria-label="אהבתי"
        className={`${btn} ${mine === 1 ? 'bg-emerald-400 text-black' : 'bg-white/15 backdrop-blur'}`}
      >
        <ThumbUp filled={mine === 1} /> {ups || ''}
      </button>
      <button
        onClick={(e) => { e.stopPropagation(); onVote(mine === -1 ? 0 : -1); }}
        onPointerDown={stop}
        aria-label="לא בשבילנו"
        className={`${btn} ${mine === -1 ? 'bg-rose-400 text-black' : 'bg-white/15 backdrop-blur'}`}
      >
        <ThumbDown filled={mine === -1} /> {downs || ''}
      </button>
    </>
  );
}

function Card({ item, index, active, near, voter, onVote, onOpen }: {
  item: IdeaItem; index: number; active: boolean; near: boolean; voter: string | null;
  onVote: (value: number) => void; onOpen: () => void;
}) {
  return (
    <section data-index={index} className="relative h-[100dvh] w-full snap-start snap-always overflow-hidden bg-black select-none" onClick={onOpen}>
      {near && <Slideshow item={item} active={active} />}
      <div
        dir="rtl"
        className="absolute inset-x-0 bottom-0 px-5 pt-28 pb-[max(1.5rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black/95 via-black/60 to-transparent text-white font-sans"
      >
        <div className="text-xs text-white/70 mb-1">{item.collectionName}</div>
        <h2 className="text-2xl font-bold leading-tight">{item.title}</h2>
        {item.region && (
          <div className="mt-1 text-sm text-white/80 inline-flex items-center gap-1"><PinIcon className="w-4 h-4" /> {item.region}</div>
        )}
        {item.summary && <p className="mt-2 text-[15px] leading-snug text-white/90 line-clamp-3">{item.summary}</p>}
        <div className="flex gap-2 items-center mt-4 flex-wrap">
          <VoteButtons item={item} voter={voter} onVote={onVote} />
          {item.mapsUrl && (
            <button
              onClick={(e) => { e.stopPropagation(); openLink(item.mapsUrl!); }}
              onPointerDown={stop}
              className="inline-flex items-center gap-1.5 rounded-full px-4 py-3 text-base bg-white text-black font-semibold active:scale-95 transition"
            >
              <PinIcon /> מפה
            </button>
          )}
          <button
            onClick={(e) => { e.stopPropagation(); onOpen(); }}
            onPointerDown={stop}
            aria-label="פרטים"
            className="inline-flex items-center gap-1.5 rounded-full px-4 py-3 text-base bg-white/15 backdrop-blur active:scale-95 transition"
          >
            <InfoIcon /> פרטים
          </button>
        </div>
      </div>
    </section>
  );
}

function DetailSheet({ item, onClose }: { item: IdeaItem; onClose: () => void }) {
  const details = Object.entries(item.details).filter(([, v]) => v !== null && v !== '' && !(Array.isArray(v) && !v.length));
  return (
    <div className="fixed inset-0 z-[60] bg-black/60" onClick={onClose}>
      <div
        dir="rtl"
        onClick={stop}
        className="absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-3xl bg-neutral-950 text-white font-sans px-5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      >
        <div className="flex items-start justify-between mb-1">
          <h2 className="text-xl font-bold">{item.title}</h2>
          <button onClick={onClose} className="p-1" aria-label="סגור"><CloseIcon className="w-6 h-6" /></button>
        </div>
        <div className="text-sm text-white/60 mb-3">{[item.collectionName, item.region].filter(Boolean).join(' · ')}</div>
        {item.summary && <p className="mb-4 text-[15px] leading-relaxed">{item.summary}</p>}
        {details.length > 0 && (
          <dl className="mb-4 space-y-2 text-[15px]">
            {details.map(([k, v]) => (
              <div key={k}>
                <dt className="text-white/50 text-sm">{DETAIL_LABELS[k] ?? k}</dt>
                <dd>{Array.isArray(v) ? v.join(' · ') : typeof v === 'boolean' ? (v ? 'כן' : 'לא') : String(v)}</dd>
              </div>
            ))}
          </dl>
        )}
        {item.address && <p className="mb-4 text-sm text-white/70">{item.address}</p>}
        {item.tags.length > 0 && (
          <div className="mb-4 flex flex-wrap gap-2">{item.tags.map((t) => <span key={t} className="rounded-full px-3 py-1 text-sm bg-white/10">{t}</span>)}</div>
        )}
        {item.votes.length > 0 && (
          <div className="mb-5">
            <h3 className="font-semibold mb-2">מה אמרו</h3>
            <ul className="space-y-1.5 text-[15px]">
              {item.votes.map((v) => (
                <li key={v.voter} className="flex items-center gap-2">
                  {v.value > 0 ? <ThumbUp className="w-4 h-4 text-emerald-400" filled /> : <ThumbDown className="w-4 h-4 text-rose-400" filled />}
                  <span className="font-medium">{v.voter}</span>
                  {v.comment && <span className="text-white/70">— {v.comment}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex flex-col gap-2">
          {item.mapsUrl && (
            <button onClick={() => openLink(item.mapsUrl!)} className="w-full inline-flex justify-center items-center gap-2 rounded-full px-5 py-3 bg-white text-black font-semibold">
              <PinIcon /> פתח במפות
            </button>
          )}
          {item.url && (
            <button onClick={() => openLink(item.url!)} className="w-full rounded-full px-5 py-3 bg-white/10">אתר</button>
          )}
          {item.sources.map((s, i) => (
            <button key={s} onClick={() => openLink(s)} className="w-full inline-flex justify-center items-center gap-2 rounded-full px-5 py-3 bg-white/10">
              <PlayIcon className="w-4 h-4" /> הסרטון המקורי{item.sources.length > 1 ? ` ${i + 1}` : ''}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function NamePrompt({ onSave, onClose }: { onSave: (name: string) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  return (
    <div className="fixed inset-0 z-[80] bg-black/70 flex items-center justify-center px-8" onClick={onClose}>
      <form
        dir="rtl"
        onClick={stop}
        onSubmit={(e) => { e.preventDefault(); if (name.trim()) onSave(name.trim()); }}
        className="w-full max-w-sm rounded-2xl bg-neutral-900 text-white p-5 font-sans"
      >
        <h2 className="font-semibold mb-3">מי מצביע?</h2>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="השם שלך"
          className="w-full rounded-xl bg-black/40 border border-white/20 px-4 py-3 mb-4 text-base" />
        <button type="submit" className="w-full rounded-full px-5 py-3 bg-white text-black font-semibold">שמור</button>
      </form>
    </div>
  );
}

function TagsDrawer({ tags, total, active, onPick, onClose }: {
  tags: { tag: string; count: number }[]; total: number; active: string | null;
  onPick: (tag: string | null) => void; onClose: () => void;
}) {
  const row = (label: string, value: string | null) => (
    <button key={value ?? 'all'} onClick={() => onPick(value)}
      className={`w-full flex justify-between items-center px-4 py-3 rounded-xl text-right ${active === value ? 'bg-white text-black' : 'hover:bg-white/10'}`}>
      <span>{label}</span>
    </button>
  );
  return (
    <div className="fixed inset-0 z-[70] bg-black/60" onClick={onClose}>
      <aside dir="rtl" onClick={stop}
        className="absolute top-0 bottom-0 right-0 w-72 max-w-[85vw] overflow-y-auto bg-neutral-950 text-white font-sans p-3 pt-[max(1rem,env(safe-area-inset-top))]">
        <div className="flex items-center justify-between px-2 mb-2">
          <h2 className="font-semibold">תגיות</h2>
          <button onClick={onClose} className="p-1" aria-label="סגור"><CloseIcon className="w-6 h-6" /></button>
        </div>
        {row(`הכל (${total})`, null)}
        {tags.map((t) => row(`${t.tag} (${t.count})`, t.tag))}
      </aside>
    </div>
  );
}

// --- Feed ----------------------------------------------------------------------

export function Ideas() {
  const params = useSearchParams();
  const kind = params.get('kind');
  const collectionId = params.get('c');
  const [all, setAll] = useState<IdeaItem[] | null>(null);
  const [title, setTitle] = useState('');
  const [error, setError] = useState(false);
  const [tag, setTag] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [detail, setDetail] = useState<IdeaItem | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [askName, setAskName] = useState<null | { id: number; value: number }>(null);
  const [voter, saveVoter] = useVoter();
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let tries = 0;
    const t = setInterval(() => {
      const app = tg();
      if (app || ++tries > 20) clearInterval(t);
      if (!app) return;
      app.ready();
      app.expand();
      app.disableVerticalSwipes?.();
      app.setHeaderColor?.('#000000');
      app.setBackgroundColor?.('#000000');
    }, 150);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const qs = new URLSearchParams({ seed: Math.random().toString(36).slice(2) });
    if (collectionId) qs.set('c', collectionId);
    else if (kind) qs.set('kind', kind);
    fetch(api(`/collections/feed?${qs}`))
      .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((d: { items: IdeaItem[]; collections: { name: string }[] }) => {
        setAll(d.items);
        setTitle(collectionId ? d.collections[0]?.name ?? '' : TITLES[kind ?? ''] ?? 'רעיונות');
      })
      .catch(() => setError(true));
  }, [kind, collectionId]);

  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of all ?? []) for (const t of i.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].map(([t, count]) => ({ tag: t, count })).sort((a, b) => b.count - a.count);
  }, [all]);
  const items = useMemo(() => (all ?? []).filter((i) => !tag || i.tags.includes(tag)), [all, tag]);

  useEffect(() => {
    setActiveIndex(0);
    scroller.current?.scrollTo({ top: 0 });
  }, [tag]);

  useEffect(() => {
    const root = scroller.current;
    if (!root || !items.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) setActiveIndex(Number((entry.target as HTMLElement).dataset.index));
      },
      { root, threshold: 0.6 },
    );
    root.querySelectorAll('[data-index]').forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [items]);

  const vote = useCallback(async (id: number, value: number, who: string | null = voter) => {
    if (!who) {
      setAskName({ id, value });
      return;
    }
    tg()?.HapticFeedback?.impactOccurred('light');
    // optimistic
    setAll((prev) => prev?.map((i) => (i.id !== id ? i : {
      ...i,
      votes: value === 0 ? i.votes.filter((v) => v.voter !== who) : [...i.votes.filter((v) => v.voter !== who), { voter: who, value, comment: null }],
    })) ?? null);
    try {
      const res = await fetch(api(`/collection-items/${id}/votes`), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voter: who, value }),
      });
      if (!res.ok) throw new Error();
      const saved = (await res.json()) as { votes: IdeaItem['votes']; score: number };
      setAll((prev) => prev?.map((i) => (i.id === id ? { ...i, votes: saved.votes.map(({ voter: v, value: n, comment }) => ({ voter: v, value: n, comment })), score: saved.score } : i)) ?? null);
    } catch {
      setError(true);
    }
  }, [voter]);

  const current = items[activeIndex];

  return (
    <div className="fixed inset-0 z-50 bg-black text-white font-sans">
      <div dir="rtl" className="absolute top-0 inset-x-0 z-10 flex items-center gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2 bg-gradient-to-b from-black/70 to-transparent">
        <button onClick={() => setDrawer(true)} aria-label="כל התגיות" className="shrink-0 rounded-full p-2 bg-black/40 border border-white/30">
          <TagsIcon />
        </button>
        <div className="flex gap-2 overflow-x-auto [scrollbar-width:none] items-center">
          {!tag && <span className="shrink-0 font-semibold px-1">{title}</span>}
          {tag && <Chip label={tag} active onClick={() => setTag(null)} />}
          {current?.tags.filter((t) => t !== tag).map((t) => <Chip key={t} label={t} active={false} onClick={() => setTag(t)} />)}
        </div>
      </div>

      {error && all === null && <Centered>לא הצלחתי לטעון</Centered>}
      {!error && all === null && <Centered>…</Centered>}
      {all !== null && items.length === 0 && (
        <Centered>{tag ? 'אין רעיונות עם התגית הזו' : 'אין עדיין רעיונות — שלחו לבוט קישור לריל (אפשר עם המילה "ילדים")'}</Centered>
      )}

      <div ref={scroller} className="h-[100dvh] overflow-y-scroll snap-y snap-mandatory overscroll-contain [scrollbar-width:none]">
        {items.map((item, i) => (
          <Card key={item.id} item={item} index={i} active={i === activeIndex} near={Math.abs(i - activeIndex) <= NEAR_CARDS}
            voter={voter} onVote={(v) => vote(item.id, v)} onOpen={() => setDetail(item)} />
        ))}
      </div>

      {detail && <DetailSheet item={all?.find((i) => i.id === detail.id) ?? detail} onClose={() => setDetail(null)} />}
      {drawer && <TagsDrawer tags={tags} total={all?.length ?? 0} active={tag} onPick={(t) => { setDrawer(false); setTag(t); }} onClose={() => setDrawer(false)} />}
      {askName && (
        <NamePrompt
          onClose={() => setAskName(null)}
          onSave={(name) => { saveVoter(name); const p = askName; setAskName(null); vote(p.id, p.value, name); }}
        />
      )}
    </div>
  );
}

function Chip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick}
      className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm border transition ${active ? 'bg-white text-black border-white' : 'bg-black/40 text-white border-white/30'}`}>
      {label}
    </button>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div dir="rtl" className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/70 text-lg">{children}</div>;
}
