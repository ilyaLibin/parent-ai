'use client';

import { useEffect, useRef, useState } from 'react';

// Instagram / Facebook burner-account sessions for the recipe-reel import. The
// cookies go api → fetcher container and are stored only there; this page never
// gets them back, only the status.

type Site = 'instagram' | 'facebook';

interface SessionStatus {
  connected: boolean;
  accountId: string | null;
  expiresAt: number | null;
  lastResult: { at: number; ok: boolean; error?: string } | null;
  // Instagram only: login with saved username + password.
  username?: string | null;
  hasPassword?: boolean;
  login?: LoginState;
}

interface LoginState {
  state: 'idle' | 'running' | 'needs_code' | 'ok' | 'failed';
  at: number | null;
  error?: string;
  attempt?: number;
  hasScreenshot: boolean;
}

const LOGIN_ERRORS: Record<string, string> = {
  bad_password: 'Instagram says the password is wrong.',
  checkpoint: 'Instagram wants to verify the account — see what it shows below.',
  code_timeout: 'No code was entered in 10 minutes.',
  code_wrong: 'The code was wrong 3 times.',
  unknown: "Login didn't finish — see what Instagram showed below.",
  browser: "Login didn't finish — see what Instagram showed below.",
};
const ACTIVE = new Set(['running', 'needs_code']);

const SITES: { id: Site; name: string; domain: string }[] = [
  { id: 'instagram', name: 'Instagram', domain: 'instagram.com' },
  { id: 'facebook', name: 'Facebook', domain: 'facebook.com' },
];
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BLOCKED = new Set(['login_required', 'rate_limited']);

function formatDate(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString('he-IL', { dateStyle: 'medium', timeStyle: 'short' });
}

function dotFor(s: SessionStatus | undefined, unreachable: boolean): { color: string; label: string } {
  if (unreachable) return { color: 'bg-red-400', label: 'Fetcher unreachable' };
  if (s?.login?.state === 'needs_code') return { color: 'bg-yellow-400', label: 'Waiting for code' };
  if (!s?.connected) return { color: 'bg-fg-muted/30', label: 'Not connected' };
  if (s.lastResult && !s.lastResult.ok && BLOCKED.has(s.lastResult.error ?? '')) {
    return { color: 'bg-red-400', label: s.hasPassword ? 'Logged out' : 'Blocked — refresh cookies' };
  }
  if (s.expiresAt && s.expiresAt * 1000 - Date.now() < WEEK_MS) return { color: 'bg-yellow-400', label: 'Expiring soon' };
  return { color: 'bg-green-400', label: 'Connected' };
}

async function postJson(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: any }> {
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
  } catch {
    return { ok: false, data: { error: 'fetcher_down' } };
  }
}

function errorText(data: { error?: string; reason?: string }): string {
  if (data.error === 'fetcher_down') return 'Fetcher is not running.';
  if (data.error === 'login_in_progress') return 'A login is already running.';
  if (data.error === 'refused') return data.reason === 'no_credentials' ? 'Enter the username and password first.' : 'Login refused.';
  return data.error || 'Something went wrong.';
}

