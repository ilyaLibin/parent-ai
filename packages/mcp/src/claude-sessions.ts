import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Claude Code sessions on the Mac mini, through the host browser runner (BROWSER_RUNNER_URL,
// bearer BROWSER_RUNNER_TOKEN): start one on the parent-ai repo, follow it, answer it, stop
// it — and see every other Claude Code session on the Mac (read-only, from transcripts).

interface Activity { at: number; kind: string; text: string }
export interface DevSessionView {
  id: number; sessionId: string; title: string; prompt: string; status: string; stuck: boolean;
  branch: string | null; lastText: string | null; error: string | null; lastActivityAt: number;
  turns: number; costUsd: number; createdAt: number; updatedAt: number;
  lastActivity?: Activity | null; activity?: Activity[];
  night?: boolean; notBefore?: number | null; startsAt?: number | null; limitHits?: number; lastLimitAt?: number | null;
}
export interface OtherSessionView {
  sessionId: string; project: string; cwd: string | null; branch: string | null; updatedAt: number;
  state: string; lastPrompt: string | null; lastReply: string | null; lastTool: string | null;
}

export async function runner<T>(path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  const base = process.env.BROWSER_RUNNER_URL;
  const token = process.env.BROWSER_RUNNER_TOKEN;
  if (!base || !token) throw new Error('BROWSER_RUNNER_URL / BROWSER_RUNNER_TOKEN are not set for the MCP server');
  const res = await fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `runner ${res.status}`);
  return data as T;
}

