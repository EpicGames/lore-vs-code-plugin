// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as os from "os";

/**
 * Concurrency caps applied to the native library.
 *
 * A full working-tree scan fans the library out to as many concurrent file operations
 * as its default allows, with no cap on the thread pools those operations run on. Both
 * are configurable per call, but only through values that have to be known before the
 * library is first touched.
 *
 * Held as a module singleton rather than passed to the provider's constructor: the
 * provider is built through the overlay seam (`overlay.createProvider`), so constructor
 * arguments would mean widening `CreateProviderArgs`, which every overlay implementation
 * would then have to follow. The same reasoning produced the singleton in
 * {@link ./resourceDiagnostics}, and {@link ./extensionGlobalState} follows the same shape.
 */
export interface LoreLibCaps {
  /** Maximum concurrent file operations. The library's own default is 10000. */
  fileCountLimit: number;
  /** Maximum total native threads, or 0 to leave the library default alone. */
  maxThreads: number;
  /**
   * Arbitrary native global arguments, merged into every library call.
   *
   * The escape hatch: any argument the installed SDK already understands —
   * `fileSizeLimit`, `storeKeepAlive`, `compressTaskLimit`, `maxConnections`, `noGc`,
   * `cache` — becomes reachable from settings without a new plugin build, which is the
   * point of having it. Keys are passed through untouched and must therefore use the
   * binding's camelCase spelling; the snake_case form is accepted and silently ignored,
   * presenting as a value that has no effect.
   */
  nativeArgs: Record<string, unknown>;
}

/** Plugin-side tuning values, held here for the same reason as the caps above. */
export interface LoreTuning {
  /** How long a personal-branch diff may be reused before it is recomputed. */
  branchDiffCacheTtlMs: number;
}

/** Default reuse window for the personal-branch diff cache. */
export const DEFAULT_BRANCH_DIFF_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Applies the resolved thread limit, reporting a rejection rather than assuming success.
 *
 * The binding returns a status code and, unlike most of the SDK surface, does not throw on
 * a non-zero one — so an unchecked call leaves the activation log stating a cap that is not
 * in force, which is the one failure that would make every later measurement wrong. The
 * engine's own call site asserts on the same code.
 *
 * The setter and the failure reporter are parameters so this can be tested without the
 * native library or an output channel; production passes `lore.setThreadLimit` and a
 * logger.
 *
 * @returns whether the limit was accepted.
 */
export const applyThreadLimit = (
  limit: number,
  setThreadLimit: (count: number) => unknown,
  onFailure: (message: string) => void
): boolean => {
  const code = setThreadLimit(limit);
  // The declared return type is `any`; only a numeric non-zero code is a documented
  // rejection, so anything else must not be reported as one.
  if (typeof code === "number" && code !== 0) {
    onFailure(
      `Lore thread limit of ${limit} was rejected with code ${code}; ` +
        `the library's own default is in effect instead.`
    );
    return false;
  }
  return true;
};

/** Default quiet period after a file change before a status refresh is scheduled. */
export const DEFAULT_STATUS_DEBOUNCE_MS = 1000;

/**
 * Resolves the debounce delay before a status refresh is scheduled.
 *
 * The refresh reads the tracked state rather than scanning the working tree, but it still
 * rebuilds the source control view and, on a personal branch, may recompute the branch
 * diff, so how long editing has to settle before one is scheduled bounds how many run in
 * a session. Zero or negative means "unset", not "refresh immediately": a zero delay
 * would schedule a refresh per keystroke-triggered save.
 */
export const resolveStatusDebounce = (configured: number): number =>
  configured > 0 ? configured : DEFAULT_STATUS_DEBOUNCE_MS;

/** Default window over which file-change events are batched into one dirty-marking call. */
export const DEFAULT_FILE_DIRTY_THROTTLE_MS = 250;

/**
 * Resolves the window over which watcher events are collected before being handed to the
 * library as a single `fileDirty` call.
 *
 * Each call crosses the FFI boundary and serializes the staged state, so one per event
 * would make a bulk operation — a branch switch, a generator rewriting a directory — cost
 * a library call per file. Zero or negative means "unset", not "no batching".
 */
