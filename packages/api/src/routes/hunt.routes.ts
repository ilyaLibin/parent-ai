import { Hono } from 'hono';
import {
  listHunts, getHunt, getHuntBySlug, createHunt, updateHunt, getHuntSkill, listHuntSkillVersions, listHuntRuns, getHuntRun,
  listHuntListings, listHuntFeedback, listHuntPrices, pendingHuntFeedback, createCronJob, getCronJob, updateCronJobById,
  type ListingVerdict, type Hunt,
} from '@parent-ai/shared';
import { startHuntRun, setHuntStatus, applyHuntFeedback, handleHuntReply } from '../services/hunt.service.js';

// Hunts (weekly Claude Code browser searches with a self-improving skill). See hunt.service.ts.

export const hunts = new Hono();

const id = (raw: string): number | null => (/^\d+$/.test(raw) ? Number(raw) : null);
const body = async (c: { req: { json: <T>() => Promise<T> } }) =>
  c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));

function view(h: Hunt) {
  const cron = h.cronJobId ? getCronJob(h.cronJobId) : undefined;
  const last = listHuntRuns(h.id, 1)[0];
  return {
    ...h,
    schedule: cron ? { cronJobId: cron.id, schedule: cron.schedule, enabled: cron.enabled } : null,
    lastRun: last ? { id: last.id, status: last.status, trigger: last.trigger, startedAt: last.startedAt, finishedAt: last.finishedAt, error: last.error } : null,
    pendingFeedback: pendingHuntFeedback(h.id).length,
  };
}

function huntParam(raw: string): Hunt | undefined {
  const n = id(raw);
  return n !== null ? getHunt(n) : getHuntBySlug(raw);
}

hunts.get('/hunts', (c) => c.json(listHunts().map(view)));

hunts.post('/hunts', async (c) => {
  const b = await body(c);
  const slug = typeof b.slug === 'string' && /^[a-z0-9-]{2,40}$/.test(b.slug) ? b.slug : null;
  if (!slug || typeof b.name !== 'string' || typeof b.brief !== 'string' || typeof b.skill !== 'string') {
    return c.json({ error: 'slug (a-z0-9-), name, brief and skill are required' }, 400);
  }
  if (getHuntBySlug(slug)) return c.json({ error: 'slug exists' }, 409);
  const months = typeof b.months === 'number' && b.months > 0 ? b.months : 6;
  const kind = b.kind === 'price' ? 'price' : 'listings';
  const hunt = createHunt({ slug, name: b.name, brief: b.brief, skill: b.skill, kind, endsAt: Date.now() + months * 30.4 * 24 * 3600_000 });
  if (typeof b.schedule === 'string' && b.schedule.trim()) {
    const job = createCronJob({ name: `hunt: ${hunt.name}`, schedule: b.schedule.trim(), endpoint: `/hunts/${hunt.id}/run`, method: 'POST', body: '{"trigger":"cron"}', enabled: true, prompt: null });
    updateHunt(hunt.id, { cronJobId: job.id });
  }
  return c.json(view(getHunt(hunt.id)!), 201);
});

hunts.get('/hunts/:id', (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  return c.json({
    ...view(h),
    skill: getHuntSkill(h.id),
    runs: listHuntRuns(h.id, 10).map(({ report: _r, rawText: _t, ...r }) => r),
    feedback: listHuntFeedback(h.id, 20),
  });
});

/** Patch: name, brief, status (active/found/stopped — also enables/disables the schedule), endsAt (ms), intervalDays. */
hunts.put('/hunts/:id', async (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const b = await body(c);
  const patch: Parameters<typeof updateHunt>[1] = {};
  if (typeof b.name === 'string') patch.name = b.name;
  if (typeof b.brief === 'string') patch.brief = b.brief;
  if (typeof b.endsAt === 'number' || b.endsAt === null) patch.endsAt = b.endsAt as number | null;
  if (typeof b.intervalDays === 'number' && b.intervalDays >= 1) patch.intervalDays = Math.round(b.intervalDays);
  updateHunt(h.id, patch);
  if (b.status === 'active' || b.status === 'found' || b.status === 'stopped') await setHuntStatus(h.id, b.status);
  if (typeof b.schedule === 'string' && h.cronJobId) updateCronJobById(h.cronJobId, { schedule: b.schedule });
  return c.json(view(getHunt(h.id)!));
});

/** Run now. Called by the hunt's cron_jobs row (body {"trigger":"cron"}) or by hand. */
hunts.post('/hunts/:id/run', async (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const b = await body(c);
  const trigger = b.trigger === 'cron' ? 'cron' : 'manual';
  const r = await startHuntRun(h.id, trigger);
  return c.json(r.started ? { started: true, runId: r.run.id, runnerTaskId: r.runnerTaskId } : { started: false, reason: r.reason, runId: r.run?.id ?? null });
});

hunts.get('/hunts/:id/runs', (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const limit = Math.min(200, Number(c.req.query('limit')) || 30);
  const full = c.req.query('full') === '1';
  return c.json(listHuntRuns(h.id, limit).map((r) => (full ? r : (({ rawText: _t, ...rest }) => rest)(r))));
});

hunts.get('/hunt-runs/:id', (c) => {
  const n = id(c.req.param('id'));
  const r = n !== null ? getHuntRun(n) : undefined;
  if (!r) return c.json({ error: 'not found' }, 404);
  return c.json(r);
});

hunts.get('/hunts/:id/skill', (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const v = Number(c.req.query('version')) || undefined;
  const s = getHuntSkill(h.id, v);
  if (!s) return c.json({ error: 'no such version' }, 404);
  return c.json(s);
});

hunts.get('/hunts/:id/skill-versions', (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  return c.json(listHuntSkillVersions(h.id));
});

hunts.get('/hunts/:id/listings', (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const v = c.req.query('verdict');
  const verdict = v === 'match' || v === 'maybe' || v === 'rejected' ? (v as ListingVerdict) : undefined;
  return c.json(listHuntListings(h.id, { verdict, limit: Math.min(500, Number(c.req.query('limit')) || 200) }));
});

/** Price hunts: the price history (?runId= for one run, newest first otherwise). */
hunts.get('/hunts/:id/prices', (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const runId = Number(c.req.query('runId')) || undefined;
  return c.json(listHuntPrices(h.id, { runId, limit: Math.min(5000, Number(c.req.query('limit')) || 500) }));
});

/** An instruction for the next run (same as replying to a hunt message in Telegram). */
hunts.post('/hunts/:id/feedback', async (c) => {
  const h = huntParam(c.req.param('id'));
  if (!h) return c.json({ error: 'not found' }, 404);
  const b = await body(c);
  if (typeof b.text !== 'string' || !b.text.trim()) return c.json({ error: 'text is required' }, 400);
  return c.json(await applyHuntFeedback(h.id, b.text));
});

/** The bot: a reply to one of a hunt's Telegram messages. 404 = not a hunt message. */
hunts.post('/hunts/replies', async (c) => {
  const b = await body(c);
  const messageId = Number(b.messageId);
  if (!Number.isInteger(messageId) || typeof b.text !== 'string' || !b.text.trim()) return c.json({ error: 'messageId and text are required' }, 400);
  const r = await handleHuntReply(messageId, b.text);
  if (!r) return c.json({ error: 'not a hunt message' }, 404);
  return c.json(r);
});
