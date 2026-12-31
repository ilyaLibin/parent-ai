'use client';

import { useEffect, useRef, useState } from 'react';

// GET /api/reelbanana/live?days=1|7|30, asked again every 15 seconds while the page is in front.
// page, src and land come from strangers: they are shown only as text (React escapes them).

interface Here { page: string; src: string; device: string; land: string; secs: number }
interface Live {
  at: number | null;
  fresh: boolean;
  here: Here[];
  since: string;
  until: string;
  totals: { open: number; visit: number; play: number; end: number; game: number; secs: number };
  before: { visit: number; play: number };
  days: { day: string; visits: number }[];
  hours: number[];
  sources: { src: string; visits: number; plays: number; ends: number; secs: number }[];
  films: { page: string; play: number; end: number; game: number; stops?: Stops }[];
  stops?: Stops;
  pages: { page: string; open: number }[];
  lands: { name: string; n: number }[];
  devices: { name: string; n: number }[];
  asks: number;
  people: Unique;
  players: Unique;
}
// Who started and who got to a quarter, a half, three quarters and the end; only days from 1.1.2027.
interface Stops { play: number; q1: number; q2: number; q3: number; end: number }
// Different browsers (not people): today, this week (from Sunday), this month, new today. Not tied to the days choice.
interface Unique { today: number; week: number; month: number; fresh: number }
interface MiniApp { ready: () => void; expand: () => void; setHeaderColor?: (c: string) => void; setBackgroundColor?: (c: string) => void }

const EVERY = 15_000;
const RANGES = [[1, 'היום'], [7, '7 ימים'], [30, '30 יום']] as const;
const SRC: Record<string, string> = { tiktok: 'טיקטוק', google: 'גוגל', direct: 'כניסה ישירה', whatsapp: 'וואטסאפ', instagram: 'אינסטגרם', facebook: 'פייסבוק', telegram: 'טלגרם', youtube: 'יוטיוב', other: 'אחר' };
const DEVICE: Record<string, string> = { phone: 'טלפון', computer: 'מחשב', tablet: 'טאבלט' };
const PAGES: Record<string, string> = { '/': 'דף הבית', '/why/': 'למה?', '/safa/': 'שפה', '/privacy': 'פרטיות', '/games/': 'משחקים', '/games/sup': 'Steal the flag', '/games/holmgang': 'Holmgang' };

