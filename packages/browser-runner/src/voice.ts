import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from './scheduler.ts';

// Voice recordings (MCP record_voice / voice_job). The engine is voiceover/tools/record.py (deployed next to the
// runner as voice/record.py); every job runs as its own detached python process, so it goes on when the caller
// leaves and when the runner restarts. Its state is $VOICE_HOME/jobs/<name>/status.json; the runner only starts
// jobs, reads that file and asks record.py for the status text. On start it resumes jobs a restart cut off
// (record.py keeps the takes on disk and refuses a second process on the same job).

export interface VoiceConfig {
  /** record.py */
  tool: string;
  /** $VOICE_HOME (default ~/.voice): jobs, usage log, key, publish clone. */
  home: string;
  python?: string;
  /** Remote the branch `voice` is pushed to (the runner's deploy folder is no git checkout). */
  repoUrl?: string | null;
  /** Extra env for record.py (tests). */
  env?: Record<string, string>;
}

export interface Plan {
  name: string; hash: string; parts: number; takes: number; record: string[]; reuse: string[];
  requests: number; max_requests: number; same: boolean; state: string | null; running: boolean;
}

export interface Submitted extends Plan { action: 'started' | 'restarted' | 'running' | 'done' }

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const FINAL = new Set(['done', 'stopped']);
export const VOICE_MAX_BYTES = 400_000;
export const VOICE_MAX_WAIT_S = 50;

export class VoiceJobs {
  private python: string;
  private cfg: VoiceConfig;
  constructor(cfg: VoiceConfig) {
    this.cfg = cfg;
    this.python = cfg.python ?? 'python3';
    mkdirSync(join(cfg.home, 'incoming'), { recursive: true, mode: 0o700 });
  }

  private env(): Record<string, string> {
    const path = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? '/usr/bin:/bin'}`;
    return {
      ...(process.env as Record<string, string>), PATH: path, VOICE_HOME: this.cfg.home,
      ...(this.cfg.repoUrl ? { VOICE_REPO_URL: this.cfg.repoUrl } : {}), ...(this.cfg.env ?? {}),
    };
  }

  private tool(args: string[], timeoutMs = 20_000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.python, ['-I', this.cfg.tool, ...args], { env: this.env(), timeout: timeoutMs, maxBuffer: 4_000_000 },
        (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout)));
    });
  }

  /** Start (or go on with) a job from its JSON text. */
  async submit(text: string): Promise<Submitted> {
    if (Buffer.byteLength(text) > VOICE_MAX_BYTES) throw new HttpError(413, `job too long (over ${VOICE_MAX_BYTES} bytes)`);
    const tmp = join(this.cfg.home, 'incoming', `check-${process.pid}-${Date.now()}.json`);
    writeFileSync(tmp, text, { mode: 0o600 });
    let plan: Plan & { error?: string };
    try {
      plan = JSON.parse(await this.tool(['plan', tmp]));
    } catch (e) {
      throw new Error(`record.py plan failed: ${(e as Error).message.slice(0, 300)}`);
    }
    if (plan.error) throw new HttpError(400, plan.error);
    const file = join(this.cfg.home, 'incoming', `${plan.name}.json`);
    renameSync(tmp, file);
    if (plan.same && plan.running) return { ...plan, action: 'running' };
    if (plan.same && plan.state === 'done') return { ...plan, action: 'done' };
    let action: Submitted['action'] = 'started';
    if (plan.running) {
      // Same name, other text: stop the old run (its takes stay on disk), then record what changed.
      action = 'restarted';
      const pid = this.readStatus(plan.name)?.pid;
      if (typeof pid === 'number') try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
      for (let i = 0; i < 40 && (await this.isRunning(plan.name)); i++) await sleep(250);
    }
    const child = this.spawnRun(file);
    // Answer once the run holds the job (its status.json carries this text's hash), so a second call sees it running.
    let exited = false;
    child.once('exit', () => { exited = true; });
    for (let i = 0; i < 80 && !exited && this.readStatus(plan.name)?.hash !== plan.hash; i++) await sleep(125);
    return { ...plan, action };
  }

  private async isRunning(name: string): Promise<boolean> {
    const st = JSON.parse((await this.tool(['status', name, '--json'])) || 'null');
    if (!st || typeof st.pid !== 'number') return false;
    try { process.kill(st.pid, 0); } catch { return false; }
    return !FINAL.has(st.state) && st.state !== 'interrupted';
  }

  private spawnRun(file: string): ChildProcess {
    const log = join(this.cfg.home, 'runner-spawn.log');
    const fd = openSync(log, 'a', 0o600);
    const child = spawn(this.python, ['-I', this.cfg.tool, 'run', file], { env: this.env(), detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    closeSync(fd);
    return child;
  }

  readStatus(name: string): Record<string, any> | null {
    try {
      return JSON.parse(readFileSync(join(this.cfg.home, 'jobs', name, 'status.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** The job's status text; with waitS, answers as soon as the status changes (or the job ends), at most waitS later. */
  async status(name: string, waitS = 0): Promise<{ name: string; state: string | null; text: string }> {
    if (!NAME_RE.test(name)) throw new HttpError(400, 'bad job name');
    const first = this.readStatus(name);
    if (!first) throw new HttpError(404, `no voice job "${name}"`);
    const key = (s: Record<string, any> | null) => JSON.stringify({ ...(s ?? {}), updated: null });
    const k0 = key(first);
    const until = Date.now() + Math.min(VOICE_MAX_WAIT_S, Math.max(0, waitS)) * 1000;
    let st = first;
    while (Date.now() < until && !FINAL.has(st.state) && key(st) === k0) {
      await sleep(1000);
      st = this.readStatus(name) ?? st;
    }
    const text = (await this.tool(['status', name])).trim();
    return { name, state: st.state ?? null, text };
  }

  /** Jobs a restart cut off go on (record.py exits at once for a job that is running or done). */
  resume(): string[] {
    const dir = join(this.cfg.home, 'jobs');
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const st = this.readStatus(name);
      const job = join(dir, name, 'job.json');
      if (!st || FINAL.has(st.state) || !existsSync(job)) continue;
      this.spawnRun(job);
      out.push(name);
    }
    return out;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