function InstagramLogin({ status, onChange }: { status: SessionStatus | undefined; onChange: (s: SessionStatus) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const login = status?.login;
  const active = !!login && ACTIVE.has(login.state);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Follow a running login until it settles.
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(async () => {
      const res = await fetch('/api/recipes/sessions').catch(() => null);
      if (res?.ok) {
        const all = await res.json().catch(() => ({}));
        if (all.instagram) onChangeRef.current(all.instagram);
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [active]);

  async function send(url: string, method: string, body?: unknown) {
    setBusy(true);
    setError('');
    const { ok, data } = await postJson(url, method, body);
    setBusy(false);
    if (!ok) {
      setError(errorText(data));
      return false;
    }
    onChange(data);
    return true;
  }

  async function saveCredentials(e: React.FormEvent) {
    e.preventDefault();
    if (await send('/api/recipes/sessions/instagram/credentials', 'PUT', { username, password })) setPassword('');
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    if (await send('/api/recipes/sessions/instagram/login/code', 'POST', { code: code.replace(/\D/g, '') })) setCode('');
  }

  return (
    <div className="space-y-3">
      {status?.hasPassword && !active && (
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-sm">Saved login: <strong>@{status.username}</strong></span>
          <button
            onClick={() => send('/api/recipes/sessions/instagram/login', 'POST')}
            disabled={busy}
            className="btn-accent rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-50"
          >
            Log in again
          </button>
        </div>
      )}

      {login?.state === 'running' && (
        <p className="text-sm text-fg-secondary flex items-center gap-2">
          <span className="inline-block w-3 h-3 rounded-full border-2 border-accent border-t-transparent animate-spin" />
          Logging in to Instagram…
        </p>
      )}

      {login?.state === 'needs_code' && (
        <form onSubmit={submitCode} className="space-y-2">
          <p className="text-sm">
            {login.error === 'code_wrong' ? 'Wrong code, try again.' : 'Instagram asked for a code — see where it sent it below.'}
            {' '}You can also send it to the Telegram bot.
          </p>
          <div className="flex gap-2">
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              className="input-inset rounded-lg px-3 py-2 text-base w-36 tracking-widest"
            />
            <button disabled={busy || code.replace(/\D/g, '').length < 6} className="btn-accent rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50">
              Confirm
            </button>
          </div>
          {login.hasScreenshot && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`/api/recipes/sessions/instagram/login/screenshot?t=${login.at ?? 0}`}
              alt="What Instagram is asking for"
              className="w-full rounded-lg border border-border"
            />
          )}
        </form>
      )}

      {login?.state === 'ok' && <p className="text-sm text-green-400">Connected — session saved.</p>}

      {login?.state === 'failed' && (
        <div className="space-y-2">
          <p className="text-sm text-error">{LOGIN_ERRORS[login.error ?? ''] ?? LOGIN_ERRORS.unknown}</p>
          {login.hasScreenshot && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`/api/recipes/sessions/instagram/login/screenshot?t=${login.at ?? 0}`}
              alt="What Instagram showed"
              className="w-full rounded-lg border border-border"
            />
          )}
        </div>
      )}

      {!active && (
        <form onSubmit={saveCredentials} className="space-y-2">
          {status?.hasPassword && <p className="text-xs text-fg-muted">Change the saved login:</p>}
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Username"
            className="w-full input-inset rounded-lg px-3 py-2 text-base"
          />
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            placeholder="Password"
            className="w-full input-inset rounded-lg px-3 py-2 text-base"
          />
          <button
            disabled={busy || !username.trim() || !password}
            className="btn-accent rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {busy ? '...' : 'Log in'}
          </button>
        </form>
      )}

      {error && <p className="text-xs text-error">{error}</p>}
      <p className="text-xs text-fg-muted">
        The password is kept only in the isolated fetcher container. When Instagram logs the account out, it logs in
        again by itself and the bot asks you for the SMS code if Instagram sends one.
      </p>
    </div>
  );
}

