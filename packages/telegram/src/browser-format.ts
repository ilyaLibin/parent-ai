import { InlineKeyboard } from 'grammy';

// Pure: how browser-agent events look in Telegram, and the callback data of their buttons.

export type RunnerEventType = 'started' | 'notify' | 'question' | 'need_login' | 'result' | 'failed' | 'expired';

export interface RunnerEvent {
  seq: number;
  taskId: number;
  chatId: string;
  type: RunnerEventType;
  text: string;
  site?: string;
}

export interface OutMessage {
  text: string;
  keyboard?: InlineKeyboard;
  forceReply?: boolean;
}

export const STARTED = 'התחלתי לעבוד על זה בדפדפן — אעדכן כאן.';
export const EXPIRED = 'המשימה בוטלה — לא הגיעה תשובה תוך 24 שעות.';
export const NOT_WAITING = 'המשימה כבר לא מחכה לתשובה';
export const CONTINUING = 'ממשיך…';
export const BUSY = 'המשימה עדיין עובדת — שלח שוב כשתסיים.';
export const OPEN_BROWSER = 'פתח דפדפן';

/** Events that need a fresh viewer link. */
export function needsViewerLink(type: RunnerEventType): boolean {
  return type === 'need_login' || type === 'failed';
}

export function eventMessage(e: RunnerEvent, viewerUrl?: string): OutMessage {
  switch (e.type) {
    case 'started':
      return { text: STARTED };
    case 'question':
      return { text: `שאלה: ${e.text}\n\n(השב להודעה הזו כדי לענות; "עצור" מבטל)`, forceReply: true };
    case 'need_login': {
      const kb = new InlineKeyboard();
      if (viewerUrl) kb.url(OPEN_BROWSER, viewerUrl);
      kb.text('סיימתי, המשך', `bw:done:${e.taskId}`);
      return { text: `צריך להתחבר ל-${e.site ?? 'האתר'}. ${e.text}`, keyboard: kb };
    }
    case 'failed':
      return {
        text: `המשימה נכשלה: ${e.text}`,
        ...(viewerUrl ? { keyboard: new InlineKeyboard().url(OPEN_BROWSER, viewerUrl) } : {}),
      };
    case 'expired':
      return { text: EXPIRED };
    default: // result, notify
      return { text: e.text };
  }
}

export function parseCallback(data: string): { action: 'done' | 'stop'; taskId: number } | null {
  const m = data.match(/^bw:(done|stop):(\d+)$/);
  return m ? { action: m[1] as 'done' | 'stop', taskId: Number(m[2]) } : null;
}

export const TELEGRAM_LIMIT = 4000;

/** Split at line breaks where possible; every part fits, and joined they equal the input. */
export function splitText(text: string, max = TELEGRAM_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut <= 0) cut = max;
    else cut += 1; // keep the newline with the first part
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest || !parts.length) parts.push(rest);
  return parts;
}

/** A send error that will never succeed for this chat — drop the event instead of retrying forever. */
export function dropOnSendError(code: number, description: string): boolean {
  return code === 403 || (code === 400 && /chat not found|user is deactivated|chat_id is empty/i.test(description));
}

/** What to do with a reply, given the runner's answer (or 'error' when it can't be reached). */
/** A reply to a task's message: 200 continues it, 409 it is still working, else it is not a task message. */
export function replyAction(status: number | 'error'): 'next' | 'continuing' | 'busy' {
  if (status === 'error' || status === 404) return 'next';
  return status === 200 ? 'continuing' : 'busy';
}
