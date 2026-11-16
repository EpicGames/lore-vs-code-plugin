// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as os from "os";
import * as path from "path";
import { appendFile, readFile, stat, writeFile } from "fs/promises";
import { execFile } from "child_process";
import { LogOutputChannel } from "vscode";

/**
 * Resource diagnostics for the extension host.
 *
 * Purpose is attribution, not optimisation. "The Lore extension leaks GBs" and "the
 * editor leaks GBs while Lore happens to be enabled" produce the same user-visible
 * symptom, and neither can be distinguished from a screenshot of Task Manager. This
 * records what the extension host actually costs, per operation, so the question can
 * be answered with data instead of inference.
 *
 * Design constraints, each of which came from a specific past mistake:
 *
 * - **Measure commit, not working set.** On Windows the reported crashes are commit
 *   exhaustion ("The paging file is too small for this operation to complete") while
 *   working set looks unremarkable. `process.memoryUsage().rss` is WorkingSetSize and
 *   is *not* a proxy for commit. See {@link sampleCommitBytes}.
 * - **Never block the extension host.** An earlier iteration did `statSync` +
 *   `appendFileSync` after every status refresh and every branch diff, i.e. ~2
 *   synchronous writes per second on the UI thread — extension-host work added by a
 *   change meant to reduce it, and enough to perturb the measurement it existed to
 *   take. Everything here is async and fire-and-forget.
 * - **Never lose the head.** An earlier iteration truncated its log to empty at 5 MB.
 *   For a growth investigation the early baseline is the data you need. Rotation here
 *   preserves the first {@link HEAD_KEEP_LINES} lines.
 * - **Off by default, and free when off.** This has to be enableable by QA or a
 *   creator on a shipping build, so it ships; that means it must cost nothing when
 *   disabled. Every public method early-returns on `!enabled`.
 *
 * The primary sink is the extension's own `LogOutputChannel`, which VS Code persists
 * and rotates for us. The optional file mirror exists for log collection that gathers a
 * directory rather than VS Code's log store.
 */

/** Lines preserved from the start of the mirror file when it is rotated. */
const HEAD_KEEP_LINES = 2000;
/** Lines preserved from the end of the mirror file when it is rotated. */
const TAIL_KEEP_LINES = 2000;
/** Rotate the mirror file past this size. */
const MIRROR_MAX_BYTES = 8 * 1024 * 1024;
/** Default filename for the mirror, alongside the native lib's own log. */
const MIRROR_FILENAME = "lore-vs-code-resources.log";
/** Minimum gap between commit-charge queries; each spawns a process on Windows. */
const COMMIT_SAMPLE_MIN_INTERVAL_MS = 30_000;

export interface MemorySample {
  heapUsedMB: number;
  heapTotalMB: number;
  externalMB: number;
  arrayBuffersMB: number;
  rssMB: number;
  /** Windows commit charge (PrivateMemorySize64). Undefined elsewhere, or if unsampled. */
  commitMB?: number;
}

/** Rolling totals for one operation name. Aggregated so the log stays O(ops), not O(calls). */
interface OpStats {
  calls: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  /** Summed RSS delta across calls. Noisy per-call; meaningful in aggregate. */
  totalRssDeltaMB: number;
  maxRssDeltaMB: number;
  totalEvents: number;
}

const MB = (bytes: number): number => round1(bytes / 1048576);

/** One decimal place. Sample values are already rounded, so deltas use this directly. */
const round1 = (value: number): number => Math.round(value * 10) / 10;

export const emptySample = (): MemorySample => ({
  heapUsedMB: 0,
  heapTotalMB: 0,
  externalMB: 0,
  arrayBuffersMB: 0,
  rssMB: 0,
});

export const takeSample = (): MemorySample => {
  const m = process.memoryUsage();
  return {
    heapUsedMB: MB(m.heapUsed),
    heapTotalMB: MB(m.heapTotal),
    externalMB: MB(m.external),
    arrayBuffersMB: MB(m.arrayBuffers),
    rssMB: MB(m.rss),
  };
};

/**
 * Windows commit charge for this process, in bytes.
 *
 * Node exposes no binding for it: `process.memoryUsage().rss` resolves to
 * `GetProcessMemoryInfo`'s `WorkingSetSize`, and commit (`PrivateUsage` /
 * `PrivateMemorySize64`) is the number that actually runs out in the field. Querying
 * it costs a child process, so callers must rate-limit — see
 * {@link COMMIT_SAMPLE_MIN_INTERVAL_MS}. Resolves undefined off Windows or on any
 * failure; this is diagnostics and must never propagate an error.
 */
