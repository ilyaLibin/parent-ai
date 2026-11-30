import { google } from 'googleapis';
import {
  getIntegration,
  getIntegrationToken,
  saveIntegrationToken,
} from '@parent-ai/shared';

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/tasks',
];

const FAMILY_TIMEZONE = 'Asia/Jerusalem';

// Computes the UTC offset (e.g. "+03:00") in effect for FAMILY_TIMEZONE on a given
// YYYY-MM-DD date, so we can build RFC3339 timestamps that correctly account for DST.
function getUtcOffset(dateStr: string): string {
  const anchor = new Date(`${dateStr}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: FAMILY_TIMEZONE,
    timeZoneName: 'longOffset',
  }).formatToParts(anchor);
  const tzName = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT+00:00';
  return tzName.replace('GMT', '') || '+00:00';
}

interface GoogleIntegrationConfig {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  calendar_id?: string;
  task_list_id?: string;
}

// Shared across Calendar and Tasks — both use the same OAuth client/token,
// stored under the 'google_calendar' integration row.
export function getGoogleConfig(): GoogleIntegrationConfig {
  const integration = getIntegration('google_calendar');
  if (!integration) throw new Error('Google integration not configured');
  return JSON.parse(integration.config_json);
}

const getConfig = getGoogleConfig;

export function getOAuth2Client() {
  const config = getConfig();
  return new google.auth.OAuth2(config.client_id, config.client_secret, config.redirect_uri);
}

export function getAuthUrl(): string {
  const client = getOAuth2Client();
  return client.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
  });
}

export async function exchangeCodeForTokens(code: string) {
  const client = getOAuth2Client();
  const { tokens } = await client.getToken(code);
  saveIntegrationToken('google_calendar', {
    access_token: tokens.access_token!,
    refresh_token: tokens.refresh_token ?? null,
    token_type: tokens.token_type ?? 'Bearer',
    expiry_date: tokens.expiry_date ?? null,
    scope: tokens.scope ?? null,
  });
  return tokens;
}

// Shared across Calendar and Tasks — same OAuth client/token.
export function getAuthorizedGoogleClient() {
  const client = getOAuth2Client();
  const token = getIntegrationToken('google_calendar');
  if (!token) throw new Error('Google account not connected — no tokens found');

  client.setCredentials({
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    token_type: token.token_type,
    expiry_date: token.expiry_date,
  });

  // Auto-refresh and persist new tokens
  client.on('tokens', (newTokens) => {
    saveIntegrationToken('google_calendar', {
      access_token: newTokens.access_token!,
      refresh_token: newTokens.refresh_token ?? token.refresh_token,
      token_type: newTokens.token_type ?? 'Bearer',
      expiry_date: newTokens.expiry_date ?? null,
      scope: newTokens.scope ?? null,
    });
  });

  return client;
}

export function getCalendarClient() {
  return google.calendar({ version: 'v3', auth: getAuthorizedGoogleClient() });
}

export async function listCalendars() {
  const calendar = getCalendarClient();
  const res = await calendar.calendarList.list();
  return (res.data.items || []).map((cal) => ({
    id: cal.id,
    summary: cal.summary,
    primary: cal.primary || false,
  }));
}

// Google Calendar colorId mapping (1-11)
const COLOR_IDS: Record<string, string> = {
  lavender: '1', sage: '2', grape: '3', flamingo: '4',
  banana: '5', tangerine: '6', peacock: '7', graphite: '8',
  blueberry: '9', basil: '10', tomato: '11',
};

function toColorId(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const id = COLOR_IDS[color.toLowerCase()] || color;
  return /^\d+$/.test(id) ? id : undefined;
}

export async function createCalendarEvent(params: {
  summary: string;
  description?: string;
  startDate: string;
  endDate?: string;
  isAllDay: boolean;
  color?: string;
  recurrenceRule?: string;
}) {
  const config = getConfig();
  const calendarId = config.calendar_id || 'primary';
  const calendar = getCalendarClient();

  const event: Record<string, unknown> = {
    summary: params.summary,
    description: params.description,
  };

  const colorId = toColorId(params.color);
  if (colorId) event.colorId = colorId;

  const timeZone = FAMILY_TIMEZONE;

  if (params.isAllDay) {
    event.start = { date: params.startDate, timeZone };
    event.end = { date: params.endDate || params.startDate, timeZone };
  } else {
    event.start = { dateTime: params.startDate, timeZone };
    event.end = { dateTime: params.endDate || params.startDate, timeZone };
  }

  if (params.recurrenceRule) {
    const rule = params.recurrenceRule.trim();
    event.recurrence = [rule.toUpperCase().startsWith('RRULE:') ? rule : `RRULE:${rule}`];
  }

  const res = await calendar.events.insert({
    calendarId,
    requestBody: event,
  });

  return {
    eventId: res.data.id,
    htmlLink: res.data.htmlLink,
  };
}

export async function listEvents(params: { from: string; to: string }) {
  const config = getConfig();
  const calendarId = config.calendar_id || 'primary';
  const calendar = getCalendarClient();

  const timeMin = `${params.from}T00:00:00${getUtcOffset(params.from)}`;
  const timeMax = `${params.to}T23:59:59${getUtcOffset(params.to)}`;

  const res = await calendar.events.list({
    calendarId,
    timeMin,
    timeMax,
    singleEvents: true, // expands recurring events (e.g. yearly birthdays) into occurrences
    orderBy: 'startTime',
    maxResults: 250,
  });

  return (res.data.items || []).map((e) => ({
    id: e.id,
    summary: e.summary || '(no title)',
    description: e.description || undefined,
    start: e.start?.dateTime || e.start?.date,
    end: e.end?.dateTime || e.end?.date,
    isAllDay: !!e.start?.date,
    location: e.location || undefined,
    // Repeating events come back as occurrences; edits/deletes take scope "occurrence" or "series".
    recurring: !!e.recurringEventId,
    seriesId: e.recurringEventId || undefined,
  }));
}

// --- editing -------------------------------------------------------------------

export type EventScope = 'occurrence' | 'series';

export interface EventEdit {
  summary?: string;
  description?: string;
  location?: string;
  startDate?: string;
  endDate?: string;
  isAllDay?: boolean;
  color?: string;
  /** RRULE; "" removes the recurrence. */
  recurrenceRule?: string;
}

interface EventTimes {
  start?: { date?: string | null; dateTime?: string | null } | null;
  end?: { date?: string | null; dateTime?: string | null } | null;
}

/** The end that keeps the current length when only the start moves. */
function keptEnd(current: EventTimes | undefined, newStart: string, allDay: boolean): string | undefined {
  if (allDay) {
    const s = current?.start?.date, e = current?.end?.date;
    if (!s || !e) return undefined;
    const span = Date.parse(e) - Date.parse(s);
    return new Date(Date.parse(newStart) + span).toISOString().slice(0, 10);
  }
  const s = current?.start?.dateTime, e = current?.end?.dateTime;
  if (!s || !e) return undefined;
  const offset = newStart.match(/([+-]\d\d:\d\d|Z)$/)?.[1];
  const end = new Date(Date.parse(newStart) + (Date.parse(e) - Date.parse(s)));
  if (!offset || offset === 'Z') return end.toISOString().replace('.000Z', 'Z');
  // Write the end in the same offset as the start.
  const sign = offset[0] === '-' ? -1 : 1;
  const mins = sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
  return new Date(end.getTime() + mins * 60_000).toISOString().slice(0, 19) + offset;
}

/** A Calendar API patch body with only the fields given. */
export function buildEventPatch(p: EventEdit, current?: EventTimes): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (p.summary !== undefined) out.summary = p.summary;
  if (p.description !== undefined) out.description = p.description;
  if (p.location !== undefined) out.location = p.location;
  const colorId = toColorId(p.color);
  if (colorId) out.colorId = colorId;
  if (p.startDate !== undefined) {
    const allDay = p.isAllDay ?? !p.startDate.includes('T');
    const end = p.endDate ?? keptEnd(current, p.startDate, allDay) ?? p.startDate;
    const at = (v: string) => (allDay
      ? { date: v.slice(0, 10), dateTime: null, timeZone: FAMILY_TIMEZONE }
      : { dateTime: v, date: null, timeZone: FAMILY_TIMEZONE });
    out.start = at(p.startDate);
    out.end = at(end);
  } else if (p.endDate !== undefined) {
    const allDay = p.isAllDay ?? !p.endDate.includes('T');
    out.end = allDay ? { date: p.endDate.slice(0, 10), dateTime: null, timeZone: FAMILY_TIMEZONE } : { dateTime: p.endDate, date: null, timeZone: FAMILY_TIMEZONE };
  }
  if (p.recurrenceRule !== undefined) {
    const rule = p.recurrenceRule.trim();
    out.recurrence = rule ? [rule.toUpperCase().startsWith('RRULE:') ? rule : `RRULE:${rule}`] : [];
  }
  return out;
}

/** The event id to act on: this occurrence, or the series it belongs to. */
export function eventTarget(e: { id?: string | null; recurringEventId?: string | null }, scope: EventScope): string {
  return (scope === 'series' && e.recurringEventId) || e.id || '';
}

function calendarId(): string {
  return getConfig().calendar_id || 'primary';
}

export async function getCalendarEvent(eventId: string) {
  const res = await getCalendarClient().events.get({ calendarId: calendarId(), eventId });
  const e = res.data;
  return {
    id: e.id,
    summary: e.summary || '(no title)',
    start: e.start?.dateTime || e.start?.date,
    end: e.end?.dateTime || e.end?.date,
    isAllDay: !!e.start?.date,
    recurring: !!e.recurringEventId || !!e.recurrence?.length,
    seriesId: e.recurringEventId || (e.recurrence?.length ? e.id : undefined),
    raw: e,
  };
}

export async function updateCalendarEvent(eventId: string, scope: EventScope, edit: EventEdit) {
  const calendar = getCalendarClient();
  const occurrence = (await calendar.events.get({ calendarId: calendarId(), eventId })).data;
  const target = eventTarget(occurrence, scope);
  const current = target === occurrence.id ? occurrence : (await calendar.events.get({ calendarId: calendarId(), eventId: target })).data;
  if (edit.recurrenceRule !== undefined && current.recurringEventId) {
    throw new Error('Recurrence can only be changed on the whole series (scope "series").');
  }
  const res = await calendar.events.patch({ calendarId: calendarId(), eventId: target, requestBody: buildEventPatch(edit, current) });
  return { eventId: res.data.id, summary: res.data.summary, start: res.data.start?.dateTime || res.data.start?.date, htmlLink: res.data.htmlLink };
}

export async function deleteCalendarEvent(eventId: string) {
  await getCalendarClient().events.delete({ calendarId: calendarId(), eventId });
}
