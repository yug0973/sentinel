/**
 * Runs at most `capacity` delivery tasks at once. The stream handler and the
 * sweeper both feed it; `available` tells the sweeper how many rows to claim
 * so claimed rows never sit waiting behind a full pool while their lease runs.
 */
export class TaskPool {
  private readonly capacity: number;
  private readonly running = new Set<Promise<void>>();
  private readonly onError: (error: unknown) => void;

  constructor(capacity: number, onError: (error: unknown) => void) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`capacity must be a positive integer, got ${String(capacity)}`);
    }
    this.capacity = capacity;
    this.onError = onError;
  }

  get available(): number {
    return this.capacity - this.running.size;
  }

  get size(): number {
    return this.running.size;
  }

  /** Starts the task now if there is room. Returns false when the pool is full. */
  tryRun(task: () => Promise<unknown>): boolean {
    if (this.running.size >= this.capacity) return false;
    const promise: Promise<void> = task().then(
      () => undefined,
      (error: unknown) => {
        this.onError(error);
      },
    );
    this.running.add(promise);
    void promise.finally(() => this.running.delete(promise));
    return true;
  }

  /** Resolves once every task started so far has settled. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }
}
