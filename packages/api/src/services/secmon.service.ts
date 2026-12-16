import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';
import { sendTelegram } from './telegram.service.js';

// The security monitor (packages/secmon) runs on the host as LaunchAgents, outside Docker. Two things meet
// here, through files in <data>/secmon (the host's ~/parent-ai/data/secmon):
//  - inbox/: Telegram button presses. The bot signs each one (HMAC keyed from the bot token) and posts it here;
//    this side only checks the shape and drops it as a file. The host monitor verifies the signature and its own
//    per-alert token before acting, so a LAN caller of this (unauthenticated) api can't forge an action.
//  - heartbeat.json: written by every monitor check (every 5 min). The dead-man watch below sends ONE Telegram
//    alert when it is older than 2 h (and not paused / disabled on purpose), and stays quiet until it moves again.

export function secmonDir(): string {
  return join(dirname(process.env.DB_PATH || './data/messages.db'), 'secmon');
}

export interface SecmonInboxItem {
  ts: number;
  kind: 'callback' | 'command';
  act: string;
  tok?: string;
  sig: string;
}

const MAX_INBOX = 100;

export function validateInboxItem(body: unknown): SecmonInboxItem | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.ts !== 'number' || !Number.isFinite(b.ts)) return null;
  if (b.kind !== 'callback' && b.kind !== 'command') return null;
  if (typeof b.act !== 'string' || !/^[a-zA-Z]{1,12}$/.test(b.act)) return null;
  if (b.tok !== undefined && (typeof b.tok !== 'string' || !/^[a-f0-9]{8,32}$/.test(b.tok))) return null;
  if (typeof b.sig !== 'string' || !/^[a-f0-9]{64}$/.test(b.sig)) return null;
  return { ts: b.ts, kind: b.kind, act: b.act, ...(b.tok ? { tok: b.tok } : {}), sig: b.sig };
}

/** Drop one item for the host monitor. Returns false when the inbox is full (monitor not running). */
export function writeInboxItem(item: SecmonInboxItem, dir = secmonDir()): boolean {
  const inbox = join(dir, 'inbox');
  mkdirSync(inbox, { recursive: true });
  if (readdirSync(inbox).length >= MAX_INBOX) return false;
  const name = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const tmp = join(inbox, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(item));
  renameSync(tmp, join(inbox, `${name}.json`));
  return true;
}

// ---- dead-man watch

export const DEADMAN_AFTER_MS = 2 * 3600 * 1000;

interface Heartbeat {
  ts: number; // seconds
  paused?: boolean;
  pausedUntil?: number;
  disabled?: boolean;
}

/** The heartbeat ts to alert about, or null. alertedFor = the heartbeat already alerted about. */
export function deadmanDue(hb: Heartbeat | null, alertedFor: number | null, nowMs: number): number | null {
  if (!hb || typeof hb.ts !== 'number' || hb.disabled) return null;
  if (hb.paused && (hb.pausedUntil ?? 0) * 1000 > nowMs) return null;
  if (nowMs - hb.ts * 1000 <= DEADMAN_AFTER_MS) return null;
  if (alertedFor === hb.ts) return null;
  return hb.ts;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export async function checkDeadman(dir = secmonDir(), nowMs = Date.now(), send = sendTelegram): Promise<boolean> {
  const hb = readJson<Heartbeat>(join(dir, 'heartbeat.json'));
  const state = readJson<{ alertedFor: number }>(join(dir, 'deadman.json'));
  const due = deadmanDue(hb, state?.alertedFor ?? null, nowMs);
  if (due === null) return false;
  const last = new Date(due * 1000).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
  const hours = Math.floor((nowMs - due * 1000) / 3600000);
  await send(
    `⚠️ ניטור האבטחה של ה-Mac mini לא רץ כבר ${hours} שעות (בדיקה אחרונה: ${last}).\n` +
      `בדוק במק: launchctl print gui/$(id -u)/so.chia.secmon | head -20\n` +
      `הפעלה מחדש: launchctl kickstart -k gui/$(id -u)/so.chia.secmon\n` +
      `לא תגיע הודעה נוספת עד שיחזור לרוץ.`,
    'HTML',
  );
  writeFileSync(join(dir, 'deadman.json'), JSON.stringify({ alertedFor: due, at: nowMs }));
  return true;
}

export function startSecmonDeadman(): void {
  const dir = secmonDir();
  const tick = () => {
    if (!existsSync(join(dir, 'heartbeat.json'))) return; // monitor never installed
    checkDeadman(dir).catch((err) => console.error('[secmon] dead-man check failed:', err instanceof Error ? err.message : err));
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 10 * 60_000);
}