export const resolveFileDirtyThrottle = (configured: number): number =>
  configured > 0 ? configured : DEFAULT_FILE_DIRTY_THROTTLE_MS;

/**
 * Default cap on concurrent file operations.
 *
 * Deliberately not 0: zero means "leave the library default", which is 10000, so a zero
 * default would make the whole mechanism silently do nothing.
 */
export const DEFAULT_FILE_COUNT_LIMIT = 128;

/**
 * Default upper bound on the auto-resolved thread count, whatever the core count.
 *
 * Not derived from measurement — it was carried over from the pre-split patch that first
 * set a thread limit. Configurable so a different policy, such as a cap of 64, can be tried
 * without a build.
 */
export const DEFAULT_MAX_AUTO_THREADS = 12;

const caps: LoreLibCaps = {
  fileCountLimit: DEFAULT_FILE_COUNT_LIMIT,
  maxThreads: 0,
  nativeArgs: {},
};

const tuning: LoreTuning = {
  branchDiffCacheTtlMs: DEFAULT_BRANCH_DIFF_CACHE_TTL_MS,
};

export const setLoreLibCaps = (next: LoreLibCaps): void => {
  caps.fileCountLimit = next.fileCountLimit;
  caps.maxThreads = next.maxThreads;
  // Copied rather than referenced: the caller's object is a settings value that VS Code
  // may hand out again and mutate.
  caps.nativeArgs = { ...next.nativeArgs };
};

/** Returns a copy, so a caller cannot mutate the shared values by accident. */
export const getLoreLibCaps = (): LoreLibCaps => ({
  ...caps,
  nativeArgs: { ...caps.nativeArgs },
});

export const setLoreTuning = (next: LoreTuning): void => {
  tuning.branchDiffCacheTtlMs = next.branchDiffCacheTtlMs;
};

export const getLoreTuning = (): LoreTuning => ({ ...tuning });

// Set from the overlay at activation, before any provider configures the library's logging.
let nativeLogFilePrefix = "lore-vs-code-plugin";

export const setNativeLogFilePrefix = (prefix: string): void => {
  nativeLogFilePrefix = prefix;
};

export const getNativeLogFilePrefix = (): string => nativeLogFilePrefix;

/**
 * Native global arguments implied by the current caps: the file concurrency cap, plus
 * any {@link LoreLibCaps.nativeArgs} overrides on top.
 *
 * Every library call goes through this so a configured value cannot miss the call that
 * happens to run first — the first call in the process is the one that fixes the
 * concurrency values, and which call that is depends on workspace layout.
 *
 * Overrides are applied last, so an override for `fileCountLimit` beats the dedicated
 * setting. Per-call arguments are applied after this by the caller, so correctness-bearing
 * flags like `local` or `offline` at a call site still win over an override.
 */
export const nativeGlobalArgs = (): Record<string, unknown> => {
  const args: Record<string, unknown> = {};
  if (caps.fileCountLimit > 0) {
    args.fileCountLimit = caps.fileCountLimit;
  }
  return { ...args, ...caps.nativeArgs };
};

/**
 * Resolves the native thread cap.
 *
 * An explicitly configured value wins, unclamped — an absolute pin, above the auto cap
 * and above the core count, so a sweep can test whether exceeding either matters.
 *
 * Otherwise the value is the machine's core count, bounded above by `autoCap` (0 or less
 * meaning {@link DEFAULT_MAX_AUTO_THREADS}) and below by 1. It is never raised above the
 * core count: doing so would add threads, and their committed stacks, on exactly the
 * small machines where memory pressure is worst. Note that a cap of N is therefore not
 * "use N threads" — those coincide only on a machine with at least N cores.
 *
 * `autoCap` is last so that the existing two-argument calls keep their meaning: inserting
 * it ahead of `cpuCount` would still typecheck and silently reinterpret every one of them.
 */
export const resolveMaxThreads = (
  configured: number,
  cpuCount: number = os.cpus().length,
  autoCap: number = DEFAULT_MAX_AUTO_THREADS
): number => {
  if (configured > 0) {
    return configured;
  }
  const cap = autoCap > 0 ? autoCap : DEFAULT_MAX_AUTO_THREADS;
  return Math.max(1, Math.min(cpuCount || 1, cap));
};
