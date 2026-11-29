'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

interface FeedItem {
  id: number;
  title: string;
  tags: string[];
  totalMinutes: number | null;
  hasVideo: boolean;
  images: string[];
  ingredientsCount: number;
  stepsCount: number;
}

interface RecipeDetail {
  id: number;
  title: string;
  totalMinutes: number | null;
  servings: number | null;
  ingredients: { text: string; group: string | null }[];
  steps: string[];
}

interface TelegramWebApp {
  ready: () => void;
  expand: () => void;
  disableVerticalSwipes?: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  HapticFeedback?: { notificationOccurred: (t: 'success' | 'error') => void };
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

const HOLD_MS = 250;
const SLIDE_MS = 3000;
const NEAR_CARDS = 2;

function tg(): TelegramWebApp | undefined {
  return typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
}

const imageUrl = (id: number, file: string) => `/api/recipes/${id}/thumbnails/${encodeURIComponent(file)}`;
const videoUrl = (id: number) => `/api/recipes/${id}/video`;

// --- Icons (inline SVG, no emoji) -------------------------------------------

type IconProps = { className?: string };
const svg = (className = 'w-5 h-5') => ({
  className, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
  strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true,
});
const SpeakerOff = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M11 5 6 9H2v6h4l5 4V5z" /><path d="m23 9-6 6M17 9l6 6" /></svg>
);
const SpeakerOn = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M11 5 6 9H2v6h4l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /></svg>
);
const CartIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><circle cx="9" cy="21" r="1" /><circle cx="20" cy="21" r="1" /><path d="M1 1h4l2.7 13.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L23 6H6" /></svg>
);
const BookIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z" /><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z" /></svg>
);
const ClockIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
);
const TagsIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M4 6h16M4 12h16M4 18h10" /></svg>
);
const CloseIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M18 6 6 18M6 6l12 12" /></svg>
);
const CheckIcon = ({ className }: IconProps) => (
  <svg {...svg(className)}><path d="M20 6 9 17l-5-5" /></svg>
);

// --- Cook --------------------------------------------------------------------

type CookState = 'idle' | 'sending' | 'sent' | 'error';

function useCook() {
  const [state, setState] = useState<Record<number, CookState>>({});
  const cook = useCallback(async (id: number) => {
    setState((s) => ({ ...s, [id]: 'sending' }));
    try {
      const res = await fetch(`/api/recipes/${id}/cook`, { method: 'POST' });
      if (!res.ok) throw new Error();
      setState((s) => ({ ...s, [id]: 'sent' }));
      tg()?.HapticFeedback?.notificationOccurred('success');
    } catch {
      setState((s) => ({ ...s, [id]: 'error' }));
      tg()?.HapticFeedback?.notificationOccurred('error');
    }
  }, []);
  return { state, cook };
}

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

function CookButton({ state, onCook, className = '' }: { state: CookState | undefined; onCook: () => void; className?: string }) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        if (state !== 'sending') onCook();
      }}
      onPointerDown={stop}
      onPointerUp={stop}
      disabled={state === 'sending'}
      className={`inline-flex items-center justify-center gap-2 rounded-full px-5 py-3 text-base font-semibold bg-white text-black active:scale-95 transition ${className}`}
    >
      {state === 'sent' ? <CheckIcon /> : <CartIcon />}
      {state === 'sending' ? '…' : state === 'sent' ? "נשלח לצ'אט" : state === 'error' ? 'שגיאה — נסו שוב' : 'אני מכין את זה'}
    </button>
  );
}

// --- Cards ---------------------------------------------------------------------

