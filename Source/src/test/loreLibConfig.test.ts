// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyThreadLimit,
  DEFAULT_BRANCH_DIFF_CACHE_TTL_MS,
  DEFAULT_FILE_COUNT_LIMIT,
  DEFAULT_MAX_AUTO_THREADS,
  DEFAULT_FILE_DIRTY_THROTTLE_MS,
  DEFAULT_STATUS_DEBOUNCE_MS,
  resolveFileDirtyThrottle,
  resolveStatusDebounce,
  getLoreLibCaps,
  getLoreTuning,
  nativeGlobalArgs,
  resolveMaxThreads,
  setLoreLibCaps,
  setLoreTuning,
} from "../util/loreLibConfig";

describe("resolveMaxThreads", () => {
  it("uses an explicit configured value when set", () => {
    expect(resolveMaxThreads(8, 16)).toBe(8);
  });

  it("never exceeds the core count", () => {
    // A fixed floor would put the cap above the core count on small machines, which
    // are exactly the ones where memory pressure is worst.
    expect(resolveMaxThreads(0, 4)).toBeLessThanOrEqual(4);
    expect(resolveMaxThreads(0, 2)).toBeLessThanOrEqual(2);
    expect(resolveMaxThreads(0, 1)).toBeLessThanOrEqual(1);
  });

  it("caps at 12 on large machines", () => {
    expect(resolveMaxThreads(0, 64)).toBe(12);
    expect(resolveMaxThreads(0, 12)).toBe(12);
  });

  it("never returns less than one, even if the core count is unavailable", () => {
    expect(resolveMaxThreads(0, 0)).toBeGreaterThanOrEqual(1);
  });

  it("ships 12 as the default auto cap", () => {
    expect(DEFAULT_MAX_AUTO_THREADS).toBe(12);
  });

  it("honours a configured auto cap in place of the default", () => {
    expect(resolveMaxThreads(0, 64, 64)).toBe(64);
    expect(resolveMaxThreads(0, 96, 64)).toBe(64);
  });

  it("still never exceeds the core count with a raised auto cap", () => {
    // The distinction that matters: a cap of 64 is not "use 64 threads".
    expect(resolveMaxThreads(0, 16, 64)).toBe(16);
    expect(resolveMaxThreads(0, 4, 64)).toBe(4);
  });

  it("falls back to the default cap when the auto cap is zero or negative", () => {
    expect(resolveMaxThreads(0, 64, 0)).toBe(DEFAULT_MAX_AUTO_THREADS);
    expect(resolveMaxThreads(0, 64, -1)).toBe(DEFAULT_MAX_AUTO_THREADS);
  });

  it("lets an explicit thread count override the auto cap entirely", () => {
    // An explicit value stays an absolute pin, above the cap and above the core count,
    // so a sweep can test whether exceeding either matters.
    expect(resolveMaxThreads(24, 16, 12)).toBe(24);
  });
});

describe("applyThreadLimit", () => {
  it("reports success when the library accepts the limit", () => {
    const failures: string[] = [];
    const applied = applyThreadLimit(
      12,
      () => 0,
      (m) => failures.push(m)
    );
    expect(applied).toBe(true);
    expect(failures).toEqual([]);
  });

  it("passes the resolved limit to the library", () => {
    const seen: number[] = [];
    applyThreadLimit(
      7,
      (n) => {
        seen.push(n);
        return 0;
      },
      () => {}
    );
    expect(seen).toEqual([7]);
  });

  it("reports a rejection instead of trusting the call", () => {
    // The engine's own call asserts on this return code. Without the check a rejected
    // limit is silent, and the activation log then states a cap that is not in force.
    const failures: string[] = [];
    const applied = applyThreadLimit(
      64,
      () => 22,
      (m) => failures.push(m)
    );
    expect(applied).toBe(false);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("64");
    expect(failures[0]).toContain("22");
  });

  it("treats a non-numeric return as success rather than inventing a failure", () => {
    // The binding's declared return type is `any`; only a numeric non-zero code is a
    // documented rejection, so anything else must not be reported as one.
    const failures: string[] = [];
    expect(
      applyThreadLimit(
        12,
        () => undefined,
        (m) => failures.push(m)
      )
    ).toBe(true);
    expect(failures).toEqual([]);
  });
});

describe("resolveStatusDebounce", () => {
  it("uses the configured delay when set", () => {
    expect(resolveStatusDebounce(250)).toBe(250);
  });

  it("falls back to the default when unset or nonsensical", () => {
    expect(DEFAULT_STATUS_DEBOUNCE_MS).toBe(1000);
    expect(resolveStatusDebounce(0)).toBe(DEFAULT_STATUS_DEBOUNCE_MS);
    expect(resolveStatusDebounce(-5)).toBe(DEFAULT_STATUS_DEBOUNCE_MS);
  });
});

