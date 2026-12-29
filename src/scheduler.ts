const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

/** Runs one sync at a time, merges bursts of requests, and backs off after failures. */
export class SyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private due = Infinity;
  private postponable = false;
  private running: Promise<void> | null = null;
  private queuedDelay: number | null = null;
  private failures = 0;
  private stopped = false;

  /** `run` resolves to false if the sync should be retried later. */
  constructor(private readonly run: () => Promise<boolean>) {}

  /**
   * Keeps the earliest requested time. The exception is a run of `postpone` requests, each of which
   * restarts the wait, so typing does not trigger a sync per save.
   */
  request(delayMs: number, postpone = false): void {
    if (this.stopped) return;
    if (this.running) {
      this.queuedDelay = Math.min(this.queuedDelay ?? Infinity, delayMs);
      return;
    }
    const due = Date.now() + delayMs;
    if (this.timer !== null) {
      if (!(postpone && this.postponable) && due >= this.due) return;
      clearTimeout(this.timer);
    }
    this.due = due;
    this.postponable = postpone;
    this.timer = setTimeout(() => void this.start(), delayMs);
  }

  /** Syncs right away, or waits for the current sync and then runs another. */
  async now(): Promise<void> {
    while (this.running) await this.running;
    if (!this.stopped) await this.start();
  }

  /** Runs `task` with no sync in progress, holding back new ones until it finishes. */
  async exclusive<T>(task: () => Promise<T>): Promise<T> {
    while (this.running) await this.running;
    this.clear();
    const result = task();
    await this.track(result.then(() => undefined, () => undefined));
    return result;
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private start(): Promise<void> {
    this.clear();
    return this.track(
      this.run().then(
        (ok) => this.finished(ok),
        () => this.finished(false),
      ),
    );
  }

  private track(work: Promise<void>): Promise<void> {
    const running: Promise<void> = work.then(() => {
      this.running = null;
      const delay = this.queuedDelay;
      this.queuedDelay = null;
      if (delay !== null) this.request(delay);
    });
    this.running = running;
    return running;
  }

  private finished(ok: boolean): void {
    if (ok) {
      this.failures = 0;
      return;
    }
    const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.failures++);
    this.queuedDelay = Math.max(this.queuedDelay ?? 0, delay);
  }

  private clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.due = Infinity;
  }
}
