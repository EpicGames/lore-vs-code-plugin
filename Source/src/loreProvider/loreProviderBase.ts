// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { LogOutputChannel, Uri, commands, env, l10n, window } from "vscode";
import {
  LoreBranch,
  LoreBranchDiff,
  LoreBranchListChangedCallback,
  LoreBusyStatusChangedCallback,
  LoreIgnoredPathsChangedCallback,
  LoreRemoteChangeMonitorEventCallback,
  LoreRemoteChangeMonitorEvent,
  LoreCommitHistoryChangedCallback,
  LoreFileAuditOptions,
  LoreFileAuditRange,
  LoreProvider,
  LoreRepositoryState,
  LoreRevision,
  LoreRevisionAsset,
  LoreRevisionDetails,
  LoreRevisionObject,
  LoreStatusChangedCallback,
  ExecLoreOptions,
  HistoryArgs,
} from "./loreProvider";

export const MAX_LOGIN_FAILURE_COUNT = 8;
export const EXTERNAL_RELOGIN_WAIT_TIME = 5000; // milliseconds

export interface RelativeTimeFormatCutoffEntry {
  unit: Intl.RelativeTimeFormatUnit;
  dividerMs: number;
}

const relativeTimeFormatCutoff: RelativeTimeFormatCutoffEntry[] = [
  { unit: "year", dividerMs: 365 * 24 * 60 * 60 * 1000 },
  { unit: "month", dividerMs: (365 * 24 * 60 * 60 * 1000) / 12 },
  { unit: "week", dividerMs: 24 * 60 * 60 * 1000 * 7 },
  { unit: "day", dividerMs: 24 * 60 * 60 * 1000 },
  { unit: "hour", dividerMs: 60 * 60 * 1000 },
  { unit: "minute", dividerMs: 60 * 1000 },
  { unit: "second", dividerMs: 1000 },
];

export abstract class LoreProviderBase implements LoreProvider {
  protected latestState: LoreRepositoryState | null;
  protected latestHistory?: LoreRevision[];
  protected latestHistoryBranchTip?: string;
  /** Deduped branch list, sorted by branch name. */
  protected latestBranchList?: LoreBranch[];
  protected isHistoryStale = true;
  protected latestRemoteChangeMonitorEvent?: LoreRemoteChangeMonitorEvent;
  protected busy: boolean = false;
  protected onBusyStatusChangedCallbacks: LoreBusyStatusChangedCallback[] = [];
  protected onLoreStatusChangedCallbacks: LoreStatusChangedCallback[] = [];
  protected onLoreCommitHistoryChangedCallbacks: LoreCommitHistoryChangedCallback[] =
    [];
  protected onLoreBranchListChangedCallbacks: LoreBranchListChangedCallback[] =
    [];
  protected onLoreRemoteChangeMonitorEventCallbacks: LoreRemoteChangeMonitorEventCallback[] =
    [];
  protected onIgnoredPathsChangedCallbacks: LoreIgnoredPathsChangedCallback[] =
    [];
  protected isDisposing: boolean = false;
  protected uriDenylist: Uri[] = [];
  protected loginFailures = 0;
  protected fileExtFilter: string = "";
  protected commitsFileExtFilter: string = "";
  protected dateTimeFormatter = new Intl.RelativeTimeFormat(env.language, {
    localeMatcher: "best fit",
    numeric: "auto",
    style: "long",
  });
  protected useExternalReauth = false;
  protected featureFlags: string[] = [];

  constructor(
    protected repoRootPath: string,
    protected workspaceRelativePath: string,
    protected logger: LogOutputChannel
  ) {
    this.latestState = null;
  }

  initialized(): boolean {
    return !!this.latestState;
  }

  status(): LoreRepositoryState {
    return this.latestState!;
  }

  async onReloginCompleted() {}

