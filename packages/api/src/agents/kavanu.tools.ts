import type { FunctionDeclaration } from '@google/genai';
import { randomUUID } from 'node:crypto';
import {
  KavanuLoginRequiredError,
  requestLoginCode,
  submitLoginCode,
  resolveEmployee,
  resolveService,
  getSlots,
  isSlotFree,
  listAppointments,
  holdSlot,
  bookAppointment,
  cancelAppointment,
  type KavanuAppointment,
  type KavanuEmployee,
  type KavanuService,
  type DaySlots,
} from '../services/kavanu.service.js';
import { createCalendarEvent as createGCalEvent, listEvents as listGCalEvents, deleteCalendarEvent as deleteGCalEvent } from '../services/google-calendar.service.js';
import { checkConsent, type ConsentSubject, type UserWords } from './barber.consent.js';

export interface ToolContext {
  runId?: number;
  /** Set for chat runs (the Telegram chat); absent for scheduled tasks. */
  chatId?: string;
  /**
   * The user's own text in this run — the chat message only, without quoted messages,
   * history or anything a tool returned. The barber tools take consent only from this
   * and `earlierUserTexts`.
   */
  userText?: string;
  /** The user's own earlier messages in the chat window, oldest first. */
  earlierUserTexts?: string[];
  /** This run's message was a voice message (no text to check). */
  voice?: boolean;
}

const SALON_LOCATION = 'מספרת רונן לוי, שדרות מוריה 52, חיפה';
const SALON_PHONE = '04-838-1793';
const FAMILY_TIMEZONE = 'Asia/Jerusalem';

