// Retries the reels the api keeps waiting (recipe_pending) once their login is renewed.
// Calls never overlap; a call that arrives during a run causes exactly one more pass,
// so a "login is back" signal is never lost.

export interface PendingRunnerDeps<T> {
  fetchReady: () => Promise<T[]>;
  retry: (item: T) => Promise<void>;
}

export class PendingRunner<T> {
  private current: Promise<void> | null = null;
  private again = false;

  constructor(private deps: PendingRunnerDeps<T>) {}

  run(): Promise<void> {
    if (this.current) {
      this.again = true;
      return this.current;
    }
    this.current = this.loop().finally(() => { this.current = null; });
    return this.current;
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      let items: T[] = [];
      try {
        items = await this.deps.fetchReady();
      } catch (err) {
        console.warn('[bot] pending reels: could not list', err instanceof Error ? err.message : err);
      }
      for (const item of items) {
        await this.deps.retry(item).catch((err) => console.warn('[bot] pending reel retry failed', err instanceof Error ? err.message : err));
      }
    } while (this.again);
  }
}
