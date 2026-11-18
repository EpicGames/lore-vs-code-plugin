// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import type { LogOutputChannel } from "vscode";
import {
  LoreFileAuditRange,
  LoreProvider,
  LoreReloggedInError,
  LoreRevisionDetails,
} from "../loreProvider/loreProvider";
import { errorMessage } from "../util/util";

export interface LoreBlameRevision {
  hash: string;
  revisionNumber?: number;
  /** Display name, or the user id when the auth service cannot resolve it. */
  author?: string;
  date?: Date;
  message?: string;
  /**
   * Set when the lookup failed, leaving only the hash, or the author name did not
   * resolve. Asking again, with {@link LoreBlameResolver.refreshIncompleteDetails},
   * may fill it in.
   */
  incomplete?: boolean;
}

export interface LoreBlameBlock extends LoreFileAuditRange {
  /**
   * Arrives after the block itself, once the revision has been looked up. Stays unset
   * for a block that did not resolve to a revision, and for a linked one.
   */
  details?: LoreBlameRevision;
  /**
   * The range came from a linked repository. Its revision is not looked up: the
   * lookup runs in the current repository, which does not hold it.
   */
  linked?: boolean;
}

export interface LoreBlameCancellation {
  readonly isCancellationRequested: boolean;
}

export interface ResolveFileBlameOptions {
  /**
   * Called synchronously whenever a block arrives or its details do, with every block
   * known so far in line order. The array and its blocks are updated in place after
   * the call returns. Ranges arrive in bursts, so a listener doing expensive work
   * should coalesce the calls.
   */
  onUpdate?: (blocks: readonly LoreBlameBlock[]) => void;
  /** Stops further updates. The native walk cannot be stopped and runs to its end. */
  token?: LoreBlameCancellation;
  /** As `LoreFileAuditOptions.relogin`. */
  relogin?: boolean;
  /**
   * Called once the walk has ended, before the revision details are in, which can
   * take as long again. Rejecting fails the call.
   */
  afterWalk?: () => Promise<void>;
}

/** One native call per revision; a file touched by hundreds would otherwise start them all at once. */
const MAX_CONCURRENT_REVISION_LOOKUPS = 8;
/** Revisions are immutable, so the cache only needs a size bound. */
const MAX_CACHED_REVISIONS = 2048;

/**
 * Resolves per-line blame for a file: the attribution ranges from `fileAudit`, joined
 * with each revision's author, date and message. Holds caches that outlive a single
 * call, so keep one instance per repository.
 */
export class LoreBlameResolver {
  /**
   * Holds the author id rather than the name, so a name that did not resolve is asked
   * for again the next time the revision is built. Undefined for a failed lookup,
   * which is evicted.
   */
  private detailsCache = new Map<
    string,
    Promise<LoreRevisionDetails | undefined>
  >();
  private userNameCache = new Map<string, Promise<string | undefined>>();
  private lookupsInFlight = 0;
  private lookupQueue: (() => void)[] = [];

  constructor(
    private readonly provider: LoreProvider,
    private readonly logger: LogOutputChannel,
    /**
     * Overridable so eviction can be tested without thousands of lookups, which time
     * out on slow CI runners. Production always uses the default.
     */
    private readonly maxCachedRevisions: number = MAX_CACHED_REVISIONS
  ) {}

  /**
   * Resolves once every block and the details of every revision are in. Rejects when
   * the audit fails; the blocks already passed to `onUpdate` stand.
   *
   * When the audit fails on a login error and the relogin succeeds, the blocks so far
   * are dropped, `onUpdate` gets an empty list, and the audit runs once more.
   */
  async resolveFileBlame(
    absolutePath: string,
    revision: string,
    options: ResolveFileBlameOptions = {}
  ): Promise<LoreBlameBlock[]> {
    const { onUpdate, token, relogin, afterWalk } = options;
    const cancelled = () => !!token?.isCancellationRequested;
    // Lookups of an abandoned attempt still settle; this keeps them out of the next.
    let abandoned = false;
    try {
      return await this.resolveOnce(
        absolutePath,
        revision,
        onUpdate,
        () => abandoned || cancelled(),
        relogin,
        afterWalk
      );
    } catch (e) {
      if (!(e instanceof LoreReloggedInError) || cancelled()) {
        throw e;
      }
      abandoned = true;
      this.logger.debug("fileAudit relogged in, starting over");
      onUpdate?.([]);
      return this.resolveOnce(
        absolutePath,
        revision,
        onUpdate,
        cancelled,
        relogin,
        afterWalk
      );
    }
  }

  private async resolveOnce(
    absolutePath: string,
    revision: string,
    onUpdate: ResolveFileBlameOptions["onUpdate"],
    stopped: () => boolean,
    relogin: boolean | undefined,
    afterWalk: ResolveFileBlameOptions["afterWalk"]
  ): Promise<LoreBlameBlock[]> {
    const repositoryId = this.provider.status().repositoryId;
    const blocks: LoreBlameBlock[] = [];
    const notify = () => {
      if (!stopped()) {
        onUpdate?.(blocks);
      }
    };
    const lookups = new DetailLookups(this, stopped);
    await this.provider.fileAudit(
      absolutePath,
      revision,
      (range) => {
        if (stopped()) {
          return;
        }
        const block: LoreBlameBlock = { ...range };
        if (block.revision && block.repository !== repositoryId) {
          block.linked = true;
        }
        blocks.splice(insertionIndex(blocks, block.lineFirst), 0, block);
        notify();
        if (block.revision && !block.linked) {
          lookups.fill(block, notify);
        }
      },
      { stillWanted: () => !stopped(), relogin }
    );
    await afterWalk?.();
    await lookups.settled();
    return blocks;
  }