function Slideshow({ item, active }: { item: FeedItem; active: boolean }) {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!active || item.images.length < 2) return;
    const t = setInterval(() => setIndex((i) => (i + 1) % item.images.length), SLIDE_MS);
    return () => clearInterval(t);
  }, [active, item.images.length]);
  if (!item.images.length) return <div className="absolute inset-0 bg-neutral-900" />;
  return (
    <>
      {item.images.map((file, i) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={file}
          src={imageUrl(item.id, file)}
          alt=""
          className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-1000 ${i === index ? 'opacity-100' : 'opacity-0'}`}
        />
      ))}
    </>
  );
}

function Card({
  item, active, near, muted, slotRef, onTap, onHold, onRelease, onToggleMute, onOpen, cookState, onCook,
}: {
  item: FeedItem;
  active: boolean;
  /** Within a couple of cards of the active one — only these render media at all. */
  near: boolean;
  muted: boolean;
  /** Where the shared <video> is mounted while this card is active. */
  slotRef: (el: HTMLDivElement | null) => void;
  onTap: () => void;
  onHold: () => void;
  onRelease: () => void;
  onToggleMute: () => void;
  onOpen: () => void;
  cookState: CookState | undefined;
  onCook: () => void;
}) {
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; held: boolean; x: number; y: number } | null>(null);

  // Instagram-style: tap toggles sound, press-and-hold pauses, swipe scrolls (the
  // browser fires pointercancel when a scroll starts, so a swipe is never a tap).
  function onPointerDown(e: React.PointerEvent) {
    const state = { timer: null as ReturnType<typeof setTimeout> | null, held: false, x: e.clientX, y: e.clientY };
    state.timer = setTimeout(() => {
      state.held = true;
      onHold();
    }, HOLD_MS);
    hold.current = state;
  }
  function cancel() {
    if (hold.current?.timer) clearTimeout(hold.current.timer);
    if (hold.current?.held) onRelease();
    hold.current = null;
  }
  function onPointerMove(e: React.PointerEvent) {
    const h = hold.current;
    if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > 10) cancel();
  }
  function onPointerUp() {
    const h = hold.current;
    if (!h) return;
    const wasHold = h.held;
    cancel();
    if (!wasHold && item.hasVideo) onTap();
  }

  return (
    <section
      data-id={item.id}
      data-video={item.hasVideo ? '1' : '0'}
      className="relative h-[100dvh] w-full snap-start snap-always overflow-hidden bg-black select-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={cancel}
      onContextMenu={(e) => e.preventDefault()}
    >
      {near && item.hasVideo && item.images[0] && (
        // The cover shows until the shared player is mounted here and has a frame.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={imageUrl(item.id, item.images[0])} alt="" className="absolute inset-0 w-full h-full object-cover" />
      )}
      {near && !item.hasVideo && <Slideshow item={item} active={active} />}
      {item.hasVideo && <div ref={slotRef} className="absolute inset-0" />}

      <div
        dir="rtl"
        className="absolute inset-x-0 bottom-0 px-5 pt-24 pb-[max(1.5rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black/90 via-black/50 to-transparent text-white font-sans"
      >
        <div className="flex items-end justify-between gap-3 mb-4">
          <div>
            <h2 className="text-2xl font-bold leading-tight">{item.title}</h2>
            {item.totalMinutes ? (
              <div className="mt-1 text-sm text-white/80 inline-flex items-center gap-1">
                <ClockIcon className="w-4 h-4" /> {item.totalMinutes} דק׳
              </div>
            ) : null}
          </div>
          {item.hasVideo && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onToggleMute();
              }}
              onPointerDown={stop}
              onPointerUp={stop}
              aria-label={muted ? 'הפעל קול' : 'השתק'}
              className="shrink-0 rounded-full p-2.5 bg-black/40 backdrop-blur border border-white/20"
            >
              {muted ? <SpeakerOff /> : <SpeakerOn />}
            </button>
          )}
        </div>
        <div className="flex gap-3 items-center">
          <CookButton state={cookState} onCook={onCook} />
          <button
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            onPointerDown={stop}
            onPointerUp={stop}
            className="inline-flex items-center gap-2 rounded-full px-4 py-3 text-base bg-white/15 backdrop-blur active:scale-95 transition"
          >
            <BookIcon /> מתכון
          </button>
        </div>
      </div>
    </section>
  );
}

function DetailSheet({ id, onClose, cookState, onCook }: { id: number; onClose: () => void; cookState: CookState | undefined; onCook: () => void }) {
  const [recipe, setRecipe] = useState<RecipeDetail | null>(null);
  useEffect(() => {
    fetch(`/api/recipes/${id}`).then((r) => (r.ok ? r.json() : null)).then(setRecipe).catch(() => setRecipe(null));
  }, [id]);

  return (
    <div className="fixed inset-0 z-[60] bg-black/60" onClick={onClose}>
      <div
        dir="rtl"
        onClick={stop}
        className="absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-3xl bg-neutral-950 text-white font-sans px-5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      >
        <div className="flex items-start justify-between mb-3">
          <h2 className="text-xl font-bold">{recipe?.title ?? '…'}</h2>
          <button onClick={onClose} className="p-1" aria-label="סגור"><CloseIcon className="w-6 h-6" /></button>
        </div>
        {recipe && (
          <>
            <div className="text-sm text-white/60 mb-4 flex gap-4">
              {recipe.totalMinutes ? <span className="inline-flex items-center gap-1"><ClockIcon className="w-4 h-4" /> {recipe.totalMinutes} דק׳</span> : null}
              {recipe.servings ? <span>{recipe.servings} מנות</span> : null}
            </div>
            <h3 className="font-semibold mb-2">מרכיבים</h3>
            <ul className="mb-5 space-y-1 text-[15px]">
              {recipe.ingredients.map((ing, i) => (
                <li key={i}>
                  {ing.group && (i === 0 || recipe.ingredients[i - 1].group !== ing.group) && (
                    <div className="text-white/60 text-sm mt-2">{ing.group}</div>
                  )}
                  • {ing.text}
                </li>
              ))}
            </ul>
            <h3 className="font-semibold mb-2">הכנה</h3>
            <ol className="mb-6 space-y-2 text-[15px] list-decimal pr-5">
              {recipe.steps.map((s, i) => <li key={i}>{s}</li>)}
            </ol>
            <CookButton state={cookState} onCook={onCook} className="w-full" />
          </>
        )}
      </div>
    </div>
  );
}

function TagsDrawer({ total, tags, active, onPick, onClose }: {
  total: number | null;
  tags: { tag: string; count: number }[];
  active: string | null;
  onPick: (tag: string | null) => void;
  onClose: () => void;
}) {
  const row = (label: string, count: number | null, value: string | null) => (
    <button
      key={value ?? 'all'}
      onClick={() => onPick(value)}
      className={`w-full flex justify-between items-center px-4 py-3 rounded-xl text-right ${active === value ? 'bg-white text-black' : 'hover:bg-white/10'}`}
    >
      <span>{label}</span>
      {count !== null && <span className={active === value ? 'text-black/60' : 'text-white/50'}>{count}</span>}
    </button>
  );
  return (
    <div className="fixed inset-0 z-[70] bg-black/60" onClick={onClose}>
      <aside
        dir="rtl"
        data-testid="tags-drawer"
        onClick={stop}
        className="absolute top-0 bottom-0 right-0 w-72 max-w-[85vw] overflow-y-auto bg-neutral-950 text-white font-sans p-3 pt-[max(1rem,env(safe-area-inset-top))]"
      >
        <div className="flex items-center justify-between px-2 mb-2">
          <h2 className="font-semibold">תגיות</h2>
          <button onClick={onClose} className="p-1" aria-label="סגור"><CloseIcon className="w-6 h-6" /></button>
        </div>
        {row(`הכל (${total ?? '…'})`, null, null)}
        {tags.map((t) => row(`${t.tag} (${t.count})`, null, t.tag))}
      </aside>
    </div>
  );
}

// --- Feed ----------------------------------------------------------------------

export function Feed() {
  const [allTags, setAllTags] = useState<{ tag: string; count: number }[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [error, setError] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [muted, setMuted] = useState(true);
  const [detail, setDetail] = useState<number | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [flash, setFlash] = useState<'on' | 'off' | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const slots = useRef(new Map<number, HTMLDivElement>());
  const player = useRef<HTMLVideoElement | null>(null);
  const mutedRef = useRef(true);
  const { state: cookState, cook } = useCook();

  // Telegram Mini App setup (the script loads after hydration, so poll briefly).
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

  // One <video> for the whole feed, moved into the active card. iOS remembers that
  // the user tapped *this element* to turn sound on, so the sound survives swipes.
  useEffect(() => {
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.muted = true;
    v.loop = true;
    v.preload = 'auto';
    v.className = 'absolute inset-0 w-full h-full object-cover';
    player.current = v;
    return () => {
      v.pause();
      v.removeAttribute('src');
      v.load();
      v.remove();
      player.current = null;
    };
  }, []);

  const play = useCallback(() => {
    const v = player.current;
    if (!v) return;
    v.play().catch(() => {
      // Sound refused without a tap (first video, or a browser that forgot): play muted.
      if (v.muted) return;
      v.muted = true;
      mutedRef.current = true;
      setMuted(true);
      v.play().catch(() => undefined);
    });
  }, []);

  useEffect(() => {
    const v = player.current;
    if (!v) return;
    const item = items?.[activeIndex];
    const slot = item ? slots.current.get(item.id) : undefined;
    if (!item || !item.hasVideo || !slot || detail !== null || drawer) {
      v.pause();
      if (!item?.hasVideo || !slot) v.remove();
      return;
    }
    if (v.parentElement !== slot) slot.appendChild(v);
    const src = videoUrl(item.id);
    if (!v.src.endsWith(src)) v.src = src;
    v.muted = mutedRef.current;
    play();
  }, [items, activeIndex, detail, drawer, play]);

  // Must run inside the tap itself: iOS only grants sound to a play() started by a gesture.
  const toggleMute = useCallback(() => {
    const v = player.current;
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    setFlash(next ? 'off' : 'on');
    setTimeout(() => setFlash(null), 700);
    if (v) {
      v.muted = next;
      if (v.parentElement) play();
    }
  }, [play]);

  const hold = useCallback(() => player.current?.pause(), []);
  const release = useCallback(() => {
    if (player.current?.parentElement) play();
  }, [play]);

  useEffect(() => {
    fetch('/api/recipes/tags')
      .then((r) => r.json())
      .then((d: { tags: { tag: string; count: number }[] }) => setAllTags(d.tags))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setError(false);
    const seed = Math.random().toString(36).slice(2);
    const qs = new URLSearchParams({ seed, ...(tag ? { tag } : {}) });
    fetch(`/api/recipes/feed?${qs}`)
      .then((r) => {
        if (!r.ok) throw new Error();
        return r.json();
      })
      .then((d: { recipes: FeedItem[] }) => {
        if (cancelled) return;
        setItems(d.recipes);
        if (!tag) setTotal(d.recipes.length);
        setActiveIndex(0);
        scroller.current?.scrollTo({ top: 0 });
      })
      .catch(() => !cancelled && setError(true));
    return () => {
      cancelled = true;
    };
  }, [tag]);

  // The card that's ≥60% on screen is the active one.
  useEffect(() => {
    const root = scroller.current;
    if (!root || !items?.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActiveIndex(Number((entry.target as HTMLElement).dataset.index));
        }
      },
      { root, threshold: 0.6 },
    );
    root.querySelectorAll('[data-index]').forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [items]);

  const counts = new Map(allTags.map((t) => [t.tag, t.count]));
  const current = items?.[activeIndex];
  const empty = items !== null && items.length === 0;
  const pick = (t: string | null) => {
    setDrawer(false);
    setTag((prev) => (prev === t ? null : t));
  };

  return (
    <div className="fixed inset-0 z-50 bg-black text-white font-sans">
      {/* Top: the current recipe's tags with counts, and a menu with all tags */}
      <div dir="rtl" className="absolute top-0 inset-x-0 z-10 flex items-center gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2 bg-gradient-to-b from-black/70 to-transparent">
        <button
          onClick={() => setDrawer(true)}
          aria-label="כל התגיות"
          className="shrink-0 rounded-full p-2 bg-black/40 border border-white/30"
        >
          <TagsIcon />
        </button>
        <div data-testid="top-tags" className="flex gap-2 overflow-x-auto [scrollbar-width:none]">
          {tag && !current?.tags.includes(tag) && (
            <Chip label={`${tag} (${counts.get(tag) ?? 0})`} active onClick={() => pick(tag)} />
          )}
          {current?.tags.map((t) => (
            <Chip key={t} label={`${t} (${counts.get(t) ?? 1})`} active={tag === t} onClick={() => pick(t)} />
          ))}
        </div>
      </div>

      {error && <Centered>לא הצלחתי לטעון את המתכונים</Centered>}
      {!error && items === null && <Centered>…</Centered>}
      {empty && <Centered>{tag ? 'אין מתכונים עם התגית הזו' : 'אין עדיין מתכונים — שלחו לבוט קישור לריל'}</Centered>}

      <div ref={scroller} className="h-[100dvh] overflow-y-scroll snap-y snap-mandatory overscroll-contain [scrollbar-width:none]">
        {items?.map((item, i) => (
          <div key={item.id} data-index={i}>
            <Card
              item={item}
              active={i === activeIndex}
              near={Math.abs(i - activeIndex) <= NEAR_CARDS}
              muted={muted}
              slotRef={(el) => {
                if (el) slots.current.set(item.id, el);
                else slots.current.delete(item.id);
              }}
              onTap={toggleMute}
              onHold={hold}
              onRelease={release}
              onToggleMute={toggleMute}
              onOpen={() => setDetail(item.id)}
              cookState={cookState[item.id]}
              onCook={() => cook(item.id)}
            />
          </div>
        ))}
      </div>

      {flash && (
        <div className="fixed inset-0 z-[55] flex items-center justify-center pointer-events-none">
          <span className="rounded-full p-5 bg-black/50">
            {flash === 'on' ? <SpeakerOn className="w-12 h-12" /> : <SpeakerOff className="w-12 h-12" />}
          </span>
        </div>
      )}

      {detail !== null && (
        <DetailSheet id={detail} onClose={() => setDetail(null)} cookState={cookState[detail]} onCook={() => cook(detail)} />
      )}
      {drawer && <TagsDrawer total={total} tags={allTags} active={tag} onPick={pick} onClose={() => setDrawer(false)} />}
    </div>
  );
}

function Chip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm border transition ${
        active ? 'bg-white text-black border-white' : 'bg-black/40 text-white border-white/30'
      }`}
    >
      {label}
    </button>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div dir="rtl" className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/70 text-lg">
      {children}
    </div>
  );
}
