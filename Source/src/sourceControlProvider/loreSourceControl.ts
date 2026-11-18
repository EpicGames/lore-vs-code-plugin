// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import * as path from "path";
import {
  HistoryArgs,
  LoreChange,
  LoreChangeType,
  LoreProvider,
  LoreRepositoryState,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { LoreResourceState } from "./loreResourceState";
import { LoreFileDecorationProvider } from "../fileDecorationProvider/loreFileDecorationProvider";
import { LoreCommitHistoryProvider } from "../commitHistoryProvider/loreCommitHistoryProvider";
import { LoreBranchListProvider } from "../branchListProvider/loreBranchListProvider";
import { LoreQuickDiffProvider } from "../quickDiffProvider/loreQuickDiffProvider";
import { errorMessage, extractFirstRow } from "../util/util";
import { LoreAssetHistoryProvider } from "../commitHistoryProvider/loreAssetHistoryProvider";
import { initializeLoreProvider } from "../loreProvider/initializeLoreProvider";
import { overlay } from "../overlay/overlay";
import { RevisionFileStore } from "./revisionFileStore";
import { LoreBlameResolver } from "../blame/loreBlame";
import {
  DEFAULT_FILE_DIRTY_THROTTLE_MS,
  DEFAULT_STATUS_DEBOUNCE_MS,
  resolveFileDirtyThrottle,
  resolveStatusDebounce,
} from "../util/loreLibConfig";
import { BatchThrottle } from "../util/batchThrottle";
import {
  assetRevisionDiffCommand,
  DiffCommandContext,
  workingTreeDiffCommand,
} from "./loreDiffCommands";

/**
 * Upper bound on the retry delay after `fileDirty` fails. Failures are retried with the
 * batch intact and a doubling delay. This caps the wait so a long outage still recovers
 * within a minute of the library answering again.
 */
const MAX_FILE_DIRTY_RETRY_MS = 60_000;

/** First retry delay after a failed initial scan; doubles per attempt up to the cap below. */
const INITIAL_SCAN_RETRY_MS = 1000;
const MAX_INITIAL_SCAN_RETRY_MS = 60_000;

const resourceGroupLabel = (
  label: string,
  filteredResources: number,
  resources: number
) => {
  const filterText =
    filteredResources < resources
      ? ` (${vscode.l10n.t("{0} hidden by filters", resources - filteredResources)})`
      : "";
  return label + filterText;
};

export class LoreSourceControl implements vscode.Disposable {
  private loreScm: vscode.SourceControl;
  private fileSystemWatcher: vscode.FileSystemWatcher;

  private changedResources: vscode.SourceControlResourceGroup;
  private untrackedResources: vscode.SourceControlResourceGroup;
  private stagedResources: vscode.SourceControlResourceGroup;

  private debounceTimeout?: ReturnType<typeof setTimeout>;

  /**
   * Paths reported by the file watcher, waiting to be flagged dirty in Lore. Batched so
   * a burst of events costs one library call per window rather than one per file; see
   * {@link flushDirtyPaths}.
   */
  private readonly dirtyPaths: BatchThrottle<string>;

  /**
   * Consecutive failed `fileDirty` flushes. Doubles the throttle window on each failure
   * so a persistent fault does not retry at full rate; reset by the next success.
   */
  private dirtyFlushFailures = 0;

  /**
   * Working-tree scan requests, so the next status refresh scans rather than reads the
   * tracked state. Raised on window focus regain: a tracked refresh only reports files
   * that were flagged dirty, and a flag can go missing while the window is in the
   * background, when a watcher event never arrives or a batch is dropped by a dispose.
   * The scan reconciles from disk instead. Also raised when an ignore or view file
   * changes, since only a scan rebuilds the ignored set.
   *
   * Counted rather than flagged: a scan that is in flight when the window is blurred
   * and refocused again must not satisfy that second request, since files may have
   * changed after the scan read the disk. A refresh scans while the two counters
   * differ and, on success, marks only the request it started with as completed. A
   * failed scan marks nothing, so the next refresh retries it. See
   * {@link monitorFocusChanges}.
   */
  private scanRequested = 0;
  private scanCompleted = 0;
  /**
   * The scan request raised by the last ignore or view file change. Until a scan at
   * least that recent completes, the ignored set reflects the old rules, so the
   * watcher passes changes in it on to Lore rather than dropping them.
   */
  private rulesChangeScanRequest = 0;

  private windowFocusState: boolean;

  private disposables: vscode.Disposable[] = [];

  private isDisposing = false;

  private revisionFileStore: RevisionFileStore;

  private blameResolver: LoreBlameResolver;

  private updateHistoryTimestampsInterval: ReturnType<typeof setInterval>;

  private quickDiffProvider: LoreQuickDiffProvider;

  constructor(
    context: vscode.ExtensionContext,
    private readonly workspaceFolder: vscode.WorkspaceFolder,
    private readonly repoRootPath: string,
    private loreProvider: LoreProvider,
    private loreFileDecorationProvider: LoreFileDecorationProvider,
    private loreCommitHistoryProvider: LoreCommitHistoryProvider,
    private loreAssetHistoryProvider: LoreAssetHistoryProvider,
    private loreBranchListProvider: LoreBranchListProvider,
    private logger: vscode.LogOutputChannel
  ) {
    if (!this.loreProvider.initialized()) {
      throw new Error("Lore not initialized for this folder");
    }
    // Read rather than assumed: activation while the window is in the background
    // must still see the first real focus regain as a change.
    this.windowFocusState = vscode.window.state.focused;

    this.loreScm = vscode.scm.createSourceControl(
      overlay.scmProviderId,
      "Lore #" + this.getRepositoryId(),
      workspaceFolder.uri
    );

    // The history and branch views are shared by every repository in the workspace.
    // Register this one so they can group by repository when there are several.
    this.loreCommitHistoryProvider.addSourceControl(this);
    this.loreBranchListProvider.addSourceControl(this);

    const resourceGroupLabels = loreProvider.getResourceGroupLabels();
    this.changedResources = this.loreScm.createResourceGroup(
      "workingTree",
      resourceGroupLabels.workingTree
    );
    this.untrackedResources = this.loreScm.createResourceGroup(
      "untracked",
      resourceGroupLabels.untracked
    );
    this.stagedResources = this.loreScm.createResourceGroup(
      "index",
      resourceGroupLabels.index
    );

    [
      this.changedResources,
      this.untrackedResources,
      this.stagedResources,
    ].forEach((resourceGroup) => (resourceGroup.hideWhenEmpty = true));

    this.quickDiffProvider = new LoreQuickDiffProvider(
      loreProvider,
      this.repoRootPath,
      logger
    );
    this.loreScm.quickDiffProvider = this.quickDiffProvider;

    if (loreProvider.isCommitMsgEnabled()) {
      this.loreScm.inputBox.placeholder = vscode.l10n.t("Lore commit message");
      this.loreScm.acceptInputCommand = {
        command: "extension.lore-vs-code.commit",
        title: "Commit",
        arguments: [this.loreScm],
      };
    } else {
      this.loreScm.inputBox.enabled = false;
      this.loreScm.inputBox.visible = false;
    }

    this.dirtyPaths = new BatchThrottle<string>(
      () => this.fileDirtyThrottleDelay(),
      (paths) => this.flushDirtyPaths(paths),
      (e) => this.logger.error("markFilesDirty failed: " + (e as Error).message)
    );

    this.fileSystemWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceFolder, "**/*")
    );
    this.fileSystemWatcher.onDidChange(
      (uri) => this.onResourceChange(uri),
      context.subscriptions
    );
    this.fileSystemWatcher.onDidCreate(
      (uri) => this.onResourceChange(uri),
      context.subscriptions
    );
    this.fileSystemWatcher.onDidDelete(
      (uri) => this.onResourceChange(uri),
      context.subscriptions
    );

    context.subscriptions.push(this.loreScm);
    context.subscriptions.push(this.fileSystemWatcher);
    context.subscriptions.push(this.quickDiffProvider);

    this.loreProvider.onBusyStatusChanged((busy) =>
      this.updateOperationInProgressContext(busy)
    );

    this.loreProvider.onLoreStatusChanged((prevStatus, newStatus) => {
      this.updateChangedGroups(newStatus);
      if (
        prevStatus?.branch !== newStatus.branch ||
        prevStatus?.localRevision.hash !== newStatus.localRevision.hash
      ) {
        this.refreshStatusBar();
      }
      // The branch changed (e.g. after a switch): rebuild the branch tree from the
      // cached list so the active-branch highlight follows without a refetch. The
      // switch may have been to a branch created outside this extension (CLI,
      // UEFN), which the cache then does not contain — refetch in that case, and
      // let the onLoreBranchListChanged subscription below render the result.
      if (prevStatus && prevStatus.branch !== newStatus.branch) {
        const cachedBranches = this.loreProvider.cachedBranchList();
        if (
          cachedBranches?.some((branch) => branch.name === newStatus.branch)
        ) {
          this.loreBranchListProvider.emitBranchListChanged(
            cachedBranches,
            this
          );
        } else {
          void this.loreProvider
            .branchList()
            .catch((e) => this.logger.debug("Branch list refetch failed", e));
        }
      }
      const updatedUris = new Set<vscode.Uri>();
      if (prevStatus) {
        for (const change of [
          ...prevStatus.stagedChanges,
          ...prevStatus.unstagedChanges,
          ...prevStatus.untrackedChanges,
        ]) {
          const fsPath = path.join(this.repoRootPath, change.path);
          const uri = vscode.Uri.file(fsPath);
          updatedUris.add(uri);
        }
      }
      for (const change of [
        ...newStatus.stagedChanges,
        ...newStatus.unstagedChanges,
        ...newStatus.untrackedChanges,
      ]) {
        const fsPath = path.join(this.repoRootPath, change.path);
        const uri = vscode.Uri.file(fsPath);
        updatedUris.add(uri);
      }
      this.loreFileDecorationProvider.emitFileDecorationsChanged(
        Array.from(updatedUris)
      );
    });

    this.loreProvider.onIgnoredPathsChanged((uris) => {
      if (uris) {
        this.loreFileDecorationProvider.emitFileDecorationsChanged(uris);
      } else {
        this.loreFileDecorationProvider.emitAllFileDecorationsChanged();
      }
    });

    this.loreProvider.onLoreCommitHistoryChanged((history) => {
      this.refreshStatusBar();
      if (history) {
        this.loreCommitHistoryProvider.emitCommitHistoryChanged(history, this);
        this.loreAssetHistoryProvider.emitCommitHistoryChanged(history, this);
      }
    });

    this.loreProvider.onLoreBranchListChanged((branches) => {
      if (branches) {
        this.loreBranchListProvider.emitBranchListChanged(branches, this);
      }
    });
    void this.loreProvider
      .branchList()
      .catch((e) => this.logger.debug("Initial branch list fetch failed", e));

    this.updateHistoryTimestampsInterval = setInterval(() => {
      this.loreCommitHistoryProvider.refreshTreeItems();
      this.loreAssetHistoryProvider.refreshTreeItems();
      this.loreBranchListProvider.refreshTreeItems();
    }, 60000);

    this.revisionFileStore = new RevisionFileStore(
      loreProvider,
      this.repoRootPath,
      logger
    );
    this.blameResolver = new LoreBlameResolver(loreProvider, logger);

    this.monitorFocusChanges();

    this.loreProvider.setFeatureFlags();

    this.refreshStatusBar();

    this.loreProvider.onLoreRemoteChangeMonitorEvent(
      (prevChange, nextChange) => {
        this.logger.debug(
          "Remote change monitor event",
          prevChange,
          nextChange
        );
        if (
          nextChange &&
          nextChange.latestRevisionId !== prevChange?.latestRevisionId
        ) {
          this.debounceRefreshStatus(3000);
        }
      }
    );
    this.loreProvider.startRemoteChangeMonitoring();

    this.loreProvider.onStatusPollChanged(() => {
      this.debounceRefreshStatus();
    });
    const pollInterval = vscode.workspace
      .getConfiguration("lore-vs-code")
      .get<number>("statusPollInterval", 3000);
    this.loreProvider.startStatusPolling(pollInterval);

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("lore-vs-code.statusPollInterval")) {
          const newInterval = vscode.workspace
            .getConfiguration("lore-vs-code")
            .get<number>("statusPollInterval", 3000);
          this.loreProvider.startStatusPolling(newInterval);
        }
      })
    );

    this.initialScan = this.runInitialScan();
  }

  /**
   * Resolves when the scan started by the constructor has succeeded, or when the
   * source control is disposed before it could.
   */
  readonly initialScan: Promise<void>;

  /** Wakes a pending scan retry early, so dispose does not leave a timer behind. */
  private cancelInitialScanRetry?: () => void;

  /**
   * Runs the full scan until it succeeds. Exposed so a caller can reconcile the tree
   * on demand.
   *
   * This is the only automatic reconciliation for changes that predate activation —
   * nothing else can discover a file the watcher never saw — so a failure is retried,
   * with a doubling delay, rather than reported once and forgotten. No error dialog:
   * the scan is background work, and the provider has already logged the cause.
   */
  async runInitialScan(): Promise<void> {
    for (let attempt = 1; !this.isDisposing; attempt++) {
      const started = Date.now();
      this.logger.info(
        `Initial working-tree scan started (attempt ${attempt})`
      );
      try {
        await this.loreProvider.refreshStatus({
          preferOffline: true,
          scan: true,
        });
      } catch (e) {
        const delay = Math.min(
          INITIAL_SCAN_RETRY_MS * 2 ** (attempt - 1),
          MAX_INITIAL_SCAN_RETRY_MS
        );
        this.logger.error(
          `Initial working-tree scan failed (attempt ${attempt}), ` +
            `retrying in ${delay}ms: ${(e as Error).message}`
        );
        await this.sleepUnlessDisposed(delay);
        continue;
      }
      this.logger.info(
        `Initial working-tree scan finished in ${Date.now() - started}ms`
      );
      // Same follow-up as a debounced refresh; failures here are the history's own
      // concern and must not send the scan round again.
      try {
        if (this.loreProvider.isHistoryUpdateRequired()) {
          await this.loreProvider.history();
        }
        this.refreshStatusBar();
      } catch (e) {
        this.logger.error(
          "History refresh after scan failed: " + (e as Error).message
        );
      }
      return;
    }
  }

  private sleepUnlessDisposed(delay: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.cancelInitialScanRetry = undefined;
        resolve();
      }, delay);
      this.cancelInitialScanRetry = () => {
        clearTimeout(timer);
        this.cancelInitialScanRetry = undefined;
        resolve();
      };
    });
  }

  public static async fromPath(
    workspaceFolder: vscode.WorkspaceFolder,
    context: vscode.ExtensionContext,
    repoRootDir: string,
    workspaceRelativePath: string,
    loreFileDecorationProvider: LoreFileDecorationProvider,
    loreCommitHistoryProvider: LoreCommitHistoryProvider,
    loreAssetHistoryProvider: LoreAssetHistoryProvider,
    loreBranchListProvider: LoreBranchListProvider,
    logger: vscode.LogOutputChannel
  ): Promise<LoreSourceControl> {
    const config = vscode.workspace.getConfiguration("lore-vs-code");
    const developerOptions = config.get<object>("developerOptions", {});

    const loreProvider = await initializeLoreProvider(
      repoRootDir,
      workspaceRelativePath,
      logger,
      developerOptions
    );

    return new LoreSourceControl(
      context,
      workspaceFolder,
      repoRootDir,
      loreProvider,
      loreFileDecorationProvider,
      loreCommitHistoryProvider,
      loreAssetHistoryProvider,
      loreBranchListProvider,
      logger
    );
  }

  private refreshStatusBar() {
    const status = this.loreProvider.status();
    if (!status.branch) {
      return;
    }
    const activeRevision = this.loreProvider
      .cachedHistory()
      ?.find((revision) => revision.hash === status.localRevision.hash);
    const message = extractFirstRow(activeRevision?.message ?? "") || "";
    const tooltip = message
      ? vscode.l10n.t("Branch {0}\nRevision: {1}", status.branch, message)
      : vscode.l10n.t("Branch {0}", status.branch);

    this.loreScm.statusBarCommands = [
      {
        command: "workbench.scm.focus",
        title: `$(git-branch) ${status.branch}`,
        tooltip,
      },
    ];
  }

  private async refresh() {
    await this.loreProvider.refreshStatus();
    this.refreshStatusBar();
  }

  async stagePath(paths: string[]): Promise<void> {
    await this.loreProvider.stage(paths);
    try {
      await this.refresh();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async unstagePath(paths: string[]): Promise<void> {
    await this.loreProvider.unstage(paths);
    try {
      await this.refresh();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async stageAllChanges(): Promise<void> {
    const changedPaths = this.changedResources.resourceStates.map(
      (resource) => resource.resourceUri.fsPath
    );
    const addedPaths = this.untrackedResources.resourceStates.map(
      (resource) => resource.resourceUri.fsPath
    );
    await this.stagePath([...changedPaths, ...addedPaths]);
  }

  async unstageAllStaged(): Promise<void> {
    const paths = this.stagedResources.resourceStates.map(
      (resource) => resource.resourceUri.fsPath
    );
    await this.unstagePath(paths);
  }

  async commitStaged(message?: string): Promise<void> {
    await this.loreProvider.commit(message);
    try {
      await this.refresh();
      await this.loreProvider.history();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async pushCommits(): Promise<void> {
    await this.loreProvider.push();
    try {
      await this.refresh();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async pullCommits(): Promise<void> {
    await this.loreProvider.pull();
    try {
      await this.refresh();
      await this.loreProvider.history();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async switchToBranch(branchName: string): Promise<void> {
    const switched = await this.loreProvider.switchBranch(branchName);
    if (!switched) {
      return;
    }
    try {
      await this.refresh();
      await this.loreProvider.history();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async createBranch(branchName: string): Promise<void> {
    const created = await this.loreProvider.createBranch(branchName);
    if (!created) {
      return;
    }
    // branchCreate switches to the new branch. The status-change handler above
    // then refetches the branch list, since the new branch is not in the cache.
    try {
      await this.refresh();
      await this.loreProvider.history();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  async archiveBranch(branchName: string): Promise<void> {
    const archived = await this.loreProvider.archiveBranch(branchName);
    if (!archived) {
      return;
    }
    // Archiving another branch does not change the repository status, so nothing
    // re-renders the branch tree implicitly — refetch to drop the archived branch.
    await this.refreshBranchList();
  }

  /**
   * Refetch the branch list; the onLoreBranchListChanged subscription renders it.
   * Branches created or archived outside VS Code show up only after this.
   */
  async refreshBranchList(): Promise<void> {
    try {
      await this.loreProvider.branchList();
    } catch (e) {
      this.logger.error("Error refreshing branch list", e);
      vscode.window.showErrorMessage(
        "Failed to refresh branch list: " + errorMessage(e)
      );
    }
  }

  async revertPath(paths: string[]): Promise<void> {
    // One call, so that the provider checks the whole selection before it touches any
    // of it. LoreLibProvider reverts untracked paths the same way as tracked ones.
    try {
      await this.loreProvider.revert(paths);
    } catch (e) {
      this.logger.error("Failed to revert files", e);
      vscode.window.showErrorMessage("Failed to revert: " + errorMessage(e));
    }

    try {
      await this.refresh();
    } catch (e) {
      this.logger.error("Error refreshing status", e);
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(e)
      );
    }
  }

  /**
   * Every path a revert of `paths` writes to. Reverting a move also restores or resets
   * its origin, so the origin is listed alongside the destination.
   */
  revertTargets(paths: string[]): string[] {
    const resourceByPath = new Map(
      (
        [
          ...this.changedResources.resourceStates,
          ...this.stagedResources.resourceStates,
          ...this.untrackedResources.resourceStates,
        ] as LoreResourceState[]
      ).map((resource) => [resource.resourceUri.fsPath, resource])
    );
    // Each origin follows its destination, so a truncated list still shows the pair.
    const targets = new Set<string>();
    for (const filePath of paths) {
      targets.add(filePath);
      const resource = resourceByPath.get(filePath);
      if (resource?.changeType === LoreChangeType.MOVE && resource.fromPath) {
        targets.add(path.join(this.repoRootPath, resource.fromPath));
      }
    }
    return [...targets];
  }

  getAllChangedPaths(): string[] {
    return [
      ...this.changedResources.resourceStates,
      ...this.stagedResources.resourceStates,
      ...this.untrackedResources.resourceStates,
    ].map((resource) => resource.resourceUri.fsPath);
  }

  getRevisionFile(localPath: string, revision?: string): Promise<string> {
    return this.revisionFileStore.getRevisionFile(localPath, revision);
  }

  getWorkspaceFolder(): vscode.WorkspaceFolder {
    return this.workspaceFolder;
  }

  getRepoRootPath(): string {
    return this.repoRootPath;
  }

  getSourceControl(): vscode.SourceControl {
    return this.loreScm;
  }

  getLoreProvider(): LoreProvider {
    return this.loreProvider;
  }

  getBlameResolver(): LoreBlameResolver {
    return this.blameResolver;
  }

  getRepositoryId(): string {
    if (!this.loreProvider.initialized()) {
      return "";
    }
    return this.loreProvider.status().repositoryId;
  }

  onResourceChange(_uri: vscode.Uri): void {
    if (this.loreProvider.isFilterFileUri(_uri)) {
      // Only a full scan rebuilds the ignored set, so new rules need one. The ignore
      // file is also tracked, so it is flagged below; the view file is not.
      this.rulesChangeScanRequest = ++this.scanRequested;
      this.debounceRefreshStatus();
    }
    const ignoredPathsStale = this.scanCompleted < this.rulesChangeScanRequest;
    if (this.loreProvider.fileChangeMonitorIgnore(_uri, !ignoredPathsStale)) {
      return;
    }
    this.logger.debug(`onResourceChange ${_uri.toString()}`);
    // Mark touched files dirty (throttled):
    this.dirtyPaths.add(_uri.fsPath);
  }

  /**
   * Hands a batch of changed paths to Lore, then schedules the status refresh that
   * reports them. Runs from the throttle's timer. Exposed for tests and for callers
   * that need the flags current before an operation.
   *
   * A batch is never dropped. Deferred while another Lore command is in flight: the
   * command may itself be rewriting the working tree (a revert, a branch switch), and
   * flagging paths under it would race its own update of the staged state. This only
   * covers commands issued by this extension; a `lore` run from a terminal is invisible
   * here. Requeued when the library call fails: a tracked-state refresh can only report
   * paths that were flagged, so a batch lost here would leave a changed file invisible
   * until it changed again or the window reloaded. Either way the paths go back into
   * the throttle and are retried at the next window — after a failure, a lengthening
   * one. A flag that stays deferred for a long time — a call parked on a notification
   * or a login backoff — is what the focus-regain scan in {@link monitorFocusChanges}
   * is there to catch up on.
   */
  async flushDirtyPaths(paths: string[]): Promise<void> {
    if (this.isDisposing || paths.length === 0) {
      return;
    }
    if (this.loreProvider.isBusy()) {
      paths.forEach((p) => this.dirtyPaths.add(p));
      return;
    }
    try {
      await this.loreProvider.markFilesDirty(paths);
    } catch (e) {
      this.dirtyFlushFailures++;
      this.logger.error(
        `markFilesDirty failed for ${paths.length} path(s), attempt ` +
          `${this.dirtyFlushFailures}, retrying in ${this.fileDirtyThrottleDelay()}ms: ` +
          (e as Error).message
      );
      paths.forEach((p) => this.dirtyPaths.add(p));
      return;
    }
    this.dirtyFlushFailures = 0;
    // The status fetch is what makes the flagged files visible in the UI.
    this.debounceRefreshStatus();
  }

  /**
   * Quiet period before a status refresh is scheduled. Read per call rather than cached,
   * so a change to `lore-vs-code.statusDebounceInterval` applies without a window reload —
   * unlike the native concurrency caps, nothing here is fixed by the library's first call.
   */
  private defaultDebounceDelay(): number {
    return resolveStatusDebounce(
      vscode.workspace
        .getConfiguration("lore-vs-code")
        .get<number>("statusDebounceInterval", DEFAULT_STATUS_DEBOUNCE_MS)
    );
  }

  /**
   * Window over which watcher events are batched; read per call for the same reason.
   * Doubled per consecutive flush failure, up to {@link MAX_FILE_DIRTY_RETRY_MS}.
   */
  private fileDirtyThrottleDelay(): number {
    const configured = resolveFileDirtyThrottle(
      vscode.workspace
        .getConfiguration("lore-vs-code")
        .get<number>(
          "fileDirtyThrottleInterval",
          DEFAULT_FILE_DIRTY_THROTTLE_MS
        )
    );
    return Math.min(
      configured * 2 ** this.dirtyFlushFailures,
      MAX_FILE_DIRTY_RETRY_MS
    );
  }

  debounceRefreshStatus(delay = this.defaultDebounceDelay()) {
    if (this.debounceTimeout) {
      clearTimeout(this.debounceTimeout);
    }
    if (!this.isDisposing) {
      this.debounceTimeout = setTimeout(() => {
        if (this.loreProvider.isBusy()) {
          // if there is another Lore command in flight, debounce again with the same delay
          this.debounceRefreshStatus(delay);
        } else {
          this.tryRefreshStatus();
        }
      }, delay);
    }
  }

  async tryRefreshStatus(): Promise<void> {
    const scanRequest = this.scanRequested;
    const scan = scanRequest !== this.scanCompleted;
    try {
      await this.loreProvider.refreshStatus(scan ? { scan: true } : undefined);
      if (scan) {
        // A request raised while the scan was in flight leaves the counters apart.
        this.scanCompleted = scanRequest;
      }
      if (this.loreProvider.isHistoryUpdateRequired()) {
        await this.loreProvider.history();
      }
      this.refreshStatusBar();
    } catch (ex) {
      vscode.window.showErrorMessage(
        "Failed to refresh status: " + errorMessage(ex)
      );
    }
  }

  async tryRefreshHistory(args?: HistoryArgs): Promise<void> {
    try {
      await this.loreProvider.history(args);
    } catch (ex) {
      vscode.window.showErrorMessage(
        "Failed to refresh history: " + errorMessage(ex)
      );
    }
  }

  /** This is where the source control determines, which documents were updated, removed, and added. */
  updateChangedGroups(loreStatus: LoreRepositoryState) {
    const changedResources: vscode.SourceControlResourceState[] = [];
    const stagedResources: vscode.SourceControlResourceState[] = [];
    const untrackedResources: vscode.SourceControlResourceState[] = [];

    const fileExtFilter = this.loreProvider.getFileExtFilter();
    for (const change of loreStatus.unstagedChanges) {
      if (
        !fileExtFilter ||
        change.path.toLocaleLowerCase().endsWith(fileExtFilter)
      ) {
        const uri = vscode.Uri.file(path.join(this.repoRootPath, change.path));

        const resourceState = this.toSourceControlResourceState(uri, change);
        changedResources.push(resourceState);
      }
    }

    for (const change of loreStatus.stagedChanges) {
      if (
        !fileExtFilter ||
        change.path.toLocaleLowerCase().endsWith(fileExtFilter)
      ) {
        const uri = vscode.Uri.file(path.join(this.repoRootPath, change.path));

        const resourceState = this.toSourceControlResourceState(uri, change);
        stagedResources.push(resourceState);
      }
    }

    for (const change of loreStatus.untrackedChanges) {
      if (
        !fileExtFilter ||
        change.path.toLocaleLowerCase().endsWith(fileExtFilter)
      ) {
        const uri = vscode.Uri.file(path.join(this.repoRootPath, change.path));

        const resourceState = this.toSourceControlResourceState(uri, change);
        untrackedResources.push(resourceState);
      }
    }

    this.changedResources.resourceStates = changedResources;
    this.stagedResources.resourceStates = stagedResources;
    this.untrackedResources.resourceStates = untrackedResources;

    const labels = this.loreProvider.getResourceGroupLabels();
    this.changedResources.label = resourceGroupLabel(
      labels.workingTree,
      changedResources.length,
      loreStatus.unstagedChanges.length
    );
    this.stagedResources.label = resourceGroupLabel(
      labels.index,
      stagedResources.length,
      loreStatus.stagedChanges.length
    );
    this.untrackedResources.label = resourceGroupLabel(
      labels.untracked,
      untrackedResources.length,
      loreStatus.untrackedChanges.length
    );

    // The number shown over the left hand side menu item:
    this.loreScm.count =
      this.changedResources.resourceStates.length +
      this.stagedResources.resourceStates.length +
      this.untrackedResources.resourceStates.length;
  }

  toSourceControlResourceState(
    docUri: vscode.Uri,
    change: LoreChange
  ): vscode.SourceControlResourceState {
    const command: vscode.Command = workingTreeDiffCommand(
      this.diffCommandContext(),
      this.loreProvider.status().localRevision.hash,
      docUri,
      change
    );

    const resourceState = new LoreResourceState(
      docUri,
      change.type,
      command,
      this.getRepositoryId(),
      undefined,
      change.fromPath
    );

    return resourceState;
  }

  selectAssetRevisionDiffCommand(
    selectedRevision: LoreRevisionAsset,
    prevRevision: LoreRevisionAsset | null
  ): vscode.Command | null {
    return assetRevisionDiffCommand(
      this.diffCommandContext(),
      selectedRevision,
      prevRevision
    );
  }

  private diffCommandContext(): DiffCommandContext {
    return {
      repositoryId: this.getRepositoryId(),
      repoRootPath: this.repoRootPath,
      quickDiffProvider: this.quickDiffProvider,
    };
  }

  updateOperationInProgressContext(operationInProgress: boolean) {
    vscode.commands.executeCommand(
      "setContext",
      "lore.OperationInProgress",
      operationInProgress
    );
  }

  getCommitHistoryProvider() {
    return this.loreCommitHistoryProvider;
  }

  getAssetHistoryProvider() {
    return this.loreAssetHistoryProvider;
  }

  getBranchListProvider() {
    return this.loreBranchListProvider;
  }

  monitorFocusChanges() {
    const onWindowStateChanged = (state: vscode.WindowState) => {
      if (state.focused !== this.windowFocusState) {
        this.logger.debug("Window focus changed: " + state.focused);
        this.windowFocusState = state.focused;
        if (state.focused) {
          // While the window was unfocused the parent branch may have advanced out of
          // band — a sync from a terminal, or from UEFN — which does not change this
          // branch's own revision and so does not move the branch-diff cache key.
          this.loreProvider.invalidateBranchDiffCache();
          // Files may also have changed out of band without being flagged; have the
          // refresh scan the working tree rather than trust the tracked state.
          this.scanRequested++;
          this.debounceRefreshStatus(5000);
        }
      }
    };

    vscode.window.onDidChangeWindowState(
      onWindowStateChanged,
      this.disposables
    );
  }

  dispose() {
    this.isDisposing = true;
    this.cancelInitialScanRetry?.();
    this.dirtyPaths.dispose();
    clearTimeout(this.debounceTimeout);
    clearInterval(this.updateHistoryTimestampsInterval);
    this.disposables.forEach((disposable) => disposable.dispose());
    this.fileSystemWatcher.dispose();
    this.loreScm.dispose();
    this.loreCommitHistoryProvider.removeSourceControl(this);
    this.loreBranchListProvider.removeSourceControl(this);
    this.loreProvider.dispose();
    this.revisionFileStore.dispose();
  }

  async teardownAsync(): Promise<void> {
    return this.loreProvider.teardownAsync();
  }

  async postTeardownAsync(): Promise<void> {
    return this.loreProvider.postTeardownAsync();
  }
}
