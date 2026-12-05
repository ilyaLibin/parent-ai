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