  /**
   * Looks up again the details of blocks whose earlier lookup left them incomplete,
   * updating them in place. Cheap next to a new audit, which walks the whole history.
   */
  async refreshIncompleteDetails(
    blocks: readonly LoreBlameBlock[],
    onUpdate?: () => void
  ): Promise<void> {
    const lookups = new DetailLookups(this);
    for (const block of blocks) {
      if (block.details?.incomplete) {
        lookups.fill(block, () => onUpdate?.());
      }
    }
    await lookups.settled();
  }

  /** Never rejects: a failed lookup yields just the hash and is retried next time. */
  async revision(hash: string): Promise<LoreBlameRevision> {
    const details = await this.details(hash);
    if (!details) {
      return { hash, incomplete: true };
    }
    const name = details.authorId
      ? await this.userName(details.authorId)
      : undefined;
    return {
      hash,
      revisionNumber: details.revisionNumber,
      author: name ?? details.authorId,
      date: details.date,
      message: details.message,
      incomplete: details.authorId !== undefined && name === undefined,
    };
  }

  private details(hash: string): Promise<LoreRevisionDetails | undefined> {
    const cached = this.detailsCache.get(hash);
    if (cached) {
      return cached;
    }
    const lookup = this.limited(() =>
      this.provider.revisionDetails(hash)
    ).catch((e) => {
      this.logger.debug(`revisionDetails ${hash} failed: ${errorMessage(e)}`);
      // The size bound may have evicted this entry and a newer lookup taken its place.
      if (this.detailsCache.get(hash) === lookup) {
        this.detailsCache.delete(hash);
      }
      return undefined;
    });
    this.detailsCache.set(hash, lookup);
    if (this.detailsCache.size > this.maxCachedRevisions) {
      const oldest = this.detailsCache.keys().next().value;
      if (oldest !== undefined) {
        this.detailsCache.delete(oldest);
      }
    }
    return lookup;
  }

  private userName(userId: string): Promise<string | undefined> {
    const cached = this.userNameCache.get(userId);
    if (cached) {
      return cached;
    }
    // The provider resolves to an empty map on failure, but `revision()` promises never
    // to reject, so a provider that rejects is treated the same way.
    const lookup = this.provider
      .userDisplayNames([userId])
      .catch((e): Map<string, string> => {
        this.logger.debug(`userDisplayNames failed: ${errorMessage(e)}`);
        return new Map();
      })
      .then((names) => {
        const name = names.get(userId);
        if (!name) {
          // Unresolved, possibly because the auth service was unreachable: share the
          // answer with lookups already waiting, but ask again next time.
          this.userNameCache.delete(userId);
        }
        return name;
      });
    this.userNameCache.set(userId, lookup);
    return lookup;
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.lookupsInFlight >= MAX_CONCURRENT_REVISION_LOOKUPS) {
      // The finishing lookup hands its slot over rather than freeing it, so a new
      // caller cannot take it between the release and this waiter resuming.
      await new Promise<void>((resolve) => this.lookupQueue.push(resolve));
    } else {
      this.lookupsInFlight++;
    }
    try {
      return await fn();
    } finally {
      const next = this.lookupQueue.shift();
      if (next) {
        next();
      } else {
        this.lookupsInFlight--;
      }
    }
  }
}

/**
 * The detail lookups of one call. A failed lookup leaves the shared cache so a later
 * call retries it, but within one call every block of that revision shares the one
 * attempt.
 */
class DetailLookups {
  private byHash = new Map<string, Promise<LoreBlameRevision>>();
  private pending: Promise<void>[] = [];

  /**
   * Once `stopped`, settling lookups leave their blocks alone: no redraw follows them,
   * so the annotation would disagree with the hover, which reads the block directly.
   */
  constructor(
    private readonly resolver: LoreBlameResolver,
    private readonly stopped: () => boolean = () => false
  ) {}

  fill(block: LoreBlameBlock, onFilled: () => void) {
    const hash = block.revision!;
    let lookup = this.byHash.get(hash);
    if (!lookup) {
      lookup = this.resolver.revision(hash);
      this.byHash.set(hash, lookup);
    }
    this.pending.push(
      lookup.then((details) => {
        if (!this.stopped()) {
          block.details = details;
          onFilled();
        }
      })
    );
  }

  async settled() {
    await Promise.all(this.pending);
  }
}

const insertionIndex = (blocks: readonly LoreBlameBlock[], line: number) => {
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (blocks[mid].lineFirst < line) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
};

/** VS Code counts the empty line after a final newline; Lore does not. */
export const auditedLineCount = (document: {
  lineCount: number;
  lineAt(line: number): { text: string };
}) =>
  document.lineCount > 1 && document.lineAt(document.lineCount - 1).text === ""
    ? document.lineCount - 1
    : document.lineCount;

/** `blocks` in line order, as `resolveFileBlame` keeps them; `line` is 1-based. */
export const blameBlockAtLine = (
  blocks: readonly LoreBlameBlock[],
  line: number
): LoreBlameBlock | undefined => {
  const index = insertionIndex(blocks, line + 1) - 1;
  const block = blocks[index];
  return block && block.lineLast >= line ? block : undefined;
};