const num = (n: number) => n.toLocaleString('he-IL');
// The site started counting different browsers on 30.12.2026: say so while the week or month shown began earlier.
const COUNT_START = '2026-12-30';
const weekStart = (day: string) => { const [y, m, d] = day.split('-').map(Number); const t = Date.UTC(y, m - 1, d); return new Date(t - new Date(t).getUTCDay() * 86_400_000).toISOString().slice(0, 10); };
const PARTS = [['q1', 'רבע'], ['q2', 'חצי'], ['q3', '¾'], ['end', 'הסוף']] as const;
const pct = (a: number, b: number) => (b ? `${Math.min(100, Math.round((a / b) * 100))}%` : '–');
const time = (s: number) => (s < 60 ? `${Math.round(s)} שנ׳` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')} דק׳`);
const shortDay = (d: string) => `${Number(d.slice(8, 10))}.${Number(d.slice(5, 7))}`;
const src = (s: string) => SRC[s] ?? s;
let regions: Intl.DisplayNames | undefined;
const land = (c: string) => {
  if (!/^[A-Z]{2}$/.test(c)) return 'לא ידוע';
  try { return (regions ??= new Intl.DisplayNames(['he'], { type: 'region' })).of(c) ?? c; } catch { return c; }
};
const group = <T,>(list: T[], key: (x: T) => string) => {
  const m = new Map<string, T[]>();
  for (const x of list) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return [...m].sort((a, b) => b[1].length - a[1].length);
};

export function Site() {
  const [days, setDays] = useState<number>(1);
  const [data, setData] = useState<Live | null>(null);
  const [bad, setBad] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});
  const [pick, setPick] = useState<number | null>(null);
  const asked = useRef(0);

  useEffect(() => {
    const app = (window as unknown as { Telegram?: { WebApp?: MiniApp } }).Telegram?.WebApp;
    const dress = (a?: MiniApp) => { a?.ready(); a?.expand(); a?.setHeaderColor?.('#23122e'); a?.setBackgroundColor?.('#23122e'); };
    dress(app);
    const late = app ? undefined : setTimeout(() => dress((window as unknown as { Telegram?: { WebApp?: MiniApp } }).Telegram?.WebApp), 1500);
    fetch('https://reelbanana.com/names.json').then((r) => r.json()).then(setNames).catch(() => {});
    return () => clearTimeout(late);
  }, []);

  useEffect(() => {
    let off = false;
    const load = async () => {
      if (document.hidden) return;
      const mine = ++asked.current;
      try {
        const r = await fetch(`/api/reelbanana/live?days=${days}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(String(r.status));
        const d = (await r.json()) as Live;
        if (!off && mine === asked.current) { setData(d); setBad(false); }
      } catch { if (!off) setBad(true); }
    };
    setPick(null);
    load();
    const t = setInterval(load, EVERY);
    document.addEventListener('visibilitychange', load);
    return () => { off = true; clearInterval(t); document.removeEventListener('visibilitychange', load); };
  }, [days]);

  const name = (page: string) => {
    if (PAGES[page]) return PAGES[page];
    const key = page.split('#')[1] ?? page.split('/').pop() ?? '';
    return names[key] ?? page;
  };

  if (!data) return <main className="rb" dir="rtl" lang="he"><style>{CSS}</style><p className="wait">{bad ? 'המספרים לא זמינים כרגע. מנסים שוב...' : 'טוען...'}</p></main>;

  const t = data.totals;
  const today = days === 1;
  const nowHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }).format(Date.now()));
  const bars = today ? data.hours.map((n, h) => ({ label: `${h}:00`, tick: h % 6 === 0 ? String(h) : '', n, future: h > nowHour })) : data.days.map((d, i, a) => ({ label: shortDay(d.day), tick: a.length <= 7 || (a.length - 1 - i) % 7 === 0 ? shortDay(d.day) : '', n: d.visits, future: false }));
  const top = Math.max(1, ...bars.map((b) => b.n));
  const chosen = pick !== null ? bars[pick] : undefined;
  const beforeWord = today ? 'אתמול' : `ב־${days} הימים הקודמים`;
  const maxSrc = Math.max(1, ...data.sources.map((s) => s.visits));
  const films = data.films.filter((f) => f.play || f.end || f.game).slice(0, 12);
  const maxFilm = Math.max(1, ...films.map((f) => f.play));

  return (
    <main className="rb" dir="rtl" lang="he">
      <style>{CSS}</style>

      <section className="now" aria-live="polite">
        <div className={`big${data.here.length ? ' on' : ''}`}><b>{num(data.here.length)}</b><span>{data.here.length === 1 ? 'צופה אחד באתר עכשיו' : data.here.length ? 'באתר עכשיו' : 'אין אף אחד באתר כרגע'}</span></div>
        {data.here.length > 0 && (
          <ul>
            {group(data.here, (h) => h.page).slice(0, 8).map(([page, list]) => (
              <li key={page}>
                <span className="what">{name(page)}</span>
                <span className="who">{group(list, (h) => h.src).map(([s, l]) => `${src(s)}${l.length > 1 ? ` ${l.length}` : ''}`).join(' · ')} · {group(list, (h) => h.device).map(([d, l]) => `${DEVICE[d] ?? d}${l.length > 1 && l.length !== list.length ? ` ${l.length}` : ''}`).join(', ')}</span>
                <b>{list.length}</b>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="ppl">
        <header><h2>מבקרים שונים</h2></header>
        <div className="sum">
          <div><b>{num(data.people?.today ?? 0)}</b><span>היום</span></div>
          <div><b>{num(data.people?.week ?? 0)}</b><span>השבוע</span></div>
          <div><b>{num(data.people?.month ?? 0)}</b><span>החודש</span></div>
          <div><b>{num(data.people?.fresh ?? 0)}</b><span>חדשים היום</span></div>
        </div>
        <p className="games">במשחקים: היום {num(data.players?.today ?? 0)} · השבוע {num(data.players?.week ?? 0)} · החודש {num(data.players?.month ?? 0)} · חדשים היום {num(data.players?.fresh ?? 0)}</p>
        {(weekStart(data.until) < COUNT_START || `${data.until.slice(0, 8)}01` < COUNT_START) && <small>נספר לפי דפדפן, מ־30.12.2026</small>}
      </section>

      <div className="range" role="group" aria-label="תקופה">
        {RANGES.map(([d, label]) => <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}>{label}</button>)}
      </div>

      <section className="sum">
        <div><b>{num(t.visit)}</b><span>כניסות</span><small>{beforeWord}: {num(data.before.visit)}</small></div>
        <div><b>{t.visit && t.secs ? time(t.secs / t.visit) : '–'}</b><span>זמן ממוצע לכניסה</span></div>
        <div><b>{num(t.play)}</b><span>סרטים התחילו</span><small>{beforeWord}: {num(data.before.play)}</small></div>
        <div><b>{pct(t.end, t.play)}</b><span>צפו עד הסוף</span><small>{num(t.end)} מתוך {num(t.play)}</small></div>
      </section>

      <section>
        <header><h2>{today ? 'כניסות לפי שעה' : 'כניסות לפי יום'}</h2><output>{chosen ? `${chosen.label} · ${num(chosen.n)}` : ''}</output></header>
        <div className="bars" dir="ltr">
          {bars.map((b, i) => (
            <button key={b.label} type="button" className={`${pick === i ? 'sel' : ''}${b.future ? ' off' : ''}`} aria-label={`${b.label}, ${b.n} כניסות`} onClick={() => setPick(pick === i ? null : i)} onPointerEnter={(e) => e.pointerType === 'mouse' && setPick(i)}>
              <i style={{ height: b.n ? `${Math.max(3, (b.n / top) * 100)}%` : 0 }} /><em>{b.tick}</em>
            </button>
          ))}
        </div>
      </section>

      <section>
        <header><h2>מאיפה הגיעו</h2></header>
        {data.sources.length ? data.sources.slice(0, 10).map((s) => (
          <div className="row" key={s.src}>
            <span className="what">{src(s.src)}</span><b>{num(s.visits)}</b>
            <div className="bar"><i style={{ width: `${(s.visits / maxSrc) * 100}%` }} /></div>
            <small>{num(s.plays)} סרטים התחילו{s.visits > 0 && s.secs > 0 ? ` · ${time(s.secs / s.visits)} בממוצע` : ''}</small>
          </div>
        )) : <p className="none">עוד אין כניסות בתקופה הזאת.</p>}
      </section>

      <section>
        <header><h2>עד איפה צופים</h2></header>
        {data.stops && data.stops.play > 0 ? <>
          <div className="stops">
            {PARTS.map(([k, label]) => <div key={k}><div className="col"><i style={{ height: `${Math.min(100, (data.stops![k] / data.stops!.play) * 100)}%` }} /></div><b>{pct(data.stops![k], data.stops!.play)}</b><small>{label}</small></div>)}
          </div>
          <p className="none">מתוך {num(data.stops.play)} שהתחילו סרט או שיעור.</p>
        </> : <p className="none">נספר מ־1.1.2027. עוד אין נתונים.</p>}
      </section>

      <section>
        <header><h2>מה ראו</h2></header>
        {films.length ? films.map((f) => (
          <div className="row" key={f.page}>
            <span className="what">{name(f.page)}</span><b>{num(f.play)}</b>
            <div className="bar"><i style={{ width: `${(f.play / maxFilm) * 100}%` }} /></div>
            <small>{pct(f.end, f.play)} עד הסוף{f.game ? ` · ${num(f.game)} שיחקו` : ''}</small>
            {f.stops && f.stops.play > 0 && <small>הגיעו לרבע {pct(f.stops.q1, f.stops.play)} · לחצי {pct(f.stops.q2, f.stops.play)} · ל־¾ {pct(f.stops.q3, f.stops.play)}</small>}
          </div>
        )) : <p className="none">עוד לא התחיל אף סרט בתקופה הזאת.</p>}
      </section>

      <div className="two">
        <section><header><h2>מדינות</h2></header>{data.lands.slice(0, 6).map((l) => <p className="line" key={l.name}><span>{land(l.name)}</span><b>{num(l.n)}</b></p>)}{!data.lands.length && <p className="none">עוד אין.</p>}</section>
        <section><header><h2>מכשירים</h2></header>{data.devices.map((d) => <p className="line" key={d.name}><span>{DEVICE[d.name] ?? d.name}</span><b>{num(d.n)}</b></p>)}{!data.devices.length && <p className="none">עוד אין.</p>}</section>
      </div>

      <section>
        <header><h2>דפים שנפתחו</h2></header>
        {data.pages.slice(0, 8).map((p) => <p className="line" key={p.page}><span>{name(p.page)}</span><b>{num(p.open)}</b></p>)}
        {!data.pages.length && <p className="none">עוד אין.</p>}
      </section>

      <section><p className="line"><span className="what">שאלות ורעיונות מילדים</span><b>{num(data.asks)}</b></p></section>

      <section className="own">
        <p>לא לספור את המכשיר הזה:</p>
        <a href="https://reelbanana.com/?count=off" target="_blank" rel="noreferrer">באתר</a>
        <a href="https://games.reelbanana.com/?count=off" target="_blank" rel="noreferrer">במשחקים</a>
      </section>

      <footer>{bad || !data.fresh ? 'האתר לא ענה עכשיו. אלה המספרים האחרונים, ' : 'מתעדכן לבד. עודכן ב־'}{data.at ? new Date(data.at).toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem' }) : '—'}</footer>
    </main>
  );
}

const CSS = `
main:has(>.rb){padding:0!important}
.rb{--bg:#23122e;--card:#301a3e;--line:#4a2f5b;--ink:#fff6e4;--soft:#c9b6d3;--ban:#ffc91e;min-height:100vh;background:var(--bg);color:var(--ink);font:400 16px/1.4 Rubik,"Segoe UI",system-ui,Arial,sans-serif;padding:20px max(16px,calc(50% - 320px)) 40px;display:grid;gap:14px;align-content:start}
.rb *{box-sizing:border-box;margin:0}.rb b{font-weight:650;font-variant-numeric:tabular-nums}.rb button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer;-webkit-tap-highlight-color:transparent}.rb button:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.rb section{background:var(--card);border-radius:16px;padding:16px;min-width:0}.rb header{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:10px}.rb h2{font-size:16px;font-weight:600}.rb output{color:var(--ban);font-weight:600;font-variant-numeric:tabular-nums}.rb small,.rb .none,.rb footer{color:var(--soft);font-size:14px}
.rb .wait{text-align:center;padding-top:40vh;color:var(--soft)}
.rb .now{background:none;padding:4px 0 0}.rb .big{display:flex;align-items:center;gap:14px}.rb .big b{font-size:76px;line-height:.95;font-weight:700;color:var(--soft)}.rb .big.on b{color:var(--ban)}.rb .big span{font-size:20px;font-weight:600}
.rb .big.on::before{content:"";order:3;width:12px;height:12px;border-radius:50%;background:#4bd58a;animation:rb-live 2s ease-out infinite}@keyframes rb-live{0%{box-shadow:0 0 0 0 #4bd58a99}100%{box-shadow:0 0 0 14px #4bd58a00}}@media(prefers-reduced-motion:reduce){.rb .big.on::before{animation:none}}
.rb .now ul{list-style:none;padding:0;margin-top:12px;display:grid;gap:1px;background:var(--line);border-radius:16px;overflow:hidden}.rb .now li{background:var(--card);padding:10px 16px;display:grid;grid-template-columns:1fr auto;gap:0 12px;align-items:center}.rb .now li b{grid-area:1/2/3/3;font-size:20px}.rb .what{font-weight:600;overflow-wrap:anywhere}.rb .who{color:var(--soft);font-size:14px;overflow-wrap:anywhere}
.rb .range{display:grid;grid-template-columns:repeat(3,1fr);background:var(--card);border-radius:14px;padding:4px}.rb .range button{height:44px;border-radius:11px;font-weight:600;color:var(--soft)}.rb .range button[aria-pressed=true]{background:var(--ban);color:#351c43}
.rb .sum{display:grid;grid-template-columns:1fr 1fr;gap:18px 16px}.rb .sum div{display:grid;align-content:start}.rb .sum b{font-size:30px;line-height:1.1}.rb .sum span{font-size:15px}
.rb .bars{display:flex;height:148px;align-items:stretch}.rb .bars button{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;position:relative;padding-bottom:22px;background:linear-gradient(var(--line),var(--line)) 0 calc(100% - 21px)/100% 1px no-repeat}.rb .bars i{display:block;width:calc(100% - 2px);max-width:28px;background:var(--ban);border-radius:4px 4px 0 0}.rb .bars .sel i{background:#fff6e4}.rb .bars .off{opacity:.45}.rb .bars em{position:absolute;bottom:0;font-style:normal;font-size:13px;line-height:1;color:var(--soft);white-space:nowrap}
.rb .row{display:grid;grid-template-columns:1fr auto;gap:2px 12px;padding:9px 0}.rb .row+.row{border-top:1px solid var(--line)}.rb .row .bar,.rb .row small{grid-column:1/3}.rb .bar{height:6px;border-radius:3px;background:#432852}.rb .bar i{display:block;height:100%;border-radius:3px;background:var(--ban)}
.rb .ppl{display:grid;gap:10px}.rb .ppl header{margin-bottom:0}.rb .ppl .sum{grid-template-columns:repeat(4,1fr);gap:12px}.rb .ppl .sum b{font-size:26px}.rb .ppl .sum span{font-size:14px}.rb .games{color:var(--soft);font-size:14px}
.rb .stops{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;text-align:center;margin-bottom:10px}.rb .stops>div{display:grid;gap:4px;justify-items:center}.rb .stops .col{height:84px;width:100%;max-width:64px;border-radius:6px;background:#432852;display:flex;align-items:flex-end;overflow:hidden}.rb .stops .col i{display:block;width:100%;background:var(--ban)}.rb .stops b{font-size:20px}
.rb .own{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.rb .own a{color:var(--ink);background:var(--line);text-decoration:none;font-weight:600;border-radius:11px;padding:10px 16px}
.rb .two{display:grid;grid-template-columns:1fr 1fr;gap:14px}.rb .line{display:flex;justify-content:space-between;gap:12px;padding:6px 0}.rb .line+.line{border-top:1px solid var(--line)}.rb .line span{overflow-wrap:anywhere}.rb footer{text-align:center}
`;
