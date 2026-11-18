// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { Disposable, Uri } from "vscode";

export interface LoreRevision {
  hash: string;
  revisionNumber?: number;
  date?: Date; // Date?
  message?: string;
}

export interface LoreRevisionAsset {
  id: string;
  path: string;
  hash: string;
  date?: Date;
  size: number;
  name: string;
  class: string;
  type: LoreChangeType;
  revision: string;
  revisionMessage?: string;
  /**
   * Repository-relative path the file came from, for a {@link LoreChangeType.MOVE} or a
   * {@link LoreChangeType.COPY}. Empty for every other change type.
   */
  fromPath: string;
}

export enum LoreChangeType {
  ADD = "A",
  MODIFY = "M",
  DELETE = "D",
  STAGE = "S",
  CONFLICT = "C",
  MOVE = "V",
  /**
   * Lore labels a copy `C`, the same letter as a conflict — the two are told apart by
   * colour (copy is yellow, conflict is red). The enum value has to stay unique because
   * it keys the per-change-type record lookups and travels in `lore:` URIs, so the
   * letter shown to the user comes from a separate map rather than from this value.
   */
  COPY = "CP",
}

export interface LoreChange {
  type: LoreChangeType;
  path: string;
  /**
   * Repository-relative path the file came from, for a {@link LoreChangeType.MOVE} or a
   * {@link LoreChangeType.COPY}. Undefined for every other change type, and also for a
   * move or copy that reached us through a source that does not report it.
   */
  fromPath?: string;
  /**
   * Set when this change is a branch-diff conflict. {@link type} then carries
   * the change relative to the target tip, derived from both sides' actions —
   * a tip that deleted the path has no content to diff, so the type has to say
   * which tips still hold content — and the conflict itself is surfaced through
   * the decoration instead.
   */
  conflict?: boolean;
}

export type LoreBusyStatusChangedCallback = (busy: boolean) => void;

export enum LoreBranchCategory {
  DEFAULT = "",
  PERSONAL = "personal",
}
const branchCategories = new Map<string, LoreBranchCategory>([
  ["", LoreBranchCategory.DEFAULT],
  ["personal", LoreBranchCategory.PERSONAL],
]);

/**
 * The category of a branch as reported by the server, which can send any text: on a
 * plain object `constructor` would resolve to the inherited function.
 */
export const toBranchCategory = (category: string): LoreBranchCategory =>
  branchCategories.get(category) ?? LoreBranchCategory.DEFAULT;

/**
 * Result of a branch diff: the changes, plus the exact revisions the library
 * compared.
 */
export interface LoreBranchDiff {
  changes: LoreChange[];
  /** Revision of the source branch the diff compared. */
  sourceRevision: string;
  /** Revision of the target branch the diff compared. */
  targetRevision: string;
}

export interface LoreBranch {
  id: string;
  name: string;
  category: LoreBranchCategory;
  /** Latest revision the branch points at. */
  latest: string;
  /**
   * Ids of the ancestor branches, immediate parent first, root last. Empty for a
   * root branch. Kept as the full chain rather than just the parent: an ancestor
   * may since have been deleted, and a consumer then needs the next one up.
   */
  ancestorIds: string[];
  creator: string;
  created?: Date;
  /** Archived in the local repository. */
  archived: boolean;
  /** Listed in the local repository. A branch can be both local and remote. */
  local: boolean;
  /** Listed on the remote. */
  remote: boolean;
}

