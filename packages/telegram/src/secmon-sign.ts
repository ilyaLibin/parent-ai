import { createHash, createHmac } from 'crypto';

// Security-monitor button presses are signed here and verified by the host monitor (packages/secmon/secmon.py,
// verify()), so the unauthenticated api in between can only pass them on, never forge one.
// key = sha256("secmon:" + bot token), sig = HMAC-SHA256(key, "<ts ms>|<kind>|<act>|<tok>") hex.

export function secmonSign(botToken: string, ts: number, kind: string, act: string, tok = ''): string {
  const key = createHash('sha256').update(`secmon:${botToken}`).digest();
  return createHmac('sha256', key).update(`${ts}|${kind}|${act}|${tok}`).digest('hex');
}

/** "sm:<act>:<token>" from the monitor's alert buttons. */
export function secmonCallback(data: string): { act: string; tok: string } | null {
  const m = data.match(/^sm:([a-zA-Z]):([a-f0-9]{8,32})$/);
  return m ? { act: m[1], tok: m[2] } : null;
}

/** Only the owner, in the owner's private chat. */
export function secmonOwner(chatId: number | undefined, fromId: number | undefined, ownerChatId: string | undefined): boolean {
  return !!ownerChatId && chatId === Number(ownerChatId) && fromId === Number(ownerChatId);
}