describe("nativeGlobalArgs", () => {
  beforeEach(() =>
    setLoreLibCaps({
      fileCountLimit: DEFAULT_FILE_COUNT_LIMIT,
      maxThreads: 0,
      nativeArgs: {},
    })
  );

  it("carries the file concurrency cap", () => {
    expect(nativeGlobalArgs()).toEqual({ fileCountLimit: 128 });
  });

  it("omits the cap entirely when it is zero, leaving the library default", () => {
    setLoreLibCaps({ fileCountLimit: 0, maxThreads: 0, nativeArgs: {} });
    expect(nativeGlobalArgs()).toEqual({});
  });

  it("passes arbitrary native argument overrides through", () => {
    // The point of the escape hatch: a knob the library already understands can be
    // reached without a new plugin build.
    setLoreLibCaps({
      fileCountLimit: 128,
      maxThreads: 0,
      nativeArgs: { fileSizeLimit: 67108864, storeKeepAlive: true },
    });
    expect(nativeGlobalArgs()).toEqual({
      fileCountLimit: 128,
      fileSizeLimit: 67108864,
      storeKeepAlive: true,
    });
  });

  it("lets an override win over the dedicated setting for the same argument", () => {
    setLoreLibCaps({
      fileCountLimit: 128,
      maxThreads: 0,
      nativeArgs: { fileCountLimit: 4 },
    });
    expect(nativeGlobalArgs()).toEqual({ fileCountLimit: 4 });
  });

  it("does not alias the stored overrides", () => {
    const nativeArgs: Record<string, unknown> = { fileSizeLimit: 1 };
    setLoreLibCaps({ fileCountLimit: 0, maxThreads: 0, nativeArgs });
    nativeArgs.fileSizeLimit = 999;
    expect(nativeGlobalArgs()).toEqual({ fileSizeLimit: 1 });
  });
});

describe("lore tuning", () => {
  beforeEach(() =>
    setLoreTuning({ branchDiffCacheTtlMs: DEFAULT_BRANCH_DIFF_CACHE_TTL_MS })
  );

  it("defaults the branch diff cache TTL to five minutes", () => {
    expect(DEFAULT_BRANCH_DIFF_CACHE_TTL_MS).toBe(5 * 60 * 1000);
    expect(getLoreTuning().branchDiffCacheTtlMs).toBe(5 * 60 * 1000);
  });

  it("returns what was set", () => {
    setLoreTuning({ branchDiffCacheTtlMs: 1000 });
    expect(getLoreTuning().branchDiffCacheTtlMs).toBe(1000);
  });
});

describe("lore lib caps", () => {
  beforeEach(() =>
    setLoreLibCaps({
      fileCountLimit: DEFAULT_FILE_COUNT_LIMIT,
      maxThreads: 0,
      nativeArgs: {},
    })
  );

  it("defaults the file count limit to a real cap, not the library default", () => {
    // Defaulting to 0 would mean "leave the library default", which is 10000 — the
    // whole plumbing would then be silently inert.
    expect(DEFAULT_FILE_COUNT_LIMIT).toBe(128);
    expect(getLoreLibCaps().fileCountLimit).toBe(128);
  });

  it("returns what was set", () => {
    setLoreLibCaps({
      fileCountLimit: 64,
      maxThreads: 8,
      nativeArgs: { noGc: true },
    });
    expect(getLoreLibCaps()).toEqual({
      fileCountLimit: 64,
      maxThreads: 8,
      nativeArgs: { noGc: true },
    });
  });

  it("hands back a copy, so callers cannot mutate the shared state", () => {
    const caps = getLoreLibCaps();
    caps.fileCountLimit = 1;
    expect(getLoreLibCaps().fileCountLimit).toBe(DEFAULT_FILE_COUNT_LIMIT);
  });
});

describe("resolveFileDirtyThrottle", () => {
  it("uses a positive configured value", () => {
    expect(resolveFileDirtyThrottle(40)).toBe(40);
  });

  it("falls back to the default for zero or negative", () => {
    expect(DEFAULT_FILE_DIRTY_THROTTLE_MS).toBe(250);
    expect(resolveFileDirtyThrottle(0)).toBe(DEFAULT_FILE_DIRTY_THROTTLE_MS);
    expect(resolveFileDirtyThrottle(-1)).toBe(DEFAULT_FILE_DIRTY_THROTTLE_MS);
  });
});
