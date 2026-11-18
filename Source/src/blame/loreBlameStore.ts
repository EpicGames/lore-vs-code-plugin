// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { createHash } from "crypto";
import { LoreRepositoryState } from "../loreProvider/loreProvider";
import { readFile } from "../util/fsPromise";
import type { LoreBlameBlock, LoreBlameResolver } from "./loreBlame";

export type LoreBlameEntryState = "queued" | "running" | "done" | "failed";

/** The blame of one file, filled in while the audit runs. */
export interface LoreBlameEntry {
  readonly key: string;
  state: LoreBlameEntryState;
  /** Line order, as `resolveFileBlame` keeps them. */
  blocks: readonly LoreBlameBlock[];
  finishedAt?: number;
  /** What a failed audit ended with. */
  error?: unknown;
}

export interface LoreBlameCancellation {
  readonly isCancellationRequested: boolean;
}

/**
 * Fills in `entry`, calling `onUpdate` as blocks arrive. Rejects when the file has no
 * blame, such as one the revision does not hold.
 */
export type LoreBlameJob = (
  entry: LoreBlameEntry,
  onUpdate: () => void,
  token: LoreBlameCancellation
) => Promise<void>;

export interface LoreBlameRequestOptions {
  /**
   * Asked for by the user, as File Audit is. An explicit request starts at once, is
   * never dropped for a later one, and retries a failed entry without waiting. Other
   * requests, such as the ghost text's, wait their turn.
   */
  explicit?: boolean;
}

/** The revision a disk audit reads, which on a personal branch is not the branch point. */
export const syncedRevisionOf = (status: LoreRepositoryState) =>
  (status.syncedRevision ?? status.localRevision).hash;

export const contentHash = (content: string | Uint8Array) =>
  createHash("sha1").update(content).digest("hex");

/**
 * Identifies the blame of a file as saved on disk, for an audit without a revision. A disk audit reads the file at the synced
 * revision, so a new revision, or new content, gives a new blame. The content, rather
 * than a modification time, decides: timestamps can be too coarse to tell two saves
 * apart, and a save that leaves the content as it was needs no new audit.
 */
export const blameKey = (
  status: LoreRepositoryState,
  relativePath: string,
  savedContentHash: string
) =>
  [
    status.repositoryId,
    syncedRevisionOf(status),
    relativePath,
    savedContentHash,
  ].join("\u0000");

/**
 * Whether a finished audit describes a document of `lineCount` lines, as Lore counts
 * them. A clean document can still differ from the disk the audit read, when the file
 * was changed outside the editor and VS Code has not reloaded it.
 */
export const auditMatchesDocument = (
  entry: LoreBlameEntry,
  lineCount: number
) =>
  entry.state !== "done" ||
  entry.blocks.reduce((last, block) => Math.max(last, block.lineLast), 0) ===
    lineCount;

/** Identifies the blame of a file at a given revision, which never changes. */
export const revisionBlameKey = (
  repositoryId: string,
  revision: string,
  relativePath: string
) => [repositoryId, revision, relativePath, "revision"].join("\u0000");

/** The file on disk is not the content the audit is for, so its blame would not be. */
export class FileChangedDuringAuditError extends Error {
  /**
   * `duringWalk` is false when the file was already other content before the audit
   * started, as when VS Code has not reloaded a document changed outside it.
   */
  constructor(
    absolutePath: string,
    readonly duringWalk: boolean
  ) {
    super(absolutePath);
  }
}

/**
 * A hash of text as read from disk or held in a document, which can differ in line
 * endings and a byte order mark.
 */
export const textHash = (text: string) =>
  contentHash(text.replace(/^\uFEFF/, "").replace(/\r\n|\r/g, "\n"));

export interface AuditJobOptions {
  /** Empty for the file on disk. */
  revision: string;
  /** As `LoreFileAuditOptions.relogin`. */
  relogin?: boolean;
  /**
   * For an audit of the file on disk: the hash of the bytes it must read. Without it,
   * the file only has to stay as it was when the audit started.
   */
  expectedContentHash?: string;
  /**
   * For an audit of the file on disk: the `textHash` of the text it must read, decoded
   * as UTF-8. Only for text that was decoded so, or it never matches.
   */
  expectedTextHash?: string;
  readBytes?: (absolutePath: string) => Promise<Uint8Array>;
}

/**
 * The job of one audit, for either feature. An audit of the file on disk reads the file
 * itself, apart from whatever shows it, so its bytes are hashed before and after the
 * walk: an edit in between, even one that keeps the line count, fails the audit rather
 * than storing blame that describes other content.
 */