export interface LoreRepositoryState {
  repositoryId: string;
  branch: string;
  branchCategory: LoreBranchCategory;
  /**
   * The revision the changes are listed against. On a personal branch that is the
   * branch point, not the revision the workspace is synced to: see
   * {@link LoreRepositoryState.syncedRevision}.
   */
  localRevision: LoreRevision;
  /**
   * Set on a personal branch, whose changes are listed against the branch point: the
   * revision the workspace is synced to, which holds the branch's own commits.
   * Otherwise {@link localRevision} is that revision.
   */
  syncedRevision?: LoreRevision;
  /**
   * Set on a personal branch: the files Lore reports untracked, without the files the
   * branch added and committed, which {@link untrackedChanges} lists as well.
   */
  syncedUntrackedChanges?: LoreChange[];
  /**
   * Set on a personal branch: the unstaged changes Lore reports, before
   * {@link unstagedChanges} recasts them against the branch point.
   */
  syncedUnstagedChanges?: LoreChange[];
  remoteRevision?: LoreRevision;
  stagedRevision?: LoreRevision;
  stagedChanges: LoreChange[];
  unstagedChanges: LoreChange[];
  untrackedChanges: LoreChange[];
  revisionMergedParentBranch?: string;
}

export type LoreRevisionObjectType = "file" | "directory";
export interface LoreRevisionObject {
  path: string;
  type: LoreRevisionObjectType;
  hash: string;
}

export type LoreStatusChangedCallback = (
  prevStatus: LoreRepositoryState | null,
  newStatus: LoreRepositoryState
) => void;

export type LoreCommitHistoryChangedCallback = (
  history?: LoreRevision[]
) => void;

export type LoreBranchListChangedCallback = (branches?: LoreBranch[]) => void;

/** `uris` lists the paths that became ignored, or is undefined when any path may have changed. */
export type LoreIgnoredPathsChangedCallback = (uris?: Uri[]) => void;

export interface LoreRemoteChangeMonitorEvent {
  timestamp: string;
  latestRevisionId: string;
  changedPaths: string[];
  flags: number[];
}

export type LoreRemoteChangeMonitorEventCallback = (
  change: LoreRemoteChangeMonitorEvent | null,
  previousChange: LoreRemoteChangeMonitorEvent | null
) => void;

/** Mirrors the library's `LoreFileAuditOutcome`. */
export enum LoreFileAuditOutcome {
  ATTRIBUTED = "attributed",
  UNCOMMITTED = "uncommitted",
  BUDGET_EXHAUSTED = "budgetExhausted",
  OBLITERATED = "obliterated",
  BINARY_IN_HISTORY = "binaryInHistory",
  LINK_UNAVAILABLE = "linkUnavailable",
  CONTENT_UNAVAILABLE = "contentUnavailable",
  UNRESOLVED = "unresolved",
}

/**
 * A run of consecutive lines that share one attribution. Ranges arrive most recently
 * changed first, not in line order, and never overlap.
 */
export interface LoreFileAuditRange {
  /** 1-based. */
  lineFirst: number;
  /** 1-based, inclusive. */
  lineLast: number;
  /**
   * The repository the range came from. A walk that follows the file into a linked
   * repository reports that repository, whose revisions the current one cannot look up.
   */
  repository: string;
  outcome: LoreFileAuditOutcome;
  /** Set only for {@link LoreFileAuditOutcome.ATTRIBUTED}. */
  revision?: string;
}

export interface LoreFileAuditOptions {
  stillWanted?: () => boolean;
  /**
   * False for an audit nobody asked for: a relogin prompt would hold it, and whatever
   * waits for it, until answered. Defaults to true.
   */
  relogin?: boolean;
}

export interface LoreRevisionDetails {
  hash: string;
  revisionNumber: number;
  /** User id from the revision metadata; resolve it with `userDisplayNames`. */
  authorId?: string;
  date?: Date;
  message?: string;
}

/**
 * A walk ended on a login error after it had delivered ranges, and the relogin that
 * followed succeeded. The delivered ranges are what the walk reached before failing,
 * so the caller should drop them and start over.
 */
export class LoreReloggedInError extends Error {}

export interface ExecLoreOptions {
  retryWithBackoff?: number;
  preferOffline?: boolean;
  scan?: boolean;
}

