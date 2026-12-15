import {
  getHunt, updateHunt, listHunts, getHuntSkill, saveHuntSkill, createHuntRun, getHuntRun, listHuntRuns, runningHuntRuns,
  updateHuntRun, upsertHuntListing, markHuntListingAlerted, listHuntListings, addHuntFeedback, pendingHuntFeedback,
  markHuntFeedbackApplied, listHuntFeedback, addHuntMessage, huntByMessage, addHuntPrices, listHuntPrices, getCronJob, updateCronJobById,
  type Hunt, type HuntRun,
} from '@parent-ai/shared';
import { browserRunnerConfigured, getBrowserTask, submitBrowserTask, type BrowserTaskSummary } from './browser-runner.client.js';
import { sendTelegramTracked } from './telegram.service.js';
import { buildHuntPrompt, parseHuntReport, withOwnerNotes, HUNT_MAX_TURNS, HUNT_TIMEOUT_MIN, type HuntReport } from './hunt.prompt.js';
import { formatDigest, formatFailure, formatMatchAlert, formatPriceDigest, formatDealAlert, huntKeyboard, isFoundReply, splitMessage, type Keyboard } from './hunt.format.js';
import { summarizePrices, DAILY_DEAL_BELOW_LOW } from './hunt.price.js';

// Hunts (see shared hunts.ts): a weekly Claude Code browser run per hunt, started by a
// legacy cron_jobs row (POST /hunts/:id/run — no Gemini involved). The runner task is
// "silent", so its outcome is not posted by the bot; this service polls it, stores the
// report, the new skill version and the listings, and sends the digest + match alerts.
// A watchdog reports runs that never started (cron/api down) and starts a catch-up run.

export interface HuntDeps {
  runnerConfigured: () => boolean;
  submit: typeof submitBrowserTask;
  getTask: (id: number) => Promise<BrowserTaskSummary | null>;
  send: (text: string, keyboard?: Keyboard) => Promise<number>;
  now: () => number;
}

const defaultDeps: HuntDeps = {
  runnerConfigured: browserRunnerConfigured,
  submit: submitBrowserTask,
  getTask: getBrowserTask,
  send: sendTelegramTracked,
  now: Date.now,
};

let deps: HuntDeps = defaultDeps;
/** Tests swap the runner and Telegram. */
export function setHuntDeps(d: Partial<HuntDeps>): void {
  deps = { ...defaultDeps, ...d };
}

const DAY = 24 * 3600_000;
/** A run that hasn't finished after this is given up (the runner expires waiting tasks after 24 h). */
const RUN_GIVE_UP_MS = 30 * 3600_000;
/** How late a weekly run may be before it counts as skipped. */
const SKIP_GRACE_MS = 6 * 3600_000;
const KNOWN_LISTINGS_IN_PROMPT = 60;
const WEEK = 7 * DAY;
/** Daily trackers compare with the newest run at least this old (the one ~7 days earlier, start times drift). */
const WEEK_COMPARE_MS = 6.5 * DAY;
/** A weekly digest is due this long after the last one (runs finish at slightly different times). */
const DIGEST_DUE_MS = WEEK - 12 * 3600_000;

/**
 * Hunts that run more often than weekly (daily price trackers) stay quiet in Telegram: an alert
 * only for a clear new low, one digest a week, and a failure only when the previous run didn't fail.
 */
export const isFrequent = (hunt: Hunt) => hunt.intervalDays < 7;

/** Price hunts browse in a fresh browser context of their own; listing hunts keep the shared profile (owner logins, e.g. Facebook). */
const isolatedFor = (hunt: Hunt) => hunt.kind === 'price';

/** For frequent hunts: alert a failure only when it starts a streak (the previous finished run didn't fail). */
function alertFailure(hunt: Hunt, runId: number): boolean {
  if (!isFrequent(hunt)) return true;
  const prev = listHuntRuns(hunt.id, 20).find((r) => r.id !== runId && (r.status === 'done' || r.status === 'failed'));
  return prev?.status !== 'failed';
}

