// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  CancellationToken,
  Disposable,
  Event,
  EventEmitter,
  l10n,
  LogOutputChannel,
  ProviderResult,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
} from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { LoreRevision } from "../loreProvider/loreProvider";
import {
  LoreCommitHistoryTreeItem,
  LoreCommitHistoryTreeItemType,
} from "./loreCommitHistoryTreeItem";
import {
  compareByWorkspaceFolder,
  LoreRepositoryTreeItem,
  repositoryKey,
} from "../repositoryTreeItem/loreRepositoryTreeItem";
import { extractFirstRow } from "../util/util";

export type LoreCommitHistoryNode =
  LoreCommitHistoryTreeItem | LoreRepositoryTreeItem;

interface RepositoryEntry {
  loreSourceControl: LoreSourceControl;
  node: LoreRepositoryTreeItem;
  history: LoreCommitHistoryTreeItem[];
  loadingMore: boolean;
}

/**
 * Revision history for every Lore repository in the workspace. The view is a single
 * tree shared by all repositories, so state is kept per repository: with one
 * repository the revisions are the roots, with several each repository gets a
 * {@link LoreRepositoryTreeItem} root holding its revisions.
 */
export class LoreCommitHistoryProvider
  implements TreeDataProvider<LoreCommitHistoryNode>, Disposable
{
  private _onDidChange = new EventEmitter<
    LoreCommitHistoryNode | void | LoreCommitHistoryNode[]
  >();
  private repositories = new Map<string, RepositoryEntry>();

  constructor(private logger: LogOutputChannel) {}

  get onDidChangeTreeData(): Event<
    LoreCommitHistoryNode | void | LoreCommitHistoryNode[]
  > {
    return this._onDidChange.event;
  }

  /**
   * Register a repository so the tree groups by repository as soon as a second one
   * exists, before its history has arrived. Re-registering the same folder replaces
   * the previous source control.
   */
  addSourceControl(loreSourceControl: LoreSourceControl) {
    this.entryFor(loreSourceControl);
    this._onDidChange.fire();
  }

  /** Drop a repository's history. A no-op if the folder has since been re-registered. */
  removeSourceControl(loreSourceControl: LoreSourceControl) {
    const key = repositoryKey(loreSourceControl);
    if (this.repositories.get(key)?.loreSourceControl === loreSourceControl) {
      this.repositories.delete(key);
      this._onDidChange.fire();
    }
  }

  private entryFor(loreSourceControl: LoreSourceControl): RepositoryEntry {
    const key = repositoryKey(loreSourceControl);
    let entry = this.repositories.get(key);
    if (!entry || entry.loreSourceControl !== loreSourceControl) {
      entry = {
        loreSourceControl,
        node: new LoreRepositoryTreeItem(loreSourceControl),
        history: [],
        loadingMore: false,
      };
      this.repositories.set(key, entry);
    }
    return entry;
  }

  emitCommitHistoryChanged(
    history: LoreRevision[],
    loreSourceControl: LoreSourceControl
  ) {
    const entry = this.entryFor(loreSourceControl);
    const localRevisionHash = loreSourceControl.getLoreProvider().status()
      .localRevision.hash;
    entry.history = history.map((revision, idx) => {
      const prevVersion = entry.history.find(
        (ver) => ver.revision?.hash === revision.hash
      );
      const willBeNextActiveVersion = revision.hash === localRevisionHash;
      if (
        prevVersion &&
        !prevVersion.isActiveRevision &&
        !willBeNextActiveVersion
      ) {
        prevVersion.refreshRelativeDate();
        return prevVersion;
      }
      return new LoreCommitHistoryTreeItem(
        extractFirstRow(revision.message ?? "") || revision.hash,
        TreeItemCollapsibleState.Collapsed,
        LoreCommitHistoryTreeItemType.REVISION,
        { revision, loreSourceControl, idx, showDate: true }
      );
    });
    this._onDidChange.fire(); // update root element
  }

  refreshTreeItems() {
    for (const entry of this.repositories.values()) {
      entry.history.forEach((revision) => revision.refreshRelativeDate());
    }
    this._onDidChange.fire();
  }

  getTreeItem(treeItem: LoreCommitHistoryNode): TreeItem | Thenable<TreeItem> {
    this.logger.debug("getTreeItem", treeItem);
    return treeItem;
  }

  getChildren(
    treeItem?: LoreCommitHistoryNode
  ): ProviderResult<LoreCommitHistoryNode[]> {
    this.logger.debug("getChildren", treeItem);
    if (!treeItem) {
      const entries = this.sortedEntries();
      if (entries.length > 1) {
        return entries.map((entry) => entry.node);
      }
      return entries.length === 1 ? this.revisionsOf(entries[0]) : [];
    }
    if (treeItem instanceof LoreRepositoryTreeItem) {
      const entry = this.repositories.get(
        repositoryKey(treeItem.loreSourceControl)
      );
      return entry ? this.revisionsOf(entry) : [];
    }
    return treeItem.getChildren();
  }

  private sortedEntries(): RepositoryEntry[] {
    return [...this.repositories.values()].sort((a, b) =>
      compareByWorkspaceFolder(a.loreSourceControl, b.loreSourceControl)
    );
  }

  /**
   * A repository's revisions followed by a load-more node when the history is
   * truncated. The revisions' parent is the repository node when grouped, and nothing
   * when the repository is the only one, so `reveal` resolves either layout.
   */
  private revisionsOf(entry: RepositoryEntry): LoreCommitHistoryTreeItem[] {
    const parent = this.repositories.size > 1 ? entry.node : null;
    entry.history.forEach((revision) => revision.setParent(parent));
    const lastItem =
      entry.history.length > 0 ? entry.history[entry.history.length - 1] : null;
    const history = [...entry.history];
    if (
      lastItem &&
      lastItem.revision?.revisionNumber !== undefined &&
      lastItem.revision.revisionNumber > 1
    ) {
      const loadMore = new LoreCommitHistoryTreeItem(
        entry.loadingMore ? l10n.t("Loading...") : l10n.t("Load more"),
        TreeItemCollapsibleState.None,
        entry.loadingMore
          ? LoreCommitHistoryTreeItemType.LOADINGMORE
          : LoreCommitHistoryTreeItemType.LOADMORE,
        {
          revision: lastItem.revision,
          loreSourceControl: entry.loreSourceControl,
          showDate: false,
          idx: history.length,
        }
      );
      loadMore.setParent(parent);
      history.push(loadMore);
    }
    return history;
  }

  getParent?(
    treeItem: LoreCommitHistoryNode
  ): ProviderResult<LoreCommitHistoryNode> {
    return treeItem.getParent();
  }

  resolveTreeItem?(
    item: TreeItem,
    _treeItem: LoreCommitHistoryNode,
    _token: CancellationToken
  ): ProviderResult<TreeItem> {
    this.logger.debug("resolveTreeItem", item);
    return item;
  }

  setLoadingMore(loadingMore: boolean, loreSourceControl: LoreSourceControl) {
    this.entryFor(loreSourceControl).loadingMore = loadingMore;
    this._onDidChange.fire();
  }

  dispose() {
    this._onDidChange.dispose();
  }
}
