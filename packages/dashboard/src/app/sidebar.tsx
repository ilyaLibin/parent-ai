'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ThemeToggle } from './components/theme-toggle';

const links = [
  { href: '/board', label: 'board' },
  { href: '/tasks', label: 'tasks' },
  { href: '/action-items', label: 'action items' },
  { href: '/knowledge', label: 'knowledge' },
  { href: '/renovation', label: 'renovation' },
  { href: '/messages', label: 'messages' },
  { href: '/site', label: 'reelbanana' },
  { href: '/logs', label: 'logs' },
  { href: '/tts', label: 'tts' },
  { href: '/settings', label: 'settings' },
];

// True when the page was opened inside Telegram: its apps inject a proxy object, Telegram Web uses an iframe, and all of
// them put tgWebApp… in the address (telegram-web-app.js keeps it in sessionStorage for a reload).
function inTelegram(): boolean {
  if ('TelegramWebviewProxy' in window || window.parent !== window || location.hash.includes('tgWebApp')) return true;
  try { return (sessionStorage.getItem('__telegram__initParams') ?? '').includes('tgWebApp'); } catch { return false; }
}

export function Sidebar() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  const site = pathname.startsWith('/site');
  // Decided after mount: the server can't know, and Telegram must never flash the menu.
  const [browser, setBrowser] = useState(false);
  useEffect(() => setBrowser(!inTelegram()), []);

  // The recipe feed (/feed) and the ideas feed (/ideas) are full-screen Telegram Mini Apps — no admin chrome.
  // The reelbanana numbers (/site) are one too, but in a browser they are an ordinary page of the dashboard.
  if (pathname.startsWith('/feed') || pathname.startsWith('/ideas') || (site && !browser)) return null;

  return (
    <>
      {/* /site is right to left and starts at the top: leave room for the menu button on a phone */}
      {site && <style>{'@media(max-width:767px){.rb{padding-top:68px!important}}'}</style>}
      {/* Hamburger button — mobile only */}
      <button
        onClick={() => setOpen(true)}
        className="fixed top-4 right-4 z-50 md:hidden btn-raised rounded-lg p-2"
        aria-label="Open menu"
      >
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>

      {/* Backdrop — mobile only */}
      {open && (
        <div
          className="fixed inset-0 z-40 bg-black/40 md:hidden"
          onClick={() => setOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-52 bg-surface-secondary border-r border-border p-3 flex flex-col gap-0.5 transition-transform md:static md:translate-x-0 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <h1 className="text-sm font-bold px-3 py-3 mb-1 text-fg tracking-wider uppercase">parent_ai</h1>
        {links.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            onClick={() => setOpen(false)}
            className={`block px-3 py-1.5 rounded text-sm transition-all ${
              pathname.startsWith(link.href)
                ? 'bg-accent-subtle text-accent font-medium border border-border'
                : 'text-fg-secondary hover:text-fg hover:bg-surface-hover'
            }`}
          >
            /{link.label}
          </Link>
        ))}
        <div className="mt-auto">
          <ThemeToggle />
        </div>
      </aside>
    </>
  );
}
