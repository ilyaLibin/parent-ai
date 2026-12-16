import type { Column, Reason } from './types';

const TZ = 'Asia/Jerusalem';

const dayKey = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });

/** Israel wall time: "14:05" today, "Thu 14:05" within a week, "12 Dec 14:05" otherwise. */
export function clock(t: number, now = Date.now()): string {
  const time = new Date(t).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
  if (dayKey(t) === dayKey(now)) return time;
  if (Math.abs(t - now) < 6 * 86_400_000) {
    const tomorrow = dayKey(t) === dayKey(now + 86_400_000);
    const yesterday = dayKey(t) === dayKey(now - 86_400_000);
    if (tomorrow) return `tmrw ${time}`;
    if (yesterday) return `yday ${time}`;
    return `${new Date(t).toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'short' })} ${time}`;
  }
  return `${new Date(t).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' })} ${time}`;
}

function span(ms: number): string {
  const m = Math.round(Math.abs(ms) / 60_000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 && h < 10 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.round(h / 24);
  return `${d}d`;
}

/** "5m ago" / "in 2h 10m". */
export function rel(t: number, now = Date.now()): string {
  const d = t - now;
  if (Math.abs(d) < 45_000) return 'now';
  return d > 0 ? `in ${span(d)}` : `${span(d)} ago`;
}

export const COLUMN_META: Record<Column, { label: string; short: string; empty: string }> = {
  needs: { label: 'Needs you', short: 'Needs you', empty: 'Nothing needs you' },
  running: { label: 'In progress', short: 'Running', empty: 'Nothing running' },
  waiting: { label: 'Waiting', short: 'Waiting', empty: 'Nothing waiting on a limit' },
  queued: { label: 'Queued', short: 'Queued', empty: 'Nothing waiting to start' },
  tonight: { label: 'Tonight', short: 'Tonight', empty: 'No night sessions' },
  done: { label: 'Done', short: 'Done', empty: 'Nothing finished this week' },
};

export const COLUMNS: Column[] = ['needs', 'running', 'waiting', 'queued', 'tonight', 'done'];

/** Each column's color variable (globals.css --tone-*). */
const TONE_VAR: Record<Column, string> = {
  needs: 'var(--tone-waiting)', running: 'var(--tone-running)', waiting: 'var(--tone-limit)',
  queued: 'var(--tone-queued)', tonight: 'var(--tone-tonight)', done: 'var(--tone-done)',
};
export const tone = (c: Column | 'failed') => ({ '--tone': c === 'failed' ? 'var(--tone-failed)' : TONE_VAR[c] }) as React.CSSProperties;

export const REASON_LABEL: Record<Exclude<Reason, null>, string> = {
  question: 'question',
  approval: 'approval',
  decision: 'decision',
  failed: 'failed',
  permission: 'permission?',
  'usage-limit': 'usage limit',
  stuck: 'stuck',
  night: 'night',
  merged: 'merged',
  'reported-done': 'done',
  archived: 'archived',
  stopped: 'stopped',
  'cleaned-up': 'work deleted',
};

export const BROWSER_STATUS: Record<string, { label: string; col: Column }> = {
  running: { label: 'working', col: 'running' },
  queued: { label: 'queued', col: 'queued' },
  waiting_user: { label: 'asked you', col: 'needs' },
  waiting_login: { label: 'needs login', col: 'needs' },
};