function dateHe(ms: number): string {
  return new Date(ms).toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
}

/** Send one text (split if long); every part maps back to the hunt for replies. false: not (fully) sent. */
async function sendTracked(hunt: Hunt, runId: number | null, text: string, keyboard?: Keyboard): Promise<boolean> {
  const parts = splitMessage(text);
  let ok = true;
  for (const [i, part] of parts.entries()) {
    try {
      const id = await deps.send(part, i === parts.length - 1 ? keyboard : undefined);
      addHuntMessage(id, hunt.id, runId);
    } catch (err) {
      ok = false;
      console.error(`[hunt] telegram send failed (hunt ${hunt.id}):`, (err as Error).message);
    }
  }
  return ok;
}

/** A price tracker is stopped, not "found". */
const stopFor = (hunt: Hunt) => (hunt.kind === 'price' ? { stopLabel: '⏹ עצור מעקב' } : {});

function disableCron(hunt: Hunt): void {
  if (hunt.cronJobId && getCronJob(hunt.cronJobId)) updateCronJobById(hunt.cronJobId, { enabled: false });
}

export async function setHuntStatus(huntId: number, status: 'found' | 'stopped' | 'active'): Promise<Hunt | undefined> {
  const hunt = getHunt(huntId);
  if (!hunt) return undefined;
  const updated = updateHunt(huntId, { status })!;
  if (status === 'active') {
    if (hunt.cronJobId && getCronJob(hunt.cronJobId)) updateCronJobById(hunt.cronJobId, { enabled: true });
  } else {
    disableCron(hunt);
  }
  return updated;
}

export type StartResult =
  | { started: true; run: HuntRun; runnerTaskId: number }
  | { started: false; run?: HuntRun; reason: string };

/** Starts a run now (cron, manual or catch-up). Every refusal that the owner should know about is alerted. */
export async function startHuntRun(huntId: number, trigger: string): Promise<StartResult> {
  const hunt = getHunt(huntId);
  if (!hunt) return { started: false, reason: 'no such hunt' };
  const now = deps.now();
  if (hunt.status !== 'active') return { started: false, reason: `hunt is ${hunt.status}` };
  if (hunt.endsAt && now > hunt.endsAt) {
    await expireHunt(hunt);
    return { started: false, reason: 'hunt expired' };
  }
  const active = runningHuntRuns().find((r) => r.huntId === huntId);
  if (active) {
    const reason = `הריצה הקודמת (${active.id}) עדיין לא הסתיימה.`;
    const run = createHuntRun({ huntId, trigger, status: 'skipped', error: reason, skillVersionIn: hunt.skillVersion, now });
    if (trigger !== 'manual') await sendTracked(hunt, run.id, formatFailure(hunt, run.id, reason, 'skipped'));
    return { started: false, run, reason };
  }
  const skill = getHuntSkill(huntId);
  const feedback = pendingHuntFeedback(huntId);
  const run = createHuntRun({ huntId, trigger, status: 'running', skillVersionIn: skill?.version ?? null, feedbackIds: feedback.map((f) => f.id), now });
  const fail = async (reason: string): Promise<StartResult> => {
    updateHuntRun(run.id, { status: 'failed', error: reason, finishedAt: deps.now() });
    if (trigger === 'manual' || alertFailure(hunt, run.id)) await sendTracked(hunt, run.id, formatFailure(hunt, run.id, reason, 'failed'), huntKeyboard(hunt.id, { retry: true, ...stopFor(hunt) }));
    return { started: false, run: getHuntRun(run.id), reason };
  };
  if (!deps.runnerConfigured()) return fail('סוכן הדפדפן לא מוגדר (BROWSER_RUNNER_URL / BROWSER_RUNNER_TOKEN).');
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) return fail('TELEGRAM_CHAT_ID לא מוגדר.');
  const runNumber = listHuntRuns(huntId, 1000).filter((r) => r.status !== 'skipped').length;
  const prompt = buildHuntPrompt({
    hunt, runNumber,
    skill: { version: skill?.version ?? 0, content: skill?.content ?? '' },
    feedback,
    known: listHuntListings(huntId, { limit: KNOWN_LISTINGS_IN_PROMPT }),
    ...(hunt.kind === 'price' ? { priceHistory: listHuntPrices(huntId, { limit: 1000 }) } : {}),
    now,
  });
  try {
    const t = await deps.submit(chatId, prompt, { silent: true, maxTurns: HUNT_MAX_TURNS, timeoutMin: HUNT_TIMEOUT_MIN, ...(isolatedFor(hunt) ? { isolated: true } : {}) });
    updateHuntRun(run.id, { runnerTaskId: t.id });
    console.log(`[hunt] ${hunt.slug}: run ${run.id} → runner task ${t.id} (${t.status})`);
    return { started: true, run: getHuntRun(run.id)!, runnerTaskId: t.id };
  } catch (err) {
    return fail(`לא הצלחתי להפעיל את סוכן הדפדפן: ${(err as Error).message}`);
  }
}