export const auditJob =
  (
    resolver: Pick<LoreBlameResolver, "resolveFileBlame">,
    absolutePath: string,
    {
      revision,
      relogin,
      expectedContentHash,
      expectedTextHash,
      readBytes = readFile,
    }: AuditJobOptions
  ): LoreBlameJob =>
  async (entry, onUpdate, token) => {
    let expected = expectedContentHash;
    if (!revision) {
      const bytes = await readBytes(absolutePath);
      const before = contentHash(bytes);
      expected ??= before;
      if (
        before !== expected ||
        (expectedTextHash !== undefined &&
          textHash(Buffer.from(bytes).toString()) !== expectedTextHash)
      ) {
        throw new FileChangedDuringAuditError(absolutePath, false);
      }
    }
    // Lookups started during the walk still settle after a failed check; their blocks
    // must not reach the entry again.
    let changed = false;
    await resolver.resolveFileBlame(absolutePath, revision, {
      token,
      relogin,
      onUpdate: (blocks) => {
        if (!changed) {
          entry.blocks = blocks;
          onUpdate();
        }
      },
      // Right after the walk, which reads the file: a save while the revision details
      // load afterwards does not change the blame.
      afterWalk: revision
        ? undefined
        : async () => {
            if (contentHash(await readBytes(absolutePath)) !== expected) {
              changed = true;
              throw new FileChangedDuringAuditError(absolutePath, true);
            }
          },
    });
  };

export interface LoreBlameStoreOptions {
  maxEntries?: number;
  retryFailedMs?: number;
  now?: () => number;
  /**
   * A listener that throws must not stop the store's bookkeeping, such as starting the
   * next audit, so its error goes here instead.
   */
  onListenerError?: (error: unknown) => void;
}

const DEFAULT_MAX_ENTRIES = 16;
/** A file with no blame stays without it until the key changes, or this long. */
const DEFAULT_RETRY_FAILED_MS = 60_000;
/**
 * A file that keeps failing waits twice as long each time, up to this: each retry may
 * be a whole-history walk holding the only audit slot.
 */
const MAX_RETRY_FAILED_MS = 30 * 60_000;

/**
 * Blame per file, shared by File Audit and the current-line ghost text, so an audit one
 * of them has run serves the other.
 *
 * A Lore audit walks the file's whole history and cannot be cancelled. So at most one
 * audit nobody asked for runs at a time, and of those asked for meanwhile only the latest
 * waits: flicking through editors must not leave a walk behind for each of them. An
 * explicit request does not wait for that slot.
 */
export class LoreBlameStore {
  private entries = new Map<string, LoreBlameEntry>();
  private running?: LoreBlameEntry;
  private next?: { entry: LoreBlameEntry; job: LoreBlameJob };
  private explicitRunning = new Set<LoreBlameEntry>();
  /** Entries something is showing, which eviction must leave alone. */
  private retained = new Map<LoreBlameEntry, number>();
  private listeners = new Set<(key: string) => void>();
  private readonly token = { isCancellationRequested: false };
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Consecutive failures per key, for the retry backoff; cleared by a success. */
  private failures = new Map<string, number>();
  /** Failed entries whose retry timer has fired; a timer may fire a little early. */
  private retryDue = new WeakSet<LoreBlameEntry>();

  private readonly maxEntries: number;
  private readonly retryFailedMs: number;
  private readonly now: () => number;
  private readonly onListenerError: (error: unknown) => void;

  constructor({
    maxEntries = DEFAULT_MAX_ENTRIES,
    retryFailedMs = DEFAULT_RETRY_FAILED_MS,
    now = Date.now,
    onListenerError = () => {},
  }: LoreBlameStoreOptions = {}) {
    this.maxEntries = maxEntries;
    this.retryFailedMs = retryFailedMs;
    this.now = now;
    this.onListenerError = onListenerError;
  }