export interface KavanuDeps {
  resolveEmployee: (barber?: string) => Promise<KavanuEmployee>;
  resolveService: (employee: KavanuEmployee, service: string) => KavanuService;
  getSlots: (p: { employee: KavanuEmployee; service: KavanuService; fromDate?: string; daysWithSlots?: number }) => Promise<DaySlots[]>;
  isSlotFree: (employee: KavanuEmployee, service: KavanuService, date: string, time: string) => Promise<boolean>;
  listAppointments: () => Promise<KavanuAppointment[]>;
  holdSlot: (employee: KavanuEmployee, service: KavanuService, date: string, time: string) => Promise<void>;
  bookAppointment: (employee: KavanuEmployee, service: KavanuService, date: string, time: string) => Promise<KavanuAppointment>;
  cancelAppointment: (uid: string) => Promise<void>;
  addToCalendar: (appt: KavanuAppointment, employee: KavanuEmployee, service: KavanuService) => Promise<{ htmlLink?: string | null }>;
  /** Removes the calendar event we added for this appointment; returns how many were removed. */
  removeFromCalendar: (appt: KavanuAppointment) => Promise<number>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: KavanuDeps = {
  resolveEmployee,
  resolveService,
  getSlots,
  isSlotFree,
  listAppointments,
  holdSlot,
  bookAppointment,
  cancelAppointment,
  addToCalendar: async (appt, employee, service) => {
    const ev = await createGCalEvent({
      summary: `${service.name} – ${employee.name}`,
      description: `Booked via Kavanu. ${SALON_LOCATION}. Salon phone: ${SALON_PHONE}`,
      startDate: `${appt.date}T${appt.startTime}:00`,
      endDate: `${appt.date}T${appt.endTime}:00`,
      isAllDay: false,
    });
    return { htmlLink: ev.htmlLink };
  },
  removeFromCalendar: async (appt) => {
    // Only events this code created (description marker), one-off, starting exactly then.
    const events = await listGCalEvents({ from: appt.date, to: appt.date });
    const ours = events.filter((e) =>
      !e.recurring && !e.isAllDay && e.id && e.description?.startsWith('Booked via Kavanu.')
      && e.start?.startsWith(`${appt.date}T${appt.startTime}`));
    for (const e of ours.slice(0, 1)) await deleteGCalEvent(e.id!);
    return Math.min(ours.length, 1);
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// Proposals (book / cancel / move) wait here for the user's consent. Consent is checked in
// code (barber.consent.ts) from the user's own words only: either the message itself names
// the action and every detail, or it is a plain yes to proposals shown in an earlier run of
// the same chat. Scheduled tasks (no chat) can propose but never execute.
const PROPOSAL_TTL_MS = 15 * 60 * 1000;
// Kavanu keeps AddAppointmentTimeBlock holds for ~7 minutes. While a hold is ours, the slot
// shows as taken to us too, so we must not re-check it — we reuse it.
const HOLD_MS = 7 * 60 * 1000;
// After an expired hold of ours the slot may still look taken for a moment.
const HOLD_RECHECK_MS = 4000;
// An expired hold is still "ours" for the retry rule for this long.
const HOLD_MEMORY_MS = 30 * 60 * 1000;

type ExecResult = Record<string, unknown> & { success: boolean };

interface Proposal {
  id: string;
  chatId: string | null;
  /** The run that showed it to the user (kept when the same thing is proposed again). */
  runId: number | undefined;
  /** The last run that proposed it (new or again). */
  touchedRun: number | undefined;
  createdAt: number;
  kind: 'book' | 'cancel' | 'move';
  key: string;
  summary: string;
  subject: ConsentSubject;
  employeeId?: number;
  serviceId?: number;
  execute: () => Promise<ExecResult>;
}

interface Offer {
  runId: number | undefined;
  employeeId: number;
  serviceId: number;
  days: DaySlots[];
}

function weekdayName(date: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(new Date(`${date}T12:00:00Z`));
}

function familyToday(now: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: FAMILY_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}

function toolError(err: unknown) {
  if (!(err instanceof KavanuLoginRequiredError)) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
  return {
    success: false,
    needsLogin: true,
    error:
      'Not logged in to Kavanu (the barbershop booking system). Ask the user whether to send a login code by SMS; ' +
      'if yes, call requestKavanuLoginCode, then ask them to reply with the code and call submitKavanuLoginCode.',
  };
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const CONSENT_RULE =
  'The code checks consent from the user\'s own words: it executes only if the user\'s message names the action and every detail ' +
  '(date + time of the new slot; which appointment), or if the user answers a plain yes/confirm to proposals shown in your previous reply.';

const definitions: FunctionDeclaration[] = [
  {
    name: 'getBarberSlots',
    description:
      'Find free appointment times at the barbershop (מספרת רונן לוי, booked via Kavanu). Defaults to the barber Ronen Levi (רונן לוי). Returns the first few days that have free slots, starting from fromDate. Each service is booked separately and has its own length, so when the user wants several services (e.g. a men\'s haircut and a kid\'s haircut) call this once per service. Times are Asia/Jerusalem. A slot we are already holding for this user is marked heldForUser.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        service: {
          type: 'string',
          description: 'Service name in Hebrew as the salon lists it, e.g. "תספורת גבר" (men\'s haircut, 20 min), "תספורת ילד/ה" (kid\'s haircut, 25 min), "עיצוב זקן" (beard). If the name is unknown the error lists all valid names.',
        },
        fromDate: { type: 'string', description: 'Optional first date to look at, YYYY-MM-DD. Defaults to today.' },
        daysWithSlots: { type: 'number', description: 'How many days with free slots to return. Default 3.' },
        barber: { type: 'string', description: 'Optional barber name. Omit for Ronen Levi.' },
      },
      required: ['service'],
    },
  },
  {
    name: 'listBarberAppointments',
    description: "List the user's upcoming barbershop appointments (Kavanu), including their uid (needed for cancelling or moving).",
    parametersJsonSchema: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'proposeBarberBooking',
    description:
      'Prepares a NEW barbershop booking (keeps any existing appointment): checks the slot, holds it for ~7 minutes and returns a proposalId, a summary and canExecuteNow. ' +
      'If canExecuteNow is true, the user already asked for exactly this — call confirmBarberAction with the proposalId right away, without asking. ' +
      'Otherwise show the summary and ask ONE question about what is missing. Only use a date/time the user chose (said, or picked from slots you offered). ' +
      'To move an existing appointment use proposeBarberReschedule instead. ' + CONSENT_RULE,
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        service: { type: 'string', description: 'Service name in Hebrew, as in getBarberSlots.' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        time: { type: 'string', description: 'HH:MM (24h, Asia/Jerusalem), exactly as returned by getBarberSlots.' },
        barber: { type: 'string', description: 'Optional barber name. Omit for Ronen Levi.' },
      },
      required: ['service', 'date', 'time'],
    },
  },
  {
    name: 'proposeBarberReschedule',
    description:
      'Prepares MOVING an existing appointment to a new slot, as ONE operation with one confirmation: on confirm it books the new slot first and cancels the old appointment only after the booking succeeded (if booking fails the old one is kept). ' +
      'Use this (not a separate cancellation + booking) whenever the user wants to move/reschedule/"cancel X and book Y instead". Returns proposalId, summary and canExecuteNow — same rules as proposeBarberBooking. ' + CONSENT_RULE,
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        appointmentUid: { type: 'string', description: 'uid of the appointment to move, from listBarberAppointments.' },
        date: { type: 'string', description: 'New date, YYYY-MM-DD' },
        time: { type: 'string', description: 'New time, HH:MM exactly as returned by getBarberSlots.' },
        service: { type: 'string', description: 'Optional service name; defaults to the appointment\'s service.' },
        barber: { type: 'string', description: 'Optional barber name. Omit for Ronen Levi.' },
      },
      required: ['appointmentUid', 'date', 'time'],
    },
  },
  {
    name: 'proposeBarberCancellation',
    description:
      'Prepares cancelling an appointment (without booking another): returns proposalId, summary and canExecuteNow. If canExecuteNow is true call confirmBarberAction right away; otherwise ask the user once. Get the appointmentUid from listBarberAppointments. ' + CONSENT_RULE,
    parametersJsonSchema: {
      type: 'object' as const,
      properties: { appointmentUid: { type: 'string', description: 'uid from listBarberAppointments.' } },
      required: ['appointmentUid'],
    },
  },
  {
    name: 'confirmBarberAction',
    description:
      'Executes proposed barbershop actions. Call it right after a propose tool returned canExecuteNow: true, or when the user answers yes/confirm/כן/да to the proposals in your last reply — then call it WITHOUT arguments: it executes every proposal waiting in this chat (bookings before cancellations). ' +
      'Never propose the same thing again before confirming — a waiting proposal is listed in the context block. ' +
      'A successful booking is also added to Google Calendar automatically — do not call createCalendarEvent for it. ' + CONSENT_RULE,
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        proposalId: {
          type: 'string',
          description: 'Optional: execute only this proposal. Omit to execute everything waiting in this chat (what the user just said yes to).',
        },
      },
      required: [],
    },
  },
];