async function expireHunt(hunt: Hunt): Promise<void> {
  updateHunt(hunt.id, { status: 'expired' });
  disableCron(hunt);
  await sendTracked(hunt, null, `⏹ ${hunt.name}: החיפוש הסתיים (עבר הזמן שנקבע לו). כל הממצאים שמורים. כדי לחדש — PUT /hunts/${hunt.id} עם status=active ו-endsAt חדש.`);
}

/** Applies a finished runner task to its run: report, skill, listings, alerts, digest. */
export async function completeHuntRun(runId: number, finalText: string): Promise<HuntRun> {
  const run = getHuntRun(runId)!;
  const hunt = getHunt(run.huntId)!;
  let report: HuntReport;
  try {
    report = parseHuntReport(finalText);
  } catch (err) {
    updateHuntRun(runId, { status: 'failed', rawText: finalText, error: (err as Error).message, finishedAt: deps.now() });
    const excerpt = finalText.trim().slice(0, 600);
    if (run.trigger === 'manual' || alertFailure(hunt, runId)) await sendTracked(hunt, runId, formatFailure(hunt, runId, `הסוכן סיים בלי דוח תקין.${excerpt ? `\nמה שכתב:\n${excerpt}` : ''}`, 'failed'), huntKeyboard(hunt.id, { retry: true, ...stopFor(hunt) }));
    return getHuntRun(runId)!;
  }

  // Skill: Claude's new version, then any owner notes that arrived during the run on top of it.
  let skillOut = getHuntSkill(hunt.id)?.version ?? null;
  if (report.skill) skillOut = saveHuntSkill(hunt.id, report.skill, 'run', { runId, changes: report.learned });
  const applied = report.feedbackApplied.filter((id) => run.feedbackIds.includes(id));
  markHuntFeedbackApplied(applied, runId);
  const stillPending = pendingHuntFeedback(hunt.id);
  if (report.skill && stillPending.length) {
    const cur = getHuntSkill(hunt.id)!;
    skillOut = saveHuntSkill(hunt.id, withOwnerNotes(cur.content, stillPending), 'owner', { changes: stillPending.map((f) => `owner note #${f.id}`) });
  }

  const appliedSet = new Set(applied);
  const feedbackTexts = listHuntFeedback(hunt.id, 200).filter((f) => appliedSet.has(f.id)).reverse().map((f) => f.text);

  if (hunt.kind === 'price') {
    // Compare with the history before this run, then add this run's offers to it. Every run's prices
    // are kept; a daily tracker compares with the run ~a week earlier and digests once a week.
    const now = deps.now();
    const frequent = isFrequent(hunt);
    const prices = summarizePrices(report.offers, listHuntPrices(hunt.id, { limit: 5000 }),
      frequent ? { compareBefore: now - WEEK_COMPARE_MS, dealBelowLow: DAILY_DEAL_BELOW_LOW, weekSince: now - WEEK } : {});
    if (prices.week) {
      prices.week.runs = listHuntRuns(hunt.id, 100).filter((r) => r.id !== runId && r.status === 'done' && r.startedAt >= now - WEEK).length + 1;
    }
    // A manual run ("search again now") always answers; a scheduled one of a daily tracker only when the week is up.
    const digest = !frequent || run.trigger === 'manual' || hunt.lastDigestAt === null || now - hunt.lastDigestAt >= DIGEST_DUE_MS;
    addHuntPrices(hunt.id, runId, report.offers.map(({ priceText: _p, deal: _d, dealReason: _r, ...o }) => o), now);
    updateHuntRun(runId, { status: 'done', report: { ...report, prices: { best: prices.best?.total ?? null, vsLastWeek: prices.vsLastWeek, previousLow: prices.previousLow, deal: prices.deal?.reason ?? null, digest } }, rawText: finalText, skillVersionOut: skillOut ?? undefined, finishedAt: now });
    if (prices.deal) await sendTracked(hunt, runId, formatDealAlert(hunt, prices.deal));
    if (digest) {
      const sent = await sendTracked(hunt, runId, formatPriceDigest({
        hunt, runId, report, prices, skillIn: run.skillVersionIn, skillOut, appliedFeedback: feedbackTexts, date: dateHe(run.startedAt),
      }), huntKeyboard(hunt.id, stopFor(hunt)));
      if (sent && run.trigger !== 'manual') updateHunt(hunt.id, { lastDigestAt: now });
    }
    return getHuntRun(runId)!;
  }

  // Listings. A match is alerted once; one whose alert didn't go out (Telegram down) is retried next run.
  for (const l of report.listings) upsertHuntListing(hunt.id, runId, l);
  const newMatches = listHuntListings(hunt.id, { verdict: 'match', limit: 500 }).filter((l) => !l.alertedAt).reverse();
  updateHuntRun(runId, { status: 'done', report, rawText: finalText, skillVersionOut: skillOut ?? undefined, finishedAt: deps.now() });

  for (const m of newMatches) {
    // not marked when Telegram failed, so the next run alerts it again
    if (await sendTracked(hunt, runId, formatMatchAlert(hunt, m))) markHuntListingAlerted(m.id);
  }
  await sendTracked(hunt, runId, formatDigest({
    hunt, runId, report, newMatches: newMatches.length, skillIn: run.skillVersionIn, skillOut,
    appliedFeedback: feedbackTexts, date: dateHe(run.startedAt),
  }), huntKeyboard(hunt.id));
  return getHuntRun(runId)!;
}

