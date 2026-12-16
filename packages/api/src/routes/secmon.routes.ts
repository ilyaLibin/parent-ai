import { Hono } from 'hono';
import { validateInboxItem, writeInboxItem } from '../services/secmon.service.js';

// Security-monitor button presses from the bot → a file the host monitor picks up within ~2 s.
// The item is signed by the bot; the monitor verifies it (this route only checks the shape).
const secmon = new Hono();

secmon.post('/secmon/action', async (c) => {
  const item = validateInboxItem(await c.req.json().catch(() => null));
  if (!item) return c.json({ error: 'bad request' }, 400);
  if (!writeInboxItem(item)) return c.json({ error: 'monitor inbox full — is the monitor running?' }, 503);
  return c.json({ ok: true });
});

export { secmon };