export const LORE_FEATURE_FLAGS = {
  loreEnableCommit: "lore.EnableCommit",
  loreEnableStage: "lore.EnableStage",
  loreEnablePush: "lore.EnablePush",
  loreEnablePull: "lore.EnablePull",
  loreEnableRevert: "lore.EnableRevert",
  loreEnableRevisionDiff: "lore.EnableRevisionDiff",
  loreEnableBranchSwitch: "lore.EnableBranchSwitch",
  loreEnableBranchCreate: "lore.EnableBranchCreate",
  loreEnableBranchArchive: "lore.EnableBranchArchive",
  loreEnableBranchDiff: "lore.EnableBranchDiff",
} as const;
export type LoreFeatureFlag =
  (typeof LORE_FEATURE_FLAGS)[keyof typeof LORE_FEATURE_FLAGS];

export interface HistoryArgs {
  loadMoreFrom?: LoreRevision;
  limit?: number;
}

export interface LoreProvider extends Disposable {
  initialized(): boolean;

  providerId(): string;

  status(): LoreRepositoryState;

  refreshStatus(options?: ExecLoreOptions): Promise<LoreRepositoryState>;

  markFilesDirty(paths: string[], options?: ExecLoreOptions): Promise<void>;

  stage(path: string[], options?: ExecLoreOptions): Promise<boolean>;

  unstage(path: string[], options?: ExecLoreOptions): Promise<boolean>;

  commit(message?: string, options?: ExecLoreOptions): Promise<boolean>;

  push(options?: ExecLoreOptions): Promise<boolean>;

  pull(options?: ExecLoreOptions): Promise<boolean>;

  revert(path: string[], options?: ExecLoreOptions): Promise<boolean>;

  revertUntracked(path: string[], options?: ExecLoreOptions): Promise<boolean>;

  history(
    args?: HistoryArgs,
    options?: ExecLoreOptions
  ): Promise<LoreRevision[]>;

  isHistoryUpdateRequired(): boolean;

  cachedHistory(): LoreRevision[] | undefined;

  /**
   * Local tip of the branch whose history was last refreshed, or undefined when it
   * could not be read. File history reads from this tip rather than from the local
   * revision, so a branch reset moves it even when the commit history does not change.
   */
  historyBranchTip(): string | undefined;

  branchList(options?: ExecLoreOptions): Promise<LoreBranch[]>;

  /**
   * Whether branch list fetches include remote branches, as well as local ones. Turning
   * it on refetches a list that was fetched without them.
   */
  setRemoteBranchesIncluded(included: boolean): void;

  cachedBranchList(): LoreBranch[] | undefined;

  switchBranch(branch: string, options?: ExecLoreOptions): Promise<boolean>;

  /** Create a branch under the current active branch and switch to it. */
  createBranch(branch: string, options?: ExecLoreOptions): Promise<boolean>;

  archiveBranch(branch: string, options?: ExecLoreOptions): Promise<boolean>;

  /**
   * The changes on `sourceBranch` relative to `targetBranch`, with the revisions
   * of the two tips the diff compared.
   */
  branchDiff(
    sourceBranch: string,
    targetBranch: string,
    options?: ExecLoreOptions
  ): Promise<LoreBranchDiff>;

