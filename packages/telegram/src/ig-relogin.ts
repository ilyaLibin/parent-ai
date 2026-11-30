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

  get size(): number {
    return this.items.size;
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

/** Codes are only taken from the owner's chat (TELEGRAM_CHAT_ID). */
export function isOwnerChat(chatId: number, ownerChatId: string | undefined): boolean {
  return !!ownerChatId && Number(ownerChatId) === chatId;
}

export interface WatcherDeps {
  getLogin: () => Promise<LoginView | null>;
  /** key: ask_code | wrong_code | success | failed:<error> */
  send: (chatId: number, key: string) => Promise<void>;
  retry: (item: RetryItem) => Promise<void>;
  sleep: () => Promise<void>;
  /** Backstop only; the watch normally ends when the fetcher's login ends. */
  maxPolls: number;
}

/**
 * Follows one fetcher login to its end, tells the waiting chats what is happening,
 * and retries their reels on success. Reels added while it runs join the same watch.
 */
export class ReloginWatcher {
  private queue = new RetryQueue();
  private current: Promise<void> | null = null;

  constructor(private deps: WatcherDeps) {}

  add(chatId: number, url: string, force: boolean): Promise<void> {
    this.queue.add(chatId, url, force);
    if (!this.current) this.current = this.loop();
    return Promise.resolve();
  }

  async idle(): Promise<void> {
    while (this.current) await this.current;
  }

  private async loop(): Promise<void> {
    try {
      do {
        await this.run();
      } while (this.queue.size > 0); // a reel queued after this login ended belongs to a new one
    } catch (err) {
      console.error('[bot] relogin watcher failed:', err);
      this.queue.drain();
    } finally {
      this.current = null;
    }
  }

  private async tell(key: string): Promise<void> {
    await Promise.all(this.queue.peekChats().map((c) => this.deps.send(c, key).catch(() => undefined)));
  }

  private async run(): Promise<void> {
    let prev: LoginView | null = null;
    for (let n = 0; n < this.deps.maxPolls; n++) {
      await this.deps.sleep();
      const cur = await this.deps.getLogin();
      if (!cur) continue;
      const restarted = cur.state === 'idle' && (prev?.state === 'running' || prev?.state === 'needs_code');
      const action = restarted ? 'failed' : nextAction(prev, cur);
      prev = cur;
      if (action === 'ask_code' || action === 'wrong_code') {
        await this.tell(action);
      } else if (action === 'success') {
        await this.tell('success');
        while (this.queue.size > 0) {
          for (const item of this.queue.drain()) await this.deps.retry(item).catch(() => undefined);
        }
        return;
      } else if (action === 'failed') {
        await this.tell(`failed:${restarted ? 'restarted' : cur.error ?? 'unknown'}`);
        this.queue.drain();
        return;
      }
    }
    await this.tell('failed:code_timeout');
    this.queue.drain();
  }
}
