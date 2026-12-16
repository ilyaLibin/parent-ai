// Shapes of GET /api/board (packages/api/src/services/board.service.ts).

export type Column = 'needs' | 'running' | 'waiting' | 'queued' | 'tonight' | 'done';
export type Reason =
  | 'question' | 'approval' | 'decision' | 'failed' | 'permission'
  | 'usage-limit' | 'stuck' | 'night'
  | 'merged' | 'reported-done' | 'archived' | 'stopped' | 'cleaned-up'
  | null;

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
  need: string | null;
  approveMerge: boolean;
  createdAt: number | null;
  updatedAt: number;
  lastActivityAt: number;
  startsAt: number | null;
  resetAt: number | null;
  preview: string | null;
  lastActivity: Activity | null;
  night: boolean;
  stuck: boolean;
  merged: boolean;
  archived: boolean;
  canMessage: boolean;
  canStop: boolean;
  turns: number | null;
  costUsd: number | null;
}

export interface BoardBrowserTask { id: number; status: string; title: string; silent: boolean; createdAt: number; updatedAt: number }

export interface UsageState { lastHitAt: number; resetAt: number | null; text: string | null; sessionKey: string; sessionTitle: string }

export interface Board {
  now: number;
  sessions: { available: boolean; error: string | null; items: BoardSession[] };
  browser: { available: boolean; error: string | null; tasks: BoardBrowserTask[] };
  usage: UsageState | null;
  actions: { enabled: boolean; email: string | null; reason: string | null };
}

export type ActionBody = { text: string } | { preset: 'approve-merge-deploy' | 'continue' | 'yes' } | { note?: string } | Record<string, never>;
export type ActionKind = 'message' | 'stop' | 'archive' | 'unarchive';
export type RunAction = (card: BoardSession, kind: ActionKind, body?: ActionBody) => Promise<string | null>;