export function ago(ms: number, now = Date.now()): string {
  const m = Math.floor((now - ms) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** Israel wall time, e.g. "Thu 00:00". */
export function israelTime(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Status of a session, with why a queued one waits (night window / usage limit). */
export function statusText(s: DevSessionView, now = Date.now()): string {
  if (s.stuck) return `STUCK — no activity since ${ago(s.lastActivityAt, now)}`;
  if (s.status === 'queued') {
    const waitsLimit = !!s.notBefore && s.notBefore > now;
    const at = s.startsAt && s.startsAt > now + 60_000 ? ` — starts ${israelTime(s.startsAt)} Israel time` : '';
    if (waitsLimit) return `waiting for the usage limit to reset${s.night ? ' (night session)' : ''}${at}`;
    if (s.night) return `queued for the night (00:00–04:30)${at}`;
  }
  return STATUS[s.status] ?? s.status;
}

const STATUS: Record<string, string> = {
  queued: 'queued', running: 'working', idle: 'REPLIED — waiting for you', failed: 'FAILED', stopped: 'stopped',
};
const OTHER_STATE: Record<string, string> = {
  working: 'working', replied: 'replied — waiting for you', tool_pending: 'running a tool / maybe waiting for a permission',
  stuck: 'STUCK? (no progress)', interrupted: 'interrupted',
};

function projectName(o: OtherSessionView): string {
  const p = o.cwd ?? o.project;
  return p.split('/').filter(Boolean).slice(-2).join('/');
}

export function formatList(sessions: DevSessionView[], others: OtherSessionView[], now = Date.now()): string {
  const lines: string[] = [];
  const attention = sessions.filter((s) => s.status === 'idle' || s.status === 'failed' || s.stuck).length +
    others.filter((o) => o.state === 'replied' || o.state === 'stuck' || o.state === 'tool_pending').length;
  lines.push(attention ? `${attention} need${attention === 1 ? 's' : ''} your attention.` : 'Nothing is waiting for you.');
  lines.push('', 'Sessions started from here (you can answer these):');
  if (!sessions.length) lines.push('  (none)');
  for (const s of sessions) {
    lines.push(`#${s.id} "${s.title}" — ${statusText(s, now)} (updated ${ago(s.updatedAt, now)}${s.branch ? `, branch ${s.branch}` : ''}${s.night ? ', night' : ''})`);
    if (s.status === 'running' && s.lastActivity) lines.push(`   now: ${s.lastActivity.text}`);
    if (s.status === 'failed' && s.error) lines.push(`   error: ${s.error.slice(0, 200)}`);
    if ((s.status === 'idle' || s.status === 'failed') && s.lastText) lines.push(`   reply: ${s.lastText.slice(0, 400)}`);
  }
  lines.push('', 'Other Claude Code sessions on the Mac (read-only):');
  if (!others.length) lines.push('  (none)');
  for (const o of others) {
    lines.push(`- ${projectName(o)}${o.branch ? ` [${o.branch}]` : ''} — ${OTHER_STATE[o.state] ?? o.state}, ${ago(o.updatedAt, now)} (id ${o.sessionId})`);
    if (o.lastPrompt) lines.push(`   asked: ${o.lastPrompt.slice(0, 160)}`);
    if (o.state === 'replied' && o.lastReply) lines.push(`   reply: ${o.lastReply.slice(0, 300)}`);
    else if (o.lastTool && o.state !== 'replied') lines.push(`   last tool: ${o.lastTool}`);
  }
  return lines.join('\n');
}

export function formatSession(s: DevSessionView, now = Date.now()): string {
  return [
    `#${s.id} "${s.title}" — ${statusText(s, now)}${s.night ? ' · night session' : ''}`,
    ...(s.limitHits && s.lastLimitAt ? [`usage limit hit ${s.limitHits}× in a row, last ${ago(s.lastLimitAt, now)}`] : []),
    `branch: ${s.branch ?? '(not created yet)'} · turns: ${s.turns} · started ${ago(s.createdAt, now)} · last activity ${ago(s.lastActivityAt, now)}`,
    `task: ${s.prompt}`,
    ...(s.error ? [`error: ${s.error}`] : []),
    '',
    `last reply:\n${s.lastText ?? '(none yet)'}`,
    '',
    'recent activity:',
    ...(s.activity ?? []).slice(-15).map((a) => `  ${new Date(a.at).toISOString().slice(11, 16)} ${a.kind}: ${a.text}`),
  ].join('\n');
}

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const fail = (e: unknown) => ({ ...text(`Failed: ${e instanceof Error ? e.message : String(e)}`), isError: true });

export function registerClaudeSessionTools(server: McpServer): void {
  server.registerTool(
    'list_claude_sessions',
    {
      title: 'Claude Code sessions: what needs me?',
      description:
        'Overview of Claude Code sessions on the Mac mini: the ones started with start_claude_session (working, ' +
        'replied and waiting for the owner, failed, stuck) and every other Claude Code session on the Mac ' +
        '(read-only, from their transcripts). Starts with how many need attention.',
      inputSchema: { hours: z.number().int().positive().max(336).optional().describe('Look back this many hours (default 24)') },
    },
    async ({ hours }) => {
      try {
        const r = await runner<{ sessions: DevSessionView[]; otherSessions: OtherSessionView[] }>(`/dev-sessions?hours=${hours ?? 24}`);
        return text(formatList(r.sessions, r.otherSessions));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'get_claude_session',
    {
      title: 'Read a Claude Code session',
      description: 'Full last reply and recent activity of a session started here (number id), or the last messages of any other session (its uuid from list_claude_sessions).',
      inputSchema: { id: z.string().describe('Session number (e.g. "3") or uuid') },
    },
    async ({ id }) => {
      try {
        const r = await runner<DevSessionView | { external: true; sessionId: string; messages: { role: string; at: string | null; text: string }[] }>(`/dev-sessions/${encodeURIComponent(id)}`);
        if ('external' in r) {
          return text([`Session ${r.sessionId} (read-only)`, ...r.messages.map((m) => `\n[${m.role}${m.at ? ` ${m.at.slice(5, 16)}` : ''}]\n${m.text}`)].join('\n'));
        }
        return text(formatSession(r));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'start_claude_session',
    {
      title: 'Start a Claude Code session on parent-ai',
      description:
        'Start Claude Code (on the owner\'s subscription) working on the parent-ai repo on the Mac mini: its own git ' +
        'worktree and branch (mcp/session-N) off origin/main, with read access to the live data folder (SQLite DB) ' +
        'and the api. It runs unattended in auto permission mode, commits and pushes its branch, and does not merge ' +
        'or deploy unless the task says so. Returns at once; follow it with list_claude_sessions / get_claude_session ' +
        'and answer it with message_claude_session. Up to 4 run at the same time (runner.env DEV_PARALLEL); more wait in a queue. ' +
        'when: "night" keeps it queued until the night window (00:00–04:30 Israel time) so heavy work does not use the ' +
        'daytime 5-hour usage window; it starts only inside that window (a turn already running finishes). Default "now". ' +
        'A session that hits the usage limit waits for the reset and then continues on its own.',
      inputSchema: {
        task: z.string().min(1).describe('What to do, in any language. Say explicitly if it may change the live DB or deploy.'),
        title: z.string().max(80).optional().describe('Short name for the list'),
        when: z.enum(['now', 'night']).optional().describe('"now" (default) or "night": start only between 00:00 and 04:30 Israel time'),
      },
    },
    async ({ task, title, when }) => {
      try {
        const s = await runner<DevSessionView>('/dev-sessions', { prompt: task, title, ...(when ? { when } : {}) });
        return text(`Started #${s.id} "${s.title}" — ${statusText(s)}${s.branch ? ` on ${s.branch}` : ''}. Check back with list_claude_sessions.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'message_claude_session',
    {
      title: 'Answer / continue a Claude Code session',
      description: 'Send the owner\'s answer or a follow-up to a session started with start_claude_session that has replied, failed or was stopped. It continues in the same Claude session and worktree. A night session stays night unless when: "now".',
      inputSchema: {
        id: z.number().int().describe('Session number'),
        message: z.string().min(1),
        when: z.enum(['now', 'night']).optional().describe('Change the session\'s mode; default keeps it'),
      },
    },
    async ({ id, message, when }) => {
      try {
        const s = await runner<DevSessionView>(`/dev-sessions/${id}/messages`, { text: message, ...(when ? { when } : {}) });
        return text(`#${s.id} continues — ${statusText(s)}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'stop_claude_session',
    {
      title: 'Stop a Claude Code session',
      description: 'Stop a session started with start_claude_session that is working or queued. Its branch and commits stay; it can be continued later with message_claude_session.',
      inputSchema: { id: z.number().int() },
    },
    async ({ id }) => {
      try {
        const s = await runner<DevSessionView>(`/dev-sessions/${id}/stop`, {});
        return text(`#${s.id} — ${STATUS[s.status] ?? s.status}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
