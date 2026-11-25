// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import { LogOutputChannel, Uri, l10n, window } from "vscode";
import {
  toBranchCategory,
  ExecLoreOptions,
  HistoryArgs,
  LORE_FEATURE_FLAGS,
  LoreBranch,
  LoreBranchDiff,
  LoreChange,
  LoreChangeType,
  LoreFileAuditOptions,
  LoreFileAuditRange,
  LoreReloggedInError,
  LoreRepositoryState,
  LoreRevision,
  LoreRevisionAsset,
  LoreRevisionDetails,
  LoreRevisionObject,
} from "./loreProvider";
import {
  trustedChanges,
  enableFeatureFlags,
  errorMessage,
  isInMetadataDirectory,
  isInsideRepository,
} from "../util/util";
import { MAX_LOGIN_FAILURE_COUNT, LoreProviderBase } from "./loreProviderBase";
import {
  combineHistory,
  isNewPathChangeType,
  mergePersonalBranchDiffWithLoreStatus,
  parseBranchDiff,
  parseBranchList,
  parseFileAuditRange,
  parseLoreFileHistory,
  parseLoreHistory,
  parseLoreStatus,
  parsePersonalBranchDiff,
  parseRevisionDetails,
  parseRevisionDiff,
  refreshHistory,
} from "./loreLibParsers";
import {
  filterEvents,
  logLoreLibEvent,
  LoreFilteredResults,
} from "../util/loreAsyncIterator";
import { isExtensionDisposing } from "../util/extensionGlobalState";
import { getResourceDiagnostics } from "../util/resourceDiagnostics";
import {
  getLoreTuning,
  getNativeLogFilePrefix,
  nativeGlobalArgs,
} from "../util/loreLibConfig";
import { resolveLoreDirName } from "../util/loreDir";
import { rmdirSync, unlink } from "../util/fsPromise";
import {
  lstatSync,
  realpathSync,
  renameSync,
  rmdirSync as rmdirLinkSync,
  unlinkSync,
} from "fs";
import { toRepoRelativeUriPath } from "../util/util";
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import {
  LoreBranchInfoEventData,
  LoreErrorEventData,
  LoreEvent,
} from "@lore-vcs/sdk/types/events";
import { LoreRevisionHistoryArgs } from "@lore-vcs/sdk/types/args";
import { LoreLogConfig } from "@lore-vcs/sdk/types";

const DOT_LOREIGNORE = ".loreignore";
// Legacy name, read by Lore when .loreignore is absent.
const DOT_URCIGNORE = ".urcignore";
const VIEW_FILE = "view";

// Lore's walks skip a directory with one of these names at any depth before applying
// its filters, so no FILTER_EXCLUDE event names them (`is_reserved_node_name`).
const RESERVED_NAMES = new Set([".lore", ".urc"]);

// Lore matches its ignore and view rules case-insensitively.
const filterPathKey = (relativePath: string): string =>
  relativePath.toLowerCase();

const MARK_HISTORY_STALE_DELAY = 60000;

/**
 * Backstop max age for the cached personal-branch diff.
 *
 * The cache key (local revision / staged revision / branch) catches every local
 * mutation, and pull() and window-focus invalidate explicitly, so this only bounds
 * staleness from a parent-branch advance that happens out of band in the same window —
 * most plausibly a `lore sync` run in an integrated terminal, which fires no focus
 * event. Replaying real session logs, TTL expiry accounts for about half of all cache
 * misses, so this value is the main lever on hit rate; change it from measurement.
 *
 * Configurable through `lore-vs-code.branchDiffCacheMaxAge` for exactly that reason — see
 * {@link ../util/loreLibConfig}. Read per use, so a change applies without a reload.
 */

/**
 * Minimum gap between clean notification re-subscribes, so a server that returns the
 * stream immediately cannot make monitorRemoteChanges tight-loop.
 */
export const RESUBSCRIBE_MIN_DELAY_MS = 1000;

/**
 * Delay before the next notification subscribe attempt. Consecutive errors back off
 * exponentially; a clean return waits the flat minimum.
 */
export const resubscribeDelayMs = (errorBackoutCount: number): number =>
  errorBackoutCount > 0
    ? 1000 * Math.pow(2, errorBackoutCount)
    : RESUBSCRIBE_MIN_DELAY_MS;

export const ERR_NOT_AUTHORIZED = 7;
export const ERR_NOT_AUTHENTICATED = 12;

/**
 * `maxRevisions` that walks the file's whole history. Lore's default stops after 100
 * revisions of the file, which leaves the oldest lines of an often edited file without
 * an author; an audit is started on purpose and streams its results, so it can run
 * longer.
 */
export const AUDIT_WHOLE_HISTORY = 0xffffffff;

// Lore library log config needs to be done globally only once per session:
let logConfigDone = false;

class LoreAuthError extends Error {}

const mergeBranchListOptions = (
  a: ExecLoreOptions | undefined,
  b: ExecLoreOptions | undefined
): ExecLoreOptions => ({
  ...a,
  ...b,
  preferOffline: (a?.preferOffline ?? false) && (b?.preferOffline ?? false),
});

export class LoreLibProvider extends LoreProviderBase {
  private callsInFlight = 0;
  private backgroundCalls = new Set<Promise<void>>();
  private currentBranch: LoreBranchInfoEventData | null;
  private latestRevisionHistoryBranch: string | null;
  private markHistoryStaleTimeout: ReturnType<typeof setTimeout> | null;
  private remoteChangeMonitoringPromise: Promise<void> | null = null;
  protected dotLorePath: Uri;
  /**
   * Minimum time between the end of a branch-list fetch and a refetch triggered by a
   * push to an unknown branch. Automation can create branches faster than a full list
   * completes, and every list holds the shared store's lock for its whole duration.
   */
  protected branchListPushCooldownMs = 60_000;
  private lastBranchListEnd = 0;
  private includeRemoteBranches = false;
  private branchListStarted = false;
  private pushRefetchTimer?: ReturnType<typeof setTimeout>;
  private pushRefetchPending = false;
  private branchListRunning?: Promise<LoreBranch[]>;
  private branchListQueued?: {
    options?: ExecLoreOptions;
    promise: Promise<LoreBranch[]>;
  };
  /**
   * Repo-relative paths Lore reported in FILTER_EXCLUDE events, as `filterPathKey`s.
   * Lore names the topmost excluded path where a walk stops, so a path is ignored if it
   * or an ancestor is in here.
   */
  private ignoredPaths = new Set<string>();
  private filterFilePaths: Set<string>;
  private statusPollTimer: ReturnType<typeof setInterval> | undefined;
  private lastPolledRevision: string | undefined;
  private lastPolledStagedRevision: string | undefined;
  private lastPolledBranch: string | undefined;
  private lastPolledBranchId: string | undefined;
  private onStatusPollChangedCallback: (() => void) | undefined;

  // Cached personal-branch diff, keyed on the local inputs that fully determine it.
  // With local:true the diff is a pure function of these three values.
  private cachedBranchDiff: {
    added: LoreChange[];
    modified: LoreChange[];
    deleted: LoreChange[];
  } | null = null;
  private cachedBranchDiffRevision: string | null = null;
  private cachedBranchDiffStagedRevision: string | null = null;
  private cachedBranchDiffBranchId: string | null = null;
  private cachedBranchDiffTimestamp = 0;
  /**
   * The status Lore reported for the working tree, before a personal branch's diff is
   * merged into it. Only this tells a local change from one committed on the branch.
   */
  private latestLocalState: LoreRepositoryState | null = null;

  constructor(
    repoRootPath: string,
    workspaceRelativePath: string,
    logger: LogOutputChannel,
    _developerOptions: object
  ) {
    super(repoRootPath, workspaceRelativePath, logger);
    this.currentBranch = null;
    this.latestRevisionHistoryBranch = null;
    this.markHistoryStaleTimeout = null;
    const loreDirName = resolveLoreDirName(this.repoRootPath);
    this.dotLorePath = Uri.file(path.join(this.repoRootPath, loreDirName));
    this.filterFilePaths = new Set([
      DOT_LOREIGNORE,
      DOT_URCIGNORE,
      `${loreDirName}/${VIEW_FILE}`,
    ]);
    this.setupLogging();
  }

  setupLogging() {
    if (!logConfigDone) {
      lore.logConfigure({
        file: true,
        fileMaxCount: 7,
        fileRolling: true,
        filePrefix: getNativeLogFilePrefix(),
        // URC_LOG_DIRECTORY is the legacy name and is the one the pre-split extension
        // read. Accepting both keeps this log in the same directory as the resource
        // diagnostics mirror, which resolves the same pair — otherwise a host that sets
        // only the legacy variable puts the two logs in different places.
        filePath:
          process.env["LORE_LOG_DIRECTORY"] ||
          process.env["URC_LOG_DIRECTORY"] ||
          undefined,
        level: LoreLogLevel.INFO,
      } as LoreLogConfig);
      logConfigDone = true;
    }
  }

