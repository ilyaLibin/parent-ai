// Pure pieces of the Instagram re-login flow in the bot: recognising a code reply,
// remembering which reels to retry, and deciding what to say as the login moves on.

export type LoginStateName = 'idle' | 'running' | 'needs_code' | 'ok' | 'failed';

export interface LoginView {
  state: LoginStateName;
  error?: string;
  attempt?: number;
}

export type LoginAction = 'none' | 'ask_code' | 'wrong_code' | 'success' | 'failed';

export function parseLoginCode(text: string): string | null {
  const compact = text.trim().replace(/[\s-]/g, '');
  return /^\d{6,8}$/.test(compact) ? compact : null;
}

/** A digit-only message is a login code only while Instagram is waiting for one. */
export function shouldConsumeAsCode(text: string, state: LoginStateName | null): string | null {
  return state === 'needs_code' ? parseLoginCode(text) : null;
}

export interface RetryItem {
  chatId: number;
  url: string;
  force: boolean;
}

export class RetryQueue {
  private items = new Map<string, RetryItem>();

  add(chatId: number, url: string, force: boolean): void {
    const prev = this.items.get(url);
    this.items.set(url, { chatId, url, force: force || !!prev?.force });
  }

  drain(): RetryItem[] {
    const out = [...this.items.values()];
    this.items.clear();
    return out;
  }

  peekChats(): number[] {
    return [...new Set([...this.items.values()].map((i) => i.chatId))];
  }
}

export function nextAction(prev: LoginView | null, cur: LoginView): LoginAction {
  if (cur.state === 'ok') return prev?.state === 'ok' ? 'none' : 'success';
  if (cur.state === 'failed') return prev?.state === 'failed' ? 'none' : 'failed';
  if (cur.state === 'needs_code') {
    // Each code attempt is announced once; the attempt number only goes up.
    const seen = prev && (prev.state === 'needs_code' || prev.state === 'running') ? (prev.attempt ?? 0) : 0;
    if ((cur.attempt ?? 1) <= seen) return 'none';
    return cur.error === 'code_wrong' ? 'wrong_code' : 'ask_code';
  }
  return 'none';
}
