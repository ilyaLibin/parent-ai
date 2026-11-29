'use client';

import { useEffect, useState } from 'react';

// Instagram / Facebook burner-account sessions for the recipe-reel import. The
// cookies go api → fetcher container and are stored only there; this page never
// gets them back, only the status.

type Site = 'instagram' | 'facebook';

interface SessionStatus {
  connected: boolean;
  accountId: string | null;
  expiresAt: number | null;
  lastResult: { at: number; ok: boolean; error?: string } | null;
}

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
  if (!s?.connected) return { color: 'bg-fg-muted/30', label: 'Not connected' };
  if (s.lastResult && !s.lastResult.ok && BLOCKED.has(s.lastResult.error ?? '')) return { color: 'bg-red-400', label: 'Blocked — refresh cookies' };
  if (s.expiresAt && s.expiresAt * 1000 - Date.now() < WEEK_MS) return { color: 'bg-yellow-400', label: 'Expiring soon' };
  return { color: 'bg-green-400', label: 'Connected' };
}

function SiteCard({ site, status, unreachable, onChange }: {
  site: (typeof SITES)[number];
  status: SessionStatus | undefined;
  unreachable: boolean;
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
        {status?.connected && (
          <button
            onClick={disconnect}
            className="px-4 py-2 bg-red-500/10 hover:bg-red-500/20 text-error rounded-lg text-sm border border-red-500/20 transition-colors"
          >
            Disconnect
          </button>
        )}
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
  );
}

export function ReelSessions() {
  const [sessions, setSessions] = useState<Partial<Record<Site, SessionStatus>>>({});
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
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