export const sampleCommitBytes = (): Promise<number | undefined> =>
  new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve(undefined);
      return;
    }
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${process.pid}).PrivateMemorySize64`,
      ],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const parsed = Number(String(stdout).trim());
        resolve(Number.isFinite(parsed) && parsed > 0 ? parsed : undefined);
      }
    );
  });

/**
 * Formats a sample as stable `key=value` text. Deliberately not JSON: these lines are
 * read by humans in a log bundle and grepped, and one line per sample keeps both easy.
 */
export const formatSample = (label: string, s: MemorySample): string => {
  const commit = s.commitMB === undefined ? "" : ` commit=${s.commitMB}MB`;
  return (
    `[resource] ${label} rss=${s.rssMB}MB external=${s.externalMB}MB ` +
    `arrayBuffers=${s.arrayBuffersMB}MB heapUsed=${s.heapUsedMB}MB ` +
    `heapTotal=${s.heapTotalMB}MB${commit}`
  );
};

/**
 * Keeps the head and tail of a line-oriented log, dropping the middle.
 *
 * A growth investigation needs the baseline *and* the current state; it is the middle
 * that is redundant. Truncating to empty (or keeping only the tail) throws away the
 * start of the session, which is the one part that cannot be re-measured after the
 * fact.
 */
export const rotateKeepingHead = (
  content: string,
  headLines = HEAD_KEEP_LINES,
  tailLines = TAIL_KEEP_LINES
): string => {
  const lines = content.split("\n");
  if (lines.length <= headLines + tailLines) {
    return content;
  }
  const head = lines.slice(0, headLines);
  const tail = lines.slice(lines.length - tailLines);
  const dropped = lines.length - headLines - tailLines;
  return [
    ...head,
    `[resource] --- ${dropped} lines dropped by rotation; head and tail preserved ---`,
    ...tail,
  ].join("\n");
};

export class ResourceDiagnostics {
  private enabled = false;
  private readonly ops = new Map<string, OpStats>();
  private baseline: MemorySample = emptySample();
  private lastCommitMB: number | undefined;
  private lastCommitSampleAt = 0;
  private commitSampleInFlight = false;
  private mirrorPath: string | undefined;
  /** Serialises mirror writes so concurrent appends cannot interleave or race rotation. */
  private mirrorQueue: Promise<void> = Promise.resolve();
  private periodicTimer: ReturnType<typeof setInterval> | undefined;
  /** Resolved tunable values, stamped into every summary. See {@link setConfiguration}. */
  private configuration: Record<string, string | number | boolean> | undefined;

  constructor(
    private readonly logger: LogOutputChannel,
    /**
     * Overridable so the in-flight guard can be tested without spawning processes.
     * Off Windows the real implementation resolves immediately, so the guard would
     * never be observed. Production always uses the default.
     */
    private readonly sampleCommit: () => Promise<
      number | undefined
    > = sampleCommitBytes
  ) {}

  /**
   * Records the resolved tunable values so every summary carries them.
   *
   * A summary is only interpretable next to the configuration that produced it: the
   * automatic thread count is derived from the machine's core count, and every tunable is
   * read once at activation, so a value changed without a window reload is not the value
   * in force. Whoever collects a dump during an incident is generally not whoever knows
   * to note the settings separately, so the dump records them itself.
   *
   * Values are stringified by the caller, keeping this module free of any knowledge of
   * which settings exist — a new tunable is added at the call site alone.
   */
  setConfiguration(
    configuration: Record<string, string | number | boolean>
  ): void {
    this.configuration = { ...configuration };
  }

  /**
   * Turns diagnostics on or off. Safe to call repeatedly; enabling resets the baseline
   * so deltas are relative to the moment measurement started rather than to activation.
   *
   * @param logDirectory when set, samples are mirrored to a file here so tools that
   *   collect that directory pick them up. Typically `URC_LOG_DIRECTORY` / `LORE_LOG_DIRECTORY`.
   */
  setEnabled(
    enabled: boolean,
    logDirectory?: string,
    mirrorFileName: string = MIRROR_FILENAME
  ): void {
    if (enabled === this.enabled) {
      return;
    }
    this.enabled = enabled;
    if (!enabled) {
      this.stopPeriodicSampling();
      this.logger.info("[resource] diagnostics disabled");
      return;
    }
    this.ops.clear();
    this.baseline = takeSample();
    this.mirrorPath = logDirectory
      ? path.join(logDirectory, mirrorFileName)
      : undefined;
    this.logger.info(
      `[resource] diagnostics enabled; mirror=${this.mirrorPath ?? "(none)"}`
    );
    this.emit(formatSample("baseline", this.baseline));
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** The mirror file path, for surfacing at startup so testers can find it. */
  getMirrorPath(): string | undefined {
    return this.mirrorPath;
  }

  /**
   * Wraps one native-library call, recording its duration and the memory delta across
   * it under `opName`.
   *
   * Per-call RSS deltas are noisy — the allocator does not return freed blocks to the
   * OS, so an individual delta conflates retention with free-list growth. They are
   * only meaningful summed over many calls, which is why {@link OpStats} keeps totals
   * and the summary reports per-operation aggregates.
   *
   * Adds no measurable cost when disabled: two branches and a pass-through await.
   */
  async measure<T>(
    opName: string,
    fn: () => Promise<T>,
    countEvents?: (result: T) => number
  ): Promise<T> {
    if (!this.enabled) {
      return fn();
    }
    const before = process.memoryUsage();
    const startedAt = Date.now();
    let failed = false;
    try {
      const result = await fn();
      const elapsed = Date.now() - startedAt;
      const rssDelta = process.memoryUsage().rss - before.rss;
      // Counted outside record() and defensively: a throwing counter would otherwise be
      // caught below, marking a successful native call as failed and rethrowing.
      let events = 0;
      try {
        events = countEvents ? countEvents(result) : 0;
      } catch {
        // A broken counter costs a statistic, not the call.
      }
      this.record(opName, elapsed, rssDelta, events, false);
      return result;
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      if (failed) {
        this.record(
          opName,
          Date.now() - startedAt,
          process.memoryUsage().rss - before.rss,
          0,
          true
        );
      }
    }
  }

  private record(
    opName: string,
    ms: number,
    rssDeltaBytes: number,
    events: number,
    isError: boolean
  ): void {
    let s = this.ops.get(opName);
    if (!s) {
      s = {
        calls: 0,
        errors: 0,
        totalMs: 0,
        maxMs: 0,
        totalRssDeltaMB: 0,
        maxRssDeltaMB: 0,
        totalEvents: 0,
      };
      this.ops.set(opName, s);
    }
    const deltaMB = MB(rssDeltaBytes);
    s.calls++;
    if (isError) s.errors++;
    s.totalMs += ms;
    s.maxMs = Math.max(s.maxMs, ms);
    s.totalRssDeltaMB += deltaMB;
    s.maxRssDeltaMB = Math.max(s.maxRssDeltaMB, deltaMB);
    s.totalEvents += events;
  }

  /**
   * Starts periodic baseline sampling. Commit charge is only sampled here, never on the
   * per-call path, because each sample spawns a process on Windows.
   */
  startPeriodicSampling(intervalMs: number): void {
    this.stopPeriodicSampling();
    if (!this.enabled) {
      return;
    }
    this.periodicTimer = setInterval(
      () => {
        void this.samplePeriodic();
      },
      Math.max(intervalMs, 5000)
    );
  }

  stopPeriodicSampling(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = undefined;
    }
  }

  private async samplePeriodic(): Promise<void> {
    if (!this.enabled) {
      return;
    }
    await this.refreshCommitSample();
    this.emit(formatSample("periodic", this.currentSample()));
  }

  /**
   * Refreshes the cached commit reading if it is stale and no query is already running.
   * Skipping while one is in flight matters: a slow or hung query must not queue more.
   */
  private async refreshCommitSample(): Promise<void> {
    const now = Date.now();
    if (
      this.commitSampleInFlight ||
      now - this.lastCommitSampleAt < COMMIT_SAMPLE_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.commitSampleInFlight = true;
    try {
      const bytes = await this.sampleCommit();
      this.lastCommitSampleAt = Date.now();
      this.lastCommitMB = bytes === undefined ? undefined : MB(bytes);
    } finally {
      this.commitSampleInFlight = false;
    }
  }

  private currentSample(): MemorySample {
    return { ...takeSample(), commitMB: this.lastCommitMB };
  }

  /**
   * Writes a per-operation summary plus growth against the baseline.
   *
   * This is the output that answers the attribution question: if the extension host has
   * grown by GBs, one of these operations accounts for it; if none do, the growth is
   * not the extension's.
   */
  async dumpSummary(reason = "on-demand"): Promise<void> {
    if (!this.enabled) {
      this.logger.info(
        "[resource] diagnostics are disabled; enable lore-vs-code.diagnostics.memory to collect data"
      );
      return;
    }
    await this.refreshCommitSample();
    const now = this.currentSample();
    const lines: string[] = [
      `[resource] ==== summary (${reason}) ====`,
      this.configuration
        ? `[resource] config ${Object.entries(this.configuration)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ")}`
        : "[resource] config not recorded",
      formatSample("baseline", this.baseline),
      formatSample("current ", now),
      // Both operands are already in MB, so these subtract directly. Converting back to
      // bytes just to re-divide would re-round an already-rounded value.
      `[resource] growth rss=${round1(now.rssMB - this.baseline.rssMB)}MB ` +
        `external=${round1(now.externalMB - this.baseline.externalMB)}MB ` +
        `heapUsed=${round1(now.heapUsedMB - this.baseline.heapUsedMB)}MB`,
    ];
    const sorted = [...this.ops.entries()].sort(
      (a, b) => b[1].totalRssDeltaMB - a[1].totalRssDeltaMB
    );
    if (sorted.length === 0) {
      lines.push("[resource] no operations recorded");
    }
    for (const [op, s] of sorted) {
      lines.push(
        `[resource] op=${op} calls=${s.calls} errors=${s.errors} ` +
          `totalMs=${s.totalMs} maxMs=${s.maxMs} ` +
          `sumRssDelta=${Math.round(s.totalRssDeltaMB)}MB maxRssDelta=${
            s.maxRssDeltaMB
          }MB events=${s.totalEvents}`
      );
    }
    lines.push("[resource] ==== end summary ====");
    for (const line of lines) {
      this.emit(line);
    }
  }

  /** Snapshot of recorded operations, for tests and for the dump command. */
  getOpStats(): Record<string, OpStats> {
    return Object.fromEntries(
      [...this.ops.entries()].map(([k, v]) => [k, { ...v }])
    );
  }

  private emit(line: string): void {
    this.logger.info(line);
    if (this.mirrorPath) {
      this.queueMirrorWrite(line);
    }
  }

  /**
   * Appends to the mirror file, rotating first if it has grown past the cap. Writes are
   * chained rather than concurrent so a rotation cannot race an append and lose lines.
   * Errors are swallowed: diagnostics must never break the extension.
   */
  private queueMirrorWrite(line: string): void {
    const target = this.mirrorPath;
    if (!target) {
      return;
    }
    this.mirrorQueue = this.mirrorQueue
      .then(async () => {
        // A missing file is the normal first-write case, not an error worth surfacing.
        const size = await stat(target).then(
          (s) => s.size,
          () => 0
        );
        if (size > MIRROR_MAX_BYTES) {
          const existing = await readFile(target, "utf8");
          await writeFile(target, rotateKeepingHead(existing), "utf8");
        }
        await appendFile(target, line + os.EOL, "utf8");
      })
      .catch(() => {
        /* diagnostics must never break the main path */
      });
  }

  /** Flushes any queued mirror writes. Awaited during deactivate. */
  async flush(): Promise<void> {
    await this.mirrorQueue.catch(() => undefined);
  }

  dispose(): void {
    this.stopPeriodicSampling();
    this.enabled = false;
    this.ops.clear();
  }
}

/**
 * Process-wide handle, following the same module-singleton pattern as
 * {@link ./extensionGlobalState}.
 *
 * The provider is constructed through the overlay seam (`overlay.createProvider`), so
 * threading an instance down to it would mean widening `CreateProviderArgs` and
 * changing every overlay in lockstep. A module singleton keeps the change inside this
 * repo and means overlay builds are instrumented without modification.
 *
 * Before {@link setResourceDiagnostics} runs, this is a disabled instance, so callers
 * never have to null-check and instrumentation is inert during early activation.
 */
let instance: ResourceDiagnostics | undefined;

export const setResourceDiagnostics = (d: ResourceDiagnostics): void => {
  instance = d;
};

export const getResourceDiagnostics = (): ResourceDiagnostics => {
  if (!instance) {
    // Disabled by construction: measure() is a pass-through until setEnabled(true).
    instance = new ResourceDiagnostics({
      info: () => {},
      debug: () => {},
      warn: () => {},
      error: () => {},
      trace: () => {},
    } as unknown as LogOutputChannel);
  }
  return instance;
};
