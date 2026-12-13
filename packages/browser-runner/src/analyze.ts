import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOutcome, type Spawner } from './claude.ts';

// Analysis jobs: `claude -p` over a reel's frames + caption + transcript (for collections),
// on the owner's subscription. Separate from browser tasks on purpose:
// - no Chrome, no Playwright, no helpers, no Bash — only Read (its own folder), WebSearch,
//   WebFetch. The reel is untrusted content and must not reach the owner's logged-in browser.
// - its own one-at-a-time lane, so it never waits behind (or blocks) a browser task.
// Jobs live in memory (an api restart or runner restart just fails the import) and the
// answer is the final text; the api parses and validates it.

export const ANALYZE_TIMEOUT_MS = 10 * 60_000;
export const ANALYZE_MAX_TURNS = 40;
const KEEP_MS = 3600_000;
export const FILE_RE = /^[a-z0-9-]+\.jpg$/;

export type AnalyzeStatus = 'queued' | 'running' | 'done' | 'failed';

export interface AnalyzeJob {
  id: string;
  status: AnalyzeStatus;
  text?: string;
  error?: string;
  auth?: boolean;
  finishedAt?: number;
}

export function analyzeArgs(prompt: string): string[] {
  return [
    '-p', prompt,
    '--output-format', 'json',
    '--max-turns', String(ANALYZE_MAX_TURNS),
    '--strict-mcp-config',
    '--setting-sources', 'project',
    '--no-session-persistence', // one-shot: keep these out of ~/.claude/projects and session lists
    '--tools', 'Read,WebSearch,WebFetch',
    '--allowedTools', 'WebSearch', 'WebFetch',
    // Read works in the job folder (the working directory) without a rule; everything the
    // owner has lives under /Users or /Volumes, and the job folder is in the system temp dir.
    '--disallowedTools', 'Read(//Users/**)', 'Read(//Volumes/**)', 'Read(~/**)', 'Bash', 'Write', 'Edit', 'NotebookEdit',
  ];
}

export class Analyzer {
  private jobs = new Map<string, AnalyzeJob & { prompt: string; dir: string }>();
  private queue: string[] = [];
  private busy = false;
  private spawner: Spawner;
  private oauthToken: string;
  private root: string;

  constructor(spawner: Spawner, oauthToken: string, root = join(tmpdir(), 'reel-analysis')) {
    this.spawner = spawner;
    this.oauthToken = oauthToken;
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  submit(prompt: string, files: { name: string; data: Buffer }[]): AnalyzeJob {
    for (const f of files) if (!FILE_RE.test(f.name)) throw new Error(`bad file name ${f.name}`);
    this.purge();
    const id = randomUUID();
    const dir = join(this.root, id);
    mkdirSync(dir, { mode: 0o700 });
    for (const f of files) writeFileSync(join(dir, f.name), f.data);
    this.jobs.set(id, { id, status: 'queued', prompt, dir });
    this.queue.push(id);
    this.next();
    return this.get(id)!;
  }

  get(id: string): AnalyzeJob | null {
    const j = this.jobs.get(id);
    if (!j) return null;
    const { prompt: _p, dir: _d, ...pub } = j;
    return pub;
  }

  private purge(): void {
    const now = Date.now();
    for (const [id, j] of this.jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) this.jobs.delete(id);
  }

  private next(): void {
    if (this.busy) return;
    const id = this.queue.shift();
    if (!id) return;
    const job = this.jobs.get(id)!;
    this.busy = true;
    job.status = 'running';
    const env: Record<string, string> = {
      CLAUDE_CODE_OAUTH_TOKEN: this.oauthToken,
      PATH: [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
      HOME: homedir(),
    };
    this.spawner(analyzeArgs(job.prompt), env, job.dir, ANALYZE_TIMEOUT_MS)
      .then((r) => {
        const out = parseOutcome(r.code, r.stdout, r.stderr, r.timedOut);
        if (out.kind === 'finished') {
          job.status = 'done';
          job.text = out.text;
        } else {
          job.status = 'failed';
          job.error = out.reason;
          job.auth = out.auth;
        }
      })
      .catch((err) => {
        job.status = 'failed';
        job.error = String(err?.message ?? err);
      })
      .finally(() => {
        job.finishedAt = Date.now();
        rmSync(job.dir, { recursive: true, force: true });
        this.busy = false;
        this.next();
      });
  }
}
