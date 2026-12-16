import type { BoardSession, ActionKind, ActionBody } from './types';

/** One-tap buttons that fit what the session asks. */
export function quickActions(s: BoardSession): { label: string; kind: ActionKind; body?: ActionBody; primary?: boolean; danger?: boolean }[] {
  if (s.source !== 'runner' || s.column !== 'needs') return [];
  const notNow = { label: 'Not now', kind: 'archive' as const, body: { note: 'not now — kept on the branch' } };
  if (s.reason === 'approval' && s.approveMerge) {
    return [
      { label: 'Approve: merge & deploy', kind: 'message', body: { preset: 'approve-merge-deploy' }, primary: true },
      { ...notNow, label: 'Not now · keep on branch' },
      { label: 'Stop', kind: 'stop', danger: true },
    ];
  }
  if (s.reason === 'approval' || s.reason === 'question' || s.reason === 'decision') {
    return [{ label: 'Yes, go ahead', kind: 'message', body: { preset: 'yes' }, primary: true }, notNow, { label: 'Stop', kind: 'stop', danger: true }];
  }
  if (s.reason === 'failed') return [{ label: 'Continue', kind: 'message', body: { preset: 'continue' }, primary: true }, { label: 'Archive', kind: 'archive' }];
  return [];
}