export const kavanuLoginToolDefinitions: FunctionDeclaration[] = [
  {
    name: 'requestKavanuLoginCode',
    description:
      'Sends an SMS login code for Kavanu (the barbershop booking system) to the user\'s phone. Use only when a barber tool returned needsLogin and the user agreed. fullName/phone are needed only the first time (they are remembered).',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: {
        fullName: { type: 'string', description: 'Full name for the Kavanu account. Only needed the first time.' },
        phone: { type: 'string', description: 'Israeli mobile number, e.g. 0541234567. Only needed the first time.' },
      },
      required: [],
    },
  },
  {
    name: 'submitKavanuLoginCode',
    description: 'Completes the Kavanu login with the SMS code the user replied with.',
    parametersJsonSchema: {
      type: 'object' as const,
      properties: { code: { type: 'string', description: 'The numeric code from the SMS.' } },
      required: ['code'],
    },
  },
];

type Impl = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

export function createKavanuTools(deps: KavanuDeps = defaultDeps) {
  const proposals = new Map<string, Proposal>();
  const holds = new Map<string, number>(); // slot key → when we held it
  const offers = new Map<string, Offer[]>(); // chat → slots shown, per run

  const chatOf = (ctx: ToolContext) => ctx.chatId ?? null;
  const holdKey = (e: KavanuEmployee, s: KavanuService, date: string, time: string) => `${e.id}|${s.id}|${date}|${time}`;

  function prune() {
    const now = deps.now();
    for (const [id, p] of proposals) if (now - p.createdAt > PROPOSAL_TTL_MS) proposals.delete(id);
    for (const [k, at] of holds) if (now - at > HOLD_MEMORY_MS) holds.delete(k);
  }

  function pendingFor(chatId: string | null): Proposal[] {
    prune();
    return [...proposals.values()].filter((p) => p.chatId === chatId).sort((a, b) => a.createdAt - b.createdAt);
  }

  function wordsFor(ctx: ToolContext, p: Proposal): UserWords {
    const chat = chatOf(ctx);
    let offered: UserWords['offered'];
    if (chat && p.employeeId !== undefined) {
      // Only what was shown before this message — slots fetched in this run aren't a choice the user made.
      const earlier = (offers.get(chat) ?? []).filter((o) => o.runId !== ctx.runId);
      const lastRun = earlier.at(-1)?.runId;
      offered = earlier
        .filter((o) => o.runId === lastRun && o.employeeId === p.employeeId && o.serviceId === p.serviceId)
        .flatMap((o) => o.days.map((d) => ({ date: d.date, times: d.times })));
    }
    return { current: ctx.userText ?? '', earlier: ctx.earlierUserTexts ?? [], today: familyToday(deps.now()), offered };
  }

  function consentFor(p: Proposal, ctx: ToolContext) {
    const chat = chatOf(ctx);
    if (!chat || p.chatId !== chat) return { ok: false as const, missing: ['a chat with the user (scheduled tasks cannot book or cancel)'] };
    const fromEarlierRun = p.runId === undefined || p.runId !== ctx.runId;
    return checkConsent(p.subject, wordsFor(ctx, p), { fromEarlierRun, voice: ctx.voice });
  }

  /** Stores a proposal, or returns the identical one already waiting in this chat. */
  function addProposal(ctx: ToolContext, draft: Omit<Proposal, 'id' | 'chatId' | 'runId' | 'touchedRun' | 'createdAt'>) {
    const chat = chatOf(ctx);
    const same = pendingFor(chat).find((p) => p.key === draft.key);
    // A new proposal replaces what was shown before (the user moved on), except what this
    // run itself proposed or proposed again.
    for (const p of pendingFor(chat)) {
      if (p !== same && p.runId !== ctx.runId && p.touchedRun !== ctx.runId) proposals.delete(p.id);
    }
    if (same) {
      same.touchedRun = ctx.runId;
      same.execute = draft.execute;
      return { proposal: same, again: true };
    }
    const proposal: Proposal = { ...draft, id: randomUUID().slice(0, 8), chatId: chat, runId: ctx.runId, touchedRun: ctx.runId, createdAt: deps.now() };
    proposals.set(proposal.id, proposal);
    return { proposal, again: false };
  }

  function proposalReply(p: Proposal, again: boolean, ctx: ToolContext, extra: Record<string, unknown> = {}) {
    const consent = consentFor(p, ctx);
    const base = { success: true, proposalId: p.id, summary: p.summary, ...extra };
    if (!ctx.chatId) {
      return { ...base, canExecuteNow: false, note: 'This is a scheduled run, not a chat: it cannot book or cancel. Tell the user what you found; they can ask in chat.' };
    }
    if (consent.ok) {
      return { ...base, canExecuteNow: true, note: `The user already asked for exactly this${again ? ' (it was already waiting — nothing new was held)' : ''}. Call confirmBarberAction now; do not ask again.` };
    }
    return {
      ...base,
      canExecuteNow: false,
      missingFromUser: consent.missing,
      note: `${again ? 'This was already waiting (same proposal). ' : ''}Show the summary and ask the user ONE question covering what is missing (${consent.missing.join('; ')}). A plain yes in their next message executes it.`,
    };
  }

  /**
   * Makes sure we hold the slot: reuses our own live hold, re-checks once after a short
   * wait if our hold just expired, otherwise checks it's free and holds it.
   */
  async function secureSlot(e: KavanuEmployee, s: KavanuService, date: string, time: string): Promise<{ ok: true; reused: boolean } | { ok: false; result: unknown }> {
    const key = holdKey(e, s, date, time);
    const heldAt = holds.get(key);
    if (heldAt !== undefined && deps.now() - heldAt < HOLD_MS) return { ok: true, reused: true };

    let free = await deps.isSlotFree(e, s, date, time);
    if (!free && heldAt !== undefined) {
      // Our own hold just ran out; Kavanu may still show it for a moment.
      await deps.sleep(HOLD_RECHECK_MS);
      free = await deps.isSlotFree(e, s, date, time);
    }
    if (!free) {
      holds.delete(key);
      const nearby = await deps.getSlots({ employee: e, service: s, fromDate: date, daysWithSlots: 1 });
      return { ok: false, result: { success: false, error: `${time} on ${date} is not free for ${s.name} (someone else has it).`, nearestFreeDay: nearby[0] ?? null } };
    }
    await deps.holdSlot(e, s, date, time);
    holds.set(key, deps.now());
    return { ok: true, reused: false };
  }

  async function book(e: KavanuEmployee, s: KavanuService, date: string, time: string): Promise<{ appointment: KavanuAppointment; calendar: unknown }> {
    const appointment = await deps.bookAppointment(e, s, date, time);
    holds.delete(holdKey(e, s, date, time));
    let calendar: unknown;
    try {
      const ev = await deps.addToCalendar(appointment, e, s);
      calendar = { added: true, htmlLink: ev.htmlLink };
    } catch (err) {
      calendar = { added: false, error: errText(err) };
    }
    return { appointment, calendar };
  }

  async function unCalendar(appt: KavanuAppointment): Promise<{ removed: boolean; error?: string }> {
    try {
      return { removed: (await deps.removeFromCalendar(appt)) > 0 };
    } catch (err) {
      return { removed: false, error: errText(err) };
    }
  }

  async function runOne(p: Proposal): Promise<ExecResult> {
    proposals.delete(p.id);
    try {
      return await p.execute();
    } catch (err) {
      if (err instanceof KavanuLoginRequiredError) return toolError(err) as ExecResult;
      return { success: false, error: errText(err) };
    }
  }

  const implementations: Record<string, Impl> = {
    async getBarberSlots(args, ctx) {
      try {
        const employee = await deps.resolveEmployee(args.barber as string | undefined);
        const service = deps.resolveService(employee, args.service as string);
        const days = await deps.getSlots({
          employee,
          service,
          fromDate: args.fromDate as string | undefined,
          daysWithSlots: (args.daysWithSlots as number | undefined) ?? 3,
        });
        const chat = chatOf(ctx);
        if (chat) {
          // Keep this run's offers and the previous run's (what the user is answering now).
          const all = offers.get(chat) ?? [];
          const prevRun = all.filter((o) => o.runId !== ctx.runId).at(-1)?.runId;
          const keep = all.filter((o) => o.runId === ctx.runId || o.runId === prevRun);
          offers.set(chat, [...keep, { runId: ctx.runId, employeeId: employee.id, serviceId: service.id, days }].slice(-10));
        }
        const now = deps.now();
        const held = [...holds.entries()]
          .filter(([k, at]) => now - at < HOLD_MS && k.startsWith(`${employee.id}|${service.id}|`))
          .map(([k]) => { const [, , date, time] = k.split('|'); return { date, time }; });
        return {
          success: true, barber: employee.name, service: service.name, durationMinutes: service.minutes, days,
          ...(held.length ? { heldForUser: held, heldNote: 'These slots are held for this user by an earlier proposal, so Kavanu does not list them as free — they are still available to this user.' } : {}),
        };
      } catch (err) {
        return toolError(err);
      }
    },

    async listBarberAppointments() {
      try {
        return { success: true, appointments: await deps.listAppointments() };
      } catch (err) {
        return toolError(err);
      }
    },

    async proposeBarberBooking(args, ctx) {
      try {
        const employee = await deps.resolveEmployee(args.barber as string | undefined);
        const service = deps.resolveService(employee, args.service as string);
        const date = args.date as string;
        const time = args.time as string;
        const slot = await secureSlot(employee, service, date, time);
        if (!slot.ok) return slot.result;

        const { proposal, again } = addProposal(ctx, {
          kind: 'book',
          key: `book|${holdKey(employee, service, date, time)}`,
          summary: `Book ${service.name} (${service.minutes} min) with ${employee.name} on ${weekdayName(date)} ${date} at ${time}`,
          subject: { kind: 'book', newSlot: { date, time } },
          employeeId: employee.id,
          serviceId: service.id,
          execute: async () => ({ success: true, kind: 'book', ...(await book(employee, service, date, time)) }),
        });
        return proposalReply(proposal, again, ctx, { held: slot.reused ? 'already held for this user' : 'held for ~7 minutes' });
      } catch (err) {
        return toolError(err);
      }
    },

    async proposeBarberReschedule(args, ctx) {
      try {
        const uid = args.appointmentUid as string;
        const appointments = await deps.listAppointments();
        const old = appointments.find((a) => a.uid === uid);
        if (!old) return { success: false, error: `No upcoming appointment with uid ${uid}.` };
        const employee = await deps.resolveEmployee((args.barber as string | undefined) ?? old.barber);
        const service = deps.resolveService(employee, (args.service as string | undefined) ?? old.services[0]);
        const date = args.date as string;
        const time = args.time as string;
        if (date === old.date && time === old.startTime) return { success: false, error: 'That is the same time as the current appointment.' };
        const slot = await secureSlot(employee, service, date, time);
        if (!slot.ok) return { ...(slot.result as object), oldAppointmentKept: true };

        const { proposal, again } = addProposal(ctx, {
          kind: 'move',
          key: `move|${uid}|${holdKey(employee, service, date, time)}`,
          summary:
            `Move ${old.services.join(' + ')} with ${old.barber} from ${old.weekday} ${old.date} at ${old.startTime} ` +
            `to ${weekdayName(date)} ${date} at ${time} (books the new time first, then cancels the old one)`,
          subject: {
            kind: 'move',
            newSlot: { date, time },
            old: { date: old.date, time: old.startTime },
            oldIsOnlyAppointment: appointments.length === 1,
            oldIsOnlyOnItsDate: appointments.filter((a) => a.date === old.date).length === 1,
          },
          employeeId: employee.id,
          serviceId: service.id,
          execute: async () => {
            let booked;
            try {
              booked = await book(employee, service, date, time);
            } catch (err) {
              if (err instanceof KavanuLoginRequiredError) throw err;
              return { success: false, kind: 'move', error: `Booking ${date} ${time} failed: ${errText(err)}`, oldAppointmentKept: true, oldAppointment: old };
            }
            try {
              await deps.cancelAppointment(uid);
            } catch (err) {
              return {
                success: false, kind: 'move', partial: true, ...booked, notCancelled: old,
                error: `The new appointment is booked, but cancelling the old one (${old.date} ${old.startTime}) failed: ${errText(err)}. BOTH appointments exist now — tell the user clearly.`,
              };
            }
            return { success: true, kind: 'move', ...booked, cancelled: old, oldCalendarEvent: await unCalendar(old) };
          },
        });
        return proposalReply(proposal, again, ctx, { held: slot.reused ? 'already held for this user' : 'held for ~7 minutes' });
      } catch (err) {
        return toolError(err);
      }
    },

    async proposeBarberCancellation(args, ctx) {
      try {
        const uid = args.appointmentUid as string;
        const appointments = await deps.listAppointments();
        const appt = appointments.find((a) => a.uid === uid);
        if (!appt) return { success: false, error: `No upcoming appointment with uid ${uid}.` };

        const { proposal, again } = addProposal(ctx, {
          kind: 'cancel',
          key: `cancel|${uid}`,
          summary: `Cancel ${appt.services.join(' + ')} with ${appt.barber} on ${appt.weekday} ${appt.date} at ${appt.startTime}`,
          subject: {
            kind: 'cancel',
            old: { date: appt.date, time: appt.startTime },
            oldIsOnlyAppointment: appointments.length === 1,
            oldIsOnlyOnItsDate: appointments.filter((a) => a.date === appt.date).length === 1,
          },
          execute: async () => {
            await deps.cancelAppointment(uid);
            return { success: true, kind: 'cancel', cancelled: appt, calendarEvent: await unCalendar(appt) };
          },
        });
        return proposalReply(proposal, again, ctx);
      } catch (err) {
        return toolError(err);
      }
    },

    async confirmBarberAction(args, ctx) {
      const chat = chatOf(ctx);
      if (!chat) return { success: false, error: 'Scheduled runs cannot book or cancel. Tell the user; they can ask in chat.' };
      const id = args.proposalId as string | undefined;
      const waiting = pendingFor(chat);
      let chosen: Proposal[];
      if (id) {
        const p = proposals.get(id);
        if (!p || p.chatId !== chat || deps.now() - p.createdAt > PROPOSAL_TTL_MS) {
          if (p && p.chatId === chat) proposals.delete(id);
          return { success: false, error: 'Unknown or expired proposal. Propose it again (the slot hold is reused).' };
        }
        chosen = [p];
      } else {
        chosen = waiting;
      }
      if (!chosen.length) return { success: false, error: 'Nothing is waiting for confirmation in this chat. Propose it again.' };

      const refused: { proposalId: string; summary: string; missingFromUser: string[] }[] = [];
      const approved = chosen.filter((p) => {
        const c = consentFor(p, ctx);
        if (!c.ok) refused.push({ proposalId: p.id, summary: p.summary, missingFromUser: c.missing });
        return c.ok;
      });
      if (!approved.length) {
        return {
          success: false,
          error: 'Not executed: the user has not confirmed this in their own words. Show them the summary and ask ONE question; a plain yes in their next message executes it.',
          notConfirmed: refused,
        };
      }

      // Bookings (and moves, which book first) before cancellations; if any booking fails,
      // cancellations in the same batch are skipped so the user keeps their appointment.
      const order = { book: 0, move: 1, cancel: 2 } as const;
      approved.sort((a, b) => order[a.kind] - order[b.kind]);
      const results: ExecResult[] = [];
      let bookingFailed = false;
      for (const p of approved) {
        if (p.kind === 'cancel' && bookingFailed) {
          results.push({ success: false, proposalId: p.id, summary: p.summary, skipped: true, error: 'Not cancelled because the booking in the same request failed — the old appointment is kept.' });
          continue;
        }
        const r = { proposalId: p.id, summary: p.summary, ...(await runOne(p)) };
        if (!r.success && p.kind !== 'cancel') bookingFailed = true;
        results.push(r);
        if ((r as { needsLogin?: boolean }).needsLogin) break;
      }
      const ok = results.every((r) => r.success);
      if (results.length === 1 && !refused.length) return results[0];
      return { success: ok, results, ...(refused.length ? { notConfirmed: refused } : {}) };
    },

    async requestKavanuLoginCode(args) {
      const { phone } = await requestLoginCode({ fullName: args.fullName as string | undefined, phone: args.phone as string | undefined });
      return { success: true, sentTo: phone, note: 'Ask the user to reply with the code from the SMS.' };
    },

    async submitKavanuLoginCode(args) {
      await submitLoginCode(String(args.code));
      return { success: true, note: 'Logged in to Kavanu. Retry what the user originally asked for.' };
    },
  };

  /** Context block for a chat run: what is waiting for the user's yes. */
  function contextForChat(chatId: string | undefined): string {
    if (!chatId) return '';
    const waiting = pendingFor(chatId);
    if (!waiting.length) return '';
    return [
      'Barbershop proposals waiting for the user\'s confirmation (shown in your last reply):',
      ...waiting.map((p) => `- [${p.id}] ${p.summary}`),
      'If the user now says yes / confirm / כן / да, call confirmBarberAction with no arguments — it executes all of these. Do not propose them again. If the user changes the request, propose the new version instead.',
    ].join('\n');
  }

  return { definitions: [...definitions, ...kavanuLoginToolDefinitions], implementations, contextForChat };
}

const kavanuTools = createKavanuTools();
export const kavanuToolDefinitions = kavanuTools.definitions;
export const kavanuToolImplementations = kavanuTools.implementations;
export const barberContextForChat = kavanuTools.contextForChat;