  async handleLoginError(_e: unknown) {
    this.loginFailures++;
    if (this.loginFailures > MAX_LOGIN_FAILURE_COUNT) {
      this.logger.error(
        "Authentication failed too many times. Not trying again."
      );
      window.showErrorMessage(
        l10n.t(
          "Could not log in to Lore. Lore extension features are disabled."
        )
      );
      throw new Error("Authentication failed");
    }

    if (this.isUsingExternalReauthentication()) {
      // External reauth: Wait for external auth to renew the token and retry. If waiting fails, trigger VS Code side reauth as a final fallback.
      if (this.loginFailures === MAX_LOGIN_FAILURE_COUNT) {
        this.logger.debug(
          "External authentication timed out, trying internal reauth"
        );
        this.useExternalReauth = false;
        return await this.handleLoginErrorInternalReauth();
      }
      return await this.handleLoginErrorExternalReauth();
    }
    return await this.handleLoginErrorInternalReauth();
  }

  async handleLoginErrorExternalReauth() {
    this.logger.debug(
      "Authentication token not valid, waiting for external relogin"
    );
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        EXTERNAL_RELOGIN_WAIT_TIME * Math.pow(2, this.loginFailures)
      )
    );
    await this.onReloginCompleted();
    return true;
  }

  async handleLoginErrorInternalReauth() {
    this.logger.debug("Authentication token not valid, triggering relogin");
    const reauthButton = l10n.t("Reauthenticate");
    const selection = await window.showInformationMessage(
      l10n.t("Not logged in to Lore. Please reauthenticate."),
      reauthButton
    );
    if (selection === reauthButton) {
      this.logger.debug("Reauth pressed, executing command");
      await commands.executeCommand("extension.lore-vs-code.auth", this);
      await this.onReloginCompleted();
      return true;
    }
    return false;
  }

  async handleOfflineError(_e: unknown) {
    this.logger.debug("Server not available");
    const retryButton = l10n.t("Retry");
    const selection = await window.showInformationMessage(
      l10n.t(
        "The Lore server is not available. Lore features are temporarily disabled."
      ),
      retryButton
    );
    if (selection === retryButton) {
      this.logger.debug("Retry pressed, retrying");
      return true;
    }
    return false;
  }

  abstract providerId(): string;

  abstract refreshStatus(
    options?: ExecLoreOptions
  ): Promise<LoreRepositoryState>;

  abstract markFilesDirty(
    paths: string[],
    options?: ExecLoreOptions
  ): Promise<void>;

  abstract stage(paths: string[], options?: ExecLoreOptions): Promise<boolean>;

  abstract unstage(
    paths: string[],
    options?: ExecLoreOptions
  ): Promise<boolean>;

  abstract commit(
    message?: string,
    options?: ExecLoreOptions
  ): Promise<boolean>;

  abstract push(options?: ExecLoreOptions): Promise<boolean>;

  abstract pull(options?: ExecLoreOptions): Promise<boolean>;

  abstract history(
    args?: HistoryArgs,
    options?: ExecLoreOptions
  ): Promise<LoreRevision[]>;

  abstract revert(paths: string[], options?: ExecLoreOptions): Promise<boolean>;

  abstract revertUntracked(
    paths: string[],
    options?: ExecLoreOptions
  ): Promise<boolean>;

  isHistoryUpdateRequired(): boolean {
    return this.isHistoryStale || !this.latestHistory;
  }

  cachedHistory(): LoreRevision[] | undefined {
    return this.latestHistory;
  }

  historyBranchTip(): string | undefined {
    return this.latestHistoryBranchTip;
  }

  abstract branchList(options?: ExecLoreOptions): Promise<LoreBranch[]>;

  abstract setRemoteBranchesIncluded(included: boolean): void;

  cachedBranchList(): LoreBranch[] | undefined {
    return this.latestBranchList;
  }

  abstract switchBranch(
    branch: string,
    options?: ExecLoreOptions
  ): Promise<boolean>;

  abstract createBranch(
    branch: string,
    options?: ExecLoreOptions
  ): Promise<boolean>;

  abstract archiveBranch(
    branch: string,
    options?: ExecLoreOptions
  ): Promise<boolean>;

  abstract branchDiff(
    sourceBranch: string,
    targetBranch: string,
    options?: ExecLoreOptions
  ): Promise<LoreBranchDiff>;

  abstract historyRevisionAssets(
    revision: LoreRevision,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionAsset[]>;

  abstract assetHistory(
    path: string,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionAsset[]>;

  abstract fileInfo(
    path: string,
    revision: string,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionObject>;

  abstract saveRevision(
    path: string,
    outputPath: string,
    revision?: string,
    options?: ExecLoreOptions
  ): Promise<void>;

  abstract fileAudit(
    absolutePath: string,
    revision: string,
    onRange: (range: LoreFileAuditRange) => void,
    options?: LoreFileAuditOptions
  ): Promise<void>;

  abstract revisionDetails(revision: string): Promise<LoreRevisionDetails>;

  abstract userDisplayNames(userIds: string[]): Promise<Map<string, string>>;

  abstract login(options?: ExecLoreOptions): Promise<boolean>;

  abstract isLoginError(e: unknown): boolean;

  abstract isOfflineError(e: unknown): boolean;

  abstract isNotFoundError(e: unknown): boolean;

  abstract startRemoteChangeMonitoring(): void;

  abstract stopRemoteChangeMonitoring(): void;

  onStatusPollChanged(_callback: () => void): void {}

  invalidateBranchDiffCache(): void {}

  startStatusPolling(_intervalMs: number): void {}

  stopStatusPolling(): void {}

  onBusyStatusChanged(callback: LoreBusyStatusChangedCallback): void {
    this.onBusyStatusChangedCallbacks.push(callback);
    callback(this.busy);
  }

  clearOnBusyStatusChanged(callback: LoreBusyStatusChangedCallback): void {
    this.onBusyStatusChangedCallbacks =
      this.onBusyStatusChangedCallbacks.filter((cb) => cb !== callback);
  }

  protected emitOnBusyStatusChanged(status: boolean) {
    this.busy = status;
    this.onBusyStatusChangedCallbacks.forEach((cb) => {
      cb(this.busy);
    });
  }

  onLoreStatusChanged(callback: LoreStatusChangedCallback): void {
    this.onLoreStatusChangedCallbacks.push(callback);
    callback(null, this.latestState!);
  }

  clearOnLoreStatusChanged(callback: LoreStatusChangedCallback): void {
    this.onLoreStatusChangedCallbacks =
      this.onLoreStatusChangedCallbacks.filter((cb) => cb !== callback);
  }

  protected emitOnLoreStatusChanged(prevState?: LoreRepositoryState | null) {
    this.onLoreStatusChangedCallbacks.forEach((cb) => {
      cb(prevState ?? null, this.latestState!);
    });
  }

  onLoreCommitHistoryChanged(callback: LoreCommitHistoryChangedCallback): void {
    this.onLoreCommitHistoryChangedCallbacks.push(callback);
    callback(this.latestHistory);
  }

  clearOnLoreCommitHistoryChanged(
    callback: LoreCommitHistoryChangedCallback
  ): void {
    this.onLoreCommitHistoryChangedCallbacks =
      this.onLoreCommitHistoryChangedCallbacks.filter((cb) => cb !== callback);
  }

  protected emitOnLoreCommitHistoryChanged() {
    this.onLoreCommitHistoryChangedCallbacks.forEach((cb) => {
      cb(this.latestHistory);
    });
  }

  onLoreBranchListChanged(callback: LoreBranchListChangedCallback): void {
    this.onLoreBranchListChangedCallbacks.push(callback);
    callback(this.latestBranchList);
  }

  clearOnLoreBranchListChanged(callback: LoreBranchListChangedCallback): void {
    this.onLoreBranchListChangedCallbacks =
      this.onLoreBranchListChangedCallbacks.filter((cb) => cb !== callback);
  }

  protected emitOnLoreBranchListChanged() {
    this.onLoreBranchListChangedCallbacks.forEach((cb) => {
      cb(this.latestBranchList);
    });
  }

  onLoreRemoteChangeMonitorEvent(
    callback: LoreRemoteChangeMonitorEventCallback
  ): void {
    this.onLoreRemoteChangeMonitorEventCallbacks.push(callback);
    callback(null, this.latestRemoteChangeMonitorEvent ?? null);
  }

  clearOnLoreRemoteChangeMonitorEvent(
    callback: LoreRemoteChangeMonitorEventCallback
  ): void {
    this.onLoreRemoteChangeMonitorEventCallbacks =
      this.onLoreRemoteChangeMonitorEventCallbacks.filter(
        (cb) => cb !== callback
      );
  }

  protected emitOnLoreRemoteChangeMonitorEvent(
    prevRemoteChangeEvent: LoreRemoteChangeMonitorEvent | null
  ) {
    this.onLoreRemoteChangeMonitorEventCallbacks.forEach((cb) => {
      cb(prevRemoteChangeEvent, this.latestRemoteChangeMonitorEvent ?? null);
    });
  }

  fileChangeMonitorIgnore(uri: Uri, _skipIgnoredPaths = true): boolean {
    if (this.uriDenylist.some((deniedUri) => uri.path === deniedUri.path)) {
      return true;
    }
    return false;
  }

  isPathIgnored(_uri: Uri): boolean {
    return false;
  }

  isFilterFileUri(_uri: Uri): boolean {
    return false;
  }

  onIgnoredPathsChanged(callback: LoreIgnoredPathsChangedCallback): void {
    this.onIgnoredPathsChangedCallbacks.push(callback);
  }

  protected emitOnIgnoredPathsChanged(uris?: Uri[]) {
    this.onIgnoredPathsChangedCallbacks.forEach((cb) => {
      cb(uris);
    });
  }

  abstract isCommitMsgEnabled(): boolean;

  isUsingExternalReauthentication(): boolean {
    return this.useExternalReauth;
  }

  abstract setFeatureFlags(): void;

  isFeatureFlagEnabled(flag: string): boolean {
    return this.featureFlags.includes(flag);
  }

  abstract getResourceGroupLabels(): Record<
    "workingTree" | "untracked" | "index",
    string
  >;

  public setFileExtFilter(filter: string): void {
    try {
      this.fileExtFilter = filter;
      this.emitOnLoreStatusChanged(null);
    } catch (e) {
      this.logger.error("err", e);
    }
  }

  public getFileExtFilter(): string {
    return this.fileExtFilter;
  }

  public setCommitsFileExtFilter(filter: string): void {
    try {
      this.commitsFileExtFilter = filter;
      this.emitOnLoreCommitHistoryChanged();
    } catch (e) {
      this.logger.error("err", e);
    }
  }

  public getCommitsFileExtFilter(): string {
    return this.commitsFileExtFilter;
  }

  getWorkspaceRelativePath(): string {
    return this.workspaceRelativePath;
  }

  getRelativeDateTimeStr(date?: Date): string {
    if (!date) {
      return "";
    }
    const diffMs = date.valueOf() - Date.now();
    const diffMsAbs = Math.abs(diffMs);
    let resolution = relativeTimeFormatCutoff.find(
      (cutoff) => diffMsAbs > cutoff.dividerMs
    );
    if (!resolution) {
      resolution =
        relativeTimeFormatCutoff[relativeTimeFormatCutoff.length - 1]; // use seconds if diff less than second
    }
    return this.dateTimeFormatter.format(
      Math.round(diffMs / resolution.dividerMs),
      resolution.unit
    );
  }

  parseDeveloperOption<T>(
    developerOptions: object,
    key: string,
    defaultValue: T
  ) {
    const value = (developerOptions as Record<string, unknown>)[key];
    if (value !== undefined) {
      return value as T;
    }
    return defaultValue;
  }

  isBusy(): boolean {
    return this.busy;
  }

  dispose() {
    this.stopRemoteChangeMonitoring();
    this.isDisposing = true;
    this.onLoreStatusChangedCallbacks = [];
    this.onBusyStatusChangedCallbacks = [];
    this.onLoreCommitHistoryChangedCallbacks = [];
    this.onLoreBranchListChangedCallbacks = [];
    this.onLoreRemoteChangeMonitorEventCallbacks = [];
    this.onIgnoredPathsChangedCallbacks = [];
  }

  async teardownAsync(): Promise<void> {
    if (!this.busy) {
      this.logger.debug("Teardown immediately");
      return;
    }
    return new Promise((resolve) => {
      this.logger.debug("Waiting for async teardown");
      this.onBusyStatusChanged((busy) => {
        if (!busy) {
          this.logger.debug("Async teardown completed");
          resolve();
          this.onBusyStatusChangedCallbacks = [];
        }
      });
    });
  }

  async postTeardownAsync(): Promise<void> {}
}