  startLoreCall() {
    if (this.callsInFlight === 0) {
      this.emitOnBusyStatusChanged(true);
    }
    this.callsInFlight++;
  }

  endLoreCall() {
    this.callsInFlight--;
    if (this.callsInFlight === 0) {
      this.emitOnBusyStatusChanged(false);
    }
  }

  /**
   * @param opName label for resource diagnostics, aggregated per operation. First
   *   parameter deliberately: it keeps every call site's label adjacent to the call and
   *   makes an unlabelled call a compile error rather than a silent gap in attribution.
   */
  /**
   * `markBusy: false` is for read-only calls: a busy provider disables the write
   * commands and holds back status refreshes for as long as the call runs.
   * `handleLoginErrors: false` throws a login error instead of waiting on the relogin
   * prompt, for a call that has a fallback and must not wait on the user.
   */
  async callLoreLib(
    opName: string,
    callFn: () => AsyncIterable<LoreEvent>,
    eventTypeFilter: LoreEvent["tag"][],
    options: ExecLoreOptions = {},
    {
      markBusy = true,
      handleLoginErrors = true,
    }: { markBusy?: boolean; handleLoginErrors?: boolean } = {}
  ): Promise<LoreFilteredResults> {
    const { retryWithBackoff } = options;
    const retryOptions = { ...options };
    if (this.loginFailures > MAX_LOGIN_FAILURE_COUNT) {
      throw new LoreAuthError(
        "Login failed too many times, Lore calls disabled."
      );
    }
    if (this.isDisposing || isExtensionDisposing()) {
      throw new Error("Shutting down, not executing new commands");
    }
    let retry: boolean;
    // Teardown waits for a busy provider, so a call that does not mark it busy is
    // tracked with the background calls instead: `lore.shutdown()` must not run under it.
    let tracked: Promise<void> | undefined;
    try {
      if (markBusy) {
        this.startLoreCall();
      }
      // Measured around filterEvents rather than callFn(): the SDK call is lazy, so
      // the allocation happens while the iterator is drained, not when it is created.
      const call = getResourceDiagnostics().measure(
        opName,
        () => filterEvents(callFn(), eventTypeFilter, this.logger),
        (r: LoreFilteredResults) => r.events.length
      );
      if (!markBusy) {
        tracked = call.then(
          () => undefined,
          () => undefined
        );
        this.backgroundCalls.add(tracked);
      }
      return await call;
    } catch (e) {
      if (handleLoginErrors && this.isLoginError(e)) {
        retry = await this.handleLoginError(e);
      } else if (this.isOfflineError(e)) {
        retry = await this.handleOfflineError(e);
      } else if (retryWithBackoff) {
        await new Promise((resolve) => setTimeout(resolve, retryWithBackoff));
        retry = true;
        retryOptions.retryWithBackoff = retryWithBackoff * 2;
      } else {
        throw e;
      }
    } finally {
      if (markBusy) {
        this.endLoreCall();
      }
      if (tracked) {
        this.backgroundCalls.delete(tracked);
      }
    }
    if (retry) {
      return await this.callLoreLib(
        opName,
        callFn,
        eventTypeFilter,
        retryOptions,
        { markBusy, handleLoginErrors }
      );
    } else {
      throw new Error("Failed to call Lore");
    }
  }

  /**
   * Streams a read-only call without marking the provider busy, so a slow call does not
   * disable the write commands or hold back status refreshes. Teardown still waits for
   * it, because `lore.shutdown()` must not run under an in-flight call.
   *
   * With `handleLoginErrors`, a login error goes through the relogin flow. When the
   * relogin succeeds, the call is retried only if no event has reached `onEvent` yet,
   * so the caller never sees an event twice; otherwise it rejects with
   * {@link LoreReloggedInError} and the caller has to start over. A walk that a login
   * error ends typically still delivers its unreached lines first, so that is the
   * usual case.
   *
   * Without `handleLoginErrors` the error is just thrown: each relogin attempt counts
   * towards {@link MAX_LOGIN_FAILURE_COUNT}, so a burst of parallel lookups failing
   * together would otherwise disable every Lore call in one go.
   *
   * Non-fatal ERROR events are logged rather than passed on.
   */
  private async callLoreLibInBackground(
    opName: string,
    callFn: () => AsyncIterable<LoreEvent>,
    onEvent: (event: LoreEvent) => void,
    {
      handleLoginErrors,
      stillWanted = () => true,
    }: { handleLoginErrors: boolean; stillWanted?: () => boolean }
  ): Promise<void> {
    if (this.loginFailures > MAX_LOGIN_FAILURE_COUNT) {
      throw new LoreAuthError(
        "Login failed too many times, Lore calls disabled."
      );
    }
    if (this.isDisposing || isExtensionDisposing()) {
      throw new Error("Shutting down, not executing new commands");
    }
    const delivered = { any: false };
    const call = getResourceDiagnostics().measure(opName, async () => {
      for await (const event of callFn()) {
        if (event.tag === LoreEventTag.LOG) {
          logLoreLibEvent(event, this.logger);
        } else if (event.tag === LoreEventTag.ERROR) {
          this.logger.debug(`${opName} error event`, event.data);
        } else if (
          event.tag !== LoreEventTag.COMPLETE &&
          event.tag !== LoreEventTag.END
        ) {
          delivered.any = true;
          onEvent(event);
        }
      }
    });
    this.backgroundCalls.add(call);
    try {
      await call;
    } catch (e) {
      if (handleLoginErrors && this.isLoginError(e)) {
        const relogged = await this.handleLoginError(e);
        // The relogin can wait on the user, who may have given up on the call meanwhile.
        if (relogged && !delivered.any && stillWanted()) {
          return this.callLoreLibInBackground(opName, callFn, onEvent, {
            handleLoginErrors,
            stillWanted,
          });
        }
        if (relogged) {
          throw new LoreReloggedInError(errorMessage(e));
        }
      }
      throw e;
    } finally {
      this.backgroundCalls.delete(call);
    }
  }

  /**
   * Global arguments for every native library call.
   *
   * The library's file-concurrency limit is a per-call global argument, so it has to be
   * supplied on all of them — the first call in the process is the one that fixes the
   * value, and which call that is depends on workspace layout.
   *
   * The argument name is camelCase `fileCountLimit`. The snake_case spelling is
   * accepted by the binding and silently ignored, which presents as the cap having no
   * effect at all.
   */
  private globalArgs(
    overrides: Record<string, unknown> = {}
  ): Record<string, unknown> {
    return {
      repositoryPath: this.repoRootPath,
      ...nativeGlobalArgs(),
      ...overrides,
    };
  }

  invalidateBranchDiffCache(): void {
    this.cachedBranchDiff = null;
    this.cachedBranchDiffRevision = null;
    this.cachedBranchDiffStagedRevision = null;
    this.cachedBranchDiffBranchId = null;
    this.cachedBranchDiffTimestamp = 0;
  }

  /**
   * Returns the personal-branch diff, reusing the cached result when the local
   * revision, staged revision and branch are all unchanged and the entry is within the
   * configured branch-diff cache TTL.
   *
   * `local: true` keeps the computation off the network: the parent tip comes from the
   * last synced local data rather than a fresh remote lookup. That is what makes the
   * result cacheable at all, and it also shifts the diff baseline — see the change
   * description.
   */
  private async getOrFetchBranchDiff(
    revision: string,
    stagedRevision: string,
    branchId: string,
    options?: ExecLoreOptions
  ): Promise<{
    added: LoreChange[];
    modified: LoreChange[];
    deleted: LoreChange[];
  }> {
    if (
      this.cachedBranchDiff &&
      this.cachedBranchDiffRevision === revision &&
      this.cachedBranchDiffStagedRevision === stagedRevision &&
      this.cachedBranchDiffBranchId === branchId &&
      Date.now() - this.cachedBranchDiffTimestamp <
        getLoreTuning().branchDiffCacheTtlMs
    ) {
      this.logger.debug("branchDiff cache hit");
      return this.cachedBranchDiff;
    }

    this.logger.debug("In personal branch, fetching branch diff (local)");
    const branchDiffRes = await this.callLoreLib(
      "branchDiff",
      () =>
        lore
          .branchDiff(this.globalArgs({ local: true }), {
            source: this.currentBranch?.name,
            target: this.currentBranch?.parent,
            autoResolve: true,
          })
          .asyncIter(),
      [
        LoreEventTag.BRANCH_DIFF_CHANGE_BEGIN,
        LoreEventTag.BRANCH_DIFF_CHANGE,
        LoreEventTag.BRANCH_DIFF_CONFLICT_BEGIN,
        LoreEventTag.BRANCH_DIFF_CONFLICT,
      ],
      options
    );
    const parsed = parsePersonalBranchDiff(branchDiffRes.eventsByType);
    const result = {
      added: this.trustedChanges(parsed.added),
      modified: this.trustedChanges(parsed.modified),
      deleted: this.trustedChanges(parsed.deleted),
    };
    this.logger.debug(
      "Diff results added, modified, deleted",
      result.added.length,
      result.modified.length,
      result.deleted.length
    );

    this.cachedBranchDiff = result;
    this.cachedBranchDiffRevision = revision;
    this.cachedBranchDiffStagedRevision = stagedRevision;
    this.cachedBranchDiffBranchId = branchId;
    this.cachedBranchDiffTimestamp = Date.now();

    return result;
  }

