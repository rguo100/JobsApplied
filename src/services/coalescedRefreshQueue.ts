/** Serial, burst-coalescing refresh scheduler used by resolver subscriptions. */
export class CoalescedRefreshQueue {
  private pending = false;
  private scheduled = false;
  private running = false;
  private disposed = false;

  constructor(private readonly run: () => Promise<void>, private readonly onError: (error: unknown) => void = () => {}) {}

  request(): void {
    if (this.disposed) return;
    this.pending = true;
    if (this.running || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; void this.drain(); });
  }

  dispose(): void { this.disposed = true; this.pending = false; }

  private async drain(): Promise<void> {
    if (this.disposed || this.running) return;
    this.running = true;
    try {
      while (this.pending && !this.disposed) {
        this.pending = false;
        try { await this.run(); } catch (error) { this.onError(error); }
      }
    } finally {
      this.running = false;
      if (this.pending && !this.disposed) this.request();
    }
  }
}
