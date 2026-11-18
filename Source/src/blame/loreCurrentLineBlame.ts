// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { createHash } from "crypto";
import * as path from "path";
import * as vscode from "vscode";
import { LoreRepositoryState } from "../loreProvider/loreProvider";
import { isNewPathChangeType } from "../loreProvider/loreLibParsers";
import { extractFirstRow, toRepoRelativeUriPath } from "../util/util";
import { blameBlockAtLine, LoreBlameBlock } from "./loreBlame";
import { formatDate, outcomeLabel, shortHash } from "./loreBlameFormat";

/** Keeps the ghost text to one short line at the end of the code. */
const SUMMARY_LENGTH = 50;

export type LoreBlameEntryState = "queued" | "running" | "done" | "failed";

/** The blame of one file as saved, filled in while the audit runs. */
export interface LoreBlameEntry {
  readonly key: string;
  state: LoreBlameEntryState;
  /** Line order, as `resolveFileBlame` keeps them. */
  blocks: readonly LoreBlameBlock[];
  finishedAt?: number;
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

const DEFAULT_MAX_ENTRIES = 16;
/** A file with no blame stays without it until the key changes, or this long. */
const DEFAULT_RETRY_FAILED_MS = 60_000;
/**
 * A file that keeps failing waits twice as long each time, up to this: each retry may
 * be a whole-history walk holding the only audit slot.
 */
const MAX_RETRY_FAILED_MS = 30 * 60_000;

/**
 * Blame per file and revision, for the current-line ghost text.
 *
 * A Lore audit walks the file's whole history and cannot be cancelled, so at most one
 * runs at a time, and of the files asked for meanwhile only the latest waits: flicking
 * through editors must not leave a walk behind for each of them.
 */
export class LoreBlameStore {
  private entries = new Map<string, LoreBlameEntry>();
  private running?: LoreBlameEntry;
  private next?: { entry: LoreBlameEntry; job: LoreBlameJob };
  private readonly token = { isCancellationRequested: false };
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Consecutive failures per key, for the retry backoff; cleared by a success. */
  private failures = new Map<string, number>();
  /** Failed entries whose retry timer has fired; a timer may fire a little early. */
  private dueForRetry = new WeakSet<LoreBlameEntry>();

  constructor(
    private readonly onChange: (key: string) => void,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly retryFailedMs = DEFAULT_RETRY_FAILED_MS,
    private readonly now: () => number = Date.now
  ) {}

  get(key: string): LoreBlameEntry | undefined {
    return this.entries.get(key);
  }

  /** The entry for `key`, starting or queueing `job` for it when there is none yet. */
  request(key: string, job: LoreBlameJob): LoreBlameEntry {
    const existing = this.entries.get(key);
    if (
      existing?.state === "failed" &&
      (this.dueForRetry.has(existing) ||
        this.now() - (existing.finishedAt ?? 0) >= this.retryDelay(key))
    ) {
      this.entries.delete(key);
    } else if (existing) {
      // Coming back to a file supersedes whatever was queued after it, as asking for a
      // new one would.
      if (this.next && this.next.entry !== existing) {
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
    if (this.running) {
      if (this.next) {
        this.entries.delete(this.next.entry.key);
      }
      this.next = { entry, job };
    } else {
      this.start(entry, job);
    }
    this.evict();
    return entry;
  }

  dispose() {
    this.token.isCancellationRequested = true;
    this.next = undefined;
    this.retryTimers.forEach(clearTimeout);
    this.retryTimers.clear();
  }

  private start(entry: LoreBlameEntry, job: LoreBlameJob) {
    this.running = entry;
    entry.state = "running";
    job(entry, () => this.changed(entry), this.token).then(
      () => this.finish(entry, "done"),
      () => this.finish(entry, "failed")
    );
  }

  private retryDelay(key: string) {
    const failures = this.failures.get(key) ?? 1;
    return Math.min(
      this.retryFailedMs * 2 ** (failures - 1),
      Math.max(this.retryFailedMs, MAX_RETRY_FAILED_MS)
    );
  }

  private finish(entry: LoreBlameEntry, state: LoreBlameEntryState) {
    entry.state = state;
    entry.finishedAt = this.now();
    if (state === "failed") {
      this.failures.set(entry.key, (this.failures.get(entry.key) ?? 0) + 1);
    } else {
      this.failures.delete(entry.key);
    }
    this.running = undefined;
    this.changed(entry);
    if (state === "failed" && !this.token.isCancellationRequested) {
      // The retry happens on the next request; this makes one even when nothing else
      // would, such as for a cursor resting on the line.
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.dueForRetry.add(entry);
        this.changed(entry);
      }, this.retryDelay(entry.key));
      this.retryTimers.add(timer);
    }
    const next = this.next;
    this.next = undefined;
    if (next && !this.token.isCancellationRequested) {
      this.start(next.entry, next.job);
    }
    this.evict();
  }

