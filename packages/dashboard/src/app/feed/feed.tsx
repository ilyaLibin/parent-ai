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
  HapticFeedback?: { notificationOccurred: (t: 'success' | 'error') => void; impactOccurred: (s: 'light') => void };
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

const MAX_CHIPS = 8;
const HOLD_MS = 250;
const SLIDE_MS = 3000;
const QUICK_TAG = 'מהיר';
const NEAR_CARDS = 2;

function tg(): TelegramWebApp | undefined {
  return typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
}

const imageUrl = (id: number, file: string) => `/api/recipes/${id}/thumbnails/${encodeURIComponent(file)}`;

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

function CookButton({ state, onCook, className = '' }: { state: CookState | undefined; onCook: () => void; className?: string }) {
  const label = state === 'sending' ? '…' : state === 'sent' ? "נשלח לצ'אט ✓" : state === 'error' ? 'שגיאה — נסו שוב' : '🛒 אני מכין את זה';
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        if (state !== 'sending') onCook();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      disabled={state === 'sending'}
      className={`rounded-full px-5 py-3 text-base font-semibold bg-white text-black active:scale-95 transition ${className}`}
    >
      {label}
    </button>
  );
}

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
  item, active, preload, near, muted, onToggleMute, onAutoplayBlocked, onOpen, cookState, onCook,
}: {
  item: FeedItem;
  active: boolean;
  preload: boolean;
  /** Within a couple of cards of the active one — only these render media at all. */
  near: boolean;
  muted: boolean;
  onToggleMute: () => void;
  /** iOS refuses unmuted play() without a tap on that element: fall back to muted. */
  onAutoplayBlocked: () => void;
  onOpen: () => void;
  cookState: CookState | undefined;
  onCook: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; held: boolean; x: number; y: number } | null>(null);
  const [badge, setBadge] = useState<string | null>(null);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = muted;
    if (active) {
      v.play().catch(() => {
        if (v.muted) return;
        v.muted = true;
        onAutoplayBlocked();
        v.play().catch(() => undefined);
      });
    } else v.pause();
  }, [active, muted, onAutoplayBlocked]);

  function flash(text: string) {
    setBadge(text);
    setTimeout(() => setBadge(null), 700);
  }

  // Instagram-style: tap toggles sound, press-and-hold pauses, swipe scrolls.
  function onPointerDown(e: React.PointerEvent) {
    const state = { timer: null as ReturnType<typeof setTimeout> | null, held: false, x: e.clientX, y: e.clientY };
    state.timer = setTimeout(() => {
      state.held = true;
      videoRef.current?.pause();
    }, HOLD_MS);
    hold.current = state;
  }
  function cancel() {
    if (hold.current?.timer) clearTimeout(hold.current.timer);
    if (hold.current?.held && active) videoRef.current?.play().catch(() => undefined);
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
    if (!wasHold && item.hasVideo) {
      flash(muted ? '🔊' : '🔇');
      onToggleMute();
    }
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
      {!near ? null : item.hasVideo ? (
        <video
          ref={videoRef}
          src={active || preload ? `/api/recipes/${item.id}/video` : undefined}
          poster={item.images[0] ? imageUrl(item.id, item.images[0]) : undefined}
          playsInline
          muted
          loop
          preload={active || preload ? 'auto' : 'none'}
          className="absolute inset-0 w-full h-full object-cover"
        />
      ) : (
        <Slideshow item={item} active={active} />
      )}

      {badge && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <span className="text-5xl bg-black/50 rounded-full p-5">{badge}</span>
        </div>
      )}

      <div
        dir="rtl"
        className="absolute inset-x-0 bottom-0 px-5 pt-24 pb-[max(1.5rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black/90 via-black/50 to-transparent text-white font-sans"
      >
        <h2 className="text-2xl font-bold leading-tight mb-1">{item.title}</h2>
        <div className="text-sm text-white/80 mb-4 flex flex-wrap gap-x-2">
          {item.tags.map((t) => <span key={t}>#{t.replace(/\s+/g, '_')}</span>)}
          {item.totalMinutes ? <span>⏱ {item.totalMinutes} דק׳</span> : null}
        </div>
        <div className="flex gap-3 items-center">
          <CookButton state={cookState} onCook={onCook} />
          <button
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className="rounded-full px-4 py-3 text-base bg-white/15 backdrop-blur active:scale-95 transition"
          >
            📖 מתכון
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
        onClick={(e) => e.stopPropagation()}
        className="absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-3xl bg-neutral-950 text-white font-sans px-5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      >
        <div className="flex items-start justify-between mb-3">
          <h2 className="text-xl font-bold">{recipe?.title ?? '…'}</h2>
          <button onClick={onClose} className="text-2xl leading-none px-2" aria-label="סגור">✕</button>
        </div>
        {recipe && (
          <>
            <div className="text-sm text-white/60 mb-4 flex gap-3">
              {recipe.totalMinutes ? <span>⏱ {recipe.totalMinutes} דק׳</span> : null}
              {recipe.servings ? <span>🍽 {recipe.servings} מנות</span> : null}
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

export function Feed() {
  const [chips, setChips] = useState<string[]>([]);
  const [tag, setTag] = useState<string | null>(null);
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [error, setError] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [muted, setMuted] = useState(true);
  const [detail, setDetail] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const { state: cookState, cook } = useCook();
  const muteAll = useCallback(() => setMuted(true), []);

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

  useEffect(() => {
    fetch('/api/recipes/tags')
      .then((r) => r.json())
      .then((d: { tags: { tag: string; count: number }[] }) => {
        const names = d.tags.map((t) => t.tag);
        const ordered = [...(names.includes(QUICK_TAG) ? [QUICK_TAG] : []), ...names.filter((t) => t !== QUICK_TAG)];
        setChips(ordered.slice(0, MAX_CHIPS - 1));
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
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
        setItems(d.recipes);
        setActiveIndex(0);
        scroller.current?.scrollTo({ top: 0 });
      })
      .catch(() => setError(true));
  }, [tag]);

  // The card that's ≥60% on screen plays; the rest pause.
  useEffect(() => {
    const root = scroller.current;
    if (!root || !items?.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const i = Number((entry.target as HTMLElement).dataset.index);
            setActiveIndex(i);
          }
        }
      },
      { root, threshold: 0.6 },
    );
    root.querySelectorAll('[data-index]').forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [items]);

  const empty = items !== null && items.length === 0;

  return (
    <div className="fixed inset-0 z-50 bg-black text-white font-sans">
      <div dir="rtl" className="absolute top-0 inset-x-0 z-10 flex gap-2 overflow-x-auto px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2 bg-gradient-to-b from-black/70 to-transparent [scrollbar-width:none]">
        {[null, ...chips].map((c) => (
          <button
            key={c ?? 'all'}
            onClick={() => setTag(c)}
            className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm border transition ${
              tag === c ? 'bg-white text-black border-white' : 'bg-black/40 text-white border-white/30'
            }`}
          >
            {c === null ? 'הכל' : c === QUICK_TAG ? `⏱ ${c}` : c}
          </button>
        ))}
      </div>

      {error && <Centered>לא הצלחתי לטעון את המתכונים</Centered>}
      {!error && items === null && <Centered>…</Centered>}
      {empty && <Centered>{tag ? 'אין מתכונים עם התגית הזו' : 'אין עדיין מתכונים — שלחו לבוט קישור לריל'}</Centered>}

      <div ref={scroller} className="h-[100dvh] overflow-y-scroll snap-y snap-mandatory overscroll-contain [scrollbar-width:none]">
        {items?.map((item, i) => (
          <div key={item.id} data-index={i}>
            <Card
              item={item}
              active={i === activeIndex && detail === null}
              preload={i === activeIndex + 1}
              near={Math.abs(i - activeIndex) <= NEAR_CARDS}
              muted={muted}
              onToggleMute={() => setMuted((m) => !m)}
              onAutoplayBlocked={muteAll}
              onOpen={() => setDetail(item.id)}
              cookState={cookState[item.id]}
              onCook={() => cook(item.id)}
            />
          </div>
        ))}
      </div>

      {detail !== null && (
        <DetailSheet id={detail} onClose={() => setDetail(null)} cookState={cookState[detail]} onCook={() => cook(detail)} />
      )}
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div dir="rtl" className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/70 text-lg">
      {children}
    </div>
  );
}