function SiteCard({ site, status, unreachable, waiting, onChange }: {
  site: (typeof SITES)[number];
  status: SessionStatus | undefined;
  unreachable: boolean;
  /** Reels that failed on a dead login and are retried once it is renewed. */
  waiting: number;
  onChange: (s: SessionStatus) => void;
}) {
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const dot = dotFor(status, unreachable);

  async function save() {
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/recipes/sessions/${site.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error === 'fetcher_down' ? 'Fetcher is not running.' : data.error || 'Could not save cookies.');
        return;
      }
      setText('');
      onChange(data);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } finally {
      setSaving(false);
    }
  }

  async function disconnect() {
    const res = await fetch(`/api/recipes/sessions/${site.id}`, { method: 'DELETE' });
    if (res.ok) onChange(await res.json());
  }

  async function loadFile(file: File | undefined) {
    if (file) setText(await file.text());
  }

  return (
    <div className="space-y-3 p-4 rounded-lg border border-border bg-surface-secondary">
      <div className="flex items-center justify-between">
        <span className="font-medium">{site.name}</span>
        <span className="flex items-center gap-2">
          <span className={`inline-block w-2 h-2 rounded-full ${dot.color}`} />
          <span className="text-sm text-fg-secondary">{dot.label}</span>
        </span>
      </div>

      {status?.connected && (
        <div className="text-xs text-fg-muted space-y-0.5">
          {status.accountId && <div>Logged in as account {status.accountId}</div>}
          {status.expiresAt && <div>Session expires {formatDate(status.expiresAt)}</div>}
        </div>
      )}
      {status?.lastResult && (
        <div className="text-xs text-fg-muted">
          Last import: {formatDate(status.lastResult.at)} — {status.lastResult.ok ? 'ok' : status.lastResult.error}
        </div>
      )}

      {waiting > 0 && (
        <div className="text-xs text-yellow-400">
          {waiting === 1 ? '1 reel is' : `${waiting} reels are`} waiting — saved automatically once the login works again.
        </div>
      )}

      {site.id === 'instagram' && <InstagramLogin status={status} onChange={onChange} />}

      {site.id === 'instagram' ? (
        <details className="text-sm">
          <summary className="text-xs text-fg-muted cursor-pointer">Advanced: paste cookies.txt</summary>
          <div className="space-y-3 mt-3">
          <div>
            <label className="block text-xs text-fg-muted mb-1 uppercase tracking-wider">cookies.txt</label>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={4}
              spellCheck={false}
              className="w-full input-inset rounded-lg px-3 py-2 text-xs font-mono"
              placeholder={`Paste the exported ${site.domain} cookies.txt here`}
            />
            <input
              type="file"
              accept=".txt,text/plain"
              onChange={(e) => loadFile(e.target.files?.[0])}
              className="mt-2 text-xs text-fg-muted"
            />
            {error && <p className="text-xs text-error mt-2">{error}</p>}
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={save}
              disabled={saving || !text.trim()}
              className="btn-accent rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? '...' : saved ? 'Saved' : 'Save cookies'}
            </button>
          </div>

          <button onClick={() => setGuideOpen(!guideOpen)} className="text-xs text-fg-muted hover:text-fg transition-colors">
            {guideOpen ? '▾' : '▸'} How to get cookies.txt
          </button>
          {guideOpen && (
            <ol className="list-decimal list-inside space-y-1 text-xs text-fg-secondary">
              <li>In Chrome, log in to the <strong>throwaway</strong> {site.name} account (never your own).</li>
              <li>
                Install{' '}
                <a
                  href="https://chromewebstore.google.com/search/Get%20cookies.txt%20LOCALLY"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent hover:underline"
                >
                  Get cookies.txt LOCALLY
                </a>
                .
              </li>
              <li>On {site.domain}, open the extension and export the cookies for this site.</li>
              <li>Paste the file contents above (or choose the file) and save.</li>
            </ol>
          )}
          </div>
        </details>
      ) : (
        <>
      <div>
        <label className="block text-xs text-fg-muted mb-1 uppercase tracking-wider">cookies.txt</label>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          spellCheck={false}
          className="w-full input-inset rounded-lg px-3 py-2 text-xs font-mono"
          placeholder={`Paste the exported ${site.domain} cookies.txt here`}
        />
        <input
          type="file"
          accept=".txt,text/plain"
          onChange={(e) => loadFile(e.target.files?.[0])}
          className="mt-2 text-xs text-fg-muted"
        />
        {error && <p className="text-xs text-error mt-2">{error}</p>}
      </div>

      <div className="flex items-center gap-3">
        <button
          onClick={save}
          disabled={saving || !text.trim()}
          className="btn-accent rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? '...' : saved ? 'Saved' : 'Save cookies'}
        </button>
      </div>

      <button onClick={() => setGuideOpen(!guideOpen)} className="text-xs text-fg-muted hover:text-fg transition-colors">
        {guideOpen ? '▾' : '▸'} How to get cookies.txt
      </button>
      {guideOpen && (
        <ol className="list-decimal list-inside space-y-1 text-xs text-fg-secondary">
          <li>In Chrome, log in to the <strong>throwaway</strong> {site.name} account (never your own).</li>
          <li>
            Install{' '}
            <a
              href="https://chromewebstore.google.com/search/Get%20cookies.txt%20LOCALLY"
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:underline"
            >
              Get cookies.txt LOCALLY
            </a>
            .
          </li>
          <li>On {site.domain}, open the extension and export the cookies for this site.</li>
          <li>Paste the file contents above (or choose the file) and save.</li>
        </ol>
      )}
        </>
      )}

      {(status?.connected || status?.hasPassword) && (
        <button
          onClick={disconnect}
          className="px-4 py-2 bg-red-500/10 hover:bg-red-500/20 text-error rounded-lg text-sm border border-red-500/20 transition-colors"
        >
          Disconnect
        </button>
      )}
    </div>
  );
}

export function ReelSessions() {
  const [sessions, setSessions] = useState<Partial<Record<Site, SessionStatus>>>({});
  const [unreachable, setUnreachable] = useState(false);
  const [waiting, setWaiting] = useState<Partial<Record<Site, number>>>({});

  useEffect(() => {
    fetch('/api/recipes/pending')
      .then((res) => (res.ok ? res.json() : { pending: [] }))
      .then((data: { pending: { site: Site }[] }) => {
        const counts: Partial<Record<Site, number>> = {};
        for (const p of data.pending) counts[p.site] = (counts[p.site] ?? 0) + 1;
        setWaiting(counts);
      })
      .catch(() => undefined);
    fetch('/api/recipes/sessions')
      .then(async (res) => {
        if (!res.ok) throw new Error();
        setSessions(await res.json());
      })
      .catch(() => setUnreachable(true));
  }, []);

  return (
    <section>
      <h3 className="text-lg font-semibold mb-4">Recipe reels — Instagram &amp; Facebook</h3>
      <p className="text-sm text-fg-muted mb-4">
        Reels shared to the Telegram bot are downloaded with these logins. Use throwaway accounts, never your own —
        the cookies are stored only in the isolated fetcher container.
      </p>
      <div className="space-y-4">
        {SITES.map((site) => (
          <SiteCard
            key={site.id}
            site={site}
            status={sessions[site.id]}
            unreachable={unreachable}
            waiting={waiting[site.id] ?? 0}
            onChange={(s) => {
              setUnreachable(false);
              setSessions((prev) => ({ ...prev, [site.id]: s }));
            }}
          />
        ))}
      </div>
    </section>
  );
}
