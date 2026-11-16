// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import {
  RESUBSCRIBE_MIN_DELAY_MS,
  resubscribeDelayMs,
} from "../loreProvider/loreLibProvider";

/**
 * The remote-change monitor re-subscribes in a loop. It backs off only on thrown
 * errors, so a clean immediate return from the subscription — which is what a server
 * closing the stream straight away looks like — would spin the loop with no delay.
 *
 * The loop itself awaits a long-lived network subscription and cannot be driven from a
 * unit test, so the delay decision is extracted and tested directly.
 */
describe("resubscribeDelayMs", () => {
  it("uses the flat minimum after a clean return", () => {
    expect(resubscribeDelayMs(0)).toBe(RESUBSCRIBE_MIN_DELAY_MS);
  });

  it("backs off exponentially after consecutive errors", () => {
    expect(resubscribeDelayMs(1)).toBe(2000);
    expect(resubscribeDelayMs(2)).toBe(4000);
    expect(resubscribeDelayMs(3)).toBe(8000);
  });

  it("never returns zero, so the loop can never spin", () => {
    for (let i = 0; i <= 10; i++) {
      expect(resubscribeDelayMs(i)).toBeGreaterThan(0);
    }
  });
});