  clearMarkHistoryStaleTimeout() {
    if (this.markHistoryStaleTimeout) {
      clearTimeout(this.markHistoryStaleTimeout);
      this.markHistoryStaleTimeout = null;
    }
  }

  scheduleMarkHistoryStaleTimeout(
    delay = MARK_HISTORY_STALE_DELAY,
    triggerHistoryRefetch = false
  ) {
    this.clearMarkHistoryStaleTimeout();
    if (!this.isDisposing) {
      this.markHistoryStaleTimeout = setTimeout(() => {
        this.isHistoryStale = true;
        this.markHistoryStaleTimeout = null;
        if (triggerHistoryRefetch) {
          void this.history().catch(() =>
            this.logger.debug("History refetch failed")
          );
        }
      }, delay);
    }
  }

  providerId(): string {
    return "lore";
  }

  async refreshStatus(options?: ExecLoreOptions): Promise<LoreRepositoryState> {
    const scan = options?.scan ?? false;
    this.logger.debug("refreshStatus", scan ? "scan" : "tracked");
    try {
      const preferOffline = options?.preferOffline ?? false;
      const statusEventFilter = [
        LoreEventTag.REPOSITORY_STATUS_REVISION,
        LoreEventTag.REPOSITORY_STATUS_FILE,
        ...(scan ? [LoreEventTag.FILTER_EXCLUDE] : []),
      ];
      const statusArgs = {
        scan,
        checkDirty: !scan,
        staged: true,
        syncPoint: true,
      };
      const opName = scan ? "repositoryStatus:scan" : "repositoryStatus";
      let statusRes: LoreFilteredResults | undefined = undefined;

      if (preferOffline) {
        try {
          this.logger.debug("Performing offline status fetch");
          statusRes = await this.callLoreLib(
            opName,
            () =>
              lore
                .repositoryStatus(
                  this.globalArgs({ offline: true }),
                  statusArgs
                )
                .asyncIter(),
            statusEventFilter,
            { ...options, retryWithBackoff: undefined }
          );
        } catch {
          this.logger.debug("Offline status fetch failed, trying online");
        }
      }

      if (!statusRes) {
        statusRes = await this.callLoreLib(
          opName,
          () =>
            lore.repositoryStatus(this.globalArgs(), statusArgs).asyncIter(),
          statusEventFilter,
          options
        );
      }

      if (scan) {
        // Only a scan walks the whole working tree, so only a scan replaces the set.
        const scanned = new Set(
          this.filterExcludedPaths(statusRes).map(filterPathKey)
        );
        const changed =
          scanned.size !== this.ignoredPaths.size ||
          [...scanned].some((key) => !this.ignoredPaths.has(key));
        this.ignoredPaths = scanned;
        if (changed) {
          this.emitOnIgnoredPathsChanged();
        }
      }

      const prevState = this.latestState;
      const parsedState = parseLoreStatus(statusRes.eventsByType);
      const newState = {
        ...parsedState,
        stagedChanges: this.trustedChanges(parsedState.stagedChanges),
        unstagedChanges: this.trustedChanges(parsedState.unstagedChanges),
        untrackedChanges: this.trustedChanges(parsedState.untrackedChanges),
      };

      if (newState.branch !== this.currentBranch?.name) {
        const branchDescribeRes = await this.callLoreLib(
          "branchInfo",
          () =>
            lore.branchInfo(this.globalArgs({ offline: true }), {}).asyncIter(),
          [LoreEventTag.BRANCH_INFO],
          options
        );
        const branchDescription =
          branchDescribeRes.eventsByType[LoreEventTag.BRANCH_INFO]?.[0];
        if (branchDescription) {
          this.currentBranch = branchDescription.data;
          // The branch changed, so any cached diff belongs to the previous branch.
          this.invalidateBranchDiffCache();
        } else {
          throw new Error("Could not determine branch metadata");
        }
      }
      newState.branchCategory = toBranchCategory(this.currentBranch.category);

      this.patchCachedBranchLatest(
        this.currentBranch.id,
        newState.localRevision.hash
      );

      this.latestLocalState = newState;
      if (newState.branchCategory === "personal") {
        const { added, modified, deleted } = await this.getOrFetchBranchDiff(
          newState.localRevision.hash,
          newState.stagedRevision?.hash ?? "",
          this.currentBranch.id,
          options
        );
        this.latestState = mergePersonalBranchDiffWithLoreStatus(
          newState,
          added,
          modified,
          deleted,
          this.currentBranch
        );
      } else {
        this.latestState = newState;
      }

      if (
        prevState?.localRevision.hash !== this.latestState.localRevision.hash ||
        prevState?.branch !== this.latestState.branch
      ) {
        this.clearMarkHistoryStaleTimeout();
        this.isHistoryStale = true;
      } else if (
        !this.isHistoryStale &&
        this.latestHistoryBranchTip !== undefined
      ) {
        // A branch reset after syncing back to its target leaves the local
        // revision unchanged; only the tip shows that the history was rewritten.
        const tip = await this.fetchBranchTip(this.historyBranch());
        if (tip !== undefined && tip !== this.latestHistoryBranchTip) {
          this.clearMarkHistoryStaleTimeout();
          this.isHistoryStale = true;
        }
      }

      this.logger.debug("refreshStatus end", this.latestState);

      this.emitOnLoreStatusChanged(prevState);
    } catch (e) {
      this.logger.error("refreshStatus error: " + errorMessage(e));
      if (!this.latestState) {
        throw new Error(
          "Failed to fetch status, and no previous status available",
          { cause: e }
        );
      }
      // A plain refresh may fall back to the last known state: the view stays as it
      // was, and the next refresh will try again. A scan is requested for its side
      // effect on the tracked state, and nothing else will repeat it, so the caller
      // must learn that it did not happen.
      if (scan) {
        throw new Error("Working-tree scan failed", { cause: e });
      }
    }
    return this.latestState;
  }

