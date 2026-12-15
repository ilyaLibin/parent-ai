import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseParallel } from './dev.ts';

/** Claude's working directory: only CLAUDE.md, .mcp.json, .claude/, bin/, downloads/. */
export function workspaceDir(home: string): string {
  return join(home, 'browser-agent');
}

/** Runner state Claude must not see: runner.env (tokens), runner.db, runner.log, chrome-profile. */
export function stateDir(home: string): string {
  return join(home, '.browser-runner');
}

export interface Config {
  port: number;
  bind: string;
  token: string;
  oauthToken: string;
  viewerBase: string;
  agentHome: string;
  stateHome: string;
  /** Dev sessions (MCP): the repo they branch from, and the live data folder they may use. */
  devRepo: string;
  devDataDir: string | null;
  /** How many dev sessions run at once (DEV_PARALLEL, default 4). */
  devParallel: number;
}

/** KEY=value lines; # comments; optional quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export function loadConfig(): Config {
  const agentHome = workspaceDir(homedir());
  const stateHome = stateDir(homedir());
  const file = join(stateHome, 'runner.env');
  const env = { ...(existsSync(file) ? parseEnvFile(readFileSync(file, 'utf8')) : {}), ...process.env } as Record<string, string | undefined>;
  const missing = ['BROWSER_RUNNER_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].filter((k) => !env[k]);
  if (missing.length) {
    console.error(`[runner] missing ${missing.join(', ')} — put them in ${file} (mode 600)`);
    process.exit(1);
  }
  return {
    port: Number(env.BROWSER_RUNNER_PORT ?? 3060),
    bind: env.BROWSER_RUNNER_BIND ?? '127.0.0.1',
    token: env.BROWSER_RUNNER_TOKEN!,
    oauthToken: env.CLAUDE_CODE_OAUTH_TOKEN!,
    viewerBase: env.BROWSER_VIEWER_BASE ?? 'https://brain.chia.so/browser/',
    agentHome,
    stateHome,
    devRepo: env.DEV_REPO ?? join(homedir(), 'Dev', 'parent-ai'),
    devParallel: parseParallel(env.DEV_PARALLEL),
    devDataDir: env.DEV_DATA_DIR === 'off' ? null : (env.DEV_DATA_DIR ?? join(homedir(), 'parent-ai', 'data')),
  };
}
