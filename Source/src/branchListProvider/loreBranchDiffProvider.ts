// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  Disposable,
  Event,
  EventEmitter,
  LogOutputChannel,
  ProviderResult,
  TreeDataProvider,
  TreeItem,
} from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { LoreChange } from "../loreProvider/loreProvider";
import { LoreBranchDiffTreeItem } from "./loreBranchDiffTreeItem";

/**
 * Flat list of the files that differ between two branch tips, filled on demand by
 * the branch-diff action in the Branches view. The view holding it stays hidden
 * until the first diff is requested (the `lore.branchDiffVisible` context key).
 */
export class LoreBranchDiffProvider
  implements TreeDataProvider<LoreBranchDiffTreeItem>, Disposable
{
  private _onDidChange = new EventEmitter<
    LoreBranchDiffTreeItem | void | LoreBranchDiffTreeItem[]
  >();
  private changes: LoreBranchDiffTreeItem[] = [];

  constructor(private logger: LogOutputChannel) {}

  get onDidChangeTreeData(): Event<
    LoreBranchDiffTreeItem | void | LoreBranchDiffTreeItem[]
  > {
    return this._onDidChange.event;
  }

  emitBranchDiffChanged(
    changes: LoreChange[],
    sourceRevision: string,
    targetRevision: string,
    loreSourceControl: LoreSourceControl
  ) {
    this.changes = [...changes]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(
        (change) =>
          new LoreBranchDiffTreeItem(
            change,
            sourceRevision,
            targetRevision,
            loreSourceControl
          )
      );
    this._onDidChange.fire(); // update root element
  }

  getTreeItem(treeItem: LoreBranchDiffTreeItem): TreeItem | Thenable<TreeItem> {
    this.logger.debug("getTreeItem", treeItem);
    return treeItem;
  }

  getChildren(
    treeItem?: LoreBranchDiffTreeItem
  ): ProviderResult<LoreBranchDiffTreeItem[]> {
    this.logger.debug("getChildren", treeItem);
    if (!treeItem) {
      return this.changes;
    }
    return [];
  }

  dispose() {
    this._onDidChange.dispose();
  }
}
