// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { ThemeIcon, TreeItem, TreeItemCollapsibleState, l10n } from "vscode";
import { LoreBranch } from "../loreProvider/loreProvider";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { loreUri } from "../util/loreUri";
import {
  LoreRepositoryTreeItem,
  repositoryKey,
} from "../repositoryTreeItem/loreRepositoryTreeItem";

export class LoreBranchListTreeItem extends TreeItem {
  private children: LoreBranchListTreeItem[] = [];
  private parent: LoreBranchListTreeItem | LoreRepositoryTreeItem | null = null;
  public readonly isActiveBranch: boolean;

  constructor(
    public readonly branch: LoreBranch,
    public readonly loreSourceControl: LoreSourceControl
  ) {
    super(branch.name, TreeItemCollapsibleState.None);

    // Scoped by workspace folder: the view is shared by every repository, and two
    // folders can be working copies of the same repository with the same branch ids.
    this.id = `${repositoryKey(loreSourceControl)}:${branch.id}`;
    this.tooltip = l10n.t(
      "Branch {0}\nCategory: {1}\nCreated: {2}\nCreator: {3}\nLatest revision: {4}",
      branch.name,
      branch.category,
      branch.created?.toISOString() ?? "",
      branch.creator,
      branch.latest
    );
    this.isActiveBranch =
      branch.name === this.loreSourceControl.getLoreProvider().status().branch;
    if (this.isActiveBranch) {
      this.label = `» ${branch.name}`;
      this.contextValue = "loreBranchActive";
      this.iconPath = ThemeIcon.Folder;
      this.resourceUri = loreUri(
        this.loreSourceControl.getLoreProvider().status().repositoryId,
        "",
        branch.id,
        [{ key: "activeBranch", value: "true" }]
      );
    } else if (branch.archived) {
      this.contextValue = "loreBranchArchived";
      this.iconPath = new ThemeIcon("archive");
    } else {
      this.contextValue = "loreBranch";
    }
    this.refreshRelativeDate();
  }

  public addChild(child: LoreBranchListTreeItem) {
    child.parent = this;
    this.children.push(child);
    this.collapsibleState = TreeItemCollapsibleState.Expanded;
  }

  public getChildren(): LoreBranchListTreeItem[] {
    return this.children;
  }

  public getParent(): LoreBranchListTreeItem | LoreRepositoryTreeItem | null {
    return this.parent;
  }

  /** Set by the provider on root branches: the repository node when grouped, else null. */
  public setParent(parent: LoreRepositoryTreeItem | null) {
    this.parent = parent;
  }

  public refreshRelativeDate() {
    this.description = this.loreSourceControl
      .getLoreProvider()
      .getRelativeDateTimeStr(this.branch.created);
  }
}