  async markFilesDirty(
    paths: string[],
    options?: ExecLoreOptions
  ): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    this.logger.debug("markFilesDirty", paths.length);
    const dirtyRes = await this.callLoreLib(
      "fileDirty",
      () =>
        lore
          .fileDirty(this.globalArgs({ offline: true }), { paths })
          .asyncIter(),
      [LoreEventTag.FILTER_EXCLUDE],
      options
    );
    const added = this.filterExcludedPaths(dirtyRes).filter(
      (excluded) => !this.ignoredPaths.has(filterPathKey(excluded))
    );
    if (added.length > 0) {
      added.forEach((excluded) =>
        this.ignoredPaths.add(filterPathKey(excluded))
      );
      this.emitOnIgnoredPathsChanged(
        added.map((excluded) =>
          Uri.file(path.join(this.repoRootPath, excluded))
        )
      );
    }
  }

  private filterExcludedPaths(res: LoreFilteredResults): string[] {
    return (res.eventsByType[LoreEventTag.FILTER_EXCLUDE] ?? []).map(
      (event) => event.data.path
    );
  }

  async stage(paths: string[], options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("stage");
    if (paths.length === 0) {
      return false;
    }
    try {
      const stageRes = await this.callLoreLib(
        "fileStage",
        () => lore.fileStage(this.globalArgs(), { paths }).asyncIter(),
        [LoreEventTag.FILE_STAGE_FILE, LoreEventTag.FILE_STAGE_END],
        options
      );
      this.logger.debug("stage end", stageRes);
    } catch (e) {
      this.logger.error("stage error: " + errorMessage(e));
      window.showErrorMessage("Stage failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  async unstage(paths: string[], options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("unstage");
    if (paths.length === 0) {
      return false;
    }
    try {
      const unstageRes = await this.callLoreLib(
        "fileUnstage",
        () => lore.fileUnstage(this.globalArgs(), { paths }).asyncIter(),
        [LoreEventTag.FILE_UNSTAGE_FILE, LoreEventTag.FILE_UNSTAGE_END],
        options
      );
      this.logger.debug("unstage end", unstageRes);
    } catch (e) {
      this.logger.error("unstage error: " + errorMessage(e));
      window.showErrorMessage("Unstage failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  async commitInternal(
    message?: string,
    options?: ExecLoreOptions
  ): Promise<void> {
    this.logger.debug("commitInternal");
    const commitRes = await this.callLoreLib(
      "revisionCommit",
      () =>
        lore
          .revisionCommit(this.globalArgs(), { message: message || "-" })
          .asyncIter(),
      [LoreEventTag.REVISION_COMMIT_REVISION, LoreEventTag.REVISION_COMMIT_END],
      options
    );
    this.logger.debug("commitInternal end", commitRes);
  }

  async commit(message?: string, options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("commit");
    try {
      await this.commitInternal(message, options);
      this.clearMarkHistoryStaleTimeout();
      this.isHistoryStale = true;
      this.logger.debug("commit end");
    } catch (e) {
      this.logger.error("commit error: " + errorMessage(e));
      window.showErrorMessage("Commit failed: " + errorMessage(e));
      throw e;
    }
    return true;
  }

  async push(options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("push");
    try {
      const pushRes = await this.callLoreLib(
        "branchPush",
        () => lore.branchPush(this.globalArgs(), {}).asyncIter(),
        [
          LoreEventTag.BRANCH_PUSH,
          LoreEventTag.BRANCH_PUSH_BRANCH_CREATE_BEGIN,
          LoreEventTag.BRANCH_PUSH_BRANCH_CREATE_END,
          LoreEventTag.BRANCH_PUSH_REVISION_PUSH_BEGIN,
          LoreEventTag.BRANCH_PUSH_REVISION_PUSH_END,
        ],
        options
      );
      this.logger.debug("push end", pushRes);
    } catch (e) {
      this.logger.error("push error: " + errorMessage(e));
      window.showErrorMessage("Push failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  async pull(options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("sync");
    try {
      const syncRes = await this.callLoreLib(
        "revisionSync",
        () => lore.revisionSync(this.globalArgs(), {}).asyncIter(),
        [
          LoreEventTag.REVISION_SYNC_PROGRESS,
          LoreEventTag.REVISION_SYNC_REVISION,
        ],
        options
      );
      // A sync can advance the parent branch's local tip without changing this
      // branch's own revision, staged revision or id, so the cache key would not
      // notice. Invalidate explicitly on this cold path.
      this.invalidateBranchDiffCache();
      this.logger.debug("sync end", syncRes);
    } catch (e) {
      this.logger.error("sync error: " + errorMessage(e));
      window.showErrorMessage("Sync failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  private trustedChanges<T extends LoreChange>(changes: T[]): T[] {
    return trustedChanges(this.repoRootPath, changes);
  }

  /**
   * Throw unless `filePath` is inside the repository, and outside its metadata directory,
   * once it is resolved the way the file system will resolve it.
   *
   * An existing path is resolved in full: the native realpath expands Windows 8.3 short
   * names, so `LORE~1` cannot pass for an ordinary directory. A symlink is resolved only
   * up to its parent, so that it is acted on as a link rather than followed. A path that
   * does not exist yet (a file about to be restored) is checked through its nearest
   * existing ancestor; `lstat` finds a dangling symlink there too, which then fails to
   * resolve rather than being walked past.
   *
   * On Windows a `:` can only name an alternate data stream, such as
   * `.lore::$INDEX_ALLOCATION` for the directory itself, which no realpath expands.
   */
  private assertWorkingTreePath(rawPath: string): string {
    // Lore reports a directory with a trailing "/", and a trailing separator makes
    // `lstat` follow a symlink; without it, a symlinked directory is acted on as a link.
    const filePath = rawPath.replace(/(?<=[^\\/])[\\/]+$/, "");
    const refuse = (reason: string) => {
      throw new Error(`Refusing to modify ${filePath}: ${reason}`);
    };
    if (!isInsideRepository(this.repoRootPath, filePath)) {
      refuse("it is outside the repository");
    }
    if (
      process.platform === "win32" &&
      path.relative(this.repoRootPath, filePath).includes(":")
    ) {
      refuse("it names an alternate data stream");
    }
    const own = lstatSync(filePath, { throwIfNoEntry: false });
    let ancestor = filePath;
    const rest: string[] = [];
    if (!own || own.isSymbolicLink()) {
      ancestor = path.dirname(filePath);
      rest.push(path.basename(filePath));
      while (
        !lstatSync(ancestor, { throwIfNoEntry: false }) &&
        path.dirname(ancestor) !== ancestor
      ) {
        rest.unshift(path.basename(ancestor));
        ancestor = path.dirname(ancestor);
      }
    }
    const resolved = path.join(realpathSync.native(ancestor), ...rest);
    const resolvedRoot = realpathSync.native(this.repoRootPath);
    if (!isInsideRepository(resolvedRoot, resolved)) {
      refuse(`it resolves to ${resolved}, outside the repository`);
    }
    if (isInMetadataDirectory(path.relative(resolvedRoot, resolved))) {
      refuse(`it resolves to ${resolved}, in the Lore metadata directory`);
    }
    return filePath;
  }

  /** Remove a path from the working tree, directory or file. */
  private async deleteWorkingTreePath(filePath: string) {
    const target = this.assertWorkingTreePath(filePath);
    // Already gone when its directory was reverted first.
    const stats = lstatSync(target, { throwIfNoEntry: false });
    if (stats?.isDirectory()) {
      rmdirSync(target);
    } else if (stats) {
      await unlink(target);
    }
  }

  /** Overwrite a path in the working tree with its content at `revision`. */
  private async restoreFileFromRevision(filePath: string, revision: string) {
    const target = this.assertWorkingTreePath(filePath);
    // assertWorkingTreePath checks a symlink only up to its parent, and a write would
    // follow it to wherever it points, so the link itself is removed and the restore
    // recreates the path. On Windows a link to a directory cannot be unlinked, only
    // removed with rmdir, which leaves its target alone.
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      try {
        unlinkSync(target);
      } catch {
        rmdirLinkSync(target);
      }
    }
    await this.callLoreLib(
      "fileWrite",
      () =>
        lore
          .fileWrite(this.globalArgs({ force: true }), {
            output: filePath,
            path: filePath,
            revision,
          })
          .asyncIter(),
      [LoreEventTag.FILE_WRITE]
    );
  }

  async stageFileRevertInPersonalBranch(
    filePath: string,
    initialStatus: LoreRepositoryState,
    branchPoint: string
  ): Promise<boolean> {
    this.logger.debug("stageFileRevertInPersonalBranch", filePath);
    const findChange = (changes: LoreChange[]) =>
      changes.find(
        (change) => path.join(this.repoRootPath, change.path) === filePath
      );
    const added = findChange(initialStatus.untrackedChanges);
    const deletedOrModified = findChange(initialStatus.unstagedChanges);
    const change = added ?? deletedOrModified;

    // Undoing a move means putting the origin back as well as removing the destination.
    // Treating it as a plain add and deleting only the destination would lose the file
    // outright. A copy needs no such care: it left its origin alone, so removing the
    // destination is the whole of its revert.
    if (change?.type === LoreChangeType.MOVE && change.fromPath) {
      const originPath = path.join(this.repoRootPath, change.fromPath);
      const isLocalMove = this.latestLocalState?.unstagedChanges.some(
        (local) =>
          local.type === LoreChangeType.MOVE &&
          path.join(this.repoRootPath, local.path) === filePath
      );
      if (isLocalMove) {
        this.logger.debug("resetting local move", originPath);
        await this.resetFiles([filePath, originPath]);
        return false;
      }
      // Staged as a move back rather than as an add of the origin and a delete of the
      // destination: Lore reports the origin restored that way as modified against the
      // branch point, although its content is the same.
      this.logger.debug("moving back to origin", originPath);
      renameSync(
        this.assertWorkingTreePath(filePath),
        this.assertWorkingTreePath(originPath)
      );
      await this.callLoreLib(
        "fileStageMove",
        () =>
          lore
            .fileStageMove(this.globalArgs(), {
              fromPath: filePath,
              toPath: originPath,
            })
            .asyncIter(),
        [LoreEventTag.FILE_STAGE_FILE, LoreEventTag.FILE_STAGE_END]
      );
      // The file may have been edited after the move.
      await this.restoreFileFromRevision(originPath, branchPoint);
      await this.stage([originPath]);
      return true;
    }

    if (added) {
      this.logger.debug("deleting added file", filePath);
      await this.deleteWorkingTreePath(filePath);
      await this.stage([filePath]);
      return true;
    } else if (deletedOrModified) {
      this.logger.debug("restoring modifed or deleted file", filePath);
      await this.restoreFileFromRevision(filePath, branchPoint);
      await this.stage([filePath]);
      return true;
    }
    return false;
  }

  private async resetFiles(paths: string[], options?: ExecLoreOptions) {
    return this.callLoreLib(
      "fileReset",
      () =>
        lore.fileReset(this.globalArgs(), { paths, purge: true }).asyncIter(),
      [LoreEventTag.FILE_RESET_FILE, LoreEventTag.FILE_RESET_END],
      options
    );
  }

  /**
   * The paths to reset in order to undo the changes at `paths`. Reverting a move has to
   * reset its origin alongside its destination: resetting the destination alone removes
   * that file and leaves the origin missing from the working tree, so the file is gone.
   * A copy is left as given — its origin is an unrelated file that must not be touched.
   */
  private withMoveOrigins(paths: string[]): string[] {
    const state = this.latestState;
    if (!state) {
      return paths;
    }
    const changeByPath = new Map(
      [
        ...state.stagedChanges,
        ...state.unstagedChanges,
        ...state.untrackedChanges,
      ].map((change) => [path.join(this.repoRootPath, change.path), change])
    );
    const resetPaths = new Set(paths);
    for (const filePath of paths) {
      const change = changeByPath.get(filePath);
      if (change?.type === LoreChangeType.MOVE && change.fromPath) {
        resetPaths.add(path.join(this.repoRootPath, change.fromPath));
      }
    }
    return [...resetPaths];
  }

  async revert(paths: string[], options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("revert", paths);
    for (const filePath of paths) {
      if (!isInsideRepository(this.repoRootPath, filePath)) {
        throw new Error(
          `Refusing to revert a path outside the repository: ${filePath}`
        );
      }
    }
    if (this.currentBranch?.category === "personal") {
      // Revert process in personal branch:
      // - if the reverted file is staged, unstage it
      // - save all initially staged changes, and unstage them
      // - if file was added, delete it
      // - if file was modified or deleted, overwrite it with the revision from the branching point or latest merge point from parent branch
      // - stage and commit the file
      // - stage again the initially staged changes, if any
      // Every path, move origins included, is checked before anything is touched: a
      // refusal partway through would leave the earlier files reverted but uncommitted.
      for (const filePath of this.withMoveOrigins(paths)) {
        this.assertWorkingTreePath(filePath);
      }
      await this.unstage(paths);
      await this.refreshStatus();
      const initialStatus = this.status();
      const branchPoint =
        initialStatus.revisionMergedParentBranch ??
        this.currentBranch.branchPoint;
      if (initialStatus.stagedChanges.length > 0) {
        await this.unstage(
          initialStatus.stagedChanges.map((change) =>
            path.join(this.repoRootPath, change.path)
          )
        );
      }
      try {
        let staged = false;
        for (const path of paths) {
          if (
            await this.stageFileRevertInPersonalBranch(
              path,
              initialStatus,
              branchPoint
            )
          ) {
            staged = true;
          }
        }
        // A revert of local changes only leaves nothing to commit.
        if (staged) {
          await this.commitInternal("[revert]");
        }
      } catch (e) {
        this.logger.error("Revert");
        throw e;
      } finally {
        if (initialStatus.stagedChanges.length > 0) {
          await this.stage(
            initialStatus.stagedChanges.map((change) =>
              path.join(this.repoRootPath, change.path)
            )
          );
        }
        await this.refreshStatus();
      }
      this.logger.debug("revert end");
    } else {
      // Computed before unstaging, while the status the paths were selected from is
      // still the current one.
      const resetPaths = this.withMoveOrigins(paths);
      await this.unstage(paths, options);
      const revertRes = await this.resetFiles(resetPaths, options);
      this.logger.debug("revert end", revertRes);
    }
    return true;
  }

  async revertUntracked(
    paths: string[],
    options?: ExecLoreOptions
  ): Promise<boolean> {
    this.logger.debug("revertUntracked");
    if (paths.length > 0) {
      await this.revert(paths, options);
    }
    this.logger.debug("revertUntracked end");
    return true;
  }

  async history(
    historyArgs: HistoryArgs = {},
    options?: ExecLoreOptions
  ): Promise<LoreRevision[]> {
    this.logger.debug("history");
    const { loadMoreFrom, limit } = historyArgs;
    const preferOffline = options?.preferOffline ?? false;
    const historyBranch = this.historyBranch();
    const args: LoreRevisionHistoryArgs = {};
    if (loadMoreFrom) {
      args.revision = loadMoreFrom.hash;
    } else if (historyBranch) {
      args.branch = historyBranch;
    }
    if (limit) {
      args.length = limit;
    }
    // Not taken from args.branch: a loadMoreFrom page starts from a revision instead,
    // and on a personal branch it must still count as the parent's history.
    const branch = historyBranch || this.currentBranch?.name;
    const branchChanged = branch !== this.latestRevisionHistoryBranch;
    // Read before the history so that a tip moving during the fetch is newer than
    // the recorded one, and the next status refresh marks the history stale.
    const branchTip = loadMoreFrom
      ? undefined
      : await this.fetchBranchTip(args.branch);

    let historyRes: LoreFilteredResults | null = null;
    if (preferOffline) {
      try {
        this.logger.debug("Performing offline history fetch");
        historyRes = await this.callLoreLib(
          "revisionHistory",
          () =>
            lore
              .revisionHistory(this.globalArgs({ offline: true }), args)
              .asyncIter(),
          [
            LoreEventTag.REVISION_HISTORY,
            LoreEventTag.REVISION_HISTORY_ENTRY,
            LoreEventTag.METADATA,
          ],
          { ...options, retryWithBackoff: undefined }
        );
      } catch {
        this.logger.debug("Offline history fetch failed, trying online");
      }
    }
    if (!historyRes) {
      try {
        historyRes = await this.callLoreLib(
          "revisionHistory",
          () =>
            lore
              .revisionHistory(this.globalArgs({ remote: true }), args)
              .asyncIter(),
          [
            LoreEventTag.REVISION_HISTORY,
            LoreEventTag.REVISION_HISTORY_ENTRY,
            LoreEventTag.METADATA,
          ],
          options
        );
      } catch {
        this.logger.debug(
          "Online remote history fetch failed, trying online local"
        );
      }
    }
    const currentVersionNotFoundFromRemoteHistory =
      !loadMoreFrom &&
      historyRes &&
      !historyRes.eventsByType[LoreEventTag.REVISION_HISTORY_ENTRY]?.some(
        (event) => event.data.revision === this.latestState?.localRevision.hash
      );
    if (!historyRes || currentVersionNotFoundFromRemoteHistory) {
      historyRes = await this.callLoreLib(
        "revisionHistory",
        () => lore.revisionHistory(this.globalArgs(), args).asyncIter(),
        [
          LoreEventTag.REVISION_HISTORY,
          LoreEventTag.REVISION_HISTORY_ENTRY,
          LoreEventTag.METADATA,
        ],
        options
      );
    }

    if (!loadMoreFrom) {
      this.latestHistoryBranchTip = branchTip;
    }
    const history = parseLoreHistory(historyRes.events);
    this.latestHistory = branchChanged
      ? history
      : loadMoreFrom
        ? combineHistory(this.latestHistory, history)
        : refreshHistory(this.latestHistory, history);
    this.latestRevisionHistoryBranch = branch ?? null;
    this.isHistoryStale = false;
    this.scheduleMarkHistoryStaleTimeout();

    this.emitOnLoreCommitHistoryChanged();
    this.logger.debug("history end", this.latestHistory.length);
    return this.latestHistory;
  }

  /** Personal branches show the parent branch's history; others use the current branch. */
  private historyBranch(): string | undefined {
    return this.currentBranch?.category === "personal"
      ? this.currentBranch.parent
      : undefined;
  }

  private async fetchBranchTip(branch?: string): Promise<string | undefined> {
    try {
      const res = await this.callLoreLib(
        "branchInfo",
        () =>
          lore
            .branchInfo(this.globalArgs({ offline: true }), { branch })
            .asyncIter(),
        [LoreEventTag.BRANCH_INFO]
      );
      return res.eventsByType[LoreEventTag.BRANCH_INFO]?.[0]?.data.latest;
    } catch {
      this.logger.debug("Branch tip fetch failed");
      return undefined;
    }
  }

  /**
   * Update the cached branch list's latest revision for one branch, emitting the
   * change only when the value actually moved. A no-op when the list has never
   * been fetched or does not contain the branch.
   */
  private patchCachedBranchLatest(branchId: string, latest: string): void {
    const entry = this.latestBranchList?.find(
      (branch) => branch.id === branchId
    );
    if (!entry || entry.latest === latest) {
      return;
    }
    this.latestBranchList = this.latestBranchList!.map((branch) =>
      branch.id === branchId ? { ...branch, latest } : branch
    );
    this.emitOnLoreBranchListChanged();
  }

  /**
   * Fetch the branch list, at most one fetch at a time. A call made while a fetch is
   * running does not share it, because that fetch may have started before the change
   * the caller wants to see (a branch someone just pushed). It waits for one follow-up
   * fetch instead, shared by every call made in the meantime, so a burst of calls costs
   * at most two fetches. The follow-up prefers offline data only if every caller that
   * joined it asked for that.
   */
  branchList(options?: ExecLoreOptions): Promise<LoreBranch[]> {
    if (!this.branchListRunning) {
      return this.startBranchListFetch(options);
    }
    if (this.branchListQueued) {
      this.branchListQueued.options = mergeBranchListOptions(
        this.branchListQueued.options,
        options
      );
      return this.branchListQueued.promise;
    }
    const queued: {
      options?: ExecLoreOptions;
      promise: Promise<LoreBranch[]>;
    } = {
      options,
      promise: this.branchListRunning
        .catch(() => undefined)
        .then(() => {
          this.branchListQueued = undefined;
          return this.startBranchListFetch(queued.options);
        }),
    };
    this.branchListQueued = queued;
    return queued.promise;
  }

  private startBranchListFetch(
    options?: ExecLoreOptions
  ): Promise<LoreBranch[]> {
    // With a follow-up queued, the marker stays until the follow-up replaces it, so a
    // call in between joins the follow-up instead of starting a third fetch.
    const running: Promise<LoreBranch[]> = this.fetchBranchList(
      options
    ).finally(() => {
      this.lastBranchListEnd = Date.now();
      if (!this.branchListQueued) {
        this.branchListRunning = undefined;
      }
    });
    this.branchListRunning = running;
    this.branchListStarted = true;
    return running;
  }

  /**
   * Whether branch list fetches include remote branches. Off unless the Branches view
   * shows them: a repository can have thousands of remote branches, and only a remote
   * listing asks the server.
   */
  setRemoteBranchesIncluded(included: boolean): void {
    if (this.includeRemoteBranches === included) {
      return;
    }
    this.includeRemoteBranches = included;
    // A list fetched, being fetched, or failed without remote branches has none to
    // show. Before the first fetch there is nothing to redo: it will include them.
    if (included && this.branchListStarted) {
      void this.branchList().catch(() =>
        this.logger.debug("Branch list refetch failed")
      );
    }
  }

  private async fetchBranchList(
    options?: ExecLoreOptions
  ): Promise<LoreBranch[]> {
    this.logger.debug("branchList", { remote: this.includeRemoteBranches });
    const branchListEventFilter = [LoreEventTag.BRANCH_LIST_ENTRY];
    // Archived branches are always fetched and flagged, so the Branches view can show
    // or hide them without another fetch.
    const branchListArgs = { archived: true };
    const list = (location: Record<string, unknown>, callOptions = options) =>
      this.callLoreLib(
        "branchList",
        () =>
          lore
            .branchList(this.globalArgs(location), branchListArgs)
            .asyncIter(),
        branchListEventFilter,
        callOptions,
        {
          // A listing only reads, and a remote one can take minutes on a busy server.
          markBusy: false,
          // Waiting on a relogin prompt the user may ignore would hold back every
          // branch list behind this one; the local listing is the fallback, and other
          // calls still prompt.
          handleLoginErrors: !location.remote,
        }
      );

    // `--local` and `--remote` cannot be combined, and `--remote` lists only remote
    // branches, so showing both takes two listings. Not passing either flag lists both
    // today, but the library is moving to `--local` as the default.
    const listLocal = async () => {
      if (options?.preferOffline) {
        try {
          this.logger.debug("Performing offline branch list fetch");
          return await list(
            { local: true, offline: true },
            { ...options, retryWithBackoff: undefined }
          );
        } catch {
          this.logger.debug("Offline branch list fetch failed, trying online");
        }
      }
      return list({ local: true });
    };
    // A remote listing needs the server, so it is never tried offline. Without the
    // server the local branches are still worth showing.
    const listRemote = () =>
      list({ remote: true }).catch((e) => {
        this.logger.debug(
          "Remote branch list fetch failed, listing local branches only",
          errorMessage(e)
        );
        return undefined;
      });
    // Both settle before the fetch counts as ended: a local failure must not end it
    // while the remote listing still runs, or the next fetch would overlap that one.
    const [local, remote] = await Promise.allSettled([
      listLocal(),
      this.includeRemoteBranches ? listRemote() : undefined,
    ]);
    if (local.status === "rejected") {
      throw local.reason;
    }

    this.latestBranchList = parseBranchList([
      ...local.value.events,
      ...(remote.status === "fulfilled" ? (remote.value?.events ?? []) : []),
    ]);
    this.emitOnLoreBranchListChanged();
    this.logger.debug("branchList end", this.latestBranchList.length);
    return this.latestBranchList;
  }

  async switchBranch(
    branch: string,
    options?: ExecLoreOptions
  ): Promise<boolean> {
    this.logger.debug("switchBranch", branch);
    try {
      const preferOffline = options?.preferOffline ?? false;
      const switchRes = await this.callLoreLib(
        "branchSwitch",
        () =>
          lore
            .branchSwitch(
              this.globalArgs(preferOffline ? { offline: true } : {}),
              { branch }
            )
            .asyncIter(),
        [LoreEventTag.BRANCH_SWITCH_BEGIN, LoreEventTag.BRANCH_SWITCH_END],
        options
      );
      this.logger.debug("switchBranch end", switchRes);
    } catch (e) {
      this.logger.error("switchBranch error: " + errorMessage(e));
      window.showErrorMessage("Branch switch failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  async createBranch(
    branch: string,
    options?: ExecLoreOptions
  ): Promise<boolean> {
    this.logger.debug("createBranch", branch);
    try {
      // Branches off the current branch and switches to the new one. A local
      // operation — the branch only reaches the remote on push.
      const createRes = await this.callLoreLib(
        "branchCreate",
        () => lore.branchCreate(this.globalArgs(), { branch }).asyncIter(),
        [LoreEventTag.BRANCH_CREATE],
        options
      );
      this.logger.debug("createBranch end", createRes);
    } catch (e) {
      this.logger.error("createBranch error: " + errorMessage(e));
      window.showErrorMessage("Branch create failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  async branchDiff(
    sourceBranch: string,
    targetBranch: string,
    options?: ExecLoreOptions
  ): Promise<LoreBranchDiff> {
    this.logger.debug("branchDiff", sourceBranch, targetBranch);
    const diffRes = await this.callLoreLib(
      "branchDiff",
      () =>
        lore
          .branchDiff(this.globalArgs(), {
            source: sourceBranch,
            target: targetBranch,
            autoResolve: true,
          })
          .asyncIter(),
      [
        LoreEventTag.BRANCH_DIFF_BEGIN,
        LoreEventTag.BRANCH_DIFF_CHANGE_BEGIN,
        LoreEventTag.BRANCH_DIFF_CHANGE,
        LoreEventTag.BRANCH_DIFF_CONFLICT_BEGIN,
        LoreEventTag.BRANCH_DIFF_CONFLICT,
      ],
      options
    );
    const parsed = parseBranchDiff(diffRes.eventsByType);
    const result = {
      ...parsed,
      changes: this.trustedChanges(parsed.changes),
    };
    this.logger.debug(
      "branchDiff end",
      result.changes.length,
      result.sourceRevision,
      result.targetRevision
    );
    return result;
  }

  async archiveBranch(
    branch: string,
    options?: ExecLoreOptions
  ): Promise<boolean> {
    this.logger.debug("archiveBranch", branch);
    try {
      const archiveRes = await this.callLoreLib(
        "branchArchive",
        () => lore.branchArchive(this.globalArgs(), { branch }).asyncIter(),
        [LoreEventTag.BRANCH_ARCHIVE],
        options
      );
      this.logger.debug("archiveBranch end", archiveRes);
    } catch (e) {
      this.logger.error("archiveBranch error: " + errorMessage(e));
      window.showErrorMessage("Branch archive failed: " + errorMessage(e));
      return false;
    }
    return true;
  }

  async historyRevisionAssets(
    revision: LoreRevision,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionAsset[]> {
    this.logger.debug("historyRevisionAssets", revision);
    const revisionDescribeRes = await this.callLoreLib(
      "revisionInfo",
      () =>
        lore
          .revisionInfo(this.globalArgs(), {
            revision: revision.hash,
            delta: true,
            metadata: true,
          })
          .asyncIter(),
      [
        LoreEventTag.REVISION_INFO,
        LoreEventTag.REVISION_INFO_DELTA,
        LoreEventTag.METADATA,
      ],
      options
    );
    const assets = parseRevisionDiff(revisionDescribeRes.events, revision);
    this.logger.debug("historyRevisionAssets end", assets.length);
    return assets;
  }

  async assetHistory(
    relativePath: string,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionAsset[]> {
    this.logger.debug("assetHistory", relativePath);
    const branch = this.historyBranch();
    const absolutePath = path.isAbsolute(relativePath)
      ? path.join(relativePath)
      : path.join(this.repoRootPath, relativePath);
    const hasNoHistoryYet =
      this.latestState?.untrackedChanges.find(
        (change) => path.join(this.repoRootPath, change.path) === absolutePath
      ) ||
      [
        ...(this.latestState?.stagedChanges ?? []),
        ...(this.latestState?.unstagedChanges ?? []),
      ].find(
        (change) =>
          isNewPathChangeType(change.type) &&
          path.join(this.repoRootPath, change.path) === absolutePath
      );
    if (hasNoHistoryYet) {
      this.logger.debug(
        "assetHistory returning empty history for untracked file"
      );
      return [];
    }
    const fileLogRes = await this.callLoreLib(
      "fileHistory",
      () =>
        lore
          .fileHistory(this.globalArgs(), { path: absolutePath, branch })
          .asyncIter(),
      [LoreEventTag.FILE_HISTORY, LoreEventTag.METADATA],
      options
    );
    const assetHistory = parseLoreFileHistory(fileLogRes.events);
    this.logger.debug("assetHistory end", assetHistory.length);
    return assetHistory;
  }

  async fileInfo(
    absolutePath: string,
    revision: string,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionObject> {
    this.logger.debug("show", absolutePath, revision);
    const describeRes = await this.callLoreLib(
      "fileInfo",
      () =>
        lore
          .fileInfo(this.globalArgs(), {
            paths: [absolutePath],
            revision,
          })
          .asyncIter(),
      [LoreEventTag.FILE_INFO],
      options
    );
    const file = describeRes.eventsByType[LoreEventTag.FILE_INFO]?.find(
      (event) =>
        path.join(this.repoRootPath, event.data.path) ===
        path.join(absolutePath)
    );
    this.logger.debug("show end", file);
    if (!file) {
      throw new Error("Cannot determine file hash");
    }

    return {
      path: file.data.path,
      hash: file.data.hash,
      type: file.data.isFile ? "file" : "directory",
    };
  }

  async saveRevision(
    filePath: string,
    outputPath: string,
    revision?: string,
    options?: ExecLoreOptions
  ): Promise<void> {
    this.logger.debug("fileWrite", filePath);
    const writeRes = await this.callLoreLib(
      "fileWrite",
      () =>
        lore
          .fileWrite(this.globalArgs(), {
            output: outputPath,
            path: filePath,
            revision,
          })
          .asyncIter(),
      [LoreEventTag.FILE_WRITE],
      options
    );
    this.logger.debug("fileWrite end", writeRes);
  }

  async fileAudit(
    absolutePath: string,
    revision: string,
    onRange: (range: LoreFileAuditRange) => void,
    { stillWanted, relogin = true }: LoreFileAuditOptions = {}
  ): Promise<void> {
    this.logger.debug("fileAudit", absolutePath, revision);
    await this.callLoreLibInBackground(
      "fileAudit",
      () =>
        lore
          // The library resolves a relative path against the process working
          // directory, not the repository.
          .fileAudit(this.globalArgs(), {
            path: absolutePath,
            revision,
            maxRevisions: AUDIT_WHOLE_HISTORY,
          })
          .asyncIter(),
      (event) => {
        if (event.tag === LoreEventTag.FILE_AUDIT) {
          onRange(parseFileAuditRange(event.data));
        }
      },
      { handleLoginErrors: relogin, stillWanted }
    );
    this.logger.debug("fileAudit end", absolutePath);
  }

  async revisionDetails(revision: string): Promise<LoreRevisionDetails> {
    const events: LoreEvent[] = [];
    await this.callLoreLibInBackground(
      "revisionInfo:details",
      () =>
        lore
          // The revision's own metadata arrives without `metadata`, which adds an event
          // per changed file: thousands, for a large asset commit.
          .revisionInfo(this.globalArgs(), { revision })
          .asyncIter(),
      (event) => {
        if (
          event.tag === LoreEventTag.REVISION_INFO ||
          event.tag === LoreEventTag.METADATA
        ) {
          events.push(event);
        }
      },
      // One audit runs many of these in parallel; the audit call itself handles relogin.
      { handleLoginErrors: false }
    );
    const details = parseRevisionDetails(events);
    if (!details) {
      throw new Error(`No revision info for ${revision}`);
    }
    return details;
  }

  async userDisplayNames(userIds: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (userIds.length === 0) {
      return names;
    }
    try {
      await this.callLoreLibInBackground(
        "authUserInfo",
        () => lore.authUserInfo(this.globalArgs(), { userIds }).asyncIter(),
        (event) => {
          if (event.tag === LoreEventTag.AUTH_USER_INFO && event.data.name) {
            names.set(event.data.id, event.data.name);
          }
        },
        { handleLoginErrors: false }
      );
    } catch (e) {
      this.logger.debug("authUserInfo error: " + errorMessage(e));
    }
    return names;
  }

  async login(options?: ExecLoreOptions): Promise<boolean> {
    this.logger.debug("authLogin");
    const loginRes = await this.callLoreLib(
      "authLoginInteractive",
      () => lore.authLoginInteractive(this.globalArgs(), {}).asyncIter(),
      [],
      options
    );
    this.logger.debug("authLogin end", loginRes);
    this.loginFailures = 0;
    return true;
  }

  isLoginError(e: unknown): boolean {
    if (e instanceof LoreError) {
      if ([ERR_NOT_AUTHENTICATED, ERR_NOT_AUTHORIZED].includes(e.returnCode)) {
        return true;
      }
    }
    return false;
  }

  isOfflineError(_e: unknown): boolean {
    return false; // Skip for now
  }

  isNotFoundError(e: unknown): boolean {
    return e instanceof Error && e.message === "Invalid node";
  }

  async subscribeToNotifications(): Promise<void> {
    this.logger.debug("subscribeToNotifications");

    let error: LoreErrorEventData | null = null;
    let status: number = 0;
    const iterable = lore
      .notificationSubscribe(this.globalArgs(), {})
      .asyncIter();
    for await (const event of iterable) {
      if (event.tag === LoreEventTag.NOTIFICATION_BRANCH_PUSHED) {
        const activeBranchUpdated =
          event.data.branch === this.currentBranch?.id ||
          (this.currentBranch?.category === "personal" &&
            event.data.branch === this.currentBranch?.parent);
        this.logger.debug(
          "notificationBranchPushed",
          event,
          activeBranchUpdated
        );
        if (activeBranchUpdated) {
          const prevChangeMonitorEvent = this.latestRemoteChangeMonitorEvent;
          this.latestRemoteChangeMonitorEvent = {
            timestamp: `${Date.now()}`,
            latestRevisionId: event.data.revision,
            changedPaths: [],
            flags: [],
          };
          if (
            prevChangeMonitorEvent?.latestRevisionId !==
            this.latestRemoteChangeMonitorEvent.latestRevisionId
          ) {
            this.isHistoryStale = true;
          }
          this.emitOnLoreRemoteChangeMonitorEvent(
            prevChangeMonitorEvent ?? null
          );
        }
        // A push to a branch we have never seen means the cached branch list is
        // missing an entry (e.g. a branch created by someone else) — refetch it, but
        // only when remote branches are listed: a local listing cannot contain a
        // branch created elsewhere. A branch created here is picked up when it is
        // switched to. A push to a known branch only advances its latest revision,
        // which the notification already carries, so patch the cache instead.
        const pushedBranchKnown = this.latestBranchList?.some(
          (branch) => branch.id === event.data.branch
        );
        if (!pushedBranchKnown) {
          if (this.includeRemoteBranches) {
            this.scheduleBranchListRefetchAfterPush();
          }
        } else {
          this.patchCachedBranchLatest(event.data.branch, event.data.revision);
        }
      } else if (event.tag === LoreEventTag.ERROR) {
        // Store error event for later throwing.
        // We want to process the rest of the events even if encountering an error event.
        error = event.data;
      } else if (event.tag === LoreEventTag.COMPLETE) {
        status = event.data.status;
      } else if (event.tag === LoreEventTag.LOG) {
        this.logger.trace("subscribeToNotifications log", event.data);
      }
    }
    if (status !== 0 || error) {
      throw new Error(error?.errorInner || "notificationSubscribe failed");
    }
    this.logger.debug("subscribeToNotifications end");
  }

  /**
   * Refetch the branch list once no fetch is running and the cooldown since the last one
   * ended has passed. Pushes that arrive while a refetch is pending are covered by it.
   */
  private scheduleBranchListRefetchAfterPush() {
    if (this.pushRefetchPending) {
      return;
    }
    this.pushRefetchPending = true;
    this.armPushRefetch();
  }

  private armPushRefetch() {
    // With remote branches hidden again, a local listing cannot find the pushed branch.
    if (this.isDisposing || !this.includeRemoteBranches) {
      this.pushRefetchPending = false;
      return;
    }
    // A fetch can outlast the cooldown, so the wait starts only once it has ended;
    // otherwise the refetch would queue behind it and start with no gap at all.
    const running = this.branchListRunning;
    if (running) {
      void running.catch(() => undefined).then(() => this.armPushRefetch());
      return;
    }
    const delay = Math.max(
      0,
      this.lastBranchListEnd + this.branchListPushCooldownMs - Date.now()
    );
    this.pushRefetchTimer = setTimeout(() => {
      this.pushRefetchTimer = undefined;
      // A fetch from the UI may have started, or started and ended, while the timer
      // waited: wait for it, then for the cooldown from its end.
      const cooledDown =
        Date.now() >= this.lastBranchListEnd + this.branchListPushCooldownMs;
      if (
        this.isDisposing ||
        !this.includeRemoteBranches ||
        this.branchListRunning ||
        !cooledDown
      ) {
        this.armPushRefetch();
        return;
      }
      this.pushRefetchPending = false;
      void this.branchList().catch(() =>
        this.logger.debug("Branch list refetch failed")
      );
    }, delay);
  }

  async monitorRemoteChanges(): Promise<void> {
    this.logger.debug("monitorRemoteChanges");
    if (this.remoteChangeMonitoringPromise) {
      return;
    }

    let errorBackoutCount = 0;
    while (!this.isDisposing && !isExtensionDisposing()) {
      try {
        this.remoteChangeMonitoringPromise = this.subscribeToNotifications();
        await this.remoteChangeMonitoringPromise;
        errorBackoutCount = 0;
      } catch (e) {
        this.logger.error("monitorRemoteChanges error", e);
        if (!this.isDisposing && !isExtensionDisposing()) {
          errorBackoutCount++;
          if (errorBackoutCount > 10) {
            this.isHistoryStale = true;
            this.remoteChangeMonitoringPromise = null;
            throw new Error(
              "Notification subscribe failed too many times, stopping",
              { cause: e }
            );
          }
          await new Promise((resolve) =>
            setTimeout(resolve, resubscribeDelayMs(errorBackoutCount))
          );
        }
        // Skip the flat minimum delay below; the backoff above already waited.
        continue;
      } finally {
        try {
          await this.callLoreLib(
            "notificationUnsubscribe",
            () =>
              lore.notificationUnsubscribe(this.globalArgs(), {}).asyncIter(),
            []
          );
        } catch {
          // no matter if unsubscribe fails
        }
      }
      // Minimum delay between clean re-subscribes, so a server that returns the
      // stream immediately cannot turn this loop into a busy wait.
      if (!this.isDisposing && !isExtensionDisposing()) {
        await new Promise((resolve) =>
          setTimeout(resolve, resubscribeDelayMs(0))
        );
      }
    }
    this.logger.debug("monitorRemoteChanges end");
  }

  startRemoteChangeMonitoring(): void {
    this.logger.debug("startRemoteChangeMonitoring");
    void this.monitorRemoteChanges();
    this.logger.debug("startRemoteChangeMonitoring end");
  }

  stopRemoteChangeMonitoring(): void {
    this.logger.debug("stopRemoteChangeMonitoring");
    if (this.remoteChangeMonitoringPromise) {
      void this.callLoreLib(
        "notificationUnsubscribe",
        () => lore.notificationUnsubscribe(this.globalArgs(), {}).asyncIter(),
        []
      ).catch((e) => this.logger.debug("notificationUnsubscribe failed", e));
    }
    this.logger.debug("stopRemoteChangeMonitoring end");
  }

  isCommitMsgEnabled(): boolean {
    return true;
  }

  setFeatureFlags(): void {
    this.featureFlags = [
      LORE_FEATURE_FLAGS.loreEnableRevisionDiff,
      LORE_FEATURE_FLAGS.loreEnableRevert,
      LORE_FEATURE_FLAGS.loreEnableStage,
      LORE_FEATURE_FLAGS.loreEnablePush,
      LORE_FEATURE_FLAGS.loreEnablePull,
      LORE_FEATURE_FLAGS.loreEnableCommit,
      LORE_FEATURE_FLAGS.loreEnableBranchSwitch,
      LORE_FEATURE_FLAGS.loreEnableBranchCreate,
      LORE_FEATURE_FLAGS.loreEnableBranchArchive,
      LORE_FEATURE_FLAGS.loreEnableBranchDiff,
    ];
    enableFeatureFlags(this.featureFlags);
  }

  getResourceGroupLabels(): Record<
    "workingTree" | "untracked" | "index",
    string
  > {
    return {
      workingTree: l10n.t("Changes"),
      untracked: l10n.t("Untracked"),
      index: l10n.t("Staged"),
    };
  }

  onStatusPollChanged(callback: () => void): void {
    this.onStatusPollChangedCallback = callback;
  }

  startStatusPolling(intervalMs: number): void {
    this.stopStatusPolling();
    const clampedInterval = Math.max(intervalMs, 1000);
    this.logger.debug(
      `Starting status polling with interval ${clampedInterval}ms`
    );
    this.statusPollTimer = setInterval(
      () => this.pollStatus(),
      clampedInterval
    );
  }

  stopStatusPolling(): void {
    if (this.statusPollTimer) {
      clearInterval(this.statusPollTimer);
      this.statusPollTimer = undefined;
    }
  }

  private async pollStatus(): Promise<void> {
    if (this.busy || this.isDisposing) {
      return;
    }
    try {
      // Instrumented separately from callLoreLib, which this path deliberately
      // bypasses. It is also the single most frequent SDK call in a session (~95% of
      // all calls in captured logs), so omitting it would leave the largest term out
      // of any attribution.
      await getResourceDiagnostics().measure("repositoryStatus:poll", () =>
        this.pollStatusInner()
      );
    } catch (e) {
      this.logger.debug("Status poll error: " + (e as Error).message);
    }
  }

  private async pollStatusInner(): Promise<void> {
    const iter = lore
      .repositoryStatus(this.globalArgs({ offline: true }), {
        revisionOnly: true,
      })
      .asyncIter();
    for await (const event of iter) {
      if (event.tag === LoreEventTag.REPOSITORY_STATUS_REVISION) {
        const revision = event.data.revision;
        const stagedRevision = event.data.revisionStaged;
        const branch = event.data.branchName;
        const branchId = event.data.branch;
        if (
          this.lastPolledRevision !== undefined &&
          (revision !== this.lastPolledRevision ||
            stagedRevision !== this.lastPolledStagedRevision ||
            branch !== this.lastPolledBranch ||
            branchId !== this.lastPolledBranchId)
        ) {
          this.logger.debug("Status poll detected change, triggering refresh");
          this.onStatusPollChangedCallback?.();
        }
        this.lastPolledRevision = revision;
        this.lastPolledStagedRevision = stagedRevision;
        this.lastPolledBranch = branch;
        this.lastPolledBranchId = branchId;
      }
    }
  }

  fileChangeMonitorIgnore(uri: Uri, skipIgnoredPaths = true): boolean {
    if (
      uri.path === this.dotLorePath.path ||
      uri.path.startsWith(`${this.dotLorePath.path}/`)
    ) {
      return true;
    }
    if (skipIgnoredPaths && this.isPathIgnored(uri)) {
      return true;
    }
    return super.fileChangeMonitorIgnore(uri);
  }

  isFilterFileUri(uri: Uri): boolean {
    // path.relative compares case-insensitively on Windows, so a drive letter
    // spelled differently in the root and the watcher event still matches.
    return this.filterFilePaths.has(
      filterPathKey(toRepoRelativeUriPath(this.repoRootPath, uri.fsPath))
    );
  }

  isPathIgnored(uri: Uri): boolean {
    const relativePath = filterPathKey(
      toRepoRelativeUriPath(this.repoRootPath, uri.fsPath)
    );
    // Paths outside the repository root are never ignored by repo rules.
    if (
      relativePath === "" ||
      relativePath === ".." ||
      relativePath.startsWith("../") ||
      path.isAbsolute(relativePath)
    ) {
      return false;
    }
    if (relativePath.split("/").some((name) => RESERVED_NAMES.has(name))) {
      return true;
    }
    for (
      let end = relativePath.length;
      end > 0;
      end = relativePath.lastIndexOf("/", end - 1)
    ) {
      if (this.ignoredPaths.has(relativePath.substring(0, end))) {
        return true;
      }
    }
    return false;
  }

  dispose() {
    super.dispose();
    this.stopStatusPolling();
    this.clearMarkHistoryStaleTimeout();
    clearTimeout(this.pushRefetchTimer);
    this.pushRefetchTimer = undefined;
  }

  async teardownAsync(): Promise<void> {
    await super.teardownAsync();
    await Promise.allSettled(this.backgroundCalls);
    if (this.remoteChangeMonitoringPromise) {
      // Only wait for the subscription to settle. Failure (e.g. offline,
      // where notifications are unavailable) is already logged and handled
      // by monitorRemoteChanges and must not fail teardown.
      await this.remoteChangeMonitoringPromise.catch(() => undefined);
    }
  }

  async postTeardownAsync(): Promise<void> {
    await super.postTeardownAsync();
    lore.shutdown();
  }
}
