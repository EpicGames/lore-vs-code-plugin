// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
/**
 * Collects items and hands them to `flush` in batches, at most once per `intervalMs`.
 *
 * Items are kept in a `Set`, so repeated additions of the same item within a window cost
 * one slot and one delivery — the common case for an editor that writes a file several
 * times per save.
 */
export class BatchThrottle<T> {
  private pending = new Set<T>();
  private timer?: ReturnType<typeof setTimeout>;
  private flushing = false;
  private disposed = false;

  constructor(
    private readonly intervalMs: () => number,
    private readonly flush: (items: T[]) => Promise<void>,
    private readonly onError: (e: unknown) => void = () => {}
  ) {}

  add(item: T): void {
    if (this.disposed) {
      return;
    }
    this.pending.add(item);
    this.arm();
  }

  /** Number of items waiting for the next flush. */
  get size(): number {
    return this.pending.size;
  }

  /** Whether a flush is scheduled or running. */
  get active(): boolean {
    return this.timer !== undefined || this.flushing;
  }

  /**
   * Deliver everything pending now, without waiting for the window to end. Resolves
   * once the flush — and any follow-up flush for items that arrived during it — has
   * settled. Used by tests and by shutdown. The timer path calls the same code.
   */
  async flushNow(): Promise<void> {
    this.clearTimer();
    while (this.pending.size > 0 && !this.disposed) {
      if (this.flushing) {
        // Another flush is draining; it will re-arm for what we added. Wait for it
        // by polling the flag through the microtask queue rather than holding a
        // second promise chain per caller.
        await new Promise((resolve) => setTimeout(resolve, 0));
        continue;
      }
      await this.drain();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.pending.clear();
  }

  private arm(): void {
    if (this.timer !== undefined || this.flushing) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.intervalMs());
  }

  private async drain(): Promise<void> {
    const items = [...this.pending];
    this.pending.clear();
    this.flushing = true;
    try {
      await this.flush(items);
    } catch (e) {
      this.onError(e);
    } finally {
      this.flushing = false;
    }
    if (this.pending.size > 0 && !this.disposed) {
      // Arrived during the flush: they open the next window rather than being
      // delivered immediately, so a continuous stream still yields one call per
      // interval instead of back-to-back calls.
      this.arm();
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
