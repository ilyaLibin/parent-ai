import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.ts';
import { Scheduler, type RunInput } from './scheduler.ts';
import type { RunOutcome } from './claude.ts';

// Test-only: a Scheduler whose claude runs are held until the test finishes them.
export function harness() {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'br-')), 'r.db'));
  const calls: { taskId: number; input: RunInput; finish: (o: RunOutcome) => void }[] = [];
  const sched = new Scheduler(store, (t, input) =>
    new Promise<RunOutcome>((resolve) => calls.push({ taskId: t.id, input, finish: resolve })));
  return { store, sched, calls };
}