  private changed(entry: LoreBlameEntry) {
    if (
      !this.token.isCancellationRequested &&
      this.entries.get(entry.key) === entry
    ) {
      this.onChange(entry.key);
    }
  }

  private evict() {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) {
        return;
      }
      if (entry !== this.running && entry !== this.next?.entry) {
        this.entries.delete(key);
        this.failures.delete(key);
      }
    }
  }
}

/**
 * Whether `absolutePath` is under `repoRootPath`. `paths` is the platform's path module,
 * a parameter so both platforms' rules can be tested: on Windows a file on another drive
 * has no relative path, and `path.relative` answers an absolute one instead.
 */
export const isInsideRepository = (
  repoRootPath: string,
  absolutePath: string,
  paths: Pick<typeof path, "relative" | "isAbsolute" | "sep"> = path
) => {
  const relative = paths.relative(repoRootPath, absolutePath);
  return (
    relative !== "" &&
    !paths.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${paths.sep}`)
  );
};

/** Repo-relative paths without history, per status object; status is replaced, never changed. */
const newPathsCache = new WeakMap<LoreRepositoryState, Set<string>>();

/**
 * Whether `absolutePath` can have blame, given its local changes: the revision does
 * not hold an untracked file, nor the destination of a file added, moved or copied
 * locally, so their audits would fail. The changes are taken as Lore reports them; on a
 * personal branch the status recasts them against the branch point, where files the
 * branch added and committed look new too.
 *
 * Compares repo-relative paths: absolute ones can differ in the case of a Windows drive
 * letter.
 */
export const mayHaveBlame = (
  status: LoreRepositoryState,
  repoRootPath: string,
  absolutePath: string
) => {
  let newPaths = newPathsCache.get(status);
  if (!newPaths) {
    const changes = [
      ...(status.syncedUntrackedChanges ?? status.untrackedChanges),
      ...(status.syncedUnstagedChanges ?? status.unstagedChanges).filter(
        (change) => isNewPathChangeType(change.type)
      ),
      ...status.stagedChanges.filter((change) =>
        isNewPathChangeType(change.type)
      ),
    ];
    newPaths = new Set(
      changes.map((change) => change.path.replace(/\\/g, "/"))
    );
    newPathsCache.set(status, newPaths);
  }
  return !newPaths.has(toRepoRelativeUriPath(repoRootPath, absolutePath));
};

/** The revision a disk audit reads, which on a personal branch is not the branch point. */
export const syncedRevisionOf = (status: LoreRepositoryState) =>
  (status.syncedRevision ?? status.localRevision).hash;

export const contentHash = (text: string) =>
  createHash("sha1").update(text).digest("hex");

/**
 * Identifies the blame of a saved file. A disk audit reads the file at the synced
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

/** The block of the editor's 0-based `line`; Lore numbers lines from 1. */
export const blameForLine = (
  blocks: readonly LoreBlameBlock[],
  line: number
): LoreBlameBlock | undefined => blameBlockAtLine(blocks, line + 1);

/** What follows the cursor's line, or undefined to show nothing yet. */
export const ghostTextLabel = (block: LoreBlameBlock): string | undefined => {
  const details = block.details;
  if (details && (details.date || details.author || details.message)) {
    const summary = extractFirstRow(details.message ?? "");
    return [
      [details.author, formatDate(details.date)].filter(Boolean).join(", "),
      summary.length > SUMMARY_LENGTH
        ? summary.substring(0, SUMMARY_LENGTH - 1) + "…"
        : summary,
    ]
      .filter(Boolean)
      .join(" • ");
  }
  if (details) {
    // The lookup failed and left only the hash.
    return shortHash(details.hash);
  }
  if (block.revision && block.linked) {
    return vscode.l10n.t("{0} (linked repository)", shortHash(block.revision));
  }
  if (block.revision) {
    // Details arrive shortly after the block; a hash flashing first would flicker.
    return undefined;
  }
  return outcomeLabel(block.outcome);
};
