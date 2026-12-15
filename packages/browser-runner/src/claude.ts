import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// One `claude -p` run (or `--resume`) in the agent workspace, on the user's subscription
// (CLAUDE_CODE_OAUTH_TOKEN). The child sees only the env it needs.

export const RUN_TIMEOUT_MS = 20 * 60_000;
export const MAX_TURNS = 100;
const HELPERS = ['ask', 'need-login', 'notify'];
/** The shared agent profile (cookies, logins) — the default. */
export const MCP_CONFIG = '.mcp.json';
/**
 * Same Chrome over CDP, but Playwright MCP opens its own new browser context
 * (Target.createBrowserContext: no cookies, no history) and closes it when it exits.
 */
export const ISOLATED_MCP_CONFIG = '.mcp.isolated.json';

export type RunOutcome =
  | { kind: 'finished'; sessionId: string; text: string }
  | { kind: 'error'; sessionId: string | null; reason: string; auth: boolean; maxTurns?: boolean };

export type Spawner = (
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/** Placeholder in agent/.mcp.json (and .mcp.isolated.json) for the runner's token-protected CDP endpoint. */
export const CDP_PLACEHOLDER = '${BROWSER_CDP_ENDPOINT}';

/**
 * The workspace's .mcp.json with the CDP endpoint filled in, as an inline JSON string for
 * --mcp-config. The endpoint carries a secret token, so it is never written to a file.
 */
export function mcpConfig(template: string, cdpEndpoint: string): string {
  const cfg = JSON.parse(template);
  for (const server of Object.values(cfg.mcpServers ?? {}) as { args?: string[] }[]) {
    if (Array.isArray(server.args)) server.args = server.args.map((a) => (a === CDP_PLACEHOLDER ? cdpEndpoint : a));
  }
  return JSON.stringify(cfg);
}

export function claudeArgs(opts: { prompt: string; resume?: string; sessionId?: string; maxTurns?: number; isolated?: boolean; mcpConfig?: string }): string[] {
  const helperRules = HELPERS.flatMap((h) => [`Bash(bin/${h}:*)`, `Bash(./bin/${h}:*)`]);
  return [
    '-p', opts.prompt,
    '--output-format', 'json',
    '--max-turns', String(opts.maxTurns ?? MAX_TURNS),
    '--mcp-config', opts.mcpConfig ?? (opts.isolated ? ISOLATED_MCP_CONFIG : MCP_CONFIG),
    '--strict-mcp-config',
    // Built-in tools: only Bash, and only the helper commands are allowed — no Read/Glob/Grep/Task.
    '--tools', 'Bash',
    // Ignore the server user's global ~/.claude settings (allow rules, hooks, plugins).
    '--setting-sources', 'project',
    '--allowedTools', 'mcp__playwright', ...helperRules,
    '--disallowedTools', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch',
    ...(opts.resume ? ['--resume', opts.resume] : opts.sessionId ? ['--session-id', opts.sessionId] : []),
  ];
}

const AUTH_RE = /invalid api key|please run \/login|oauth token|not logged in|authentication_error|401/i;

function tail(s: string, n = 300): string {
  const t = s.trim();
  return t.length > n ? t.slice(-n) : t;
}

export function parseOutcome(code: number | null, stdout: string, stderr: string, timedOut: boolean, timeoutMs = RUN_TIMEOUT_MS): RunOutcome {
  let json: { is_error?: boolean; result?: string; session_id?: string; subtype?: string } | null = null;
  try {
    // --output-format json prints one object; be lenient about leading noise.
    const start = stdout.indexOf('{');
    if (start >= 0) json = JSON.parse(stdout.slice(start));
  } catch {
    json = null;
  }
  const sessionId = json?.session_id ?? null;
  if (timedOut) {
    return { kind: 'error', sessionId, reason: `stopped after ${Math.round(timeoutMs / 60_000)} min`, auth: false };
  }
  if (json && !json.is_error && code === 0 && sessionId) {
    return { kind: 'finished', sessionId, text: (json.result ?? '').trim() };
  }
  const reason = tail(json?.result || json?.subtype || stderr || stdout || `exit ${code}`);
  const auth = AUTH_RE.test(`${json?.result ?? ''}\n${stderr}`);
  if (json?.subtype === 'error_max_turns') return { kind: 'error', sessionId, reason, auth, maxTurns: true };
  return { kind: 'error', sessionId, reason, auth };
}

export async function runClaude(
  spawner: Spawner,
  opts: { prompt: string; resume?: string; sessionId?: string; maxTurns?: number; isolated?: boolean; timeoutMs?: number; taskId: number; secret: string; workspace: string; localUrl: string; oauthToken: string; cdpEndpoint?: string },
): Promise<RunOutcome> {
  const env: Record<string, string> = {
    CLAUDE_CODE_OAUTH_TOKEN: opts.oauthToken,
    BROWSER_TASK_ID: String(opts.taskId),
    BROWSER_TASK_SECRET: opts.secret,
    BROWSER_RUNNER_LOCAL_URL: opts.localUrl,
    PATH: [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    HOME: homedir(),
  };
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const template = join(opts.workspace, opts.isolated ? ISOLATED_MCP_CONFIG : MCP_CONFIG);
  const mcp = opts.cdpEndpoint ? mcpConfig(readFileSync(template, 'utf8'), opts.cdpEndpoint) : undefined;
  const r = await spawner(claudeArgs({ ...opts, mcpConfig: mcp }), env, opts.workspace, timeoutMs);
  return parseOutcome(r.code, r.stdout, r.stderr, r.timedOut, timeoutMs);
}

/** The real spawner; `onChild` lets the scheduler kill a run on cancel. */
export function processSpawner(onChild?: (kill: () => void) => void): Spawner {
  return (args, env, cwd, timeoutMs) =>
    new Promise((resolve) => {
      const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const kill = () => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      };
      onChild?.(kill);
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });
}
