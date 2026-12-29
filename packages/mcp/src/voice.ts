import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { runner } from './claude-sessions.js';

// Voice recordings on the Mac mini, through the host browser runner (same way as the Claude Code session tools):
// the runner starts voiceover/tools/record.py as its own process per job; files end up on the branch `voice`.

export interface Submitted {
  name: string; parts: number; takes: number; record: string[]; reuse: string[];
  requests: number; max_requests: number; action: 'started' | 'restarted' | 'running' | 'done';
}

export function submittedText(r: Submitted): string {
  const how = `${r.parts} parts × ${r.takes} takes`;
  if (r.action === 'done') return `"${r.name}" is already recorded with this exact text. Ask voice_job {"name":"${r.name}"} for the files.`;
  if (r.action === 'running') return `"${r.name}" is already recording this text; it goes on. Follow it with voice_job {"name":"${r.name}","wait":50}.`;
  const what = r.reuse.length
    ? `recording ${r.record.join(', ') || 'nothing new'} again, keeping ${r.reuse.join(', ')}`
    : `recording all ${r.parts} parts`;
  return `${r.action === 'restarted' ? 'Restarted' : 'Started'} "${r.name}" (${how}): ${what}; about ${r.requests} TTS requests ` +
    `(at most ${r.max_requests}). Usually done in 1–3 minutes. Follow it with voice_job {"name":"${r.name}","wait":50}.`;
}

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const fail = (e: unknown) => ({ ...text(`Failed: ${e instanceof Error ? e.message : String(e)}`), isError: true });

export function registerVoiceTools(server: McpServer): void {
  server.registerTool(
    'record_voice',
    {
      title: 'Record a story or lesson with the Hebrew voice',
      description:
        'Records Hebrew text with the Gemini storyteller voice on the Mac mini and returns at once; the recording goes on by itself. ' +
        '`text` is the job as JSON: {"name":"bor","style":"tale"|"story"|"lesson","pace":10,"say":"how to say hard words","parts":[{"id":"T1","direction":"how to read it","lines":[{"id":"a.0","text":"..."}]}]} (also optional voice, model, takes). ' +
        'Sending the same name and text again just continues it; with changed text only the changed parts are recorded again. ' +
        'Follow it with voice_job; the mp3 and line times end up on the git branch `voice`, under voice/<name>/.',
      inputSchema: { text: z.string().min(2).describe('The job JSON, as a string') },
    },
    async ({ text: job }) => {
      try {
        return text(submittedText(await runner<Submitted>('/voice-jobs', { text: job })));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'voice_job',
    {
      title: 'How is a voice recording doing?',
      description:
        'Shows a recording started with record_voice: one line per part (good, sent, again, checking, failed) with pace and pauses, ' +
        'and where the files are when it is done. With `wait` (seconds, up to 50) it answers as soon as something changes, ' +
        'or when the time is over, so you can call it in a loop until it says done.',
      inputSchema: {
        name: z.string().min(1).max(40).describe('The job name'),
        wait: z.number().int().min(0).max(50).optional().describe('Wait up to this many seconds for a change'),
      },
    },
    async ({ name, wait }) => {
      try {
        const r = await runner<{ text: string }>(`/voice-jobs/${encodeURIComponent(name)}?wait=${wait ?? 0}`, undefined, ((wait ?? 0) + 30) * 1000);
        return text(r.text);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