  historyRevisionAssets(
    revision: LoreRevision,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionAsset[]>;

  assetHistory(
    path: string,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionAsset[]>;

  fileInfo(
    path: string,
    revision: string,
    options?: ExecLoreOptions
  ): Promise<LoreRevisionObject>;

  /**
   * Attribute each line of `absolutePath` at `revision` to the revision that last
   * changed it, calling `onRange` as each range resolves. An empty `revision` audits
   * the file on disk, reporting local edits as uncommitted. Walks the file's whole
   * history, so every committed line resolves to a revision unless its history is
   * unavailable.
   *
   * Does not mark the provider busy: the walk can take tens of seconds and only reads.
   * The native walk cannot be cancelled, so a caller that loses interest has to ignore
   * further ranges itself.
   *
   * A login error starts a relogin, unless `options.relogin` is false. When it
   * succeeds, no range had arrived and `options.stillWanted` (asked after the relogin,
   * which can wait on the user) says so, the walk is retried here; otherwise this
   * rejects with {@link LoreReloggedInError}.
   */
  fileAudit(
    absolutePath: string,
    revision: string,
    onRange: (range: LoreFileAuditRange) => void,
    options?: LoreFileAuditOptions
  ): Promise<void>;

  /**
   * Like {@link fileAudit}, does not mark the provider busy. Unlike it, a login error
   * is thrown without starting a relogin: callers run many of these in parallel.
   */
  revisionDetails(revision: string): Promise<LoreRevisionDetails>;

  /**
   * Display names keyed by user id. Ids the auth service does not know are left out,
   * and on failure, a login error included, the map is empty. Does not mark the
   * provider busy or start a relogin.
   */
  userDisplayNames(userIds: string[]): Promise<Map<string, string>>;

  login(options?: ExecLoreOptions): Promise<boolean>;

  isLoginError(e: unknown): boolean;

  isOfflineError(e: unknown): boolean;

  isNotFoundError(e: unknown): boolean;

  saveRevision(
    path: string,
    outputPath: string,
    revision?: string,
    options?: ExecLoreOptions
  ): Promise<void>;

  startRemoteChangeMonitoring(): void;

  stopRemoteChangeMonitoring(): void;

  onStatusPollChanged(callback: () => void): void;

  startStatusPolling(intervalMs: number): void;

  stopStatusPolling(): void;

  /**
   * Drop any cached personal-branch diff so the next status refresh recomputes it.
   * Reconciliation backstop for parent-branch advances that do not move this branch's
   * own revision — for example a sync run outside the extension. No-op for providers
   * that do not cache the diff.
   */
  invalidateBranchDiffCache(): void;

  onBusyStatusChanged(callback: LoreBusyStatusChangedCallback): void;

  clearOnBusyStatusChanged(callback: LoreBusyStatusChangedCallback): void;

  onLoreStatusChanged(callback: LoreStatusChangedCallback): void;

  clearOnLoreStatusChanged(callback: LoreStatusChangedCallback): void;

  onLoreCommitHistoryChanged(callback: LoreCommitHistoryChangedCallback): void;

  clearOnLoreCommitHistoryChanged(
    callback: LoreCommitHistoryChangedCallback
  ): void;

  onLoreBranchListChanged(callback: LoreBranchListChangedCallback): void;

  clearOnLoreBranchListChanged(callback: LoreBranchListChangedCallback): void;

  onLoreRemoteChangeMonitorEvent(
    callback: LoreRemoteChangeMonitorEventCallback
  ): void;

  clearOnLoreRemoteChangeMonitorEvent(
    callback: LoreRemoteChangeMonitorEventCallback
  ): void;

  /** With `skipIgnoredPaths` false, paths in the ignored set are passed on, for when the set may be stale. */
  fileChangeMonitorIgnore(uri: Uri, skipIgnoredPaths?: boolean): boolean;

  /**
   * Whether Lore reported `uri`, or a directory above it, as excluded by its ignore or
   * view rules during the last working-tree scan or a later `fileDirty` call.
   * `fileDirty` checks each path as a directory, so until the next scan it can miss a
   * new file under a wildcard path re-inclusion such as `!d?/keep.txt`, or report a file
   * that a directory-only rule such as `build/` names.
   */
  isPathIgnored(uri: Uri): boolean;

  /** True for `.loreignore`, `.urcignore` and the `view` file in Lore's metadata directory. */
  isFilterFileUri(uri: Uri): boolean;

  onIgnoredPathsChanged(callback: LoreIgnoredPathsChangedCallback): void;

  isCommitMsgEnabled(): boolean;

  isUsingExternalReauthentication(): boolean;

  setFileExtFilter(filter: string): void;

  getFileExtFilter(): string;

  setCommitsFileExtFilter(filter: string): void;

  getCommitsFileExtFilter(): string;

  setFeatureFlags(): void;

  isFeatureFlagEnabled(flag: string): boolean;

  getResourceGroupLabels(): Record<
    "workingTree" | "untracked" | "index",
    string
  >;

  getWorkspaceRelativePath(): string;

  getRelativeDateTimeStr(date?: Date): string;

  isBusy(): boolean;

  teardownAsync(): Promise<void>;

  postTeardownAsync(): Promise<void>;
}