async function failRun(run: HuntRun, reason: string): Promise<void> {
  const hunt = getHunt(run.huntId)!;
  updateHuntRun(run.id, { status: 'failed', error: reason, finishedAt: deps.now() });
  if (run.trigger === 'manual' || alertFailure(hunt, run.id)) await sendTracked(hunt, run.id, formatFailure(hunt, run.id, reason, 'failed'), huntKeyboard(hunt.id, { retry: true, ...stopFor(hunt) }));
}

/** One pass over the running runs: finish the ones whose runner task ended. */
export async function pollHuntRuns(): Promise<void> {
  for (const run of runningHuntRuns()) {
    if (!run.runnerTaskId) {
      if (deps.now() - run.startedAt > 10 * 60_000) await failRun(run, 'הריצה לא נשלחה לסוכן הדפדפן.');
      continue;
    }
    let task: BrowserTaskSummary | null;
    try {
      task = await deps.getTask(run.runnerTaskId);
    } catch (err) {
      console.error(`[hunt] runner unreachable for run ${run.id}:`, (err as Error).message);
      if (deps.now() - run.startedAt > RUN_GIVE_UP_MS) await failRun(run, 'סוכן הדפדפן לא זמין.');
      continue;
    }
    if (!task) await failRun(run, `משימת הדפדפן ${run.runnerTaskId} לא נמצאה אצל ה-runner.`);
    else if (task.status === 'done') await completeHuntRun(run.id, task.result ?? '');
    else if (task.status === 'failed') await failRun(run, `סוכן הדפדפן: ${task.result ?? 'נכשל'}`);
    else if (task.status === 'cancelled') await failRun(run, 'משימת הדפדפן בוטלה.');
    else if (deps.now() - run.startedAt > RUN_GIVE_UP_MS) await failRun(run, `הריצה תקועה (${task.status}) יותר מ-30 שעות.`);
  }
}

