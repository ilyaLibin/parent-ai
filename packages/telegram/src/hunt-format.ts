import type { HuntSummary } from './api-client.js';

// Pure: hunt buttons' callback data and the /hunts status text.

export function huntCallback(data: string): { action: 'run' | 'found' | 'resume'; huntId: number } | null {
  const m = data.match(/^hunt:(run|found|resume):(\d+)$/);
  return m ? { action: m[1] as 'run' | 'found' | 'resume', huntId: Number(m[2]) } : null;
}

const STATUS: Record<string, string> = { active: 'פעיל', found: 'נמצא ✅', stopped: 'נעצר', expired: 'הסתיים (עבר הזמן)' };
const RUN: Record<string, string> = { running: 'רצה עכשיו', done: 'הסתיימה', failed: 'נכשלה', skipped: 'דולגה' };

function date(ms: number): string {
  return new Date(ms).toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
}

export function huntStatusLine(h: HuntSummary): string {
  const lines = [`🔎 ${h.name} — ${STATUS[h.status] ?? h.status}`];
  if (h.schedule) lines.push(`תזמון: ${h.schedule.schedule}${h.schedule.enabled ? '' : ' (מושהה)'}`);
  if (h.endsAt) lines.push(`עד: ${date(h.endsAt)}`);
  if (h.lastRun) lines.push(`ריצה אחרונה: ${date(h.lastRun.startedAt)} — ${RUN[h.lastRun.status] ?? h.lastRun.status}${h.lastRun.error ? ` (${h.lastRun.error.slice(0, 120)})` : ''}`);
  else lines.push('עוד לא רץ.');
  lines.push(`מיומנות: גרסה ${h.skillVersion}${h.pendingFeedback ? ` · ${h.pendingFeedback} הנחיות ממתינות לריצה הבאה` : ''}`);
  lines.push('השב להודעה הזו כדי להוסיף הנחיה.');
  return lines.join('\n');
}
