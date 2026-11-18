// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  CancellationToken,
  Disposable,
  Event,
  EventEmitter,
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
import { overlay } from "../overlay/overlay";
import { ownProperty, substringAfterLastOccurence } from "../util/util";
import { basename } from "path";

const parseAssetName = (absolutePath: string) => {
  const name = basename(absolutePath);
  let extension = substringAfterLastOccurence(name, ".");
  if (extension === name) {
    extension = "";
  }
  return { name, extension };
};

export class LoreAssetHistoryProvider
  implements TreeDataProvider<LoreCommitHistoryTreeItem>, Disposable
{
  private _onDidChange = new EventEmitter<
    LoreCommitHistoryTreeItem | void | LoreCommitHistoryTreeItem[]
  >();
  private assetHistory: Record<string, LoreCommitHistoryTreeItem> = {};
  private filePath: string | null = null;
  /** Branch tip per repository id that the cached file histories were read from. */
  private latestTip = new Map<string, string>();

  constructor(private logger: LogOutputChannel) {}

  get onDidChangeTreeData(): Event<
    LoreCommitHistoryTreeItem | void | LoreCommitHistoryTreeItem[]
  > {
    return this._onDidChange.event;
  }

  emitFilePathChanged(
    filePath: string,
    loreSourceControl: LoreSourceControl,
    collapsed?: TreeItemCollapsibleState
  ) {
    this.filePath = filePath;
    if (this.filePath && !this.assetHistory[filePath]) {
      const { name, extension } = parseAssetName(this.filePath);
      this.assetHistory[filePath] = new LoreCommitHistoryTreeItem(
        name,
        collapsed ?? TreeItemCollapsibleState.Collapsed,
        LoreCommitHistoryTreeItemType.FILE,
        {
          loreSourceControl,
          idx: 0,
          filePath,
          iconPath: ownProperty(overlay.fileExtensionIconPaths, extension),
        }
      );
    }
    this._onDidChange.fire(); // update root element
  }

  emitCommitHistoryChanged(
    history: LoreRevision[],
    loreSourceControl: LoreSourceControl
  ) {
    if (history.length > 0) {
      const repositoryId = loreSourceControl.getRepositoryId();
      const tip =
        loreSourceControl.getLoreProvider().historyBranchTip() ??
        history[0].hash;
      if (this.latestTip.get(repositoryId) !== tip) {
        Object.keys(this.assetHistory).forEach((filePath) => {
          const item = this.assetHistory[filePath];
          if (
            item.loreSourceControl.getRepositoryId() === repositoryId &&
            item.getChildrenArray()
          ) {
            item.clearChildrenArray();
            this._onDidChange.fire(item); // update the file element
          }
        });
        this.latestTip.set(repositoryId, tip);
      }
    }
  }

  refreshTreeItems() {
    Object.keys(this.assetHistory).forEach((filePath) => {
      const children = this.assetHistory[filePath].getChildrenArray();
      if (children) {
        children.forEach((child) => child.refreshRelativeDate());
      }
    });
    this._onDidChange.fire();
  }

  getTreeItem(
    treeItem: LoreCommitHistoryTreeItem
  ): TreeItem | Thenable<TreeItem> {
    this.logger.debug("getTreeItem", treeItem);
    return treeItem;
  }

  getChildren(
    treeItem?: LoreCommitHistoryTreeItem
  ): ProviderResult<LoreCommitHistoryTreeItem[]> {
    this.logger.debug("getChildren", treeItem);
    if (!treeItem) {
      if (!this.filePath || !this.assetHistory[this.filePath]) {
        return [];
      }
      return [this.assetHistory[this.filePath]];
    }
    return treeItem.getChildren();
  }

  getParent?(
    treeItem: LoreCommitHistoryTreeItem
  ): ProviderResult<LoreCommitHistoryTreeItem> {
    // File history is never grouped by repository: a root here is always a file node.
    const parent = treeItem.getParent();
    return parent instanceof LoreCommitHistoryTreeItem ? parent : null;
  }

  resolveTreeItem?(
    item: TreeItem,
    _treeItem: LoreCommitHistoryTreeItem,
    _token: CancellationToken
  ): ProviderResult<TreeItem> {
    this.logger.debug("resolveTreeItem", item);
    return item;
  }

  dispose() {
    this._onDidChange.dispose();
  }
}