/**
 * Weekly runs that never started (cron container or api down, Mac asleep): alert once per
 * missed slot and start a catch-up run. Also ends hunts whose time is up.
 */
export async function checkMissedHuntRuns(): Promise<void> {
  const now = deps.now();
  for (const hunt of listHunts()) {
    if (hunt.status !== 'active') continue;
    if (hunt.endsAt && now > hunt.endsAt) {
      await expireHunt(hunt);
      continue;
    }
    const cron = hunt.cronJobId ? getCronJob(hunt.cronJobId) : undefined;
    if (!cron?.enabled) continue; // paused in the dashboard: nothing is missed
    const last = listHuntRuns(hunt.id, 1)[0];
    const since = Math.max(last?.startedAt ?? 0, hunt.createdAt, cron.updated_at);
    if (now - since <= hunt.intervalDays * DAY + SKIP_GRACE_MS) continue;
    const reason = `לא הייתה ריצה מאז ${dateHe(since)} (ה-cron או ה-api לא רצו). מתחיל ריצת השלמה עכשיו.`;
    const skipped = createHuntRun({ huntId: hunt.id, trigger: 'cron', status: 'skipped', error: reason, skillVersionIn: hunt.skillVersion, now });
    await sendTracked(hunt, skipped.id, formatFailure(hunt, skipped.id, reason, 'skipped'));
    await startHuntRun(hunt.id, 'catch-up');
  }
}

export type ReplyResult = { action: 'found'; hunt: Hunt } | { action: 'saved'; hunt: Hunt; feedbackId: number; skillVersion: number };

/** The owner replied to one of a hunt's messages. undefined: not a hunt message. */
export async function handleHuntReply(messageId: number, text: string): Promise<ReplyResult | undefined> {
  const ref = huntByMessage(messageId);
  if (!ref) return undefined;
  return applyHuntFeedback(ref.huntId, text);
}

/** "found" stops the hunt; anything else becomes an instruction merged into the skill now and applied by the next run. */
export async function applyHuntFeedback(huntId: number, text: string): Promise<ReplyResult | undefined> {
  const hunt = getHunt(huntId);
  if (!hunt) return undefined;
  if (isFoundReply(text)) return { action: 'found', hunt: (await setHuntStatus(huntId, 'found'))! };
  const fb = addHuntFeedback(huntId, text.trim().slice(0, 2000));
  const cur = getHuntSkill(huntId);
  const version = saveHuntSkill(huntId, withOwnerNotes(cur?.content ?? '', pendingHuntFeedback(huntId)), 'owner', { changes: [`owner note #${fb.id}`] });
  return { action: 'saved', hunt: getHunt(huntId)!, feedbackId: fb.id, skillVersion: version };
}

let started = false;
export function startHuntWatcher(): void {
  if (started) return;
  started = true;
  const safe = (name: string, fn: () => Promise<void>) => () => fn().catch((err) => console.error(`[hunt] ${name}:`, err));
  setInterval(safe('poll', pollHuntRuns), 60_000).unref();
  setInterval(safe('missed', checkMissedHuntRuns), 30 * 60_000).unref();
  setTimeout(safe('missed', checkMissedHuntRuns), 5 * 60_000).unref(); // after a restart, once the cron had a chance
}