  /** Called with the key of an entry whose blocks or state changed. */
  onDidChange(listener: (key: string) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  get(key: string): LoreBlameEntry | undefined {
    return this.entries.get(key);
  }

  /** The entry for `key`, starting or queueing `job` for it when there is none yet. */
  request(
    key: string,
    job: LoreBlameJob,
    { explicit = false }: LoreBlameRequestOptions = {}
  ): LoreBlameEntry {
    const existing = this.entries.get(key);
    if (
      existing?.state === "failed" &&
      (explicit || this.isDueForRetry(existing))
    ) {
      this.entries.delete(key);
    } else if (existing) {
      if (explicit && existing === this.next?.entry) {
        // Waiting its turn, but now asked for: it starts at once.
        this.next = undefined;
        this.start(existing, job, true);
      } else if (!explicit && this.next && this.next.entry !== existing) {
        // Coming back to a file supersedes whatever was queued after it, as asking
        // for a new one would.
        this.entries.delete(this.next.entry.key);
        this.next = undefined;
      }
      // Keeps the map in recency order for eviction.
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }

    const entry: LoreBlameEntry = { key, state: "queued", blocks: [] };
    this.entries.set(key, entry);
    if (explicit) {
      this.start(entry, job, true);
    } else if (this.running) {
      if (this.next) {
        this.entries.delete(this.next.entry.key);
      }
      this.next = { entry, job };
    } else {
      this.start(entry, job, false);
    }
    this.evict();
    return entry;
  }

  /** Keeps `entry` from eviction until the returned function is called. */
  retain(entry: LoreBlameEntry): () => void {
    this.retained.set(entry, (this.retained.get(entry) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const count = (this.retained.get(entry) ?? 1) - 1;
      if (count > 0) {
        this.retained.set(entry, count);
      } else {
        this.retained.delete(entry);
      }
      this.evict();
    };
  }

  dispose() {
    this.token.isCancellationRequested = true;
    this.next = undefined;
    this.retryTimers.forEach(clearTimeout);
    this.retryTimers.clear();
    this.listeners.clear();
  }

  private isDueForRetry(entry: LoreBlameEntry) {
    return (
      this.retryDue.has(entry) ||
      this.now() - (entry.finishedAt ?? 0) >= this.retryDelay(entry.key)
    );
  }

  private start(entry: LoreBlameEntry, job: LoreBlameJob, explicit: boolean) {
    if (explicit) {
      this.explicitRunning.add(entry);
    } else {
      this.running = entry;
    }
    entry.state = "running";
    job(entry, () => this.changed(entry), this.token).then(
      () => this.finish(entry, "done"),
      (e) => this.finish(entry, "failed", e)
    );
  }

  private retryDelay(key: string) {
    const failures = this.failures.get(key) ?? 1;
    return Math.min(
      this.retryFailedMs * 2 ** (failures - 1),
      Math.max(this.retryFailedMs, MAX_RETRY_FAILED_MS)
    );
  }

  private finish(
    entry: LoreBlameEntry,
    state: LoreBlameEntryState,
    error?: unknown
  ) {
    entry.state = state;
    entry.finishedAt = this.now();
    entry.error = error;
    // Not the file's fault: its content changed under the audit, and the next request
    // audits it afresh rather than waiting out a backoff. Its blocks may describe the
    // other content, so nothing must show them. A file that was other content from the
    // start fails as usual: the next request would find it so again.
    const changedUnderAudit =
      error instanceof FileChangedDuringAuditError && error.duringWalk;
    if (changedUnderAudit) {
      entry.blocks = [];
    }
    if (state === "failed" && !changedUnderAudit) {
      this.failures.set(entry.key, (this.failures.get(entry.key) ?? 0) + 1);
    } else {
      this.failures.delete(entry.key);
    }
    const wasPassive = this.running === entry;
    this.explicitRunning.delete(entry);
    if (wasPassive) {
      this.running = undefined;
    }
    this.changed(entry);
    if (changedUnderAudit && this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    } else if (state === "failed" && !this.token.isCancellationRequested) {
      // The retry happens on the next request; this makes one even when nothing else
      // would, such as for a cursor resting on the line.
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.retryDue.add(entry);
        this.changed(entry);
      }, this.retryDelay(entry.key));
      this.retryTimers.add(timer);
    }
    if (wasPassive) {
      const next = this.next;
      this.next = undefined;
      if (next && !this.token.isCancellationRequested) {
        this.start(next.entry, next.job, false);
      }
    }
    this.evict();
  }

  private changed(entry: LoreBlameEntry) {
    if (
      !this.token.isCancellationRequested &&
      this.entries.get(entry.key) === entry
    ) {
      this.listeners.forEach((listener) => {
        try {
          listener(entry.key);
        } catch (e) {
          this.onListenerError(e);
        }
      });
    }
  }

  private evict() {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) {
        return;
      }
      if (
        entry !== this.running &&
        entry !== this.next?.entry &&
        !this.explicitRunning.has(entry) &&
        !this.retained.has(entry)
      ) {
        this.entries.delete(key);
        this.failures.delete(key);
      }
    }
  }
}
