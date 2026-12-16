// Shapes of GET /api/board (packages/api/src/services/board.service.ts).

export type Column = 'queued' | 'tonight' | 'running' | 'waiting' | 'done' | 'failed';
export type Reason = 'replied' | 'usage-limit' | 'needs-approval' | 'stuck' | 'night' | 'merged' | 'stopped' | 'interrupted' | 'error' | null;

export interface Activity { at: number; kind: string; text: string }

export interface BoardSession {
  key: string;
  id: number | null;
  source: 'runner' | 'local';
  title: string;
  branch: string | null;
  project: string | null;
  status: string;
  column: Column;
  reason: Reason;
  createdAt: number | null;
  updatedAt: number;
  lastActivityAt: number;
  startsAt: number | null;
  resetAt: number | null;
  limitText: string | null;
  preview: string | null;
  lastActivity: Activity | null;
  night: boolean;
  stuck: boolean;
  merged: boolean;
  turns: number | null;
  costUsd: number | null;
}

export interface RecurringRun {
  id: number;
  at: number;
  finishedAt: number | null;
  status: 'ok' | 'failed' | 'running' | 'skipped';
  error: string | null;
  href: string | null;
}

export interface RecurringRow {
  kind: 'task' | 'hunt' | 'report';
  key: string;
  id: number;
  name: string;
  schedule: string | null;
  scheduleText: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRun: RecurringRun | null;
  hunt?: {
    slug: string;
    status: string;
    huntKind: 'listings' | 'price';
    best: string | null;
    bestUrl: string | null;
    detail: string | null;
    endsAt: number | null;
    runs: number;
  };
}

export interface BoardBrowserTask { id: number; status: string; title: string; silent: boolean; createdAt: number; updatedAt: number }

export interface UsageState { lastHitAt: number; resetAt: number | null; text: string | null; sessionKey: string; sessionTitle: string }

export interface Board {
  now: number;
  sessions: { available: boolean; error: string | null; items: BoardSession[] };
  recurring: RecurringRow[];
  browser: { available: boolean; error: string | null; tasks: BoardBrowserTask[] };
  usage: UsageState | null;
}
