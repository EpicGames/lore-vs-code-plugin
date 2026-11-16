// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchThrottle } from "../util/batchThrottle";

describe("BatchThrottle", () => {
  let flushes: string[][];
  let flushImpl: (items: string[]) => Promise<void>;
  let throttle: BatchThrottle<string>;

  beforeEach(() => {
    vi.useFakeTimers();
    flushes = [];
    flushImpl = async (items) => {
      flushes.push(items);
    };
    throttle = new BatchThrottle<string>(
      () => 100,
      (items) => flushImpl(items)
    );
  });

  afterEach(() => {
    throttle.dispose();
    vi.useRealTimers();
  });

  it("delivers everything added within one window as a single batch", async () => {
    throttle.add("a");
    await vi.advanceTimersByTimeAsync(50);
    throttle.add("b");
    throttle.add("c");
    expect(flushes).toEqual([]);

    await vi.advanceTimersByTimeAsync(50);

    expect(flushes).toEqual([["a", "b", "c"]]);
  });

  it("deduplicates an item added twice in the same window", async () => {
    throttle.add("a");
    throttle.add("a");
    await vi.advanceTimersByTimeAsync(100);
    expect(flushes).toEqual([["a"]]);
  });

  it("keeps flushing once per window under a continuous stream", async () => {
    // A debounce would deliver nothing until the stream stopped; a throttle must
    // deliver on every window boundary.
    for (let i = 0; i < 10; i++) {
      throttle.add(`f${i}`);
      await vi.advanceTimersByTimeAsync(40);
    }
    // 400ms elapsed. Each window opens with the first item after the previous flush:
    // 0–100 (f0..f2), 120–220 (f3..f5), 240–340 (f6..f8); f9 at 360 is still pending.
    expect(flushes).toEqual([
      ["f0", "f1", "f2"],
      ["f3", "f4", "f5"],
      ["f6", "f7", "f8"],
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(flushes.length).toBe(4);
    expect(flushes.flat()).toEqual(
      Array.from({ length: 10 }, (_, i) => `f${i}`)
    );
  });

  it("does not overlap flushes: items added during a flush wait for the next window", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    flushImpl = async (items) => {
      flushes.push(items);
      await gate;
    };

    throttle.add("a");
    await vi.advanceTimersByTimeAsync(100);
    expect(flushes).toEqual([["a"]]);

    throttle.add("b");
    // Window elapses while the first flush is still in flight: no second call yet.
    await vi.advanceTimersByTimeAsync(200);
    expect(flushes).toEqual([["a"]]);

    release();
    await vi.advanceTimersByTimeAsync(0);
    // The flush settled; the pending item opened a new window rather than firing at once.
    expect(flushes).toEqual([["a"]]);
    await vi.advanceTimersByTimeAsync(100);
    expect(flushes).toEqual([["a"], ["b"]]);
  });

  it("flushNow delivers pending items immediately", async () => {
    throttle.add("a");
    await throttle.flushNow();
    expect(flushes).toEqual([["a"]]);
    expect(throttle.active).toBe(false);
  });

  it("reports flush errors through onError and keeps working", async () => {
    const errors: unknown[] = [];
    throttle = new BatchThrottle<string>(
      () => 100,
      async (items) => {
        if (items.includes("bad")) {
          throw new Error("boom");
        }
        flushes.push(items);
      },
      (e) => errors.push(e)
    );
    throttle.add("bad");
    await vi.advanceTimersByTimeAsync(100);
    expect(errors).toHaveLength(1);

    throttle.add("good");
    await vi.advanceTimersByTimeAsync(100);
    expect(flushes).toEqual([["good"]]);
  });

  it("drops pending items and ignores additions after dispose", async () => {
    throttle.add("a");
    throttle.dispose();
    throttle.add("b");
    await vi.advanceTimersByTimeAsync(200);
    expect(flushes).toEqual([]);
    expect(throttle.size).toBe(0);
  });
});
